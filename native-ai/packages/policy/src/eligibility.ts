// Deterministic eligibility resolution. This is the ordinary set intersection that runs
// BEFORE an LLM chooses among candidates — it is NOT reasoning. It asks three questions of each target an account
// offers:
//
//   1. allowed?      the user's policy and the task's narrowing permit it
//   2. supported?    every operation the task requires is 'supported' by the provider package
//   3. available?    the account's latest check found it signed in and billed to its subscription
//
// Narrowing only: task pins narrow global eligibility; they never widen a denial, and the more restrictive value
// wins. The result feeds @native-ai/routing as its `eligible` input as exact resolved targets, including the
// selected account binding.

import { reachesWorkspace, type CatalogEntry } from './capability.ts';
import { policyPermits, type UserPolicy } from './policy.ts';
import { catalogTargetId, type ResolvedTarget, type TaskConstraints } from '@native-ai/shared';
export type { TaskConstraints } from '@native-ai/shared';

/** One target an account offers, and why its latest observation does not let it be used now; absent when it does. */
export interface DerivedTarget {
  entry: CatalogEntry;
  unavailable?: string;
}

export interface ExcludedTarget {
  surfaceId: string;
  providerId: string;
  reason: string;
}

export interface EligibilityResult {
  eligible: ResolvedTarget[];
  excluded: ExcludedTarget[];
}

export interface ResolveInput {
  targets: readonly DerivedTarget[];
  policy: UserPolicy;
  task?: TaskConstraints;
}

export function resolveEligibility(input: ResolveInput): EligibilityResult {
  const { policy } = input;
  const task = input.task ?? {};

  const eligible: ResolvedTarget[] = [];
  const excluded: ExcludedTarget[] = [];

  for (const { entry, unavailable } of input.targets) {
    const surfaceId = entry.surfaceId;
    const drop = (reason: string) => excluded.push({ surfaceId, providerId: entry.providerId, reason });

    // 1. Allowed: task pins (narrowing only), then the user's policy per effort.
    if (task.pinProviders && !task.pinProviders.includes(entry.providerId)) { drop('provider excluded by task pin'); continue; }
    if (task.pinSurfaces && !task.pinSurfaces.includes(entry.nativeModeId)) { drop('surface excluded by task pin'); continue; }
    if (task.pinModels && !task.pinModels.includes(entry.modelId)) { drop('model excluded by task pin'); continue; }
    const keyFor = (effortId: string) => ({
      providerId: entry.providerId,
      accountBindingId: entry.accountBindingId,
      nativeModeId: entry.nativeModeId,
      modelId: entry.modelId,
      effortId,
    });
    const permittedEfforts = entry.effortIds.filter(
      (effort) => (!task.pinEfforts || task.pinEfforts.includes(effort)) && policyPermits(policy, keyFor(effort)).permitted,
    );
    if (permittedEfforts.length === 0) {
      const why = policyPermits(policy, keyFor(entry.effortIds[0] ?? '')).reason;
      drop(`policy permits no effort for this surface${why ? ` (${why})` : ''}`);
      continue;
    }

    // 2. Supported: every required operation is explicitly 'supported'; 'unknown' and a missing record fail closed. A
    // required workspace write is writing in the workspace folder, which only a target that reaches the folder can do.
    const missingOp = (task.requiredOps ?? []).find((op) => op === 'workspace_write'
      ? !reachesWorkspace(entry) : entry.operations[op]?.support !== 'supported');
    if (missingOp) {
      drop(`operation "${missingOp}" is not supported (a prompt-only surface cannot advertise a handoff)`);
      continue;
    }

    // 3. Available: the account was last seen signed in and billed to its subscription. The page itself re-checks the
    // account at every send, so an observation needs no lifetime of its own.
    if (unavailable !== undefined) {
      drop(`its account is not available now: ${unavailable}`);
      continue;
    }

    for (const effortId of permittedEfforts) {
      eligible.push({
        targetId: catalogTargetId(surfaceId, effortId),
        surfaceId,
        key: keyFor(effortId),
      });
    }
  }

  return { eligible, excluded };
}
