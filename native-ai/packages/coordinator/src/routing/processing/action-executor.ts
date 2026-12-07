import { join, normalize, posix, sep } from 'node:path';

import {
  MAX_SENDS_WITHOUT_REPLY,
  offeredTarget,
  type ExecutableAction,
  type PlannerDecision,
  type RouterInput,
} from '@native-ai/routing';
import type { UserPolicy } from '@native-ai/policy';
import type {
  ArtifactRef,
  AssignmentRecord,
  AttemptRecord,
  EventRecord,
  OutcomeRecord,
  ReadyFileArtifactRef,
  ResolvedTarget,
  TaskRecord,
} from '@native-ai/shared';
import {
  atomicCreate, deliversReply, readRegularFile, recordWorkspaceFile, resolveContained, returnedAnswer, sha256,
} from '@native-ai/shared';
import { deliverableName, firstFreeName, inAppFolder } from '@native-ai/workspace';
import type { OpenSessionPayload, QueueItemRecord } from '../../database.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from '../../runtime/processor-base.ts';
import { sendsWithoutReply, sentSteps, stepDeliveryFingerprint } from '../action.ts';
import { notSentAfterPolicyChange, notSentAfterTaskChange, type Refusal } from '../refusal.ts';
import { changedArtifacts } from './evidence.ts';
import { routingEffectEventId } from '../routing-effect.ts';

export class RoutingActionExecutor extends CoordinatorProcessorBase {
  constructor(runtime: CoordinatorProcessorState) {
    super(runtime);
  }

  /**
   * Acts on a finish, or on one step planned or approved earlier, on the menu as it is now. The decision's checks ran
   * when it was made, and a turn's send start is the one later check, its pinned inputs' included, so a step is checked
   * here only for what acting needs: whether it may still be sent, where it goes, the retry bound, the owner's approval
   * and the assignment cap. A step's `policy` is the one it was decided under. A refusal is returned for the routing
   * processor, whose table decides what follows it. Only a finish came from this run's planner, so only a finish marks
   * the run's events handled; a step's run leaves them for the planner's next brief.
   */
  async execute(input: {
    item: QueueItemRecord;
    task: TaskRecord;
    plannerInput: RouterInput;
    proposal: ExecutableAction | Extract<PlannerDecision, { kind: 'finish' }>;
    routingRunId: string;
    routedEventIds: readonly string[];
    confirmedDispatchId: string | null;
    hasPlannedAction: boolean;
    frontierIndex: number;
    frontierCount: number;
    policy: UserPolicy;
    /** Whether `policy` is still the current one, so a step decided under it may still be sent. */
    decidedUnderCurrentPolicy: boolean;
    assignments: readonly AssignmentRecord[];
    attempts: readonly AttemptRecord[];
    currentOutcomes: readonly OutcomeRecord[];
    artifacts: readonly ArtifactRef[];
  }): Promise<Refusal | undefined> {
    const {
      item, task, plannerInput, proposal: action, routingRunId, routedEventIds, confirmedDispatchId,
      hasPlannedAction, frontierIndex, frontierCount,
      policy, decidedUnderCurrentPolicy, assignments, attempts,
      currentOutcomes, artifacts,
    } = input;
    const taskId = task.taskId;
    const parentDecisionId = typeof item.payload.parentDecisionId === 'string'
      ? item.payload.parentDecisionId
      : routingRunId;
    const finish = action.kind === 'finish';
    const decisionPayload = finish ? { decision: action } : { parentDecisionId, action };
    // A replay of a step that already made its assignment, found by the step's identity (never by its words): the run
    // records that assignment and sends nothing again.
    const sent = finish ? undefined : assignments.find(({ planning }) =>
      planning.decisionId === parentDecisionId && planning.actionId === action.actionId);
    if (sent) {
      await this.database.finishRouting(
        routingRunId, 'completed', { ...decisionPayload, alreadySent: sent.assignmentId }, this.clock.now(),
      );
      if (!hasPlannedAction || frontierIndex + 1 >= frontierCount) await this.enqueuePendingRoute(taskId);
      return;
    }
    if (finish) {
      return this.completeTerminalAction({
        task,
        action,
        routingRunId,
        routedEventIds,
        decisionPayload,
        currentOutcomes,
        attempts,
        artifacts,
      });
    }
    const refused = (kind: Refusal['kind'], reason: string, rejected = reason): Refusal =>
      ({ kind, reason, record: { ...decisionPayload, rejected } });
    // A step decided under a policy the owner has since replaced is not sent, where it is first acted on once a replay
    // of one already sent is set aside: no chat opens for it, and no confirmation, retry bound or cap applies to it.
    if (!decidedUnderCurrentPolicy) return refused('not_sent', notSentAfterPolicyChange(action.actionId));
    // A step goes where the menu offers it now. One it no longer offers goes back to the planner, as the same choice
    // would when it decides.
    const offered = offeredTarget(action, plannerInput);
    if (!offered.ok) return refused('menu', `${action.actionId}: ${offered.reason}`);
    const sends = sendsWithoutReply(
      task.instructionRevision, JSON.stringify(offered.target.key), assignments, sentSteps(attempts), currentOutcomes,
    );
    if (sends >= MAX_SENDS_WITHOUT_REPLY) {
      return refused('retry_bound', `This step's option was sent ${sends} times on this instruction without a ` +
        'successful reply; what each send returned is in the task. Say how to go on: another option, a changed ' +
        'instruction, or finish.', 'retry bound reached');
    }
    if (!confirmedDispatchId && !policy.autonomy.dispatch_without_per_step_confirmation) {
      await this.database.requireDispatchConfirmation(
        routingRunId,
        task,
        action,
        this.clock.now(),
        parentDecisionId,
      );
      this.emit({ type: 'dispatch_confirmation_required', taskId });
      return;
    }
    const planning = { decisionId: parentDecisionId, actionId: action.actionId };
    const spent = await this.applyAuthorized(
      task,
      action,
      offered.target,
      stepDeliveryFingerprint(planning, offered.target),
      planning,
      policy.autonomy.max_new_assignments_per_task - assignments.length,
    );
    if (spent) return { ...spent, record: { ...decisionPayload, ...spent.record } };
    await this.database.finishRouting(routingRunId, 'completed', decisionPayload, this.clock.now());
    if (!hasPlannedAction || frontierIndex + 1 >= frontierCount) await this.enqueuePendingRoute(taskId);
  }

