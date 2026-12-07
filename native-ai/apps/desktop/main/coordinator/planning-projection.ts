import { manifestAccountGroup } from '@native-ai/endpoint/manifest';
import type { CatalogEntry } from '@native-ai/policy';
import {
  bindingWindow, carriedOutDecision, effectiveResourceRecords, isSpent, latestPlan, wasCarriedOut, wasRefused,
  type CoordinatorDatabase, type DispatchConfirmationRecord, type RoutingRunRecord,
} from '@native-ai/coordinator';
import type {
  ArtifactRef,
  AssignmentRecord,
  AttemptRecord,
  NativeSessionRecord,
  SubscriptionResourceRecord,
  SurfaceKey,
  TaskRecord,
  WorkspaceRecord,
} from '@native-ai/shared';
import { isAssignmentFinished, isTurnTerminal, parse, sameSurfaceKey, workspacePermitsTarget } from '@native-ai/shared';
import { isPlanStale, type ExecutableAction, type PlannerDecision, TargetEvidence } from '@native-ai/routing';

import type { ReadResults } from '../../shared/contracts.ts';
import { assignmentLifecycle, setLatestAttempt, type StepNotRun } from './attempt-projection-index.ts';
import { sessionIdentity, targetIdentity } from './seat-identity.ts';
import { withNativeUrl } from './task-summary-projections.ts';

export { taskProgressProjection } from './task-progress-projection.ts';

export async function taskPlanningProjection(
  database: CoordinatorDatabase,
  task: TaskRecord,
  sessions: readonly NativeSessionRecord[],
  assignments: readonly AssignmentRecord[],
  attempts: readonly AttemptRecord[],
  artifacts: readonly ArtifactRef[],
  planner?: NativeSessionRecord,
): Promise<ReadResults['task']['planning']> {
  const [policy, runs, confirmations] = await Promise.all([
    database.readPolicy(),
    database.listRoutingRuns(task.taskId),
    database.listDispatchConfirmations(task.taskId),
  ]);
  if (!policy) throw new Error('task planning policy is unavailable');
  const latestRun = latestPlanningRun(task, runs);
  const latestDecision = latestRun?.payload.decision as PlannerDecision | undefined;
  // The steps the latest send resolved now, then each deferred step a release carried out once its input was ready: a
  // refused release's steps are never sent, and a stale one's are released again.
  const actions = latestDecision?.kind === 'send' && latestRun ? [
    ...latestRun.payload.actions as ExecutableAction[],
    ...runs.slice(runs.indexOf(latestRun) + 1).filter(wasCarriedOut)
      .flatMap(({ payload }) => payload.released as ExecutableAction[] ?? []),
  ] : undefined;
  // A run that ended before its router was shown any options recorded none.
  const evidence = latestRun?.payload.targets === undefined ? undefined
    : parse(TargetEvidence, latestRun.payload.targets, 'routing run targets');
  const index = planningProjectionIndex(sessions, assignments, attempts, artifacts, evidence,
    stepsNotRun(runs, confirmations));
  const reconsideration = latestDecision && latestRun
    ? reconsiderWhen(latestDecision, latestRun.routingRunId, index)
    : [];
  const plan = latestPlan(runs);
  return {
    preferenceRevision: task.planningPreferenceRevision,
    preferences: task.planningPreferences,
    ...(planner ? { planner: {
      sessionId: planner.sessionId,
      revision: planner.controlRevision,
      ...withNativeUrl(planner),
      identity: sessionIdentity(planner),
      selectionExplanation: plannerExplanation(planner, task.planningPreferences.planner),
      pinnedUnavailable: pinnedPlannerUnavailable(planner, task.planningPreferences.planner),
    } } : {}),
    ...(latestDecision && latestRun ? { latestDecision: {
      kind: latestDecision.kind,
      reconsiderWhen: reconsideration,
      ...(evidence ? { targets: projectTargets(evidence, actions ?? [], index) } : {}),
    } } : {}),
    ...(actions && latestRun && hasUnfinishedAction(
      latestRun.routingRunId, actions, index,
    ) ? { frontier: {
      decisionId: latestRun.routingRunId,
      reconsiderWhen: reconsideration,
      actions: actions.map((action) => projectAction(
        action, latestRun.routingRunId, index,
      )),
    } } : {}),
    ...(plan ? { plan: { ...plan, stale: isPlanStale(plan, task.instructionRevision) } } : {}),
  };
}

