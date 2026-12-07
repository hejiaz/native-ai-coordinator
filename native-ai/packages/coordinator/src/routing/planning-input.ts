import { manifestModeKind } from '@native-ai/endpoint';
import { catalogEntryForTarget, operationsBySupport, reachesWorkspace, type DerivedTarget } from '@native-ai/policy';
import type { ExecutableAction, RouterInput, UnavailableOption } from '@native-ai/routing';
import type {
  ArtifactRef,
  AssignmentRecord,
  AttemptRecord,
  EventRecord,
  InstructionRecord,
  JobRecord,
  ModeKind,
  NativeSessionRecord,
  OutcomeRecord,
  ResolvedTarget,
  SubscriptionResourceRecord,
  TaskPlanningPreferences,
  TaskRecord,
} from '@native-ai/shared';
import { deliversReply, isAssignmentInFlight, isTurnTerminal, nativeSessionStatus, TASK_MEMORY_FILES } from '@native-ai/shared';
import { taskFolder } from '@native-ai/workspace';

import { allowanceForTarget } from './resource-context.ts';
import { waitableTaskJobs } from './job-dependencies.ts';
import { routingConstraintSummaries } from './input-constraints.ts';
import type { NativeTurnRecord, RoutingRunRecord } from '../storage/contracts.ts';
import { availableOptions } from './availability.ts';
import { currentTaskEvidenceSnapshot } from './current-evidence.ts';
import { notSentAfterPolicyChange } from './refusal.ts';
import { latestPlan } from './task-memory.ts';

export interface PlanningInputOptions {
  task: TaskRecord;
  routedEventIds: readonly string[];
  instructions: readonly InstructionRecord[];
  assignments: readonly AssignmentRecord[];
  attempts: readonly AttemptRecord[];
  sessions: readonly NativeSessionRecord[];
  /** The turns holding sessions now, of every kind and task. */
  activeTurns: readonly NativeTurnRecord[];
  outcomes: readonly OutcomeRecord[];
  artifacts: readonly ArtifactRef[];
  /** The user's own files in the task's folder, by relative path. */
  workspaceFiles: readonly string[];
  events: readonly EventRecord[];
  jobs: readonly JobRecord[];
  routingRuns: readonly RoutingRunRecord[];
  targets: readonly DerivedTarget[];
  eligibleWorkerTargets: readonly ResolvedTarget[];
  contextTargets?: readonly ResolvedTarget[];
  /** Options whose one native conversation another session holds. */
  occupied?: readonly UnavailableOption[];
  activeWorkerSessions: readonly NativeSessionRecord[];
  planningPreferences: TaskPlanningPreferences;
  /** The policy's preference for continuing a session that already holds the task's context. */
  preferExistingSession: boolean;
  resourceRecords: readonly SubscriptionResourceRecord[];
  now: string;
}

export interface PlanningInputResult {
  input: RouterInput;
  currentOutcomes: OutcomeRecord[];
}

