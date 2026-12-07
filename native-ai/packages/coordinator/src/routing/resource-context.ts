import type { ResolvedTarget, SubscriptionResourceRecord } from '@native-ai/shared';
import { resourceWindowKind, type TargetAllowance, type TargetDecisionContext } from '@native-ai/routing';

export function effectiveResourceRecords(
  records: readonly SubscriptionResourceRecord[],
  now: string,
): SubscriptionResourceRecord[] {
  const nowMs = Date.parse(now);
  const expired = (expiresAt: string | undefined) => expiresAt !== undefined && Date.parse(expiresAt) <= nowMs;
  return records.map((record) => {
    const effective = structuredClone(record);
    // Usage reported for a window that has since reset says nothing about the current window.
    const reset = effective.windows.filter(({ resetsAt }) => resetsAt !== null && expired(resetsAt));
    for (const window of reset) window.usedPercent = null;
    // A reported exhaustion lapses at its reported end: past it, whether usage is allowed is unknown again.
    if (isBlocked(effective) && expired(effective.expiresAt)) effective.ordinaryUsageAllowed = null;
    if (effective.state === 'fresh' && (effective.expiresAt === undefined || expired(effective.expiresAt) || reset.length)) {
      return { ...effective, state: 'stale' };
    }
    return effective;
  });
}

export function allowanceForTarget(
  records: readonly SubscriptionResourceRecord[],
  target: ResolvedTarget,
): TargetDecisionContext['allowance'] {
  const relevant = recordsForTarget(records, target);
  if (relevant.length === 0) return 'unknown';
  if (relevant.some(isBlocked)) {
    return { state: 'unavailable', remainingPercent: 0 };
  }
  if (relevant.some((record) => record.ordinaryUsageAllowed !== true)) {
    return { state: 'unknown', remainingPercent: null };
  }
  const state = relevant.some((record) => record.state === 'stale')
    ? 'stale'
    : relevant.every((record) => record.state === 'fresh') ? 'fresh' : 'unknown';
  return { state, ...bindingWindow(relevant) ?? { remainingPercent: null } };
}

export function recordsForTarget(
  records: readonly SubscriptionResourceRecord[],
  target: ResolvedTarget,
): SubscriptionResourceRecord[] {
  return records.filter((record) => coversTarget(record, target));
}

/**
 * A record covers a target only for the same provider and the exact surfaces its validated quota coverage names; the
 * observing native binding is provenance.
 */
export function coversTarget(
  record: Pick<SubscriptionResourceRecord, 'providerId' | 'surfaceIds'>,
  target: { surfaceId: string; key: { providerId: string } },
): boolean {
  return record.providerId === target.key.providerId && record.surfaceIds.includes(target.surfaceId);
}

/** The most-used window across the records, which bounds what is left. Null unless every window's usage is known. */
export function bindingWindow(
  records: readonly Pick<SubscriptionResourceRecord, 'windows'>[],
): { remainingPercent: number; binding: NonNullable<TargetAllowance['binding']> } | null {
  const windows = records.flatMap((record) => record.windows);
  if (windows.length === 0 || windows.some(({ usedPercent }) => usedPercent === null)) return null;
  const binding = windows.reduce((most, next) => next.usedPercent! > most.usedPercent! ? next : most);
  return {
    remainingPercent: 100 - binding.usedPercent!,
    binding: { windowId: binding.windowId, kind: resourceWindowKind(binding), resetsAt: binding.resetsAt },
  };
}

/**
 * When waiting could make this resource usable again: when the reading that reported it blocked lapses, or when every
 * window under the reserve has reset. Null when nothing blocks it or an end time is unknown or already past.
 */
export function resourceResetAt(record: SubscriptionResourceRecord, reservePercent: number, now: string): string | null {
  const nowMs = Date.parse(now);
  const future = (at: string | null | undefined) => at != null && Date.parse(at) > nowMs ? at : null;
  if (isBlocked(record)) return future(record.expiresAt);
  return latestReset(windowsUnderReserve(record, reservePercent).map(({ resetsAt }) => future(resetsAt)));
}

/** The windows with no usage left or whose known remaining is below the reserve. */
export function windowsUnderReserve(record: Pick<SubscriptionResourceRecord, 'windows'>, reservePercent: number) {
  return record.windows.filter(({ usedPercent }) =>
    usedPercent !== null && (usedPercent >= 100 || 100 - usedPercent < reservePercent));
}

/** The latest of several reset times; null when there are none or any one is unknown. */
export function latestReset(resets: readonly (string | null)[]): string | null {
  if (resets.length === 0 || resets.includes(null)) return null;
  return resets.reduce((latest, at) => Date.parse(at!) > Date.parse(latest!) ? at : latest);
}

/** Whether the provider reported that ordinary usage is not allowed. */
export function isBlocked(record: Pick<SubscriptionResourceRecord, 'ordinaryUsageAllowed'>): boolean {
  return record.ordinaryUsageAllowed === false;
}

/**
 * Whether a record has no usage left to spend: reported exhausted, or a window used up (one under a reserve of nothing).
 * A known window keeps that verdict while another window's usage is unknown. Availability blocks a target on it, and an
 * allowance item shows it.
 */
export function isSpent(record: Pick<SubscriptionResourceRecord, 'ordinaryUsageAllowed' | 'windows'>): boolean {
  return isBlocked(record) || windowsUnderReserve(record, 0).length > 0;
}
