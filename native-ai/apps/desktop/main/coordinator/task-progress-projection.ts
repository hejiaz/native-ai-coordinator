import { ROUTERS_OUT_OF_USAGE, type RoutingRunRecord, type SessionInputRecord } from '@native-ai/coordinator';
import {
  isAssignmentFinished,
  isAssignmentInFlight,
  isRecord,
  type ArtifactRef,
  type AssignmentRecord,
  type AttemptRecord,
  type EventRecord,
  type NativeSessionRecord,
  type OutcomeRecord,
  type TaskRecord,
} from '@native-ai/shared';

import type { ReadResults, TaskSummary, TeamMember } from '../../shared/contracts.ts';
import { TURN_UNDER_WAY } from '../../shared/contracts/team.ts';
import { assignmentLifecycle, setLatestAttempt } from './attempt-projection-index.ts';

/**
 * The task's progress in one read. Whether it works, plans or waits for a native turn is read from its team's seat
 * activities, and what it waits on its owner for from its attention (taskAttention), so the phase says what the team
 * row and the state line's clauses say.
 */
export function taskProgressProjection(input: {
  task: TaskRecord;
  sessions: readonly NativeSessionRecord[];
  /** The task's seats, the planner's among them, as its team projection reads them. */
  members: readonly Pick<TeamMember, 'role' | 'activity'>[];
  /** What the task waits on its owner for, as taskAttention reads it. */
  attention: TaskSummary['attention'];
  assignments: readonly AssignmentRecord[];
  attempts: readonly AttemptRecord[];
  outcomes: readonly OutcomeRecord[];
  artifacts: readonly ArtifactRef[];
  sessionInputs?: readonly SessionInputRecord[];
  /** Events retain the typed context and technical detail of the task's current pause. */
  events?: readonly EventRecord[];
  /** The task's routing runs: the latest says whether the planner waits for usage. */
  runs?: readonly RoutingRunRecord[];
  frontierDecisionId?: string;
}): ReadResults['task']['progress'] {
  const {
    task, sessions, assignments, attempts, outcomes, artifacts, frontierDecisionId,
  } = input;
  const sessionInputs = input.sessionInputs ?? [];
  const latestAttempt = new Map<string, AttemptRecord>();
  for (const attempt of attempts) setLatestAttempt(latestAttempt, attempt.request.assignmentId, attempt);
  const workItems = assignments
    .filter((assignment) => assignment.instructionRevision === task.instructionRevision ||
      !isAssignmentFinished(assignment.state))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.assignmentId.localeCompare(right.assignmentId))
    .slice(0, 12)
    .map((assignment) => {
      const attempt = latestAttempt.get(assignment.assignmentId);
      return {
        assignmentId: assignment.assignmentId,
        ...(assignment.sessionId ? { sessionId: assignment.sessionId } : {}),
        objective: assignment.objective,
        lifecycle: assignmentLifecycle(assignment, attempt),
        updatedAt: attempt?.updatedAt ?? assignment.updatedAt,
      };
    });
  const activeAssignments = assignments.filter(({ state }) => isAssignmentInFlight(state)).length;
  const queuedAssignments = assignments.filter(({ state }) => state === 'queued').length;
  const { attention, members } = input;
  const count = (kind: TaskSummary['attention'][number]['kind']) =>
    attention.find((need) => need.kind === kind)?.count ?? 0;
  const pendingApprovals = count('approval');
  const uncertain = count('outcome_unknown');
  const queuedSessionInputs = sessionInputs.some(({ state }) => state === 'queued');
  const disconnected = sessions.some(({ state }) => state === 'disconnected');
  const stopping = cancellationPending(attempts);
  const collecting = attempts.some(({ state }) => state.turn === 'completed' && state.artifact === 'pending');
  const waitingForTurn = members.filter(({ activity }) => activity === 'waiting').length;
  const waitingForOwner = attention.some(({ kind }) => kind !== 'outcome_unknown');
  // Only when nothing else makes the task wait does the planner's usage say why.
  const outOfUsageUntil = waitingForOwner || waitingForTurn > 0 ? undefined : plannerOutOfUsageUntil(input.runs ?? []);
  const phase = progressPhase({
    task, cancellationPending: stopping, uncertain,
    waitingForOwner,
    collecting,
    working: members.some(({ role, activity }) => role === 'worker' && TURN_UNDER_WAY.has(activity)),
    planning: members.some(({ role, activity }) => role === 'planner' && activity === 'planning'),
    waitingForTurn: waitingForTurn > 0,
    outOfUsage: outOfUsageUntil !== undefined,
    queued: queuedAssignments > 0 || queuedSessionInputs,
    replyReady: outcomes.some(({ instructionRevision }) => instructionRevision === task.instructionRevision),
  });
  const headline = progressHeadline(phase, pendingApprovals, uncertain, activeAssignments, waitingForTurn,
    outOfUsageUntil, task, input.events ?? []);
  const milestones = progressMilestones({ task, sessions, assignments, attempts, artifacts });
  const updatedAt = newestTimestamp([
    task.updatedAt,
    ...sessions.map(({ updatedAt }) => updatedAt),
    ...assignments.map(({ updatedAt }) => updatedAt),
    ...attempts.map(({ updatedAt }) => updatedAt),
    ...outcomes.map(({ observedAt }) => observedAt),
    ...sessionInputs.map(({ updatedAt }) => updatedAt),
  ]);
  return {
    taskId: task.taskId,
    nativeTurnBudget: {
      remaining: task.remainingTurnBudget,
      limit: task.planningPreferences.maxNativeTurns,
    },
    summary: {
      phase,
      headline,
      ...(phase === 'waiting' && outOfUsageUntil ? { outOfUsageUntil } : {}),
      activeAssignments,
      queuedAssignments,
      connectivity: sessions.length === 0 ? 'unknown' : disconnected ? 'disconnected' : 'current',
      updatedAt,
    },
    ...(frontierDecisionId ? { frontierDecisionId } : {}),
    milestones,
    attention,
    workItems,
    // Each outcome's disposition, set by the task's state in the commit that recorded it, says whether it is late.
    lateOutcomes: outcomes.flatMap(({ outcomeId, disposition }) =>
      disposition === 'incorporated' ? [] : [{ outcomeId, relevance: disposition }]),
  };
}

