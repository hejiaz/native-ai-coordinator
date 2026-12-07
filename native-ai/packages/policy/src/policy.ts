// Canonical user-owned policy. This is the same snake_case JSON shape that users edit and
// the desktop tree renders. There is no second camelCase representation and no API-billing option.

import {
  bool, deepFreeze, exactly, int, map, parse, record, SchemaError, text, TaskPlanningPreferences,
  v, type BindingMethod, type SurfaceKey,
} from '@native-ai/shared';

export const PROVIDER_DEFAULT = 'provider_default';

/** Most accounts one provider may permit: its browser account and its official client. */
export const MAX_PROVIDER_ACCOUNTS = 2;
/** A day: longer than any native turn a provider documents, so a larger value would only disable the bound. */
const MAX_NATIVE_TURN_MINUTES = 1_440;

/** A map keyed by user-chosen ids. */
const ids = <const T extends v.GenericSchema>(value: T) => map(text(), value);

const ModelPolicy = record({ enabled: bool(), efforts: ids(bool()) });
export type ModelPolicy = v.InferOutput<typeof ModelPolicy>;

const ModePolicy = record({ enabled: bool(), models: ids(ModelPolicy) });
export type ModePolicy = v.InferOutput<typeof ModePolicy>;

const AccountPolicy = record({ enabled: bool(), modes: ids(ModePolicy) });
export type AccountPolicy = v.InferOutput<typeof AccountPolicy>;

/**
 * The provider accounts this policy permits, keyed by exact account binding, each with its own tree. At most two: one
 * subscription reached through its browser account and its official client. The saved-policy check
 * (`accountKindConflicts`) keeps them to one of each kind, so accounts are never pooled or rotated.
 */
const ProviderPolicy = record({
  accounts: v.pipe(ids(AccountPolicy), v.check((accounts) => Object.keys(accounts).length <= MAX_PROVIDER_ACCOUNTS,
    'permits at most two accounts: one browser account and one official client')),
});
export type ProviderPolicy = v.InferOutput<typeof ProviderPolicy>;

const task = TaskPlanningPreferences.pipe[0].entries;

/** The router: the planner each new task starts with, an exact target key the user sets, or none until they do. */
const RouterPolicy = record({
  planner: task.planner,
  reuse_session: bool(),
});
export type RouterPolicy = v.InferOutput<typeof RouterPolicy>;

/** The model notes: the chat a refresh runs in, an exact target key the user sets, or none until they do. */
const ModelNotesPolicy = record({ refresh_target: task.planner });
export type ModelNotesPolicy = v.InferOutput<typeof ModelNotesPolicy>;

/** The task planning preferences each new task starts from, under the names the account-holder edits. */
const PlanningDefaultsPolicy = record({
  max_concurrent_workers: task.maxConcurrentWorkers,
  allowance: record({
    unknown_behavior: task.allowance.entries.unknownBehavior,
    reserve_percent: task.allowance.entries.reservePercent,
  }),
});
export type PlanningDefaultsPolicy = v.InferOutput<typeof PlanningDefaultsPolicy>;

const AutonomyPolicy = record({
  dispatch_without_per_step_confirmation: bool(),
  max_parallel_native_turns: int(1),
  max_new_assignments_per_task: int(),
  max_autonomous_native_turns_per_task: task.maxNativeTurns,
  max_retries_per_attempt: int(),
  /** Keep the computer from idle-sleeping while tasks or local jobs run. */
  keep_awake_while_working: bool(),
  /**
   * How long a sent turn may run before its task pauses for the owner. The turn is still watched, never resent; a
   * page can keep a turn running without showing progress, so this is the one bound on that wait.
   */
  max_native_turn_minutes: int(1, MAX_NATIVE_TURN_MINUTES),
});
export type AutonomyPolicy = v.InferOutput<typeof AutonomyPolicy>;

const EfficiencyPolicy = record({
  prefer_suitable_existing_session: bool(),
  avoid_unchanged_uploads: bool(),
});
export type EfficiencyPolicy = v.InferOutput<typeof EfficiencyPolicy>;

