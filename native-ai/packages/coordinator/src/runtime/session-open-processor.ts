import { NativeSessionBusyError, type NativeAdapter, type TurnRequest } from '@native-ai/endpoint';
import { reachesWorkspace } from '@native-ai/policy';
import { createWorkerTurnRequest, parse, PENDING_NATIVE_LOCATOR } from '@native-ai/shared';
import { taskFolder } from '@native-ai/workspace';
import type {
  AssignmentRecord,
  AttemptRecord,
  NativeSessionRecord,
  ResolvedTarget,
  TaskRecord,
  WorkerTurnRequest,
} from '@native-ai/shared';

import {
  coordinatorFault, OpenSessionPayload, ResourceBusyError, TaskNotActiveError, type QueueItemRecord,
  type RouterTurnRecord,
} from '../database.ts';
import { writeTaskMemoryFromRecords } from '../routing/task-memory.ts';
import { isUnavailable } from './native-observations.ts';
import { NativeSessionRuntime } from './native-session-runtime.ts';
import { message } from './queue-payload.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from './processor-base.ts';
import { externalMutationConstraints } from './safety-constraints.ts';
import { newSession, openSession, routerTurnRequest } from './session-open.ts';
import { harnessFault, ownRule } from './turn-processor.ts';
import { assignmentExecutionLocation } from './workspace-location.ts';

type WorkerOpen = Extract<OpenSessionPayload, { purpose: 'worker' }>;
type RouterOpen = Extract<OpenSessionPayload, { purpose: 'router' }>;

/**
 * The turn an open reserves once its chat is open, and the chat: the session it continues, or the target of a
 * worker's new chat, which it records before that chat's create or attach.
 */
type OpenedTurn = { reserve(session: NativeSessionRecord, adapter: NativeAdapter): Promise<void> } & (
  | { existing: NativeSessionRecord }
  | { existing: null; target: ResolvedTarget; record(): Promise<NativeSessionRecord> }
);

/**
 * Opens or continues one exact chat for an open_session item, then reserves the turn it was opened for with its send,
 * in one commit: a worker assignment's first send, or a routing run's router turn. Every chat opens by the same rules.
 */
export class SessionOpenProcessor extends CoordinatorProcessorBase {
  private readonly sessions: NativeSessionRuntime;

  constructor(runtime: CoordinatorProcessorState, sessions: NativeSessionRuntime) {
    super(runtime);
    this.sessions = sessions;
  }

  async process(item: QueueItemRecord): Promise<boolean> {
    const task = await this.requireActiveCurrentTask(item);
    if (!task) return false;
    const payload = parse(OpenSessionPayload, item.payload, 'open_session payload');
    const turn = payload.purpose === 'worker'
      ? await this.workerTurn(item, task, payload)
      : await this.routerTurn(task, payload);
    if (!turn) return false;
    const { existing } = turn;
    if (existing && await this.database.readActiveTurn(existing.sessionId)) return this.waitForTurn(item);
    if (existing && existing.state !== 'ready' && existing.state !== 'disconnected') {
      throw new Error('native session is not idle and ready for continuation');
    }
    const target = turn.existing ? turn.existing.requested : turn.target;
    if (existing?.state === 'ready') {
      let adapter: NativeAdapter;
      try {
        adapter = await this.sessions.adapterFor(existing, task.workspaceId);
      } catch (error) {
        // Resolving it writes only what its reattachment observed: a storage fault or a broken invariant there is the
        // coordinator's own (coordinatorFault), and reaches the service, which pauses.
        if (coordinatorFault(error)) throw error;
        return this.openFailed(item, target, error);
      }
      return this.reserveOrWait(item, () => turn.reserve(existing, adapter));
    }
    const session = turn.existing ?? await turn.record();
    let resolved: NativeAdapter;
    let opened: Awaited<ReturnType<typeof openSession>>;
    try {
      const resolution = await this.endpointResolver.resolve(
        target, await this.sessions.resolutionContext(task.workspaceId, session),
      );
      if (isUnavailable(resolution)) throw new Error(`endpoint ${resolution.status}: ${resolution.detail}`);
      resolved = resolution;
      const catalogEntry = await this.database.readTargetEntry(target);
      opened = await openSession({
        database: this.database,
        adapter: resolved,
        session,
        queueItemId: item.queueItemId,
        // A chat whose create began is refused again where every create begins, never created a second time.
        createSupported: catalogEntry?.operations.create?.support === 'supported' &&
          (session.nativeLocator === null || session.nativeLocator === PENDING_NATIVE_LOCATOR),
        now: () => this.clock.now(),
      }).catch(async (error: unknown) => {
        // An answer with its own rule (ownRule; at an open, the account's own answer, which no other try changes) is
        // kept and refuses the open as its start would: the step is blocked with the answer as its line and the task
        // routes again without the account, as at a send.
        if (!ownRule(error)) throw error;
        await this.recordAccountAnswer(target, error);
        await this.database.refuseSessionOpen(item.queueItemId, error.message, this.clock.now());
        return { status: 'rejected', reason: error.message } as const;
      });
    } catch (error) {
      return this.openFailed(item, target, error);
    }
    // A refusal at the open's start, or by its account's answer, is a change in what the open was planned under, and
    // the app is told of it.
    if (opened.status === 'rejected') {
      this.emit({ type: 'configuration_changed', taskId: task.taskId, detail: opened.reason });
      return true;
    }
    this.adapters.set(opened.session.sessionId, resolved);
    return this.reserveOrWait(item, () => turn.reserve(opened.session, resolved));
  }