  private async completeTerminalAction(input: {
    task: TaskRecord;
    action: Extract<PlannerDecision, { kind: 'finish' }>;
    routingRunId: string;
    routedEventIds: readonly string[];
    decisionPayload: Record<string, unknown>;
    currentOutcomes: readonly OutcomeRecord[];
    attempts: readonly AttemptRecord[];
    artifacts: readonly ArtifactRef[];
  }): Promise<Refusal | undefined> {
    const {
      task, action, routingRunId, routedEventIds, decisionPayload, currentOutcomes,
      attempts, artifacts,
    } = input;
    const at = this.clock.now();
    // Each session delivers its latest successful reply and any limitation from its latest outcome. A reply the
    // provider marked incomplete is delivered with its limitation, beside any later reply of its session.
    const sessionOfAttempt = new Map(attempts.map(({ attemptId, sessionId }) => [attemptId, sessionId]));
    const latestBySession = new Map<string, { reply?: OutcomeRecord; limitation?: string }>();
    const partialReplies: OutcomeRecord[] = [];
    for (const outcome of [...currentOutcomes].sort((left, right) => left.observedAt.localeCompare(right.observedAt))) {
      const sessionId = sessionOfAttempt.get(outcome.attemptId) ?? outcome.attemptId;
      if (!deliversReply(outcome.reportedStatus)) {
        latestBySession.set(sessionId, { ...latestBySession.get(sessionId), limitation: outcome.conciseFinding });
        continue;
      }
      if (!returnedAnswer(outcome.reportedStatus)) {
        partialReplies.push(outcome);
        continue;
      }
      latestBySession.set(sessionId, { reply: outcome });
    }
    const replies = [...partialReplies, ...[...latestBySession.values()].flatMap(({ reply }) => reply ? [reply] : [])];
    const limitations = [...partialReplies.map(({ conciseFinding }) => conciseFinding),
      ...[...latestBySession.values()].flatMap(({ limitation }) => limitation === undefined ? [] : [limitation])];
    // Delivered files are the bytes their producer left; a file changed since then is named, never delivered.
    // A later reply replaces an earlier reply, not the files it produced. Without a recorded reply identifier,
    // an earlier outcome cannot distinguish reply artifacts from produced files; retain its prior delivery behavior.
    const producedIds = currentOutcomes.filter(o => deliversReply(o.reportedStatus) && o.replyArtifactId !== undefined)
      .flatMap(o => o.artifactIds.filter(id => id !== o.replyArtifactId));
    const deliveredIds = [...new Set([...replies.flatMap(({ artifactIds }) => artifactIds), ...producedIds])];
    const final = await this.finalFiles(task, action.files ?? [], at);
    const finalPaths = new Set(final.files.map(({ relativePath }) => relativePath));
    const changed = await changedArtifacts(this.database, task, artifacts, deliveredIds);
    // A final file is delivered at the bytes it holds now, so an earlier revision at its path changing is no limitation;
    // a step result a final file was saved from, or failed to be, is said by finalFiles.
    limitations.push(...changed.filter(({ artifactId, relativePath }) => !finalPaths.has(relativePath) &&
      !final.fromSteps.has(artifactId)).map((artifact) =>
      `${artifact.relativePath} changed after it was collected, so it is not delivered.`), ...final.limitations);
    // With no reply, file or limitation beside it, the planner's answer is its own; otherwise it is labeled a summary.
    const ownAnswer = replies.length === 0 && final.files.length === 0 && limitations.length === 0
      ? action.answer : undefined;
    const effectEvent: EventRecord = {
      eventId: routingEffectEventId(routingRunId),
      taskId: task.taskId,
      source: 'router',
      correlationId: routingEffectEventId(routingRunId),
      type: ownAnswer ? 'direct_answer' : 'goal_finished',
      payload: ownAnswer
        ? { answer: ownAnswer, attribution: 'native_answer' }
        : {
            ...(action.answer ? { answer: action.answer } : {}),
            outcomeIds: replies.map(({ outcomeId }) => outcomeId),
            ...final.files.length > 0 ? { files: final.files.map(({ artifactId }) => artifactId) } : {},
            // The working files: every delivered file but a changed one, a step result a final file was saved from,
            // and one at a final file's path.
            artifactIds: deliveredIds.filter((artifactId) => !final.fromSteps.has(artifactId) && !changed.some(
              (artifact) => artifact.artifactId === artifactId) && !artifacts.some((artifact) =>
              artifact.artifactId === artifactId && finalPaths.has(artifact.relativePath))),
            limitations,
          },
      receivedAt: at,
    };
    const committed = await this.database.completeRoutingTask(
      routingRunId, task, effectEvent, decisionPayload, at, routedEventIds,
    );
    if (!committed) {
      return { kind: 'stale', reason: notSentAfterTaskChange(),
        record: { ...decisionPayload, reason: 'pending events changed before terminal routing effect' } };
    }
    this.emit({ type: 'task_completed', taskId: task.taskId });
  }