const PermissionPolicy = record({
  external_mutations: exactly('ask'),
});
export type PermissionPolicy = v.InferOutput<typeof PermissionPolicy>;

const UserPolicy = record({
  schema_version: exactly(1),
  providers: ids(ProviderPolicy),
  router: RouterPolicy,
  model_notes: ModelNotesPolicy,
  planning_defaults: PlanningDefaultsPolicy,
  autonomy: AutonomyPolicy,
  efficiency: EfficiencyPolicy,
  permissions: PermissionPolicy,
});
export type UserPolicy = v.InferOutput<typeof UserPolicy>;

/** The values one policy setting takes, as the policy schema allows them; a fixed setting takes no other. */
export type PolicyFieldDomain =
  | { kind: 'toggle' }
  | { kind: 'whole'; min: number; max: number }
  | { kind: 'choice'; options: string[] }
  | { kind: 'fixed' };

/** The domain of the policy setting at `path`, read from the policy schema itself. */
export function policyFieldDomain(path: readonly string[]): PolicyFieldDomain {
  let schema: v.GenericSchema = UserPolicy;
  for (const key of path) {
    const entries = (schema as { type: string; entries?: Record<string, v.GenericSchema> }).type === 'strict_object'
      ? (schema as unknown as { entries: Record<string, v.GenericSchema> }).entries : undefined;
    if (!entries || !Object.hasOwn(entries, key)) {
      throw new PolicyValidationError(`policy has no setting ${path.join('.')}`);
    }
    schema = entries[key]!;
  }
  const { type, options, pipe } = schema as unknown as {
    type: string; options?: readonly string[]; pipe?: ReadonlyArray<{ type: string; requirement?: unknown }>;
  };
  if (type === 'boolean') return { kind: 'toggle' };
  if (type === 'picklist') return { kind: 'choice', options: [...options!] };
  if (type === 'literal') return { kind: 'fixed' };
  const bound = (name: string) => pipe?.find((item) => item.type === name)?.requirement;
  if (type === 'number' && typeof bound('min_value') === 'number' && typeof bound('max_value') === 'number') {
    return { kind: 'whole', min: bound('min_value') as number, max: bound('max_value') as number };
  }
  throw new PolicyValidationError(`policy setting ${path.join('.')} is not a single value`);
}

/** A complete, inert first-launch policy: nothing is allowed and no planner is set until the user chooses. */
export function createDefaultPolicy(): UserPolicy {
  return validatePolicy({
    schema_version: 1,
    providers: {},
    router: { planner: null, reuse_session: true },
    model_notes: { refresh_target: null },
    planning_defaults: defaultPlanningPolicy(),
    autonomy: {
      dispatch_without_per_step_confirmation: true,
      max_parallel_native_turns: 4,
      max_new_assignments_per_task: 20,
      max_autonomous_native_turns_per_task: 100,
      max_retries_per_attempt: 1,
      keep_awake_while_working: true,
      max_native_turn_minutes: 120,
    },
    efficiency: { prefer_suitable_existing_session: true, avoid_unchanged_uploads: true },
    permissions: { external_mutations: 'ask' },
  });
}

export interface PolicyDecision { permitted: boolean; reason?: string }

/** Catalog-addressed path used by the graphical editor. It edits the same canonical policy object as JSON. */
export interface PolicyTogglePath {
  providerId: string;
  accountBindingId: string;
  nativeModeId?: string;
  modelId?: string;
  effortId?: string;
}

/** An account binding's method, or undefined when no saved binding records it. */
export type AccountKindOf = (accountBindingId: string) => BindingMethod | undefined;

export function policyToggleState(policy: UserPolicy, path: PolicyTogglePath): boolean {
  const provider = own(policy.providers, path.providerId);
  const account = provider && own(provider.accounts, path.accountBindingId);
  if (!account) return false;
  if (!path.nativeModeId) return account.enabled;
  const mode = own(account.modes, path.nativeModeId);
  if (!mode) return false;
  if (!path.modelId) return mode.enabled;
  const model = own(mode.models, path.modelId);
  if (!model) return false;
  if (!path.effortId) return model.enabled;
  return model.efforts[path.effortId] === true;
}