/** The task's newest routing run that carried out a decision for its current instruction and policy revisions. */
export function latestPlanningRun(
  task: Pick<TaskRecord, 'instructionRevision' | 'policyRevision'>,
  runs: readonly RoutingRunRecord[],
): RoutingRunRecord | undefined {
  return [...runs].reverse().find((run) => run.inputRevision === task.instructionRevision &&
    run.policyRevision === task.policyRevision && carriedOutDecision(run));
}

/** What the router was shown about targets, with the ones this decision dispatched to marked as chosen. */
function projectTargets(
  evidence: TargetEvidence,
  actions: readonly ExecutableAction[],
  index: PlanningProjectionIndex,
): NonNullable<ReadResults['task']['planning']['latestDecision']>['targets'] {
  const chosen = new Set<string>();
  for (const action of actions) {
    const targetId = action.kind === 'create_assignment' ? action.targetId
      : action.kind === 'continue_session' ? index.sessionById.get(action.sessionId)?.requested.targetId : undefined;
    if (targetId) chosen.add(targetId);
  }
  return {
    offered: evidence.offered.map((target) =>
      ({ identity: targetIdentity(target), surfaceId: target.surfaceId, chosen: chosen.has(target.targetId) })),
    unavailable: evidence.unavailable.map(({ reason, until, ...target }) =>
      ({ identity: targetIdentity(target), reason, until })),
  };
}

interface PlanningProjectionIndex {
  assignments: readonly AssignmentRecord[];
  attempts: readonly AttemptRecord[];
  artifacts: readonly ArtifactRef[];
  assignmentByAction: ReadonlyMap<string, AssignmentRecord>;
  latestAttemptByAssignmentId: ReadonlyMap<string, AttemptRecord>;
  latestAttemptBySessionId: ReadonlyMap<string, AttemptRecord>;
  sessionById: ReadonlyMap<string, NativeSessionRecord>;
  artifactById: ReadonlyMap<string, ArtifactRef>;
  artifactsByAssignmentId: ReadonlyMap<string, readonly ArtifactRef[]>;
  /** The targets the latest decision's router was shown, by id. */
  shownTargetById: ReadonlyMap<string, TargetEvidence['offered'][number]>;
  /** Each planned step that will not run, by its decision and action. */
  notRunByAction: ReadonlyMap<string, StepNotRun>;
}

