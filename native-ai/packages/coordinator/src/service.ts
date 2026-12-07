import type {
  AccountBindingRecord,
  AccountObservationRecord,
  ArtifactRef,
  InstructionRecord,
  NativeSessionRecord,
  TaskRecord,
  TaskConstraints,
  TaskPlanningPreferences,
  WorkspaceRecord,
} from '@native-ai/shared';
import { agentDirectory, clearPause } from '@native-ai/shared';
import {
  taskPlanningPreferencesFromPolicy,
  validateTaskPlanningPreferences,
  type UserPolicy,
} from '@native-ai/policy';
import {
  type QueueItemRecord,
  ResourceBusyError,
  TurnBudgetExhaustedError,
  type SessionCancellationRequestResult,
} from './database.ts';
import { message, queueRetryCount } from './runtime/queue-payload.ts';
import { CoordinatorProcessorBase, createProcessorState } from './runtime/processor-base.ts';
import { RoutingProcessor } from './routing/processor.ts';
import { refreshSubscriptionResource } from './routing/resource-observer.ts';
import { ModelNotesRefreshes } from './model-notes-refresh.ts';
import type {
  AddWorkspaceCommand,
  DispatchConfirmationDecisionResult,
  CoordinatorServiceOptions,
  CoordinatorSubscriber,
  CoordinatorTaskView,
  CreateTaskCommand,
  DispatchPauseReason,
  RunUntilIdleOptions,
  RunUntilIdleResult,
  SendSessionInputCommand,
  SessionReopenResult,
  SubscriptionResourceRefreshResult,
} from './runtime/contracts.ts';
import type { AccountObserver } from './runtime/contracts.ts';
export type {
  AccountObserver,
  AddWorkspaceCommand,
  DispatchConfirmationDecisionResult,
  DispatchPauseReason,
  Clock,
  CoordinatorEvent,
  CoordinatorRouter,
  CoordinatorServiceOptions,
  CoordinatorTaskView,
  CreateTaskCommand,
  EndpointLocationContext,
  EndpointResolutionContext,
  EndpointResolver,
  IdGenerator,
  RouterDecisionContext,
  RunUntilIdleOptions,
  RunUntilIdleResult,
  SendSessionInputCommand,
  SessionReopenResult,
} from './runtime/contracts.ts';
import { TurnProcessor } from './runtime/turn-processor.ts';
import { NativeSessionRuntime } from './runtime/native-session-runtime.ts';
import { SessionOpenProcessor } from './runtime/session-open-processor.ts';
import { SessionInputProcessor } from './runtime/session-input-processor.ts';
import { readsHeldTurn } from './runtime/queue-retry.ts';

/** Why a task its owner paused is paused, as the owner is told. */
export const OWNER_PAUSE_REASON = 'you paused it';

/** Whether the task is paused by its owner's own Pause, the one pause that waits on nothing. */
export function pausedByOwner(task: Pick<TaskRecord, 'ownerPaused'>): boolean {
  return task.ownerPaused === true;
}

/**
 * The planning preferences a task stores: `raw` validated, with the Turns its owner chose never above the Settings
 * limit. Creating and editing a task both store through it, so stored preferences resubmitted are never refused.
 */
function storedPlanningPreferences(raw: unknown, policy: UserPolicy): TaskPlanningPreferences {
  const preferences = validateTaskPlanningPreferences(raw);
  const limit = policy.autonomy.max_autonomous_native_turns_per_task;
  return { ...preferences, maxNativeTurns: Math.min(preferences.maxNativeTurns, limit) };
}

export class CoordinatorService extends CoordinatorProcessorBase {
  private readonly leaseMs: number;
  private readonly accountObserver?: AccountObserver;
  private readonly routingProcessor: RoutingProcessor;
  private readonly sessions: NativeSessionRuntime;
  private readonly sessionOpen: SessionOpenProcessor;
  private readonly turnProcessor: TurnProcessor;
  private readonly sessionInputs: SessionInputProcessor;
  private readonly modelNotesRefreshes: ModelNotesRefreshes;
  private started = false;
  private readonly dispatchPauseReasons = new Set<DispatchPauseReason>();
  /** The busy reason last reported for each queue item still waiting, so a wait is reported once, not every retry. */
  private readonly reportedBusy = new Map<string, string>();
  private activeQueueOperations = 0;
  private quiescenceWaiters: Array<() => void> = [];

