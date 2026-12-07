import { everyOperation, type NativeOperation, type TaskRecord } from '@native-ai/shared';
import {
  validatePolicy, type CatalogEntry, type DerivedTarget, type UserPolicy,
} from '@native-ai/policy';

import type { CoordinatorDatabase } from '../src/index.ts';
import { asTargets } from './target-support.ts';

export function policy(): UserPolicy {
  return structuredClone(validatePolicy({
    schema_version: 1,
    providers: {
      provider: { accounts: { account: { enabled: true, modes: { mode: { enabled: true, models: {
        model: { enabled: true, efforts: { provider_default: true } },
      } } } } } },
    },
    router: {
      planner: {
        providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model',
        effortId: 'provider_default',
      },
      reuse_session: true,
    },
    model_notes: { refresh_target: null },
    planning_defaults: {
      max_concurrent_workers: 1,
      allowance: { unknown_behavior: 'allow_with_local_budget', reserve_percent: 10 },
    },
    autonomy: {
      dispatch_without_per_step_confirmation: true,
      max_parallel_native_turns: 1,
      max_new_assignments_per_task: 1,
      max_autonomous_native_turns_per_task: 2,
      max_retries_per_attempt: 0,
      keep_awake_while_working: true,
      max_native_turn_minutes: 120,
    },
    efficiency: {
      prefer_suitable_existing_session: true,
      avoid_unchanged_uploads: true,
    },
    permissions: {
      external_mutations: 'ask',
    },
  }));
}

/** The one surface, `provider/mode/model`, knowing no operation for certain. */
function entry(): CatalogEntry {
  return {
    surfaceId: 'provider/mode/model',
    providerId: 'provider',
    accountBindingId: 'account',
    nativeModeId: 'mode',
    modelId: 'model',
    effortIds: ['provider_default'],
    operations: everyOperation(() => ({ support: 'unknown', evidence: 'policy_assessment' })),
    planner: true,
    source: 'maintainer_experiment',
    confidence: 'medium',
    timestamp: '2026-09-19T00:00:00.000Z',
  };
}

/** The one surface as its signed-in account's target. */
export function targets(): DerivedTarget[] {
  return asTargets([entry()]);
}

/** The one target, supporting every operation but `unsupported`, in the folder itself. */
export function supportedTargets(...unsupported: NativeOperation[]): DerivedTarget[] {
  return asTargets([{
    ...entry(),
    liveWorkspace: true,
    operations: everyOperation((operation) => ({
      support: unsupported.includes(operation) ? 'unsupported' : 'supported',
      evidence: 'policy_assessment',
    })),
  }]);
}

/**
 * One target per suffix, `provider/mode/model-<suffix>` in mode `mode-<suffix>` and model `model-<suffix>`, supporting
 * every operation, in the folder itself.
 */
export function targetsOf(suffixes: readonly string[]): DerivedTarget[] {
  const operations = everyOperation(() => ({ support: 'supported' as const, evidence: 'policy_assessment' as const }));
  return asTargets(suffixes.map((suffix) => ({
    ...entry(), surfaceId: `provider/mode/model-${suffix}`, nativeModeId: `mode-${suffix}`, modelId: `model-${suffix}`,
    operations, liveWorkspace: true,
  })));
}

/** The test policy, permitting exactly the surfaces of `targetsOf(suffixes)` at each of `efforts`. */
export function policyOf(suffixes: readonly string[], efforts: readonly string[] = ['provider_default']): UserPolicy {
  const model = { enabled: true, efforts: Object.fromEntries(efforts.map((effort) => [effort, true])) };
  const modes = Object.fromEntries(suffixes.map((suffix) =>
    [`mode-${suffix}`, { enabled: true, models: { [`model-${suffix}`]: model } }]));
  return structuredClone(validatePolicy({
    ...policy(), providers: { provider: { accounts: { account: { enabled: true, modes } } } },
  }));
}

/**
 * Writes `task` as given through storage's one task write, for a test that sets a task's state, budget or revisions
 * directly. Production changes a task only through the commands that own each of those facts.
 */
export function writeTask(database: CoordinatorDatabase, task: TaskRecord): Promise<void> {
  return database['write'](() => database['updateTaskSync'](task));
}