/**
 * Enabling a path under an account the provider does not permit yet adds that account with an empty tree. It
 * replaces any permitted account of the same kind, or of a kind `kindOf` cannot tell, so a provider never holds two
 * accounts reached the same way.
 */
export function updatePolicyToggle(
  policy: UserPolicy,
  path: PolicyTogglePath,
  enabled: boolean,
  kindOf: AccountKindOf = () => undefined,
): UserPolicy {
  requireTogglePath(path);
  const next = cloneJson(policy) as UserPolicy;
  const provider = own(next.providers, path.providerId) ?? { accounts: emptyMap() };
  let account = own(provider.accounts, path.accountBindingId);
  if (!account) {
    if (!enabled) return validatePolicy(next);
    next.providers[path.providerId] = provider;
    const kind = kindOf(path.accountBindingId);
    for (const other of Object.keys(provider.accounts)) {
      const otherKind = kindOf(other);
      if (kind === undefined || otherKind === undefined || otherKind === kind) delete provider.accounts[other];
    }
    account = { enabled: false, modes: emptyMap() };
    provider.accounts[path.accountBindingId] = account;
  }

  if (!path.nativeModeId) {
    account.enabled = enabled;
    return validatePolicy(next);
  }
  if (enabled && !account.enabled) {
    // Reopening one product must retain the other products' effective denial under this shared account.
    // Their model choices stay remembered; explicitly reopening the account above still restores every mode.
    for (const [modeId, sibling] of Object.entries(account.modes)) {
      if (modeId !== path.nativeModeId) sibling.enabled = false;
    }
    account.enabled = true;
  }
  const mode = own(account.modes, path.nativeModeId) ?? { enabled: false, models: emptyMap() };
  account.modes[path.nativeModeId] = mode;
  if (!path.modelId) {
    mode.enabled = enabled;
    return validatePolicy(next);
  }
  if (enabled) mode.enabled = true;
  const model = own(mode.models, path.modelId) ?? { enabled: false, efforts: emptyMap() };
  mode.models[path.modelId] = model;
  if (!path.effortId) {
    model.enabled = enabled;
    return validatePolicy(next);
  }
  if (enabled) model.enabled = true;
  model.efforts[path.effortId] = enabled;
  return validatePolicy(next);
}

/** Enable every declared exact target of one provider account, using the same ancestor cascade as a single toggle. */
export function enableDeclaredSet(
  policy: UserPolicy,
  providerId: string,
  entries: readonly SurfaceKey[],
  kindOf: AccountKindOf = () => undefined,
): UserPolicy {
  const declared = entries.filter((entry) => entry.providerId === providerId);
  const accounts = new Set(declared.map(({ accountBindingId }) => accountBindingId));
  if (accounts.size === 0) throw new PolicyValidationError(`provider "${providerId}" has no declared targets`);
  if (accounts.size > 1) throw new PolicyValidationError('bulk enable applies to one account binding at a time');
  return declared.reduce((next, { accountBindingId, nativeModeId, modelId, effortId }) =>
    updatePolicyToggle(next, { providerId, accountBindingId, nativeModeId, modelId, effortId }, true, kindOf), policy);
}

/**
 * Why a policy's accounts are not one subscription's browser account and official client: a provider that permits
 * two accounts must permit two known, different kinds. Empty when the policy is acceptable.
 */
export function accountKindConflicts(policy: UserPolicy, kindOf: AccountKindOf): string[] {
  return Object.entries(policy.providers).flatMap(([providerId, provider]) => {
    const bindings = Object.keys(provider.accounts);
    if (bindings.length < 2) return [];
    const kinds = bindings.map(kindOf);
    if (kinds.every((kind) => kind !== undefined) && new Set(kinds).size === kinds.length) return [];
    return [`provider "${providerId}" permits ${bindings.map((binding, index) =>
      `"${binding}" (${kinds[index] ?? 'no recorded connection'})`).join(' and ')}; ` +
      'it may permit one browser account and one official client, not two accounts of one kind'];
  });
}