  /**
   * Reserves the turn open `item` was for. The task is read at the reservation, in its commit, not where the open
   * began: a task that paused while its chat opened takes no turn, and the open is queued again, as a pause leaves an
   * open whose unsent turn it released (releaseUnsentTurnsSync), so Resume reserves the turn in this chat. A task that
   * stopped meanwhile ends the open; its Stop settled what waited on it. Returns whether the item was queued again.
   */
  private async reserveOrWait(item: QueueItemRecord, reserve: () => Promise<void>): Promise<boolean> {
    try {
      await reserve();
      return false;
    } catch (error) {
      if (!(error instanceof TaskNotActiveError)) throw error;
      if (error.state !== 'paused') return false;
      const at = this.clock.now();
      await this.database.requeue(item.queueItemId, at, at);
      return true;
    }
  }

  /**
   * An open that failed before its chat was ready, and not by an answer with its own rule. A fault of the harness that
   * made nothing (harnessFault) is tried again on its own within the policy's one retry ceiling. Anything else (an open
   * of unknown outcome, which must never make a second chat, an endpoint that cannot open, a failure with no message),
   * and a fault past its tries, refuses the open with what it saw: a worker's step is blocked naming it, and a router's
   * run fails and its chat is given up, a new chat asked for in its place; either way its task routes again and never
   * pauses for it (owner, 2026-11-23). An account's own answer is kept on `target`'s account first. A busy page
   * keeps the busy rule (openBusy), and a busy resource of the coordinator's own waits. An open's own writes refuse a
   * conversation another open session holds as a revision conflict, which is the provider's answer and is refused
   * here, so only its caller for an existing chat's resolution sends the coordinator's own faults to the service.
   * Returns true: the item was requeued or settled.
   */
  private async openFailed(item: QueueItemRecord, target: ResolvedTarget, error: unknown): Promise<true> {
    if (error instanceof ResourceBusyError) throw error;
    if (error instanceof NativeSessionBusyError) {
      await this.openBusy(item, error);
      return true;
    }
    await this.recordAccountAnswer(target, error);
    if (harnessFault(error) && await this.retryWithinPolicy(item)) return true;
    await this.database.refuseSessionOpen(item.queueItemId, message(error), this.clock.now(), { chatSpent: true });
    return true;
  }

  /**
   * The busy rule for open `item`, whose page answered busy at its create, attach or identify: it made nothing, and is
   * no fault of the harness, since other operations held the window past its deadline. It waits and is tried again
   * (busyPastLimit) until it has waited past the turn-time limit; then it is refused, its chat kept, and its task
   * routes again.
   */
  private async openBusy(item: QueueItemRecord, busy: NativeSessionBusyError): Promise<void> {
    const over = await this.busyPastLimit(item, busy, 'chat');
    await this.database.refuseSessionOpen(item.queueItemId, over, this.clock.now());
  }

  /** A worker's new chat for `assignment`, recorded and bound to it before its create or attach. */
  private async recordWorkerSession(
    item: QueueItemRecord,
    task: TaskRecord,
    assignment: AssignmentRecord,
    target: ResolvedTarget,
  ): Promise<NativeSessionRecord> {
    const at = this.clock.now();
    const location = await assignmentExecutionLocation(this.database, task.workspaceId, assignment);
    const session = newSession({
      sessionId: this.id('session'), workspaceId: task.workspaceId, target,
      controllerInstanceId: this.instanceId, createdAt: at,
      ...(location.worktree ? { worktree: {
        worktreeId: location.worktree.worktreeId,
        baselineCommit: location.worktree.baselineCommit,
      } } : {}),
    });
    await this.database.beginSessionOpen(item.queueItemId, task.workspaceId, session, {
      ...assignment, sessionId: session.sessionId, updatedAt: at,
    });
    return session;
  }

  private async workerTurn(item: QueueItemRecord, task: TaskRecord, payload: WorkerOpen): Promise<OpenedTurn | null> {
    const assignment = await this.database.readAssignment(payload.assignmentId);
    if (!assignment) return null;
    const reserve = (session: NativeSessionRecord, adapter: NativeAdapter) =>
      this.reserveAssignment(task, assignment, session, adapter, payload);
    const sessionId = payload.sessionId ?? assignment.sessionId;
    if (!sessionId) {
      const target = payload.target!;
      return {
        existing: null, target, reserve,
        record: () => this.recordWorkerSession(item, task, assignment, target),
      };
    }
    const existing = await this.requireSession(sessionId);
    if ((existing.worktreeId ?? null) !== (assignment.worktreeId ?? null)) {
      throw new Error('assignment worktree does not match the exact native session');
    }
    return { existing, reserve };
  }