  /**
   * The final files a finish names (owner, 2026-12-02), each at the bytes it holds now: the task's own record of those
   * bytes at that path, as the store holds it at the finish, such as the reply a step saved there, or else a new record
   * of the folder file. A record another task made, given as a required input, stays that task's. A path that holds no
   * readable file in the folder is said as a limitation, and the finish stands.
   *
   * A name that is one of the task's own step results in its app folder, by its path or the name it was attached under,
   * is that result saved in the working folder (owner, 2026-12-05): the bytes its
   * step returned, under its own file name or the first free name beside it. The step file stays. A step file changed
   * since its step returned it is not delivered, and is said as a limitation.
   */
  private async finalFiles(task: TaskRecord, paths: readonly string[], at: string): Promise<{
    files: ReadyFileArtifactRef[]; limitations: string[]; fromSteps: Set<string>;
  }> {
    const files: ReadyFileArtifactRef[] = [];
    const limitations: string[] = [];
    const fromSteps = new Set<string>();
    if (paths.length === 0) return { files, limitations, fromSteps };
    const workspace = await this.database.readWorkspace(task.workspaceId);
    const own = await this.database.listArtifacts(task.taskId, true);
    const deliver = (file: ReadyFileArtifactRef) => {
      if (!files.some(({ artifactId }) => artifactId === file.artifactId)) files.push(file);
    };
    for (const path of new Set(paths)) {
      if (!workspace) {
        limitations.push(`${path}, named as a final file, could not be read: the folder is unavailable`);
        continue;
      }
      const step = stepResultNamed(own, path);
      if (step) {
        // A step result named twice, under two spellings, is saved once.
        if (fromSteps.has(step.artifactId)) continue;
        // Its earlier revisions at its path (a session's output folder is reused) are no working files either.
        for (const { artifactId, relativePath } of own) if (relativePath === step.relativePath) fromSteps.add(artifactId);
        const saved = await this.saveStepResult(task, workspace.rootPath, step, at)
          .catch((error: unknown) => error instanceof Error ? error.message : String(error));
        if (typeof saved === 'string') limitations.push(`${step.relativePath}, named as a final file, ${saved}`);
        else deliver(saved);
        continue;
      }
      const file = await recordWorkspaceFile(workspace.rootPath, workspace.workspaceId, task.taskId, path)
        .catch((error: unknown) => {
          limitations.push(`${path}, named as a final file, could not be read: ${error instanceof Error
            ? error.message : String(error)}`);
          return undefined;
        });
      if (!file) continue;
      const recorded = own.find((artifact): artifact is ReadyFileArtifactRef => artifact.readiness === 'ready' &&
        artifact.relativePath === file.relativePath && artifact.revisionHash === file.revisionHash);
      if (!recorded) await this.database.putArtifact(task.taskId, file, at);
      deliver(recorded ?? file);
    }
    return { files, limitations, fromSteps };
  }

