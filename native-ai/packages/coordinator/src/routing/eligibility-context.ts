import { manifestAccountGroup } from '@native-ai/endpoint';
import { optionContinuesSessions, type ProfiledTarget, type UnavailableOption } from '@native-ai/routing';
import {
  catalogEntryForTarget,
  operationsBySupport,
  resolveEligibility,
  servesAsPlanner,
  type CatalogEntry,
  type DerivedTarget,
  type UserPolicy,
} from '@native-ai/policy';
import type {
  NativeSessionRecord,
  ResolvedTarget,
  SubscriptionResourceRecord,
  SurfaceKey,
  TaskRecord,
  WorkspaceRecord,
} from '@native-ai/shared';
import {
  isNativeSessionUsable,
  requiredOperationsForWorkerDispatch,
  ROUTER_DISPATCH_OPERATIONS,
  sameResolvedTarget,
  sameSurfaceKey,
  sentence, workspacePermitsTarget,
} from '@native-ai/shared';

import { modeKindOf } from './planning-input.ts';
import { effectiveResourceRecords } from './resource-context.ts';

interface RoutingEligibilityContext {
  workspaceResourceRecords: SubscriptionResourceRecord[];
  effectivePlanningPreferences: NonNullable<TaskRecord['planningPreferences']>;
  resourceEligibleTargets: ResolvedTarget[];
  routerEligible: ResolvedTarget[];
  pinnedSessionIds: readonly string[] | undefined;
  activeWorkerSessions: NativeSessionRecord[];
  eligibleWorkerTargets: ResolvedTarget[];
  /** Attach-only targets left out because another session holds their one conversation; the brief lists them. */
  occupied: UnavailableOption[];
  /** Why no router can plan, with the detail the task is blocked with; null while one can. */
  routerShortfall: RouterShortfall | null;
}

export interface RouterShortfall {
  /**
   * The task's planner cannot serve at all (none is chosen, or policy, availability, billing, workspace participation
   * or being unable to plan rule it out), its conversation is busy, or pinned work needs it.
   */
  kind: 'no_eligible_router' | 'conversation_in_use' | 'reserved_for_pinned_work';
  detail: string;
}

/** The targets whose account group takes part in `workspace`: the folder's own accounts. */
export function participatingTargets<T extends Pick<DerivedTarget, 'entry'>>(
  targets: readonly T[], workspace: Pick<WorkspaceRecord, 'accountParticipation'>,
): T[] {
  return targets.filter(({ entry }) => workspacePermitsTarget(workspace.accountParticipation, {
    accountBindingId: entry.accountBindingId,
    accountGroupId: manifestAccountGroup(entry.providerId, entry.nativeModeId).id,
  }));
}

/**
 * The models the model profiles list for `workspace`: every target of its accounts the policy permits, whatever one
 * task's constraints or a moment's availability, so every task planned in the folder writes the same profile file.
 */
export function profiledTargets(
  targets: readonly DerivedTarget[], policy: UserPolicy, workspace: Pick<WorkspaceRecord, 'accountParticipation'>,
): ProfiledTarget[] {
  const entries = targets.map(({ entry }) => entry);
  return resolveEligibility({ targets: participatingTargets(targets, workspace).map(({ entry }) => ({ entry })), policy })
    .eligible.map((target) => ({ ...target, ...modeKindOf(catalogEntryForTarget(entries, target)!) }));
}