function requireTogglePath(path: PolicyTogglePath): void {
  for (const [name, value] of Object.entries(path)) {
    if (value !== undefined && !value.trim()) throw new PolicyValidationError(`${name} must be non-empty`);
  }
  if (!path.accountBindingId) throw new PolicyValidationError('a policy path requires an account binding');
  if (path.effortId && !path.modelId) throw new PolicyValidationError('an effort toggle requires a model');
  if (path.modelId && !path.nativeModeId) throw new PolicyValidationError('a model toggle requires a native mode');
}

/** Apply the nesting rules to one canonical exact surface. Every ancestor and the effort itself must be
 *  explicitly on. */
export function policyPermits(policy: UserPolicy, target: SurfaceKey): PolicyDecision {
  const provider = own(policy.providers, target.providerId);
  if (!provider) return deny(`provider "${target.providerId}" is not in policy (missing is not enabled)`);
  const account = own(provider.accounts, target.accountBindingId);
  if (!account) {
    return deny(`account binding "${target.accountBindingId}" is not permitted for provider "${target.providerId}"`);
  }
  if (account.enabled !== true) {
    return deny(`account binding "${target.accountBindingId}" is disabled for provider "${target.providerId}"`);
  }

  const mode = own(account.modes, target.nativeModeId);
  if (!mode) return deny(`mode "${target.providerId}/${target.nativeModeId}" is not in policy`);
  if (mode.enabled !== true) return deny(`mode "${target.providerId}/${target.nativeModeId}" is disabled`);
  const model = own(mode.models, target.modelId);
  if (!model) return deny(`model "${target.modelId}" is not enabled under "${target.providerId}/${target.nativeModeId}"`);
  if (model.enabled !== true) return deny(`model "${target.modelId}" is disabled`);
  if (!Object.hasOwn(model.efforts, target.effortId)) {
    return deny(`effort "${target.effortId}" is not in policy for model "${target.modelId}"`);
  }
  if (model.efforts[target.effortId] !== true) {
    return deny(`effort "${target.effortId}" is disabled for model "${target.modelId}"`);
  }
  return { permitted: true };
}

function deny(reason: string): PolicyDecision { return { permitted: false, reason }; }

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** A map keyed by user-chosen ids, which must never reach Object.prototype (see `cloneJson`). */
function emptyMap<T>(): Record<string, T> { return Object.create(null) as Record<string, T>; }
export class PolicyValidationError extends SchemaError {}

/** Validate and deep-copy a complete snapshot. A failure leaves the caller's last durable revision intact. */
export function validatePolicy(raw: unknown): UserPolicy {
  const policy = deepFreeze(cloneJson(parse(UserPolicy, raw, 'policy', PolicyValidationError))) as UserPolicy;
  // Task creation validates these derived defaults, so a policy that derives rejected ones must not be saved.
  validateTaskPlanningPreferences(taskPlanningPreferencesFromPolicy(policy));
  return policy;
}

function defaultPlanningPolicy(): PlanningDefaultsPolicy {
  return {
    max_concurrent_workers: 2,
    allowance: { unknown_behavior: 'allow_with_local_budget', reserve_percent: 10 },
  };
}

export function taskPlanningPreferencesFromPolicy(policy: UserPolicy): TaskPlanningPreferences {
  const defaults = policy.planning_defaults;
  return {
    planner: policy.router.planner && { ...policy.router.planner },
    maxConcurrentWorkers: defaults.max_concurrent_workers,
    preferredTargetIds: [],
    excludedTargetIds: [],
    maxNativeTurns: policy.autonomy.max_autonomous_native_turns_per_task,
    allowance: {
      unknownBehavior: defaults.allowance.unknown_behavior,
      reservePercent: defaults.allowance.reserve_percent,
    },
  };
}

export function validateTaskPlanningPreferences(raw: unknown): TaskPlanningPreferences {
  return parse(TaskPlanningPreferences, raw, 'task planning preferences', PolicyValidationError);
}

/** Unlike structuredClone, copies every map onto a null prototype so user-chosen ids never resolve inherited members. */
function cloneJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (typeof value !== 'object' || value === null) return value;
  const result = Object.create(null) as Record<string, unknown>;
  for (const [key, child] of Object.entries(value)) result[key] = cloneJson(child);
  return result;
}