  /** Saves `step`'s result, at the bytes its step returned, in `task`'s working folder; a string says why it was not. */
  private async saveStepResult(task: TaskRecord, root: string, { relativePath, revisionHash }: ReadyFileArtifactRef,
    at: string): Promise<ReadyFileArtifactRef | string> {
    const source = await resolveContained(root, relativePath);
    if (source === undefined) return 'could not be read: it is outside the folder';
    const bytes = await readRegularFile(source, { label: 'step result' });
    if (sha256(bytes) !== revisionHash) return 'changed after its step returned it, so it is not delivered.';
    const name = deliverableName(task.agentFolder, posix.basename(relativePath));
    const target = name === undefined ? undefined : await firstFreeName(root, name);
    if (target === undefined) return 'could not be saved in the working folder: no free name was left';
    await atomicCreate(join(root, target), bytes);
    const file = await recordWorkspaceFile(root, task.workspaceId, task.taskId, target);
    await this.database.putArtifact(task.taskId, file, at);
    return file;
  }

  /**
   * Records `action`'s assignment and queues its session's open, or refuses a new chat when its task may make no more
   * assignments, the one place that is decided: `assignmentsLeft` is the policy's cap less every assignment the task
   * has made, a deferred or earlier queued step's included. Whether its task has a turn left is its turn's lease's.
   */
  private async applyAuthorized(
    task: TaskRecord,
    action: ExecutableAction,
    target: ResolvedTarget,
    deliveryFingerprint: string,
    planning: AssignmentRecord['planning'],
    assignmentsLeft: number,
  ): Promise<Refusal | undefined> {
    const at = this.clock.now();
    const enqueueOpenSession = (
      assignment: AssignmentRecord,
      destination: { target: ResolvedTarget } | { sessionId: string },
    ) => {
      const payload: OpenSessionPayload = {
        purpose: 'worker',
        assignmentId: assignment.assignmentId,
        ...destination,
        inputArtifactIds: action.artifactIds,
        inputArtifactRevisions: action.artifactRevisions,
        ...action.saveAs === undefined ? {} : { saveAs: action.saveAs },
      };
      const item = this.queue('open_session', task.taskId, payload, at);
      return this.database.putPlannedAssignmentAndEnqueue(assignment, item);
    };
    if (action.kind === 'create_assignment') {
      if (assignmentsLeft <= 0) {
        const reason = 'the task has made as many assignments as the policy allows';
        return { kind: 'assignments', reason, record: {} };
      }
      const assignment = this.assignment(
        task, action.objective, null, deliveryFingerprint, at, undefined, planning,
      );
      await enqueueOpenSession(assignment, { target });
      return;
    }
    const session = await this.database.readSession(action.sessionId);
    if (!session) throw new Error(`router selected unknown session: ${action.sessionId}`);
    const assignment = this.assignment(
      task, action.instruction, session.sessionId, deliveryFingerprint, at, session.worktreeId, planning,
    );
    await enqueueOpenSession(assignment, { sessionId: session.sessionId });
  }
}

/**
 * The task's own step result `path` names, by its path, its file name or its path as one name ('/' as '__'), the
 * names it is attached under: the one ready record of a file a worker turn left in the app folder (a later revision
 * at its path supersedes an earlier), or none where the name fits no such file or more than one.
 */
function stepResultNamed(own: readonly ArtifactRef[], path: string): ReadyFileArtifactRef | undefined {
  const named = normalize(path).split(sep).join('/');
  const matches = own.filter((artifact): artifact is ReadyFileArtifactRef => artifact.readiness === 'ready' &&
    artifact.producerAttemptId !== undefined && inAppFolder(artifact.relativePath) && [
    artifact.relativePath, posix.basename(artifact.relativePath), artifact.relativePath.replaceAll('/', '__'),
  ].includes(named));
  return matches.length === 1 ? matches[0] : undefined;
}

