import type { NativeTurnRecord } from '@native-ai/coordinator';
import type {
  ArtifactRef,
  CancellationEvidence,
  AssignmentRecord,
  AttemptRecord,
  NativeSessionRecord,
  NativeSessionStatus,
  TaskRecord,
} from '@native-ai/shared';
import {
  isAssignmentInFlight, isOutcomeUnknown, nativeSessionStatus,
} from '@native-ai/shared';

import type {
  ReadResults,
  TaskTeamProjection,
  TeamActivity,
  TeamEvent,
  TeamHandoff,
  TeamMember,
  TeamOutput,
  TeamRosterEntry,
} from '../../shared/contracts.ts';
import { setLatestAttempt } from './attempt-projection-index.ts';
import { sessionIdentity } from './seat-identity.ts';

export const TEAM_TIMELINE_LIMIT = 200;

const EVENT_ORDER: Record<TeamEvent['kind'], number> = {
  assigned: 0, handed_off: 1, produced: 2, finished: 3, failed: 3, cancelled: 3,
};

export interface TeamProjectionInput {
  /** The task the team works for: its own turns hold its seats, and only while it is active does a step wait. */
  task: Pick<TaskRecord, 'taskId' | 'state'>;
  sessions: readonly NativeSessionRecord[];
  /** The task's current planner, seated before its workers. */
  planner?: NativeSessionRecord;
  /** The task's latest router turn, the planner's: its cancellation is the planner's. */
  plannerTurn?: NativeTurnRecord;
  /** The turns holding the sessions now, of any task. */
  activeTurns: readonly NativeTurnRecord[];
  assignments: readonly AssignmentRecord[];
  attempts: readonly AttemptRecord[];
  artifacts: readonly ArtifactRef[];
  /** What the latest decision's router was shown, each target with its identity. */
  targets?: NonNullable<ReadResults['task']['planning']['latestDecision']>['targets'];
}

/**
 * Everything here is read from durable records; nothing is inferred from timing or screen content. Each member's
 * activity is the one reading of whether a seat works, waits or idles; the task's progress phase reads it from here.
 */
export function taskTeamProjection(input: TeamProjectionInput): TaskTeamProjection {
  const { task, sessions, planner, assignments, attempts, artifacts } = input;
  const attemptById = new Map(attempts.map((attempt) => [attempt.attemptId, attempt]));
  const assignmentById = new Map(assignments.map((assignment) => [assignment.assignmentId, assignment]));
  const artifactById = new Map(artifacts.map((artifact) => [artifact.artifactId, artifact]));
  const latestAttemptBySession = new Map<string, AttemptRecord>();
  const latestAttemptByAssignment = new Map<string, AttemptRecord>();
  for (const attempt of attempts) {
    setLatestAttempt(latestAttemptBySession, attempt.sessionId, attempt);
    setLatestAttempt(latestAttemptByAssignment, attempt.request.assignmentId, attempt);
  }

  const producerSession = (artifact: ArtifactRef): string | null => {
    const attempt = artifact.producerAttemptId ? attemptById.get(artifact.producerAttemptId) : undefined;
    if (attempt) return attempt.sessionId;
    const assignment = artifact.producerAssignmentId ? assignmentById.get(artifact.producerAssignmentId) : undefined;
    return assignment?.sessionId ?? null;
  };

  // The planner's turn, while it holds the planner's chat, began when it was prepared.
  const plannerTurn = input.plannerTurn;
  const plannerStart = plannerTurn && input.activeTurns.some(({ attemptId }) => attemptId === plannerTurn.attemptId)
    ? plannerTurn.preparedAt : undefined;
  const members = (planner ? [planner, ...sessions] : sessions).map((session) => teamMember(
    session,
    // A session continued by another task runs that task's turn; this task's seat shows its own work.
    input.activeTurns.find((turn) => turn.sessionId === session.sessionId && turn.taskId === task.taskId),
    assignments.filter(({ sessionId }) => sessionId === session.sessionId),
    attempts.filter(({ sessionId }) => sessionId === session.sessionId),
    latestAttemptByAssignment,
    latestAttemptBySession.get(session.sessionId),
    session === planner ? input.plannerTurn?.cancellation : latestAttemptBySession.get(session.sessionId)?.cancellation,
    task.state === 'active',
    session === planner ? plannerStart : undefined,
  ));

  // Each path shows its current revision; the store marks an earlier one superseded.
  const current = artifacts.filter(({ readiness }) => readiness !== 'superseded');
  const outputs: TeamOutput[] = current.map((artifact) => {
    const producer = artifact.producerAttemptId ? attemptById.get(artifact.producerAttemptId) : undefined;
    return {
      artifactId: artifact.artifactId,
      label: artifact.relativePath,
      revisionHash: artifact.revisionHash ?? null,
      readiness: artifact.readiness,
      producerSessionId: producerSession(artifact),
      producerAssignmentId: artifact.producerAssignmentId ?? producer?.request.assignmentId ?? null,
      userSupplied: artifact.provenance === 'user_supplied',
      at: artifact.sourceTimestamp ?? producer?.updatedAt ?? null,
    };
  });

  const handoffByEdge = new Map<string, TeamHandoff>();
  for (const attempt of attempts) {
    // Acknowledgment owns receipt, at the time the turn was first read acknowledged (acknowledgedAt, which the write
    // that first made its delivery so stamped); later turn/artifact failure cannot undo inputs already delivered.
    const at = attempt.state.delivery === 'acknowledged' ? attempt.acknowledgedAt : undefined;
    if (at === undefined) continue;
    for (const [artifactId, revisionHash] of Object.entries(attempt.request.inputArtifactRevisions)) {
      const key = `${attempt.request.assignmentId}\u0000${artifactId}`;
      const existing = handoffByEdge.get(key);
      if (existing && existing.at >= at) continue;
      const pinned = artifactById.get(artifactId);
      // A seat handed a superseded revision works from an older version of the file its path shows now.
      const stale = pinned?.readiness === 'superseded';
      const newer = stale ? current.find(({ workspaceId, relativePath }) =>
        workspaceId === pinned.workspaceId && relativePath === pinned.relativePath) : undefined;
      const newerRecordedAt = newer?.sourceTimestamp;
      handoffByEdge.set(key, {
        artifactId: newer?.artifactId ?? artifactId,
        label: pinned?.relativePath ?? artifactId,
        revisionHash,
        fromSessionId: pinned ? producerSession(pinned) : null,
        toSessionId: attempt.sessionId,
        toAssignmentId: attempt.request.assignmentId,
        purpose: attempt.request.objective,
        state: pinned?.revisionHash === undefined ? 'unknown' : stale ? 'stale' : 'current',
        at,
        ...(newerRecordedAt ? { newerRecordedAt } : {}),
      });
    }
  }
  const handoffs = [...handoffByEdge.values()].sort((left, right) => left.at.localeCompare(right.at) ||
    left.artifactId.localeCompare(right.artifactId));

  const waiting = assignments
    .filter((assignment) => assignment.sessionId === null && isAssignmentInFlight(assignment.state))
    .map(({ assignmentId, objective, createdAt }) => ({
      assignmentId, objective, since: createdAt,
    }));

  const allEvents = teamEvents(assignments, handoffs, outputs, latestAttemptByAssignment);
  return {
    members,
    waiting,
    outputs,
    handoffs,
    timeline: allEvents.slice(-TEAM_TIMELINE_LIMIT),
    timelineTruncated: allEvents.length > TEAM_TIMELINE_LIMIT,
    roster: teamRoster(input.targets, new Set(sessions
      .filter(({ state }) => state !== 'closed')
      .map(({ requested }) => requested.targetId))),
  };
}

