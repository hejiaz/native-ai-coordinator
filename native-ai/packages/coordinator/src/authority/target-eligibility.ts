import { manifestAccountGroup } from '@native-ai/endpoint';
import { resolveEligibility, type DerivedTarget, type UserPolicy } from '@native-ai/policy';
import {
  sameResolvedTarget, workspacePermitsTarget, type AccountParticipation,
  type ResolvedTarget,
  type SubscriptionResourceRecord,
  type TaskConstraints,
  type TaskPlanningPreferences,
} from '@native-ai/shared';

import { availableOptions } from '../routing/availability.ts';

/** What one target is judged against: the current targets, policy and usage, and what the turn asks of it. */
export interface TargetEligibilityInput {
  target: ResolvedTarget;
  targets: readonly DerivedTarget[];
  policy: UserPolicy | null;
  /** The accounts the task's workspace lets participate. */
  accountParticipation: readonly AccountParticipation[];
  /** The task's own narrowing and the operations the turn needs, as planning passes them. */
  constraints: TaskConstraints;
  excludedTargetIds: readonly string[];
  resourceRecords: readonly SubscriptionResourceRecord[];
  allowance: TaskPlanningPreferences['allowance'];
  now: string;
}

/**
 * Why `target` may not take a turn now, or null. These are the eligibility and usage rules planning applies to every
 * option, applied to this one, so a target planning would not offer is never sent to, and a change elsewhere in the
 * targets, policy or usage never stops a target planning would still offer.
 */
export function targetRejection(input: TargetEligibilityInput): string | null {
  const { target, policy } = input;
  if (!policy) return 'native target is unavailable: no current policy';
  const targets = input.targets.filter(({ entry }) => entry.surfaceId === target.surfaceId);
  if (targets.length === 0) return 'native target is not eligible: no saved account offers its surface';
  if (!workspacePermitsTarget(input.accountParticipation, {
    accountBindingId: target.key.accountBindingId,
    accountGroupId: manifestAccountGroup(target.key.providerId, target.key.nativeModeId).id,
  })) return 'native target is not eligible: account group does not participate in this workspace';
  const { eligible, excluded } = resolveEligibility({
    targets,
    policy,
    task: input.constraints,
  });
  if (!eligible.some((candidate) => sameResolvedTarget(candidate, target))) {
    return `native target is not eligible: ${excluded[0]?.reason ?? 'its effort is not permitted'}`;
  }
  if (input.excludedTargetIds.includes(target.targetId)) return 'native target is excluded by the task';
  const [unavailable] = availableOptions([target], input.resourceRecords, input.allowance, input.now).unavailable;
  return unavailable ? `native target has no usage to spend: ${unavailable.reason}` : null;
}