function planningProjectionIndex(
  sessions: readonly NativeSessionRecord[],
  assignments: readonly AssignmentRecord[],
  attempts: readonly AttemptRecord[],
  artifacts: readonly ArtifactRef[],
  evidence: TargetEvidence | undefined,
  notRunByAction: ReadonlyMap<string, StepNotRun>,
): PlanningProjectionIndex {
  const assignmentByAction = new Map<string, AssignmentRecord>();
  for (const assignment of assignments) {
    const planning = assignment.planning;
    if (planning) {
      const key = actionKey(planning.decisionId, planning.actionId);
      if (!assignmentByAction.has(key)) assignmentByAction.set(key, assignment);
    }
  }
  const latestAttemptByAssignmentId = new Map<string, AttemptRecord>();
  const latestAttemptBySessionId = new Map<string, AttemptRecord>();
  for (const attempt of attempts) {
    setLatestAttempt(latestAttemptByAssignmentId, attempt.request.assignmentId, attempt);
    setLatestAttempt(latestAttemptBySessionId, attempt.sessionId, attempt);
  }
  const artifactById = new Map<string, ArtifactRef>();
  const artifactsByAssignmentId = new Map<string, ArtifactRef[]>();
  for (const artifact of artifacts) {
    if (!artifactById.has(artifact.artifactId)) artifactById.set(artifact.artifactId, artifact);
    if (artifact.producerAssignmentId) {
      addToGroup(artifactsByAssignmentId, artifact.producerAssignmentId, artifact);
    }
  }
  const sessionById = new Map<string, NativeSessionRecord>();
  for (const session of sessions) if (!sessionById.has(session.sessionId)) sessionById.set(session.sessionId, session);
  return {
    assignments, attempts, artifacts, assignmentByAction,
    latestAttemptByAssignmentId, latestAttemptBySessionId, sessionById, artifactById,
    artifactsByAssignmentId,
    shownTargetById: new Map((evidence?.offered ?? []).map((target) => [target.targetId, target])),
    notRunByAction,
  };
}

/**
 * The planned steps that will not run, by decision and action: a step's own routing run the coordinator refused, or a
 * dispatch confirmation you denied. A step that ran has its assignment, which says how it stands instead.
 */
function stepsNotRun(
  runs: readonly RoutingRunRecord[],
  confirmations: readonly DispatchConfirmationRecord[],
): Map<string, StepNotRun> {
  const notRun = new Map<string, StepNotRun>();
  for (const run of runs) {
    const { parentDecisionId, action } = run.payload;
    const actionId = (action as { actionId?: unknown } | null | undefined)?.actionId;
    if (wasRefused(run) && typeof parentDecisionId === 'string' && typeof actionId === 'string') {
      notRun.set(actionKey(parentDecisionId, actionId), 'refused');
    }
  }
  for (const { decision, parentDecisionId, action } of confirmations) {
    if (decision === 'denied' && parentDecisionId) notRun.set(actionKey(parentDecisionId, action.actionId), 'denied');
  }
  return notRun;
}

function actionKey(decisionId: string, actionId: string): string {
  return JSON.stringify([decisionId, actionId]);
}

function addToGroup<T>(groups: Map<string, T[]>, key: string, value: T): void {
  const group = groups.get(key) ?? [];
  group.push(value);
  groups.set(key, group);
}

function projectAction(
  action: ExecutableAction,
  decisionId: string,
  index: PlanningProjectionIndex,
): NonNullable<ReadResults['task']['planning']['frontier']>['actions'][number] {
  const assignment = index.assignmentByAction.get(actionKey(decisionId, action.actionId));
  const attempt = latestActionAttempt(assignment, index);
  const sessionId = action.kind === 'continue_session' ? action.sessionId : assignment?.sessionId;
  const session = sessionId ? index.sessionById.get(sessionId) : undefined;
  const shown = action.kind === 'create_assignment' ? index.shownTargetById.get(action.targetId) : undefined;
  const notRun = index.notRunByAction.get(actionKey(decisionId, action.actionId));
  return {
    actionId: action.actionId,
    label: action.kind === 'create_assignment' ? action.objective : action.instruction,
    ...(assignment ? { assignmentId: assignment.assignmentId } : {}),
    status: assignment?.state ?? notRun ?? 'queued',
    ...(session ? { target: sessionIdentity(session) } : shown ? { target: targetIdentity(shown) } : {}),
    lifecycle: assignmentLifecycle(assignment, attempt, notRun),
    inputArtifacts: Object.entries(action.artifactRevisions)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([artifactId, revisionHash]) => ({ artifactId, revisionHash })),
  };
}