export function buildPlanningInput(options: PlanningInputOptions): PlanningInputResult {
  const activeTurnBySession = new Map(options.activeTurns.map((turn) => [turn.sessionId, turn]));
  const requestedTargetBySession = new Map(options.sessions.map(({ sessionId, requested }) => [sessionId, requested]));
  const eventsById = new Map(options.events.map((event) => [event.eventId, event]));
  const pendingEvents = options.routedEventIds.map((eventId) => {
    const event = eventsById.get(eventId);
    if (!event) throw new Error(`routing event snapshot is missing: ${eventId}`);
    return event;
  });
  const { currentOutcomes, currentAssignments, currentAttempts } =
    currentTaskEvidenceSnapshot(
      options.task, options.assignments, options.attempts, options.outcomes, options.events,
    );
  const readyArtifactIds = new Set(options.artifacts.filter(({ readiness }) => readiness === 'ready')
    .map(({ artifactId }) => artifactId));
  const contextTargets = options.contextTargets ?? options.eligibleWorkerTargets;
  const entries = options.targets.map(({ entry }) => entry);
  const assignmentById = new Map(options.assignments.map((assignment) => [assignment.assignmentId, assignment]));
  const attemptById = new Map(options.attempts.map((attempt) => [attempt.attemptId, attempt]));
  const currentOutcomeByAssignmentId = firstBy(currentOutcomes, ({ assignmentId }) => assignmentId);
  // A step's turn is its newest: one that made nothing passed its request to a successor (passUnsentTurn).
  const currentAttemptByAssignmentId = new Map(
    currentAttempts.map((attempt) => [attempt.request.assignmentId, attempt]),
  );
  const resourcesByDestination = resourcesByTargetDestination(options.resourceRecords);
  const operationsByTargetId = new Map([...options.eligibleWorkerTargets, ...contextTargets].map((target) => {
    const entry = catalogEntryForTarget(entries, target);
    return [target.targetId, entry ? operationsBySupport(entry).supported : []];
  }));
  const plan = latestPlan(options.routingRuns);
  const { available, unavailable } = availableOptions(
    uniqueTargets([...contextTargets, ...options.activeWorkerSessions.map(({ requested }) => requested)]),
    options.resourceRecords, options.planningPreferences.allowance, options.now,
  );
  const availableIds = new Set(available.map(({ targetId }) => targetId));
  const eligible = options.eligibleWorkerTargets.filter(({ targetId }) => availableIds.has(targetId));
  // Each step by its action id, which a later step names to take its files: its saved reply and the files it changed,
  // once collection supplies candidate evidence; a step without ready output is not sent. A step names the session its
  // assignment is bound to once its turn ran there: a step whose open was refused never reached it.
  const turnTaken = new Set(options.attempts.map(({ request }) => request.assignmentId));
  const steps: RouterInput['steps'] = options.assignments.map(({ assignmentId, sessionId, planning }) => {
    const outcome = currentOutcomeByAssignmentId.get(assignmentId);
    return {
      label: planning.actionId, assignmentId,
      ...sessionId !== null && turnTaken.has(assignmentId) ? { sessionId } : {},
      artifactIds: outcome && deliversReply(outcome.reportedStatus)
        ? outcome.artifactIds.filter((artifactId) => readyArtifactIds.has(artifactId))
        : [],
    };
  });
  const input: RouterInput = {
    workspaceId: options.task.workspaceId,
    agentFolder: options.task.agentFolder,
    instructions: options.instructions.map(({ revision, text, createdAt }) => ({ revision, text, createdAt })),
    ...plan ? { plan } : {},
    ...(options.task.constraints ? { taskConstraints: structuredClone(options.task.constraints) } : {}),
    constraints: routingConstraintSummaries(options.task.constraints, options.artifacts, steps),
    eligible,
    unavailable: [...unavailable, ...(options.occupied ?? [])
      .filter(({ targetId }) => !unavailable.some((known) => known.targetId === targetId))],
    operationSupportByTarget: Object.fromEntries(eligible.map((target) => [
      target.targetId, operationsByTargetId.get(target.targetId)!,
    ])),
    targetContextById: Object.fromEntries(contextTargets.map((target) => {
      const entry = catalogEntryForTarget(entries, target)!;
      const resources = resourcesByDestination.get(targetDestinationKey(target)) ?? [];
      return [target.targetId, {
        reachesWorkspace: reachesWorkspace(entry),
        ...(entry.nativeExport ? { nativeExport: entry.nativeExport } : {}),
        ...(entry.maturity ? { maturity: entry.maturity } : {}),
        ...modeKindOf(entry),
        allowance: allowanceForTarget(resources, target),
      }];
    })),
    activeSessions: options.activeWorkerSessions.map((session) => ({
      sessionId: session.sessionId,
      target: { ...session.requested, key: { ...session.requested.key } },
      state: nativeSessionStatus(session, activeTurnBySession.get(session.sessionId)),
    })),
    steps,
    waitableDependencies: [
      ...currentAssignments.flatMap((assignment) => {
        const attempt = currentAttemptByAssignmentId.get(assignment.assignmentId);
        return isAssignmentInFlight(assignment.state) && (!attempt || !isTurnTerminal(attempt.state))
          ? [{ dependencyId: assignment.assignmentId, kind: 'assignment' as const }]
          : [];
      }),
      ...waitableTaskJobs(options.jobs, options.task.taskId),
    ],
    outcomeContext: options.outcomes.map((outcome) => {
      const assignment = assignmentById.get(outcome.assignmentId);
      const attempt = attemptById.get(outcome.attemptId);
      if (!assignment?.planning || !attempt) {
        throw new Error(`outcome lacks canonical producer context: ${outcome.outcomeId}`);
      }
      return {
        assignmentId: outcome.assignmentId,
        status: outcome.reportedStatus,
        finding: outcome.conciseFinding,
        relevance: outcome.instructionRevision === options.task.instructionRevision ? 'current' as const : 'prior' as const,
        producerTarget: structuredClone(requestedTargetBySession.get(attempt.sessionId)!),
        ...(outcome.failureClassification ? { failureClassification: outcome.failureClassification } : {}),
        artifactIds: [...outcome.artifactIds],
        ...(outcome.replyArtifactId ? { replyArtifactId: outcome.replyArtifactId } : {}),
      };
    }),
    artifacts: [...options.artifacts],
    workspaceFiles: [...options.workspaceFiles],
    instructionsFile: `${taskFolder(options.task)}/${TASK_MEMORY_FILES.instructions}`,
    refused: pendingEvents.flatMap((event) => {
      const summary = refusalSummary(event, assignmentById, options.routingRuns);
      return summary === undefined ? [] : [{ id: event.eventId, summary }];
    }),
    jobResults: pendingEvents.flatMap((event) => {
      const summary = jobResultSummary(event, assignmentById);
      return summary === undefined ? [] : [{ id: event.eventId, summary }];
    }),
    planningPreferences: options.planningPreferences,
    preferExistingSession: options.preferExistingSession,
    // Free native turns are the turn lease's alone: a step that finds its session, pool or task seats taken waits to
    // open.
    capacityNow: { now: options.now, availableTaskTurns: Math.max(0, options.task.remainingTurnBudget) },
  };
  return { input, currentOutcomes };
}

