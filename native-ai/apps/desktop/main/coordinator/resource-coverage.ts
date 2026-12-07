import { coversTarget } from '@native-ai/coordinator';

import type { ReadResults } from '../../shared/contracts.ts';

type Resource = ReadResults['subscription_resources']['items'][number];

type ResourceScope = Pick<Resource, 'providerId' | 'surfaceIds'>;
/** A catalog target: its id, its surface and the provider and account it names. */
interface TargetScope {
  targetId: string;
  surfaceId: string;
  key: { providerId: string; accountBindingId: string };
}

/**
 * The exact targets allowance checks name, from `targets`, the targets that can report allowance: each resource's
 * lowest covered target id, and for each account with a target no resource covers, the lowest such target.
 */
export function allowanceTargets<T extends TargetScope>(
  resources: readonly ResourceScope[],
  targets: readonly T[],
): { refreshTargetIds: Array<string | undefined>; accountChecks: T[] } {
  const ordered = [...targets].sort((left, right) => left.targetId.localeCompare(right.targetId));
  const accountChecks = new Map<string, T>();
  for (const target of ordered) {
    if (resources.some((resource) => coversTarget(resource, target))) continue;
    const account = JSON.stringify([target.key.providerId, target.key.accountBindingId]);
    if (!accountChecks.has(account)) accountChecks.set(account, target);
  }
  return {
    refreshTargetIds: resources.map((resource) => ordered.find((target) => coversTarget(resource, target))?.targetId),
    accountChecks: [...accountChecks.values()],
  };
}