function teamMember(
  session: NativeSessionRecord,
  ownTurn: NativeTurnRecord | undefined,
  assignments: readonly AssignmentRecord[],
  attempts: readonly AttemptRecord[],
  latestByAssignment: ReadonlyMap<string, AttemptRecord>,
  latest: AttemptRecord | undefined,
  cancellation: CancellationEvidence | undefined,
  taskActive: boolean,
  plannerStart: string | undefined,
): TeamMember {
  const status = nativeSessionStatus(session, ownTurn);
  // A worker's turn for this task runs from its send, as the longest-turn limit counts it.
  const turnStartedAt = session.purpose !== 'worker' ? plannerStart : ownTurn?.sendStartedAt;
  const ordered = [...assignments].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const active = ordered.filter(({ state }) => isAssignmentInFlight(state));
  const current = active.at(-1) ?? ordered.at(-1);
  const activity = memberActivity({ purpose: session.purpose, state: status, nativeLocator: session.nativeLocator },
    ownTurn, latest, cancellation, current?.state,
    current ? hasFinishedWork(current, latestByAssignment) : false, taskActive);
  const joinedAt = [
    ...ordered.map(({ createdAt }) => createdAt),
    ...attempts.map(({ preparedAt }) => preparedAt),
  ].sort()[0] ?? session.updatedAt;
  return {
    sessionId: session.sessionId,
    identity: sessionIdentity(session),
    role: session.purpose === 'router' ? 'planner' : 'worker',
    activity,
    ...(current ? { current: {
      assignmentId: current.assignmentId,
      objective: current.objective,
      state: current.state,
      since: current.createdAt,
    } } : {}),
    assignments: {
      total: ordered.length,
      active: active.length,
      completed: ordered.filter((assignment) => hasFinishedWork(assignment, latestByAssignment)).length,
    },
    joinedAt,
    ...turnStartedAt ? { turnStartedAt } : {},
  };
}