export function uniqueTargets(targets: readonly ResolvedTarget[]): ResolvedTarget[] {
  return [...new Map(targets.map((target) => [target.targetId, target])).values()];
}

function firstBy<T>(values: readonly T[], keyFor: (value: T) => string): Map<string, T> {
  const indexed = new Map<string, T>();
  for (const value of values) {
    const key = keyFor(value);
    if (!indexed.has(key)) indexed.set(key, value);
  }
  return indexed;
}

function resourcesByTargetDestination(
  records: readonly SubscriptionResourceRecord[],
): Map<string, SubscriptionResourceRecord[]> {
  const indexed = new Map<string, SubscriptionResourceRecord[]>();
  for (const record of records) {
    for (const surfaceId of new Set(record.surfaceIds)) {
      const key = destinationKey(record.providerId, surfaceId);
      const resources = indexed.get(key) ?? [];
      resources.push(record);
      indexed.set(key, resources);
    }
  }
  return indexed;
}

function destinationKey(providerId: string, surfaceId: string): string {
  return JSON.stringify([providerId, surfaceId]);
}

function targetDestinationKey(target: ResolvedTarget): string {
  return destinationKey(target.key.providerId, target.surfaceId);
}

/** An event's payload when it is an object, which every event the brief says carries. */
const payloadOf = (event: Pick<EventRecord, 'payload'>): Record<string, unknown> | undefined =>
  event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown> : undefined;

/** The step an event concerns, by its label; a router chat's own open and a job no step started have none. */
function eventStep(
  payload: Record<string, unknown>, assignmentById: ReadonlyMap<string, AssignmentRecord>,
): string | undefined {
  return typeof payload.assignmentId === 'string' ? assignmentById.get(payload.assignmentId)?.planning.actionId : undefined;
}

/**
 * A refusal as REFUSED says it: the planner's decision refused, a chat refused before it opened, a step the user
 * declined to send or a policy saved while it waited for the user stopped, or a decided step a policy saved since
 * stopped before it had a turn, each step named by its label. Any other event says nothing the brief's sections do
 * not: the instruction is TASK's, a step's result RESULTS', a confirmation the user approved its step's own.
 */
function refusalSummary(
  event: Pick<EventRecord, 'type' | 'payload'>, assignmentById: ReadonlyMap<string, AssignmentRecord>,
  routingRuns: readonly RoutingRunRecord[],
): string | undefined {
  const payload = payloadOf(event);
  if (event.type === 'dispatch_confirmation_decision' &&
      (payload?.decision === 'denied' || payload?.decision === 'expired')) {
    // The routing run that asked for the confirmation holds the step it was for.
    const { action } = routingRuns.find((run) => run.payload.approvalId === payload.approvalId)!.payload;
    const step = (action as ExecutableAction).actionId;
    // An expired confirmation's step had no turn for the send check to refuse, so it is named in that check's words.
    return payload.decision === 'denied'
      ? `the user declined ${step}, so it was not sent` : notSentAfterPolicyChange(step);
  }
  if (event.type === 'step_not_sent' && typeof payload?.reason === 'string') return payload.reason;
  if (event.type === 'router_decision_rejected' && typeof payload?.reason === 'string') {
    return `your last decision was refused and not executed: ${payload.reason}`;
  }
  if (event.type === 'open_refused' && typeof payload?.reason === 'string') {
    // A step whose open was refused has no turn, so no result says what became of it: this line does.
    const step = eventStep(payload, assignmentById);
    return `${step ? `the chat for ${step}` : 'a chat'} was refused before it opened, so nothing was sent in it: ` +
      payload.reason;
  }
  return undefined;
}

/** A job's end as RESULTS says it, with the step that started it by its label; the job keeps the id it ran under. */
function jobResultSummary(
  event: Pick<EventRecord, 'type' | 'payload'>, assignmentById: ReadonlyMap<string, AssignmentRecord>,
): string | undefined {
  const payload = payloadOf(event);
  if (event.type !== 'local_job_result' || typeof payload?.jobId !== 'string' || typeof payload.state !== 'string') {
    return undefined;
  }
  const step = eventStep(payload, assignmentById);
  return `job ${payload.jobId}${step ? `, started by ${step}` : ''}: ended ${payload.state}`;
}

/** The kind of mode a catalog entry's mode is, as its provider package declares it, when one does. */
export function modeKindOf(entry: { providerId: string; nativeModeId: string }): { modeKind?: ModeKind } {
  const modeKind = manifestModeKind(entry.providerId, entry.nativeModeId);
  return modeKind ? { modeKind } : {};
}