/**
 * When the planner has usage again, while the task's latest routing run waits for every router target's reset: the
 * earliest reset, at which the processor queued the next route. A later run ends the wait; the runs come in the
 * store's order, latest last.
 */
function plannerOutOfUsageUntil(runs: readonly RoutingRunRecord[]): string | undefined {
  const latest = runs.at(-1);
  if (latest?.payload.wait !== ROUTERS_OUT_OF_USAGE || !Array.isArray(latest.payload.unavailable)) return undefined;
  const resets = latest.payload.unavailable.flatMap((option) =>
    isRecord(option) && typeof option.until === 'string' ? [option.until] : []);
  return resets.sort((left, right) => Date.parse(left) - Date.parse(right))[0];
}

/** A stop or cancel asked of a turn that its product has not acknowledged yet: the task reads Stopping…. */
export function cancellationPending(attempts: readonly Pick<AttemptRecord, 'cancellation'>[]): boolean {
  return attempts.some(({ cancellation }) => cancellation?.status === 'requested');
}

type ProgressMilestone = ReadResults['task']['progress']['milestones'][number];
type ProgressPhase = ReadResults['task']['progress']['summary']['phase'];

/**
 * Waiting is either the owner's (attention) or a native turn's: a seat whose queued step no turn of the task holds yet.
 * A seat at work comes first, then the planner's turn, then a step waiting for its turn.
 */
function progressPhase(input: {
  task: TaskRecord;
  cancellationPending: boolean;
  uncertain: number;
  waitingForOwner: boolean;
  collecting: boolean;
  working: boolean;
  planning: boolean;
  waitingForTurn: boolean;
  outOfUsage: boolean;
  queued: boolean;
  replyReady: boolean;
}): ProgressPhase {
  if (input.cancellationPending) return 'stopping';
  if (input.task.state === 'stopped') return 'stopped';
  if (input.task.state === 'completed') return 'completed';
  if (input.task.state === 'paused') return 'paused';
  if (input.uncertain > 0) return 'recovering';
  if (input.waitingForOwner) return 'waiting';
  if (input.collecting) return 'collecting';
  if (input.working) return 'working';
  if (input.planning) return 'planning';
  if (input.waitingForTurn || input.outOfUsage) return 'waiting';
  if (input.queued) return 'queued';
  return input.replyReady ? 'reply_ready' : 'queued';
}