  constructor(options: CoordinatorServiceOptions) {
    if (!options.instanceId.trim()) throw new Error('coordinator instanceId is required');
    const runtime = createProcessorState(options);
    super(runtime);
    this.leaseMs = options.leaseMs ?? 30_000;
    this.accountObserver = options.accountObserver;
    this.routingProcessor = new RoutingProcessor(runtime);
    this.sessions = new NativeSessionRuntime(runtime);
    this.sessionOpen = new SessionOpenProcessor(runtime, this.sessions);
    this.turnProcessor = new TurnProcessor(runtime, this.sessions);
    this.sessionInputs = new SessionInputProcessor(runtime);
    this.modelNotesRefreshes = new ModelNotesRefreshes(runtime, this);
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.database.recover(this.clock.now(), this.instanceId);
    await this.sessions.reconcileRecordedArtifacts();
    this.started = true;
    this.emit({ type: 'started' });
  }

  subscribe(listener: CoordinatorSubscriber): () => void {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  /**
   * Stop admitting queued operations for `reason` and wait until any operation already claimed by this instance
   * exits. Dispatch stays paused while any reason remains.
   */
  async pauseDispatch(reason: DispatchPauseReason = 'host'): Promise<void> {
    this.dispatchPauseReasons.add(reason);
    if (this.activeQueueOperations === 0) return;
    await new Promise<void>((resolve) => { this.quiescenceWaiters.push(resolve); });
  }

  /** Lift only `reason`; another pause reason, such as a host interruption, keeps dispatch paused. */
  resumeDispatch(reason: DispatchPauseReason = 'host'): void {
    this.dispatchPauseReasons.delete(reason);
  }

  /** Quiesce local dispatch and discard process-local native handles before host/network interruption. */
  async pauseForInterruption(): Promise<void> {
    this.assertStarted();
    await this.pauseDispatch('interruption');
    this.adapters.clear();
    this.emit({ type: 'runtime_interrupted' });
  }

  /**
   * Rebuild durable recovery work while dispatch remains paused. The interruption pause becomes a host pause that
   * the caller lifts with `resumeDispatch()` only after local jobs reconcile.
   */
  async reconcileAfterInterruption(): Promise<void> {
    this.assertStarted();
    await this.pauseDispatch();
    await this.database.recover(this.clock.now(), this.instanceId);
    await this.sessions.reconcileRecordedArtifacts();
    this.dispatchPauseReasons.delete('interruption');
    this.emit({ type: 'runtime_reconciled' });
  }

  /**
   * Asks each saved account's owner, or each named one's, whether it is signed in now and what it offers, and keeps each
   * answer as that account's latest observation. An owner that cannot answer leaves its account unreachable, with why.
   */
  async checkAccounts(bindingIds?: readonly string[]): Promise<AccountObservationRecord[]> {
    const observer = this.accountObserver;
    if (!observer) throw new Error('account observation is not configured');
    const bindings = (await this.database.listAccountBindings())
      .filter(({ bindingId }) => !bindingIds || bindingIds.includes(bindingId));
    const observations: AccountObservationRecord[] = [];
    for (const binding of bindings) {
      const observation = await observer.observe(binding).then((answer) => {
        if (answer.bindingId !== binding.bindingId) throw new Error('the account check answered for another account');
        return answer;
      }).catch((error: unknown) => this.unreachable(binding, message(error)));
      observations.push(await this.database.saveAccountObservation(observation));
    }
    return observations;
  }

  private unreachable(binding: AccountBindingRecord, reason: string): AccountObservationRecord {
    return {
      bindingId: binding.bindingId, observedAt: this.clock.now(), state: 'unreachable', reason, models: {},
      ...binding.method === 'official_client' ? { billing: 'unknown' as const } : {},
    };
  }

  async refreshSubscriptionResource(
    workspaceId: string,
    targetId: string,
    expectedResourceRevision: number,
  ): Promise<SubscriptionResourceRefreshResult> {
    return refreshSubscriptionResource(
      { database: this.database, endpointResolver: this.endpointResolver, clock: this.clock },
      workspaceId,
      targetId,
      expectedResourceRevision,
    );
  }

  async shutdown(): Promise<void> {
    this.started = false;
    this.adapters.clear();
    this.emit({ type: 'stopped' });
  }

  async addWorkspace(command: AddWorkspaceCommand): Promise<WorkspaceRecord> {
    const record: WorkspaceRecord = {
      workspaceId: command.workspaceId,
      rootPath: command.rootPath,
      additionalRootPaths: [...(command.additionalRootPaths ?? [])],
      displayName: command.displayName,
      accountParticipation: [...(command.accountParticipation ?? [])],
    };
    await this.database.putWorkspace(record, this.clock.now());
    this.emit({ type: 'workspace_changed' });
    return record;
  }

  async createTask(command: CreateTaskCommand): Promise<TaskRecord> {
    this.assertStarted();
    const workspace = await this.database.readWorkspace(command.workspaceId);
    if (!workspace) throw new Error(`unknown workspace: ${command.workspaceId}`);
    await agentDirectory(workspace.rootPath, command.agentFolder);
    const policy = await this.database.readPolicy();
    if (!policy) throw new Error('a valid policy is required before task creation');
    const at = this.clock.now();
    const taskId = this.id('task');
    const planningPreferences = storedPlanningPreferences(
      command.planningPreferences ?? taskPlanningPreferencesFromPolicy(policy.policy), policy.policy,
    );
    const task: TaskRecord = {
      taskId,
      workspaceId: command.workspaceId,
      controlRevision: 1,
      goal: command.goal,
      instructionRevision: 1,
      policyRevision: policy.revision,
      state: 'active',
      remainingTurnBudget: planningPreferences.maxNativeTurns,
      createdAt: at,
      updatedAt: at,
      constraints: command.constraints,
      agentFolder: command.agentFolder,
      planningPreferences,
      planningPreferenceRevision: 1,
    };
    const instruction: InstructionRecord = {
      instructionId: this.id('instruction'), taskId, revision: 1, text: command.goal, createdAt: at,
    };
    const event = this.event(taskId, 'user', 'instruction', { revision: 1 }, at);
    await this.database.createTask(task, instruction, event, this.queue('route', taskId, { reason: 'new_task' }, at));
    this.emit({ type: 'task_created', taskId });
    return task;
  }

  async updateTaskPlanningPreferences(
    taskId: string,
    rawPreferences: unknown,
    expectedRevision: number,
  ): Promise<TaskRecord> {
    this.assertStarted();
    const task = await this.requireTask(taskId);
    const at = this.clock.now();
    const policy = await this.database.readPolicy();
    if (!policy) throw new Error('policy is unavailable');
    const planningPreferences = storedPlanningPreferences(rawPreferences, policy.policy);
    const turnsConsumed = task.planningPreferences.maxNativeTurns - task.remainingTurnBudget;
    const updated: TaskRecord = {
      ...task,
      planningPreferences,
      remainingTurnBudget: Math.max(0, planningPreferences.maxNativeTurns - turnsConsumed),
      planningPreferenceRevision: expectedRevision + 1,
      updatedAt: at,
    };
    await this.database.saveTaskPlanningPreferences(
      updated,
      expectedRevision,
      this.event(taskId, 'user', 'planning_preferences_changed', {
        planningPreferenceRevision: updated.planningPreferenceRevision,
      }, at),
      this.queue('route', taskId, { reason: 'planning_preferences_changed' }, at, 92),
    );
    this.emit({ type: 'planning_preferences_changed', taskId });
    return updated;
  }

  async addInstruction(taskId: string, text: string, expectedRevision: number): Promise<TaskRecord> {
    const task = await this.requireTask(taskId);
    const pending = (await this.database.listEvents(taskId)).filter(({ handledAt }) => !handledAt);
    const answersCurrentQuestion = task.state === 'paused' && pending.at(-1)?.type === 'user_question';
    return this.appendTaskInstruction(taskId, text, expectedRevision, undefined, [], answersCurrentQuestion);
  }

  async attachUserArtifacts(
    taskId: string,
    artifacts: readonly ArtifactRef[],
    expectedRevision: number,
  ): Promise<TaskRecord> {
    const current = await this.requireTask(taskId);
    if (artifacts.length === 0 || artifacts.length > 32) {
      throw new Error('user file attachment requires between one and 32 files');
    }
    const artifactIds = new Set<string>();
    for (const artifact of artifacts) {
      if (artifact.workspaceId !== current.workspaceId ||
          artifact.readiness !== 'ready' || artifact.provenance !== 'user_supplied' ||
          artifact.accessMethod !== 'controller' || artifact.producerAttemptId !== undefined ||
          artifact.producerAssignmentId !== undefined || artifactIds.has(artifact.artifactId)) {
        throw new Error('user file attachment contains an invalid or duplicate artifact');
      }
      artifactIds.add(artifact.artifactId);
    }
    return this.appendTaskInstruction(
      taskId,
      `Use these newly attached workspace files as exact task inputs: ${artifacts
        .map((artifact) => `\`${artifact.relativePath}\``).join(', ')}.`,
      expectedRevision,
      {
        ...current.constraints,
        requiredArtifactIds: [...new Set([
          ...(current.constraints?.requiredArtifactIds ?? []), ...artifactIds,
        ])],
      },
      artifacts,
    );
  }

  /**
   * Records an exact-session input, refused unless its task may still give it to the session at the revision it names.
   * An Ask or queued input becomes a turn of its own, which a newer instruction supersedes, and is refused where the
   * session's target claims no next turn, as a continue_session there is.
   */
  async sendSessionInput(input: SendSessionInputCommand): Promise<TaskRecord> {
    const { taskId, sessionId, content, mode, expectedSessionRevision } = input;
    if (!content.trim()) throw new Error('session input content is required');
    const session = await this.requireSession(sessionId);
    const at = this.clock.now();
    const inputId = this.id('session-input');
    const recorded = {
      inputId, taskId, sessionId, expectedSessionRevision, expectedControllerInstanceId: session.controllerInstanceId,
      state: 'queued' as const, content, createdAt: at, updatedAt: at,
    };
    const operations = (await this.database.readTargetEntry(session.requested))?.operations;
    if (operations?.activate_idle_turn?.support !== 'supported') {
      throw new Error('the exact session takes no next turn');
    }
    const task = await this.database.enqueueSessionInput({ ...recorded, mode },
      this.queue('ask', taskId, { inputId }, at, 90));
    this.emit({ type: 'session_input_queued', taskId, detail: mode });
    return task;
  }

  /**
   * Replaces a worker session with a new one, reconstructed from the exact files it produced, as a new instruction;
   * refused once the session is past `expectedSessionRevision`, its revision as the owner last read it.
   */
  async replaceSession(
    taskId: string,
    sessionId: string,
    text: string,
    artifactIds: string[],
    expectedSessionRevision: number,
  ): Promise<TaskRecord> {
    const [task, session, assignments, artifacts] = await Promise.all([
      this.requireTask(taskId),
      this.requireSession(sessionId),
      this.database.listAssignments(taskId),
      this.database.listArtifacts(taskId),
    ]);
    if (session.purpose !== 'worker' || !session.workspaceBindingIds.includes(task.workspaceId) ||
        !assignments.some((assignment) => assignment.sessionId === sessionId)) {
      throw new Error('replacement source is not a worker session in this task workspace');
    }
    if (await this.database.readActiveTurn(sessionId)) {
      throw new Error('an active native session must be cancelled or allowed to finish before replacement');
    }
    const entry = await this.database.readTargetEntry(session.requested);
    if (!entry || entry.operations.create?.support !== 'supported') {
      throw new Error('this native surface does not support replacement session creation');
    }
    const uniqueArtifactIds = [...new Set(artifactIds)];
    if (uniqueArtifactIds.length === 0) throw new Error('replacement requires at least one real artifact reference');
    const sourceAssignmentIds = new Set(
      assignments.filter((assignment) => assignment.sessionId === sessionId).map(({ assignmentId }) => assignmentId),
    );
    for (const artifactId of uniqueArtifactIds) {
      const artifact = artifacts.find((candidate) => candidate.artifactId === artifactId);
      if (!artifact || artifact.workspaceId !== task.workspaceId || artifact.readiness !== 'ready' ||
          !artifact.producerAssignmentId || !sourceAssignmentIds.has(artifact.producerAssignmentId)) {
        throw new Error(`replacement artifact is not a ready file from the exact source session: ${artifactId}`);
      }
    }
    const { pinSessionIds: _oldPin, excludeSessionIds = [], requiredArtifactIds = [], ...prior } = task.constraints ?? {};
    return this.appendTaskInstruction(
      taskId,
      `Replace native session ${sessionId} with a new session. This is reconstruction, not continuation. ` +
        `${text.trim()} Read exact artifact references: ${uniqueArtifactIds.join(', ')}.`,
      task.instructionRevision,
      {
        ...prior,
        pinProviders: [session.requested.key.providerId],
        pinSurfaces: [session.requested.key.nativeModeId],
        pinModels: [session.requested.key.modelId],
        pinEfforts: [session.requested.key.effortId],
        excludeSessionIds: [...new Set([...excludeSessionIds, sessionId])],
        requiredArtifactIds: [...new Set([...requiredArtifactIds, ...uniqueArtifactIds])],
      },
      [],
      false,
      { sessionId, expectedSessionRevision },
    );
  }

  private async appendTaskInstruction(
    taskId: string,
    text: string,
    expectedRevision: number,
    constraints?: TaskConstraints,
    artifacts: readonly ArtifactRef[] = [],
    activatePaused = false,
    replacement?: { sessionId: string; expectedSessionRevision: number },
  ): Promise<TaskRecord> {
    const current = await this.requireTask(taskId);
    const policy = await this.database.readPolicy();
    if (!policy) throw new Error('a valid policy is required');
    const at = this.clock.now();
    const remainsPaused = current.state === 'paused' && !activatePaused;
    const next: TaskRecord = {
      ...current,
      state: remainsPaused ? 'paused' : 'active',
      instructionRevision: expectedRevision + 1,
      policyRevision: policy.revision,
      updatedAt: at,
      ...(constraints ? { constraints } : {}),
    };
    if (!remainsPaused) clearPause(next);
    const instruction: InstructionRecord = {
      instructionId: this.id('instruction'), taskId, revision: next.instructionRevision, text, createdAt: at,
    };
    const event = this.event(taskId, 'user', 'instruction', {
      revision: next.instructionRevision,
      ...(artifacts.length ? { artifactIds: artifacts.map(({ artifactId }) => artifactId) } : {}),
    }, at);
    const queueItem = this.queue('route', taskId, { reason: 'new_instruction' }, at, 90);
    if (artifacts.length > 0) {
      await this.database.appendInstructionWithArtifacts(
        next, expectedRevision, instruction, event, queueItem, artifacts,
      );
    } else if (replacement) {
      await this.database.appendReplacementInstruction(
        next, expectedRevision, instruction, event, queueItem,
        replacement.sessionId, replacement.expectedSessionRevision,
      );
    } else {
      await this.database.appendInstruction(next, expectedRevision, instruction, event, queueItem);
    }
    this.emit({ type: 'instruction_added', taskId });
    return next;
  }

  /** The owner's Pause: an active task pauses because the owner paused it; any other task is left as it is. */
  async pauseTask(taskId: string): Promise<void> {
    if ((await this.requireTask(taskId)).state !== 'active') return;
    await this.pauseForOwner(taskId, 'task_paused', OWNER_PAUSE_REASON, { source: 'user', handled: true });
    this.emit({ type: 'task_paused', taskId });
  }

  async resumeTask(taskId: string): Promise<void> {
    const policy = await this.database.readPolicy();
    if (!policy) throw new Error('a valid policy is required before resume');
    const at = this.clock.now();
    // The task resumes together with the one recovery its turns and routing run get at start.
    await this.database.resumeTask(
      taskId, policy.revision, at, this.instanceId, this.queue('route', taskId, { reason: 'resume' }, at, 90),
    );
    this.emit({ type: 'task_resumed', taskId });
  }

  async stopTask(taskId: string): Promise<void> {
    const task = await this.requireTask(taskId);
    if (task.state === 'stopped') return;
    task.state = 'stopped';
    task.updatedAt = this.clock.now();
    if (await this.database.stopTask(task)) this.emit({ type: 'task_stopped', taskId });
    await this.modelNotesRefreshes.settle();
  }

  /**
   * Starts a model notes refresh of the stale notes, or of `everything`, as an ordinary task pinned to the chat the user
   * set; one runs at a time.
   */
  async refreshModelNotes(workspaceId: string, everything = false): Promise<{ taskId: string }> {
    return this.modelNotesRefreshes.start(workspaceId, everything);
  }

  async reopenSession(sessionId: string, expectedUpdatedAt?: string): Promise<SessionReopenResult> {
    return this.sessions.reopenSession(sessionId, expectedUpdatedAt);
  }

  async closeSession(sessionId: string, expectedUpdatedAt: string): Promise<NativeSessionRecord> {
    const session = await this.database.closeSession(sessionId, expectedUpdatedAt, this.clock.now());
    this.adapters.delete(sessionId);
    this.emit({ type: 'session_closed' });
    return session;
  }

  async requestSessionCancellation(
    sessionId: string,
    expectedTurnId?: string,
  ): Promise<SessionCancellationRequestResult> {
    const at = this.clock.now();
    const result = await this.database.requestSessionCancellation(sessionId, at, expectedTurnId);
    if (result.status === 'queued') this.emit({ type: 'session_cancellation_requested', taskId: result.taskId });
    return result;
  }

  async decideDispatchConfirmation(
    taskId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
    expectedRevision: number,
    actionDigest: string,
  ): Promise<DispatchConfirmationDecisionResult> {
    const at = this.clock.now();
    const confirmation = await this.database.decideDispatchConfirmation(
      taskId,
      approvalId,
      decision,
      expectedRevision,
      actionDigest,
      at,
      decision === 'approved'
        ? this.queue('route', taskId, { reason: 'approved_dispatch', confirmedDispatchId: approvalId }, at, 98)
        : undefined,
    );
    this.emit({ type: 'dispatch_confirmation_decided', taskId, detail: decision });
    return { confirmation };
  }

  async taskView(taskId: string): Promise<CoordinatorTaskView> {
    const task = await this.requireTask(taskId);
    const [
      instructions, sessions, activeTurns, assignments, attempts, artifacts, outcomes, events, sessionInputs,
      plannerTurn,
    ] = await Promise.all([
      this.database.listInstructions(taskId),
      this.database.listSessions(task.workspaceId),
      this.database.listActiveTurns(),
      this.database.listAssignments(taskId),
      this.database.listAttempts(taskId),
      this.database.listArtifacts(taskId),
      this.database.listOutcomes(taskId),
      this.database.listEvents(taskId),
      this.database.listSessionInputs(taskId),
      this.database.readPlannerTurn(taskId),
    ]);
    const taskSessionIds = new Set([
      ...assignments.flatMap(({ sessionId }) => sessionId ? [sessionId] : []),
      ...attempts.map(({ sessionId }) => sessionId),
      ...sessionInputs.map(({ sessionId }) => sessionId),
    ]);
    const closeRefusals = await this.database.readSessionCloseRefusals([...taskSessionIds]);
    return {
      task,
      instructions,
      sessions: sessions.filter(({ sessionId }) => taskSessionIds.has(sessionId)),
      routerSessions: sessions.filter(({ routerTaskId }) => routerTaskId === taskId),
      plannerTurn,
      activeTurns: activeTurns.filter((turn) => taskSessionIds.has(turn.sessionId) || turn.taskId === taskId),
      assignments,
      attempts,
      artifacts,
      outcomes,
      events,
      sessionInputs,
      closeRefusals,
    };
  }

  async runUntilIdle(options: RunUntilIdleOptions = {}): Promise<RunUntilIdleResult> {
    this.assertStarted();
    const maxOperations = options.maxOperations ?? 1_000;
    let processed = 0;
    while (processed < maxOperations) {
      if (this.dispatchPauseReasons.size > 0) break;
      const now = this.clock.now();
      const item = await this.database.claimNextQueue(this.instanceId, now, this.clock.after(this.leaseMs));
      if (!item) break;
      if (this.dispatchPauseReasons.size > 0) {
        await this.database.requeue(item.queueItemId, now, now);
        break;
      }
      this.activeQueueOperations += 1;
      // Any operation that changed what its task shows announces it once, whatever path it took, so the app never
      // depends on each outcome remembering to tell it.
      const cursor = this.database.currentChangeCursor();
      let changed = false;
      try {
        let requeued = false;
        try {
          requeued = await this.process(item);
          changed = this.database.currentChangeCursor() !== cursor;
          this.reportedBusy.delete(item.queueItemId);
          if (!requeued) await this.database.finishQueue(item.queueItemId, 'done', this.clock.now());
        } catch (error) {
          changed = this.database.currentChangeCursor() !== cursor;
          if (error instanceof ResourceBusyError) {
            await this.waitForTurn(item);
            if (this.reportedBusy.get(item.queueItemId) !== error.message) {
              this.reportedBusy.set(item.queueItemId, error.message);
              this.emit({ type: 'resource_busy', taskId: item.taskId ?? undefined, detail: error.message });
            }
            processed++;
            continue;
          }
          this.reportedBusy.delete(item.queueItemId);
          // A turn the task has no budget left for waits for the account-holder, as the route that saw it first would.
          if (error instanceof TurnBudgetExhaustedError && item.taskId) {
            await this.pauseForSpentBudget(item.taskId, {
              payload: { operation: item.kind }, failed: item.queueItemId,
            });
            processed++;
            continue;
          }
          // What reaches here is no adapter's answer (each processor ends its item on those): a read of a held turn
          // is tried again within the policy, and past it, like anything else, fails closed.
          if (readsHeldTurn(item) && await this.retryWithinPolicy(item)) {
            processed++;
            continue;
          }
          await this.turnProcessor.stopWaitingAfterFailedStoppedRead(item, message(error));
          if (item.taskId) {
            // A failed operation stops the task for the owner and is never a planner's input, so its event is handled:
            // a routing run under way when it failed still commits its planner's decision after Resume.
            await this.pauseForOwner(item.taskId, 'operation_failed', message(error), {
              payload: {
                operation: item.kind,
                retryCount: queueRetryCount(item.payload),
              },
              failed: item.queueItemId,
              handled: true,
            });
          } else {
            await this.database.finishQueue(item.queueItemId, 'failed', this.clock.now());
          }
          this.emit({ type: 'operation_failed', taskId: item.taskId ?? undefined, detail: message(error) });
        }
        processed++;
      } finally {
        if (changed && item.taskId) this.emit({ type: 'task_changed', taskId: item.taskId });
        this.activeQueueOperations -= 1;
        if (this.activeQueueOperations === 0) {
          for (const resolve of this.quiescenceWaiters.splice(0)) resolve();
        }
      }
    }
    await this.modelNotesRefreshes.settle();
    const [pending, nextWakeAt] = await Promise.all([
      this.database.pendingQueueCount(),
      this.database.nextQueueWakeAt(),
    ]);
    return { processed, pending, nextWakeAt };
  }

  private async process(item: QueueItemRecord): Promise<boolean> {
    switch (item.kind) {
      case 'route': return this.routingProcessor.processRoute(item);
      case 'open_session': return this.sessionOpen.process(item);
      case 'send': return this.turnProcessor.processSend(item);
      case 'ask': return this.sessionInputs.process(item);
      case 'observe':
      case 'reconcile': return this.turnProcessor.processObserve(item);
      case 'collect': return this.turnProcessor.processCollect(item);
      case 'cancel': return this.turnProcessor.processCancel(item);
      case 'release_surface': return this.sessions.releaseSurface(item);
    }
  }

  private assertStarted(): void { if (!this.started) throw new Error('coordinator service is not started'); }
}