/**
 * What a seat is doing, from its session's status under the turn of this task holding its lease (`session.state`).
 * Precedence: a closed seat, then a queued opening without a native locator (waiting while its task is active), then a lost seat, then a stop asked of its latest turn, then a step queued in an active task while
 * no turn of the task holds the seat (it waits for a native turn: none is free, or another task's turn holds the chat),
 * then that stop acknowledged, then an unknown outcome, then a prepared unsent turn waiting, then the task's turn holding the seat through
 * its final state, then how its current assignment (its newest open one, else its newest) ended. A stop reads as
 * requested until the product acknowledges it or the turn had already ended; a stop the product refused or could not
 * relay is no stop.
 */
function memberActivity(
  session: Pick<NativeSessionRecord, 'purpose' | 'nativeLocator'> & { state: NativeSessionStatus },
  ownTurn: NativeTurnRecord | undefined,
  latest: AttemptRecord | undefined,
  cancellation: CancellationEvidence | undefined,
  current: AssignmentRecord['state'] | undefined,
  finished: boolean,
  taskActive: boolean,
): TeamActivity {
  if (session.state === 'closed') return 'closed';
  // Opening has not established a native session; this says nothing about its account's connection. A paused task's
  // step waits for the owner, not for a native turn: the pause released any turn it had prepared.
  if (current === 'queued' && session.nativeLocator === null) return taskActive ? 'waiting' : 'idle';
  if (session.state === 'disconnected') return 'disconnected';
  if (cancellation?.status === 'requested') return 'stopping';
  if (taskActive && current === 'queued' && session.state !== 'running') return 'waiting';
  if (cancellation?.status === 'acknowledged' || cancellation?.status === 'already_terminal') return 'stopped';
  if (latest && isOutcomeUnknown(latest.state)) return 'uncertain';
  // A prepared turn holds capacity before its queued send; a pause releases it (releaseUnsentTurnsSync).
  if (ownTurn?.state.delivery === 'prepared' && ownTurn.state.turn === 'not_started') return 'waiting';
  if (session.state === 'running') return session.purpose === 'router' ? 'planning' : 'working';
  return finished ? 'done' : current === 'failed' ? 'failed' : 'idle';
}

/**
 * A collected candidate, a reply the provider marked incomplete included, ends native work; its assignment remains a
 * candidate for the planner to judge. Its latest turn is the one `latestByAssignment` keeps for it (setLatestAttempt).
 */
function hasFinishedWork(
  assignment: AssignmentRecord, latestByAssignment: ReadonlyMap<string, AttemptRecord>,
): boolean {
  if (assignment.state === 'completed') return true;
  if (assignment.state !== 'candidate_ready' && assignment.state !== 'partial') return false;
  const latest = latestByAssignment.get(assignment.assignmentId);
  return latest?.state.turn === 'completed' && latest.state.artifact === 'ready';
}

function teamEvents(
  assignments: readonly AssignmentRecord[],
  handoffs: readonly TeamHandoff[],
  outputs: readonly TeamOutput[],
  latestByAssignment: ReadonlyMap<string, AttemptRecord>,
): TeamEvent[] {
  const events: TeamEvent[] = [];
  for (const assignment of assignments) {
    events.push({
      at: assignment.createdAt, kind: 'assigned', sessionId: assignment.sessionId,
      assignmentId: assignment.assignmentId, summary: assignment.objective,
    });
    const ended = hasFinishedWork(assignment, latestByAssignment) ? 'finished'
      : assignment.state === 'failed' || assignment.state === 'cancelled' ? assignment.state : undefined;
    if (ended) {
      events.push({
        at: assignment.updatedAt, kind: ended,
        sessionId: assignment.sessionId, assignmentId: assignment.assignmentId,
        summary: assignment.objective,
      });
    }
  }
  for (const handoff of handoffs) {
    events.push({
      at: handoff.at, kind: 'handed_off', sessionId: handoff.toSessionId, assignmentId: handoff.toAssignmentId,
      artifactId: handoff.artifactId, summary: handoff.label,
    });
  }
  for (const output of outputs) {
    if (!output.at || output.userSupplied || output.readiness !== 'ready') continue;
    events.push({
      at: output.at, kind: 'produced', sessionId: output.producerSessionId, artifactId: output.artifactId,
      ...(output.producerAssignmentId ? { assignmentId: output.producerAssignmentId } : {}),
      summary: output.label,
    });
  }
  return events.sort((left, right) => left.at.localeCompare(right.at) ||
    EVENT_ORDER[left.kind] - EVENT_ORDER[right.kind]);
}

function teamRoster(targets: TeamProjectionInput['targets'], seated: ReadonlySet<string>): TeamRosterEntry[] {
  if (!targets) return [];
  return [
    ...targets.offered.map(({ identity, surfaceId }) => ({
      identity, surfaceId, status: seated.has(identity.targetId) ? 'seated' as const : 'offered' as const,
    })),
    ...targets.unavailable.map(({ identity, reason, until }) => ({
      identity, status: 'unavailable' as const, reason, ...(until ? { until } : {}),
    })),
  ];
}