  private async routerTurn(task: TaskRecord, payload: RouterOpen): Promise<OpenedTurn | null> {
    const run = await this.database.readRoutingRun(payload.routingRunId);
    if (run?.state !== 'running' || run.taskId !== task.taskId) return null;
    return {
      existing: await this.requireSession(payload.sessionId),
      reserve: (session, adapter) => this.reserveRouterTurn(task, session, adapter, payload),
    };
  }

  private async reserveAssignment(
    task: TaskRecord,
    assignment: AssignmentRecord,
    session: NativeSessionRecord,
    adapter: NativeAdapter,
    payload: WorkerOpen,
  ): Promise<void> {
    // The input files are pinned at the revisions routing authorized; the send reads them once more before it goes.
    // The turn is composed under its assignment's instruction and the policy the routing run that decided its step
    // read, including its constraints. The database reserves capacity under current policy; the send checks
    // current authorization, so a policy saved since the step was decided stops it before native submission.
    const { inputArtifactIds, inputArtifactRevisions } = payload;
    const decided = await this.database.readRoutingRun(assignment.planning.decisionId);
    const policy = decided && await this.database.readPolicy(decided.policyRevision);
    if (!policy) throw new Error('policy is unavailable');
    // The worker's reply is saved in the task's folder of the checkout it runs in, any file it makes goes there, and a
    // step that names task.md is handed the main checkout's, inline when the turn runs in another checkout. An
    // assignment's own working copy does not hold the main checkout's app folder, so the task's memory is written in the
    // checkout the turn runs in before the turn.
    await writeTaskMemoryFromRecords(this.database, task,
      (await assignmentExecutionLocation(this.database, task.workspaceId, assignment)).rootPath);
    const attemptId = this.id('attempt');
    const at = this.clock.now();
    const instructions = await this.instructionsUpTo(task.taskId, assignment.instructionRevision);
    // Only a session whose target reaches the workspace itself may call the workspace tools, by the rule the bridge is
    // offered by; a chat that takes its files inline is bound to none.
    const entry = await this.database.readTargetEntry(session.requested);
    const request: TurnRequest = createWorkerTurnRequest({
      attemptId,
      ...(entry && reachesWorkspace(entry) ? { workspaceToolSessionId: session.sessionId } : {}),
      taskId: task.taskId,
      assignmentId: assignment.assignmentId,
      agentFolder: task.agentFolder,
      instructionRevision: assignment.instructionRevision,
      objective: assignment.objective,
      instructions,
      taskFolder: taskFolder(task),
      inputArtifactRevisions: { ...inputArtifactRevisions },
      constraints: externalMutationConstraints(policy.policy.permissions),
      inputArtifactIds,
      ...payload.saveAs === undefined ? {} : { saveAs: payload.saveAs },
    });
    const attempt: AttemptRecord = {
      attemptId,
      request,
      taskId: task.taskId,
      sessionId: session.sessionId,
      transport: adapter.transportId,
      capacityPoolId: adapter.capacityPoolId,
      policyRevision: policy.revision,
      deliveryFingerprint: assignment.deliveryFingerprint,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' },
      preparedAt: at,
      updatedAt: at,
      resultArtifactIds: [],
    };
    await this.database.reserveDispatch({
      attempt,
      queueItem: this.queue('send', task.taskId, { attemptId }, at),
    });
  }

  /**
   * Reserves the routing run's router turn under current capacity. Its brief keeps the run's pinned revisions,
   * and send authority checks those revisions before native submission.
   */
  private async reserveRouterTurn(
    task: TaskRecord,
    session: NativeSessionRecord,
    adapter: NativeAdapter,
    payload: RouterOpen,
  ): Promise<void> {
    const attemptId = this.id('router-attempt');
    const at = this.clock.now();
    const turn: RouterTurnRecord = {
      routingRunId: payload.routingRunId,
      attemptId,
      taskId: task.taskId,
      sessionId: session.sessionId,
      request: routerTurnRequest(task, payload, attemptId),
      transport: adapter.transportId,
      capacityPoolId: adapter.capacityPoolId,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
      briefing: payload.briefing,
      preparedAt: at,
      updatedAt: at,
    };
    await this.database.reserveRouterTurn(
      turn, session, this.queue('send', task.taskId, { attemptId }, at, 60),
    );
  }

  /**
   * Every instruction of the task up to `revision`, oldest first. The request's schema refuses the turn unless the last
   * is the one at `revision`.
   */
  private async instructionsUpTo(taskId: string, revision: number): Promise<WorkerTurnRequest['instructions']> {
    return (await this.database.listInstructions(taskId))
      .filter((instruction) => instruction.revision <= revision)
      .map(({ instructionId, revision: number, text, createdAt }) =>
        ({ instructionId, revision: number, text, createdAt }));
  }
}