function progressHeadline(
  phase: ProgressPhase,
  pendingApprovals: number,
  uncertain: number,
  activeAssignments: number,
  waitingForTurn: number,
  outOfUsageUntil: string | undefined,
  { remainingTurnBudget, pauseReason }: TaskRecord,
  events: readonly EventRecord[],
): string {
  if (pendingApprovals > 0) {
    return `${pendingApprovals} assignment${pendingApprovals === 1 ? '' : 's'} ` +
      `${pendingApprovals === 1 ? 'is' : 'are'} waiting for approval.`;
  }
  if (uncertain > 0) {
    return `${uncertain} delivery ${uncertain === 1 ? 'is' : 'are'} uncertain and will not be retried automatically.`;
  }
  if (phase === 'stopping') return 'Native cancellation is still pending.';
  // A pause keeps the turn counters, so Resume alone would pause again at once.
  if (phase === 'paused' && remainingTurnBudget <= 0) {
    return 'Task is paused: its native turn budget is spent. Raise Native turn budget in Task planning to continue.';
  }
  if (phase === 'paused') {
    // A later event must not replace the reason this pause retained on the task.
    const event = events.findLast(({ payload }) => isRecord(payload) && payload.detail === pauseReason);
    if (event?.type === 'operation_failed' && isRecord(event.payload)) {
      return event.payload.operation === 'open_session'
        ? 'Task is paused: the selected product could not open a chat.'
        : 'Task is paused: the requested action could not finish.';
    }
    return `Task is paused: ${pauseReason}`;
  }
  if (phase === 'waiting' && waitingForTurn > 0) {
    return `${waitingForTurn} step${waitingForTurn === 1 ? ' is' : 's are'} waiting for a free native turn.`;
  }
  if (phase === 'waiting' && outOfUsageUntil) return `The planner is out of usage until ${outOfUsageUntil}.`;
  if (activeAssignments > 0) {
    return `${activeAssignments} active assignment${activeAssignments === 1 ? '' : 's'}.`;
  }
  if (phase === 'completed') return 'Task completion is recorded.';
  return 'Waiting for the next durable change.';
}

function progressMilestones(input: {
  task: TaskRecord;
  sessions: readonly NativeSessionRecord[];
  assignments: readonly AssignmentRecord[];
  attempts: readonly AttemptRecord[];
  artifacts: readonly ArtifactRef[];
}): ProgressMilestone[] {
  const attemptByAssignment = new Map<string, AttemptRecord>();
  const attemptById = new Map(input.attempts.map((attempt) => [attempt.attemptId, attempt]));
  for (const attempt of input.attempts) setLatestAttempt(attemptByAssignment, attempt.request.assignmentId, attempt);
  const assignmentById = new Map(input.assignments.map((assignment) => [assignment.assignmentId, assignment]));
  const milestones: ProgressMilestone[] = input.assignments.map((assignment) => {
    const attempt = attemptByAssignment.get(assignment.assignmentId);
    return {
      id: `assignment:${assignment.assignmentId}`,
      kind: 'assignment',
      status: assignment.state,
      summary: assignment.objective,
      occurredAt: attempt?.updatedAt ?? assignment.updatedAt,
      evidenceIds: attempt ? [attempt.attemptId, ...attempt.resultArtifactIds] : [],
    };
  });
  milestones.push(...input.artifacts.map((artifact) => {
    const attempt = artifact.producerAttemptId ? attemptById.get(artifact.producerAttemptId) : undefined;
    const assignment = artifact.producerAssignmentId ? assignmentById.get(artifact.producerAssignmentId) : undefined;
    return {
      id: `artifact:${artifact.artifactId}`,
      kind: 'artifact' as const,
      status: artifact.readiness,
      summary: artifact.relativePath,
      occurredAt: attempt?.updatedAt ?? assignment?.updatedAt ?? input.task.updatedAt,
      evidenceIds: [artifact.artifactId, ...(artifact.producerAttemptId ? [artifact.producerAttemptId] : [])],
    };
  }));
  milestones.push(...input.sessions.filter(({ state }) => state === 'disconnected').map((session) => ({
    id: `connection:${session.sessionId}`,
    kind: 'connection' as const,
    status: session.state,
    summary: `Connection unavailable for session ${session.sessionId}.`,
    occurredAt: session.updatedAt,
    evidenceIds: [session.sessionId],
  })));
  return milestones.sort((left, right) =>
    right.occurredAt.localeCompare(left.occurredAt) || left.id.localeCompare(right.id))
    .slice(0, 20);
}

function newestTimestamp(values: Array<string | undefined>): string {
  return values.reduce<string | undefined>((latest, value) =>
    value !== undefined && (latest === undefined || value > latest) ? value : latest, undefined) ?? '';
}
