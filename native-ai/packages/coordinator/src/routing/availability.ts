import type { UnavailableOption } from '@native-ai/routing';
import type { ResolvedTarget, SubscriptionResourceRecord, TaskPlanningPreferences } from '@native-ai/shared';

import {
  allowanceForTarget,
  effectiveResourceRecords,
  isBlocked,
  isSpent,
  latestReset,
  recordsForTarget,
  resourceResetAt,
  windowsUnderReserve,
} from './resource-context.ts';

/**
 * The one deterministic routing judgment: which already-eligible options have usage left to spend. A reported
 * exhaustion blocks until it lapses; known remaining below the reserve blocks until the limiting windows reset;
 * unknown usage is available unless the policy requires known usage.
 */
export function availableOptions(
  targets: readonly ResolvedTarget[],
  records: readonly SubscriptionResourceRecord[],
  allowance: TaskPlanningPreferences['allowance'],
  now: string,
): { available: ResolvedTarget[]; unavailable: UnavailableOption[] } {
  const effective = effectiveResourceRecords(records, now);
  const available: ResolvedTarget[] = [];
  const unavailable: UnavailableOption[] = [];
  for (const target of targets) {
    const relevant = recordsForTarget(effective, target);
    const underReserve = relevant.flatMap((record) => windowsUnderReserve(record, allowance.reservePercent));
    const reason = blockReason(allowanceForTarget(relevant, target), relevant.some(isSpent), underReserve, allowance);
    if (!reason) {
      available.push(target);
      continue;
    }
    const until = latestReset(relevant
      .filter((record) => isBlocked(record) || windowsUnderReserve(record, allowance.reservePercent).length > 0)
      .map((record) => resourceResetAt(record, allowance.reservePercent, now)));
    unavailable.push({ targetId: target.targetId, key: target.key, reason, until });
  }
  return { available, unavailable };
}

/**
 * Whether nothing is left is isSpent's verdict, the one an allowance item shows; which windows are below the reserve
 * is windowsUnderReserve's. Known remaining is judged window by window, so an unknown window or allowed flag never
 * hides a known low one.
 */
function blockReason(
  allowance: ReturnType<typeof allowanceForTarget>,
  spent: boolean,
  underReserve: SubscriptionResourceRecord['windows'],
  preference: TaskPlanningPreferences['allowance'],
): string | undefined {
  if (allowance !== 'unknown' && allowance.state === 'unavailable') return 'reported exhausted';
  if (spent) return 'no usage left';
  if (underReserve.length > 0) {
    const lowest = Math.min(...underReserve.map(({ usedPercent }) => 100 - usedPercent!));
    return `${lowest}% left, below the ${preference.reservePercent}% reserve`;
  }
  if (allowance === 'unknown' || allowance.remainingPercent === null) {
    return preference.unknownBehavior === 'require_known' ? 'usage unknown and the policy requires known usage' : undefined;
  }
  return undefined;
}