export function buildRoutingEligibilityContext(input: {
  task: TaskRecord;
  policy: UserPolicy;
  targets: readonly DerivedTarget[];
  workspace: WorkspaceRecord;
  sessions: readonly NativeSessionRecord[];
  /** Sessions this task's own assignments opened or continued. */
  ownSessionIds: readonly string[];
  /** Open sessions in any workspace that hold their exact native conversation. */
  conversationHolders: readonly NativeSessionRecord[];
  resourceRecords: readonly SubscriptionResourceRecord[];
  now: string;
}): RoutingEligibilityContext {
  const {
    task, policy, targets, workspace, sessions, ownSessionIds, conversationHolders, resourceRecords, now,
  } = input;
  const entries = targets.map(({ entry }) => entry);
  // An attach-only target names exactly one native conversation, so only one open session can hold it.
  const attachOnly = (target: ResolvedTarget) =>
    catalogEntryForTarget(entries, target)?.operations.create?.support !== 'supported';
  const holderOf = (target: ResolvedTarget) => attachOnly(target)
    ? conversationHolders.find(({ requested }) => sameConversation(requested, target))
    : undefined;
  const heldByOther = (holder: NativeSessionRecord | undefined) =>
    holder !== undefined && !(holder.purpose === 'router' && holder.routerTaskId === task.taskId);
  const occupied = new Map<string, UnavailableOption>();
  const markOccupied = (target: ResolvedTarget) => occupied.set(target.targetId, {
    targetId: target.targetId, key: target.key, reason: 'its one native conversation is in use by another session', until: null,
  });
  const workspaceResourceRecords = effectiveResourceRecords(resourceRecords, now);
  const participating = participatingTargets(targets, workspace);
  const effectivePlanningPreferences = task.planningPreferences;
  const eligibility = resolveEligibility({
    targets: participating,
    policy,
    task: { ...task.constraints, requiredOps: requiredOperationsForWorkerDispatch(task.constraints?.requiredOps, 'none') },
  });
  const routerCandidates = resolveEligibility({
    targets: participating,
    policy,
    task: { requiredOps: [...ROUTER_DISPATCH_OPERATIONS] },
  });
  routerCandidates.excluded.push(...targets.filter(target => !participating.includes(target)).map(({ entry }) => ({
    surfaceId: entry.surfaceId, providerId: entry.providerId, reason: 'account group does not participate in this workspace',
  })));
  // The one rule for which routers can serve: the task's chosen planner, eligible and able to plan; nothing
  // stands in for it. The route waits or pauses on what is left before it spends a turn.
  const planner = effectivePlanningPreferences.planner;
  const plannerChats = routerCandidates.eligible.filter((target) =>
    servesAsPlanner(catalogEntryForTarget(entries, target) ?? {}));
  const servableRouters = planner ? plannerChats.filter(({ key }) => sameSurfaceKey(key, planner)) : [];
  const routerEligible = servableRouters.filter((target) => {
    if (!heldByOther(holderOf(target))) return true;
    markOccupied(target);
    return false;
  });

  const workerTargets = eligibility.eligible.filter((target) =>
    !effectivePlanningPreferences.excludedTargetIds.includes(target.targetId));
  const pinnedSessionIds = task.constraints?.pinSessionIds;
  // A session whose target this task may not use is never offered: the guard would refuse continuing it. Another
  // task's chat is offered only when the user pinned it or its target has no other conversation, so tasks never
  // share context through a chat a new one could open fresh.
  const availableWorkerSessions = sessions.filter((session) =>
    session.purpose === 'worker' && session.workspaceBindingIds.includes(task.workspaceId) &&
    (ownSessionIds.includes(session.sessionId) || pinnedSessionIds?.includes(session.sessionId) ||
      attachOnly(session.requested)) &&
    isNativeSessionUsable(session.state) &&
    !task.constraints?.excludeSessionIds?.includes(session.sessionId) &&
    workerTargets.some((target) => sameResolvedTarget(session.requested, target)));
  // A task pinned to exact sessions only continues them, so it is offered only those that can take a turn; with none
  // left its route pauses before its planner spends a turn.
  const activeWorkerSessions = pinnedSessionIds
    ? availableWorkerSessions.filter(({ sessionId, requested }) => pinnedSessionIds.includes(sessionId) &&
        optionContinuesSessions(operationsBySupport(catalogEntryForTarget(entries, requested)!).supported))
    : availableWorkerSessions;
  // A held conversation takes no new assignment; a worker session holding it is still offered to continue.
  const unheldWorkerTargets = workerTargets.filter((target) => {
    const holder = holderOf(target);
    if (heldByOther(holder)) markOccupied(target);
    return !holder;
  });
  // A task pinned to certain workers must dispatch to one of them, so its router never takes the one
  // conversation that is all those workers have left.
  const pinnedWork = Boolean(task.constraints?.pinProviders || task.constraints?.pinSurfaces);
  const plannableRouters = routerEligible.filter((router) => !(pinnedWork && attachOnly(router) &&
    unheldWorkerTargets.length > 0 &&
    unheldWorkerTargets.every((target) => attachOnly(target) && sameConversation(target, router))));
  const eligibleWorkerTargets = pinnedSessionIds
    ? unheldWorkerTargets.filter((target) => activeWorkerSessions.some((session) =>
        sameResolvedTarget(session.requested, target)))
    : unheldWorkerTargets;

  return {
    workspaceResourceRecords,
    effectivePlanningPreferences,
    resourceEligibleTargets: eligibility.eligible,
    routerEligible: plannableRouters,
    pinnedSessionIds,
    activeWorkerSessions,
    eligibleWorkerTargets,
    occupied: [...occupied.values()],
    routerShortfall: plannableRouters.length > 0 ? null : routerShortfall({
      servable: servableRouters.length, unheld: routerEligible.length,
    }, () => planner ? plannerExclusion(planner, entries, routerCandidates) : undefined),
  };
}

function routerShortfall(
  count: { servable: number; unheld: number },
  why: () => string | undefined,
): RouterShortfall {
  if (count.servable === 0) {
    // A task keeps the planner it started with, so only its own Plan dialog can choose one for it.
    return { kind: 'no_eligible_router',
      detail: why() ?? 'No planner is chosen for this task. Choose one in its Plan dialog.' };
  }
  if (count.unheld < count.servable) {
    return { kind: 'conversation_in_use', detail: 'The planner\'s conversation is in use by another session.' };
  }
  return { kind: 'reserved_for_pinned_work',
    detail: 'The planner\'s only conversation is the one this task\'s pinned work needs; choose another planner.' };
}

/** Why the chosen planner is no eligible router, from the same eligibility judgment that left it out. */
function plannerExclusion(
  planner: SurfaceKey,
  entries: readonly CatalogEntry[],
  candidates: ReturnType<typeof resolveEligibility>,
): string {
  const label = [planner.providerId, planner.nativeModeId, planner.modelId, planner.effortId].join('/');
  const surfaces = entries.filter((entry) => entry.providerId === planner.providerId &&
    entry.accountBindingId === planner.accountBindingId && entry.nativeModeId === planner.nativeModeId &&
    entry.modelId === planner.modelId);
  const excluded = candidates.excluded.find(({ surfaceId }) => surfaces.some((entry) => entry.surfaceId === surfaceId));
  const why = surfaces.length === 0 ? 'is offered by no saved account'
    : surfaces.every((entry) => !servesAsPlanner(entry)) ? 'is not a chat or official client that can plan'
      : excluded ? `is unavailable: ${excluded.reason}`
        : 'does not offer that effort with the operations a planner needs';
  return sentence(`The planner ${label} ${why}`);
}

function sameConversation(left: ResolvedTarget, right: ResolvedTarget): boolean {
  return left.surfaceId === right.surfaceId && left.key.providerId === right.key.providerId &&
    left.key.accountBindingId === right.key.accountBindingId;
}