function reconsiderWhen(
  decision: PlannerDecision,
  decisionId: string,
  index: PlanningProjectionIndex,
): string[] {
  if (decision.kind === 'finish') return [];
  if (decision.kind === 'ask') return ['instruction_revision_changed', 'task_stopped'];
  const assignmentIds = new Set(index.assignments.filter(({ planning }) => planning?.decisionId === decisionId)
    .map(({ assignmentId }) => assignmentId));
  const currentAttempts = index.attempts.filter(({ request }) => assignmentIds.has(request.assignmentId));
  const triggers = [
    ...currentAttempts.filter(({ state }) => !isTurnTerminal(state))
      .map(({ attemptId }) => `attempt_terminal:${attemptId}`),
    'instruction_revision_changed',
    'task_stopped',
  ];
  return [...new Set(triggers)];
}

function hasUnfinishedAction(
  decisionId: string,
  actions: readonly ExecutableAction[],
  index: PlanningProjectionIndex,
): boolean {
  return actions.some((action) => {
    const assignment = index.assignmentByAction.get(actionKey(decisionId, action.actionId));
    return !assignment || !isAssignmentFinished(assignment.state);
  });
}

function latestActionAttempt(
  assignment: AssignmentRecord | undefined,
  index: PlanningProjectionIndex,
): AttemptRecord | undefined {
  return assignment ? index.latestAttemptByAssignmentId.get(assignment.assignmentId) : undefined;
}

/** The session planning is not the planner the task has chosen now, or the task has none chosen. */
function pinnedPlannerUnavailable(planner: NativeSessionRecord, chosen: SurfaceKey | null): boolean {
  return !chosen || !sameSurfaceKey(planner.requested.key, chosen);
}

function plannerExplanation(planner: NativeSessionRecord, chosen: SurfaceKey | null): string {
  if (!chosen) return 'No planner is chosen for this task now; the next planning step will pause.';
  return pinnedPlannerUnavailable(planner, chosen)
    ? 'This is not the planner chosen for this task; the next planning step uses that one, or pauses.'
    : 'Chosen for this task.';
}

/** An allowance item before the read names the targets it covers and the one a refresh can use. */
type ProjectedResource = Omit<ReadResults['subscription_resources']['items'][number], 'targets' | 'refreshTargetId'>;

/**
 * Records age exactly as the planner ages them, so the card never shows a block or a reading the planner ignores: what
 * is left is the binding window the planner is shown, and whether nothing is left is availability's verdict.
 */
export function subscriptionResourceProjection(
  workspace: WorkspaceRecord,
  revision: number,
  records: readonly SubscriptionResourceRecord[],
  catalog: readonly Pick<CatalogEntry, 'surfaceId' | 'providerId' | 'accountBindingId' | 'nativeModeId'>[],
  now = new Date().toISOString(),
): { revision: number; workspaceId: string; items: ProjectedResource[] } {
  const covered = new Set(catalog.filter(entry => workspacePermitsTarget(workspace.accountParticipation, {
    accountBindingId: entry.accountBindingId, accountGroupId: manifestAccountGroup(entry.providerId, entry.nativeModeId).id,
  })).map(entry => entry.surfaceId));
  const inWorkspace = (record: SubscriptionResourceRecord) => record.surfaceIds.some(id => covered.has(id));
  return {
    revision,
    workspaceId: workspace.workspaceId,
    items: effectiveResourceRecords(records.filter(inWorkspace), now).map((record) => {
      const left = bindingWindow([record]);
      return {
        resourceId: record.resourceId,
        providerId: record.providerId,
        accountBindingId: record.accountBindingId,
        quotaPoolId: record.quotaPoolId,
        quotaScopeId: record.quotaScopeId,
        surfaceIds: [...record.surfaceIds],
        state: record.state,
        ordinaryUsageAllowed: record.ordinaryUsageAllowed,
        planLabel: record.planLabel,
        remainingPercent: left?.remainingPercent ?? null,
        ...(left ? { binding: left.binding } : {}),
        spent: isSpent(record),
        source: record.source,
        confidence: record.confidence,
        observedAt: record.observedAt,
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      };
    }),
  };
}
