import assert from 'node:assert/strict';
import test from 'node:test';

import {
  catalogEntryForTarget,
  accountKindConflicts,
  createDefaultPolicy,
  enableDeclaredSet,
  operationsBySupport,
  PolicyValidationError,
  policyPermits,
  policyToggleState,
  resolveEligibility,
  servesAsPlanner,
  updatePolicyToggle,
  validatePolicy,
} from '../src/index.ts';
import { everyOperation, type BindingMethod } from '@native-ai/shared';

const unknownOperations = () => everyOperation(() => ({ support: 'unknown', evidence: 'policy_assessment' }));

const TARGET = {
  providerId: 'providerA',
  accountBindingId: 'personal',
  nativeModeId: 'research',
  modelId: 'modelA',
  effortId: 'deep',
};

test('catalog target lookup matches the complete resolved identity', () => {
  const common = {
    surfaceId: 'surface-personal', accountBindingId: 'personal', nativeModeId: 'research',
    modelId: 'modelA', effortIds: ['deep'], operations: unknownOperations(), source: 'maintainer_experiment' as const,
    confidence: 'high' as const, timestamp: '2026-01-01T00:00:00.000Z',
  };
  const expected = { ...common, providerId: 'providerA' };
  const wrongProvider = { ...common, providerId: 'providerB' };
  const wrongModel = { ...common, providerId: 'providerA', modelId: 'modelB' };
  const wrongAccount = { ...common, providerId: 'providerA', accountBindingId: 'workspace' };
  const wrongMode = { ...common, providerId: 'providerA', nativeModeId: 'analysis' };
  const target = {
    targetId: 'surface-personal#deep', surfaceId: 'surface-personal', key: TARGET,
  };
  assert.equal(catalogEntryForTarget([wrongProvider, expected], target), expected);
  assert.equal(catalogEntryForTarget([wrongProvider], target), undefined);
  assert.equal(catalogEntryForTarget([expected], { ...target, targetId: 'wrong#deep' }), undefined);
  // A row matching every identity axis EXCEPT one (model, account, or mode) is never authoritative.
  assert.equal(catalogEntryForTarget([wrongModel], target), undefined);
  assert.equal(catalogEntryForTarget([wrongModel, expected], target), expected);
  assert.equal(catalogEntryForTarget([wrongAccount], target), undefined);
  assert.equal(catalogEntryForTarget([wrongMode], target), undefined);
});

function rawPolicy(): unknown {
  return {
    schema_version: 1,
    providers: {
      providerA: {
        accounts: {
          personal: {
            enabled: true,
            modes: {
              research: {
                enabled: true,
                models: {
                  modelA: { enabled: true, efforts: { provider_default: false, deep: true } },
                },
              },
            },
          },
        },
      },
    },
    router: {
      planner: {
        providerId: 'providerA', accountBindingId: 'personal', nativeModeId: 'research',
        modelId: 'modelA', effortId: 'deep',
      },
      reuse_session: true,
    },
    model_notes: { refresh_target: null },
    planning_defaults: {
      max_concurrent_workers: 4,
      allowance: { unknown_behavior: 'allow_with_local_budget', reserve_percent: 10 },
    },
    autonomy: {
      dispatch_without_per_step_confirmation: true,
      max_parallel_native_turns: 4,
      max_new_assignments_per_task: 24,
      max_autonomous_native_turns_per_task: 80,
      max_retries_per_attempt: 2,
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
  };
}

test('an entry\'s operations split by their support, in catalog order, naming every operation once', () => {
  const operations = everyOperation((operation) => ({
    support: ['submit', 'collect', 'create'].includes(operation) ? 'supported'
      : ['reopen_closed_session', 'cancel'].includes(operation) ? 'unsupported' : 'unknown',
    evidence: 'policy_assessment',
  }));
  const split = operationsBySupport({ operations });
  assert.deepEqual(split.supported, ['create', 'submit', 'collect']);
  assert.deepEqual(split.unsupported, ['reopen_closed_session', 'cancel']);
  assert.deepEqual([...split.supported, ...split.unsupported, ...split.unknown].sort(), Object.keys(operations).sort());
});

test('only an entry its provider package marks as a planner serves as one', () => {
  assert.equal(servesAsPlanner({}), false, 'a mode with no planner declaration cannot plan');
  assert.equal(servesAsPlanner({ planner: true }), true);
});

test('the canonical policy is the complete snake_case schema, with no billing option to set', () => {
  const raw = rawPolicy();
  const accepted = validatePolicy(raw);
  assert.deepEqual(JSON.parse(JSON.stringify(accepted)), raw);
  assert.deepEqual(policyPermits(accepted, TARGET), { permitted: true });

  assert.throws(
    () => validatePolicy({ ...(raw as Record<string, unknown>), inference_billing: 'api_allowed' }),
    (error: unknown) => error instanceof PolicyValidationError &&
      error.message === 'policy.inference_billing is not recognized',
  );
  assert.throws(
    () => validatePolicy({ ...(raw as Record<string, unknown>), schemaVersion: 1 }),
    (error: unknown) => error instanceof PolicyValidationError && /schemaVersion/.test(error.message),
  );
});

test('policy validation names the exact failing path and returns frozen null-prototype maps', () => {
  const policy = rawPolicy() as {
    providers: { providerA: { accounts: Record<string, Record<string, unknown> & {
      modes: { research: Record<string, unknown> };
    }> } };
    router: Record<string, unknown>;
    autonomy: Record<string, unknown>;
  };
  const edited = (edit: (copy: typeof policy) => void): unknown => {
    const copy = structuredClone(policy);
    edit(copy);
    return copy;
  };
  const rejects = (value: unknown, message: RegExp): void => {
    assert.throws(() => validatePolicy(value), (error: unknown) => error instanceof PolicyValidationError &&
      message.test(error.message));
  };
  rejects(edited((copy) => { copy.providers.providerA.accounts.personal!.modes.research.extra = true; }),
    /providers\.providerA\.accounts\.personal\.modes\.research\.extra is not recognized/);
  rejects(edited((copy) => { delete copy.providers.providerA.accounts.personal!.enabled; }),
    /providers\.providerA\.accounts\.personal\.enabled is required/);
  assert.doesNotThrow(() => validatePolicy(edited((copy) => { copy.providers.providerA.accounts = {}; })));
  rejects(edited((copy) => { copy.providers.providerA.accounts = { ' ': copy.providers.providerA.accounts.personal! }; }),
    /providers\.providerA\.accounts\[" "\] key must be a non-empty string/);
  rejects(edited((copy) => { (copy.providers.providerA as { accounts: unknown }).accounts = []; }),
    /providers\.providerA\.accounts must be an object/);
  const inherited = validatePolicy(JSON.parse(JSON.stringify(policy).replace('"research"', '"constructor"'))) as
    unknown as typeof policy;
  assert.equal(Object.hasOwn(inherited.providers.providerA.accounts.personal!.modes, 'constructor'), true);
  rejects(edited((copy) => { (copy.router as { planner: unknown }).planner = 'automatic'; }),
    /router\.planner must be an object/);
  rejects(edited((copy) => { copy.autonomy.max_parallel_native_turns = 0; }),
    /autonomy\.max_parallel_native_turns must be an integer of at least 1/);
  rejects(edited((copy) => { copy.autonomy.max_retries_per_attempt = -1; }),
    /autonomy\.max_retries_per_attempt must be an integer of at least 0/);
  rejects(edited((copy) => { copy.autonomy.keep_awake_while_working = 'yes'; }),
    /autonomy\.keep_awake_while_working must be a boolean/);
  rejects(edited((copy) => { delete (copy.autonomy as { keep_awake_while_working?: boolean }).keep_awake_while_working; }),
    /autonomy\.keep_awake_while_working is required/);
  assert.equal(createDefaultPolicy().autonomy.keep_awake_while_working, true);
  for (const minutes of [0, 1_441, 2.5]) {
    rejects(edited((copy) => { copy.autonomy.max_native_turn_minutes = minutes; }),
      /autonomy\.max_native_turn_minutes must be an integer from 1 through 1440/);
  }

  const accepted = validatePolicy(policy) as unknown as { providers: Record<string, unknown> };
  assert.equal(Object.getPrototypeOf(accepted.providers), null);
  assert.equal(accepted.providers.constructor, undefined, 'provider lookups never resolve inherited members');
  assert.ok(Object.isFrozen(accepted.providers.providerA));
});

test('effort booleans are explicit denies and missing effort entries fail closed', () => {
  const accepted = validatePolicy(rawPolicy());
  assert.equal(policyPermits(accepted, { ...TARGET, effortId: 'provider_default' }).permitted, false);
  assert.equal(policyPermits(accepted, { ...TARGET, effortId: 'unlisted' }).permitted, false);
});

test('policyPermits fails closed on disabled ancestors and non-bound accounts', () => {
  // An account explicitly disabled at the ancestor level is denied even when its descendants are all enabled.
  const accountOff = rawPolicy() as { providers: { providerA: { accounts: { personal: { enabled: boolean } } } } };
  accountOff.providers.providerA.accounts.personal.enabled = false;
  const accountDecision = policyPermits(validatePolicy(accountOff), TARGET);
  assert.equal(accountDecision.permitted, false);
  assert.match(accountDecision.reason ?? '', /account binding .* is disabled/);

  // A model explicitly disabled is denied even when its effort remains enabled.
  const modelOff = rawPolicy() as {
    providers: { providerA: { accounts: { personal: { modes: { research: { models: { modelA: { enabled: boolean } } } } } } } };
  };
  modelOff.providers.providerA.accounts.personal.modes.research.models.modelA.enabled = false;
  const modelDecision = policyPermits(validatePolicy(modelOff), TARGET);
  assert.equal(modelDecision.permitted, false);
  assert.match(modelDecision.reason ?? '', /model .* is disabled/);

  // A target requesting an account the provider does not permit is denied.
  const accepted = validatePolicy(rawPolicy());
  const intruder = policyPermits(accepted, { ...TARGET, accountBindingId: 'different-account' });
  assert.equal(intruder.permitted, false);
  assert.match(intruder.reason ?? '', /account binding .* is not permitted/);
});

const ENTRY = {
  surfaceId: 'surface-personal',
  providerId: 'providerA',
  accountBindingId: 'personal',
  nativeModeId: 'research',
  modelId: 'modelA',
  effortIds: ['provider_default', 'deep'],
  operations: everyOperation((operation) => ({
    support: operation === 'submit' ? 'supported' as const : 'unknown' as const, evidence: 'policy_assessment' as const,
  })),
  source: 'maintainer_experiment' as const,
  confidence: 'medium' as const,
  timestamp: '2026-09-19T00:00:00.000Z',
};

test('eligibility asks three questions of each target: allowed, supported, and available now', () => {
  // Policy permits BOTH selectable efforts so the effort pin (not the policy filter) is what narrows below.
  const permitBothEfforts = rawPolicy() as {
    providers: { providerA: { accounts: { personal: {
      modes: { research: { models: { modelA: { efforts: Record<string, boolean> } } } };
    } } } };
  };
  permitBothEfforts.providers.providerA.accounts.personal.modes.research.models.modelA.efforts = {
    provider_default: true, deep: true,
  };
  const base = { targets: [{ entry: ENTRY }], policy: validatePolicy(permitBothEfforts) };
  const reasonOf = (result: ReturnType<typeof resolveEligibility>) => {
    assert.equal(result.eligible.length, 0);
    return result.excluded[0]?.reason ?? '';
  };

  assert.deepEqual(resolveEligibility(base).eligible.map(({ key }) => key.effortId), ['provider_default', 'deep']);
  // The pin selects a strict subset of the policy-permitted efforts, so provider_default must be narrowed out.
  const pinned = resolveEligibility({ ...base, task: { pinEfforts: ['deep'] } });
  assert.deepEqual(pinned.eligible.map(({ key }) => key.effortId), ['deep']);

  // Allowed: the policy, the workspace's participation and the task's pins.
  assert.match(reasonOf(resolveEligibility({
    ...base, policy: validatePolicy(rawPolicy()), task: { pinEfforts: ['provider_default'] },
  })), /policy permits no effort/);
  // Supported: every operation the turn needs, as the provider package declares it.
  assert.match(reasonOf(resolveEligibility({ ...base, task: { requiredOps: ['submit', 'collect'] } })),
    /operation "collect" is not supported/);
  // Available: the account's latest check found it signed in and billed to its subscription.
  assert.equal(reasonOf(resolveEligibility({ ...base, targets: [{ entry: ENTRY, unavailable: 'why it is out' }] })),
    'its account is not available now: why it is out', 'with why, as the account\'s latest check gave it');
});

test('unknown and missing operation capability fail closed in eligibility', () => {
  const result = resolveEligibility({
    targets: [{ entry: { ...ENTRY, effortIds: ['deep'], operations: unknownOperations() } }],
    policy: validatePolicy(rawPolicy()),
    task: { requiredOps: ['submit'] },
  });
  assert.equal(result.eligible.length, 0);
  assert.match(result.excluded[0]?.reason ?? '', /not supported/);
});

// A chat handed a step's files inline supports workspace read and write and never reaches the folder, so a task that
// must write in the workspace folder is offered only a target that reaches it.
test('a task that must write in the workspace folder is offered only a target that reaches it', () => {
  const writes = everyOperation((operation) => ({
    support: ['submit', 'workspace_read', 'workspace_write'].includes(operation) ? 'supported' as const : 'unknown' as const,
    evidence: 'policy_assessment' as const,
  }));
  const eligibleFor = (liveWorkspace: boolean | undefined) => resolveEligibility({
    targets: [{ entry: { ...ENTRY, effortIds: ['deep'], operations: writes,
      ...liveWorkspace === undefined ? {} : { liveWorkspace } } }],
    policy: validatePolicy(rawPolicy()), task: { requiredOps: ['workspace_write'] },
  }).eligible.length;
  assert.equal(eligibleFor(true), 1);
  assert.equal(eligibleFor(false), 0);
  assert.equal(eligibleFor(undefined), 0);
  // Reaching the folder is reading and writing there, as a turn is bound to the folder's tools: a live mode that
  // writes but cannot read does not reach it.
  const writesOnly = everyOperation((operation) => ({
    support: ['submit', 'workspace_write'].includes(operation) ? 'supported' as const : 'unsupported' as const,
    evidence: 'policy_assessment' as const,
  }));
  assert.equal(resolveEligibility({
    targets: [{ entry: { ...ENTRY, effortIds: ['deep'], operations: writesOnly, liveWorkspace: true } }],
    policy: validatePolicy(rawPolicy()), task: { requiredOps: ['workspace_write'] },
  }).eligible.length, 0);
});

test('policy tree edits use the canonical policy shape and enable every explicit ancestor', () => {
  const current = validatePolicy(rawPolicy());
  const account = { providerId: 'new-provider', accountBindingId: 'new-account' };
  const updated = updatePolicyToggle(current, {
    ...account, nativeModeId: 'research', modelId: 'model-pro', effortId: 'high',
  }, true);

  assert.equal(policyToggleState(updated, account), true);
  assert.equal(policyToggleState(updated, { ...account, nativeModeId: 'research' }), true);
  assert.equal(policyToggleState(updated, { ...account, nativeModeId: 'research', modelId: 'model-pro' }), true);
  assert.equal(policyToggleState(updated, {
    ...account, nativeModeId: 'research', modelId: 'model-pro', effortId: 'high',
  }), true);
  assert.deepEqual(Object.keys(updated.providers['new-provider']?.accounts ?? {}), ['new-account']);
  assert.equal(current.providers['new-provider'], undefined, 'the prior immutable policy is not mutated');
  assert.doesNotThrow(() => validatePolicy(updated));
});

test('policy tree edits switch exact accounts without retaining incompatible descendants', () => {
  const current = validatePolicy(rawPolicy());
  assert.equal(policyToggleState(current, {
    providerId: 'providerA', accountBindingId: 'different-account', nativeModeId: 'research',
  }), false);
  const switched = updatePolicyToggle(current, {
    providerId: 'providerA', accountBindingId: 'different-account', nativeModeId: 'analysis',
    modelId: 'modelB', effortId: 'medium',
  }, true);
  assert.deepEqual(Object.keys(switched.providers.providerA?.accounts ?? {}), ['different-account'],
    'without a known account kind, another account replaces the permitted one');
  assert.equal(switched.providers.providerA?.accounts['different-account']?.modes.research, undefined);
  assert.equal(policyToggleState(switched, {
    providerId: 'providerA', accountBindingId: 'different-account', nativeModeId: 'analysis',
    modelId: 'modelB', effortId: 'medium',
  }), true);
  assert.equal(policyPermits(switched, TARGET).permitted, false);

  const deep = { providerId: 'providerA', accountBindingId: 'personal', nativeModeId: 'research', modelId: 'modelA' };
  const updated = updatePolicyToggle(current, { ...deep, effortId: 'deep' }, false);
  assert.equal(policyToggleState(updated, { ...deep, effortId: 'deep' }), false);
  assert.equal(policyToggleState(updated, { providerId: 'providerA', accountBindingId: 'personal', nativeModeId: 'research' }),
    true);
});

test('a provider permits one browser account and one official client together, each with its own tree', () => {
  const kinds: Record<string, BindingMethod> = {
    'account:web-one': 'browser', 'account:web-two': 'browser', 'client:cli': 'official_client',
  };
  const kindOf = (accountBindingId: string): BindingMethod | undefined => kinds[accountBindingId];
  const web = { providerId: 'openai', accountBindingId: 'account:web-one', nativeModeId: 'chat', modelId: 'm', effortId: 'e' };
  const cli = { providerId: 'openai', accountBindingId: 'client:cli', nativeModeId: 'coding_agent', modelId: 'm', effortId: 'e' };
  const both = updatePolicyToggle(updatePolicyToggle(createDefaultPolicy(), web, true, kindOf), cli, true, kindOf);
  assert.equal(policyPermits(both, web).permitted, true, 'the browser account stays permitted');
  assert.equal(policyPermits(both, cli).permitted, true);
  assert.equal(policyPermits(both, { ...cli, nativeModeId: 'chat' }).permitted, false,
    'a mode enabled for one account is not enabled for the other');
  assert.deepEqual(accountKindConflicts(both, kindOf), []);

  // A second browser account replaces the first, keeping the official client and starting from an empty tree.
  const other = { ...web, accountBindingId: 'account:web-two' };
  const replaced = updatePolicyToggle(both, { ...other, nativeModeId: 'work' }, true, kindOf);
  assert.deepEqual(Object.keys(replaced.providers.openai?.accounts ?? {}).sort(), ['account:web-two', 'client:cli']);
  assert.equal(policyPermits(replaced, web).permitted, false);
  assert.equal(policyPermits(replaced, other).permitted, false, 'the new account does not inherit the old tree');
  assert.equal(policyPermits(replaced, cli).permitted, true);

  // Bulk enable follows the same rule.
  const bulk = enableDeclaredSet(both, 'openai', [other], kindOf);
  assert.deepEqual(Object.keys(bulk.providers.openai?.accounts ?? {}).sort(), ['account:web-two', 'client:cli']);

  // Written by hand, two accounts of one kind, or of a kind nobody can tell, are named as conflicts.
  const hand = JSON.parse(JSON.stringify(both)) as { providers: { openai: { accounts: Record<string, unknown> } } };
  hand.providers.openai.accounts['account:web-two'] = hand.providers.openai.accounts['client:cli'];
  delete hand.providers.openai.accounts['client:cli'];
  assert.match(accountKindConflicts(validatePolicy(hand), kindOf).join('\n'), /openai.*\(browser\)/);
  assert.match(accountKindConflicts(both, () => undefined).join('\n'), /openai/);
  assert.match(accountKindConflicts(both, (binding) => binding === 'client:cli' ? undefined : kindOf(binding)).join('\n'),
    /"client:cli" \(no recorded connection\)/, 'one account of a kind nobody can tell is a conflict too');
});

test('a provider permits at most two accounts', () => {
  const three = rawPolicy() as { providers: { providerA: { accounts: Record<string, unknown> } } };
  const personal = three.providers.providerA.accounts.personal;
  Object.assign(three.providers.providerA.accounts, { second: personal, third: personal });
  assert.throws(() => validatePolicy(three), /providers\.providerA\.accounts permits at most two accounts/);
});

test('a provider saved with no accounts map, in a single-account shape, is rejected, not reshaped', () => {
  const singleAccount = rawPolicy() as { providers: Record<string, unknown> };
  singleAccount.providers = { providerA: { enabled: true, account_ref: 'personal', modes: {} } };
  assert.throws(() => validatePolicy(singleAccount), /providers\.providerA\.(accounts is required|(enabled|account_ref|modes) is not recognized)/);
});

test('first launch has a complete disabled-by-default policy instead of an invalid blank document', () => {
  const policy = createDefaultPolicy();
  assert.doesNotThrow(() => validatePolicy(policy));
  assert.deepEqual(Object.keys(policy.providers), []);
  assert.equal(policy.router.planner, null);
  assert.equal('inference_billing' in policy, false, 'subscriptions only: there is no billing option');
});

test('enabling exact efforts never chooses a planner', () => {
  const first = updatePolicyToggle(createDefaultPolicy(), {
    providerId: 'openai', accountBindingId: 'account-one', nativeModeId: 'work',
    modelId: 'model-one', effortId: 'high',
  }, true);
  assert.equal(first.router.planner, null);

  const second = updatePolicyToggle(first, {
    providerId: 'anthropic', accountBindingId: 'account-two', nativeModeId: 'cowork',
    modelId: 'model-two', effortId: 'medium',
  }, true);
  assert.equal(second.router.planner, null);
});

test('bulk enable turns on every declared exact target of one provider account in a single edit', () => {
  const key = (nativeModeId: string, modelId: string, effortId: string, accountBindingId = 'personal') => ({
    providerId: 'openai', accountBindingId, nativeModeId, modelId, effortId,
  });
  const declared = [
    key('coding_agent', 'provider_default', 'provider_default'),
    key('coding_agent', 'gpt-x', 'high'),
    key('chat', 'provider_default', 'provider_default'),
    { ...key('chat', 'other', 'other'), providerId: 'anthropic' },
  ];
  const updated = enableDeclaredSet(createDefaultPolicy(), 'openai', declared);
  for (const target of declared.slice(0, 3)) assert.equal(policyPermits(updated, target).permitted, true);
  assert.equal(updated.providers.anthropic, undefined, 'another provider is untouched');
  assert.throws(() => enableDeclaredSet(createDefaultPolicy(), 'openai', [
    key('chat', 'm', 'e'), key('chat', 'm', 'e', 'work'),
  ]), /one account/);
  assert.throws(() => enableDeclaredSet(createDefaultPolicy(), 'openai', []), /no declared targets/);
});

test('bulk enable ignores another provider\'s entries that share the account binding id', () => {
  const shared = { accountBindingId: 'personal', modelId: 'provider_default', effortId: 'provider_default' };
  const before = updatePolicyToggle(createDefaultPolicy(), { ...shared, providerId: 'anthropic', nativeModeId: 'chat' }, true);
  const updated = enableDeclaredSet(before, 'openai', [
    { ...shared, providerId: 'openai', nativeModeId: 'coding_agent' },
    { ...shared, providerId: 'anthropic', nativeModeId: 'cowork' },
  ]);
  assert.deepEqual(updated.providers.anthropic, before.providers.anthropic);
  assert.equal(policyPermits(updated, { ...shared, providerId: 'openai', nativeModeId: 'coding_agent' }).permitted, true);
  assert.equal(policyPermits(updated, { ...shared, providerId: 'openai', nativeModeId: 'cowork' }).permitted, false);
  assert.equal(policyPermits(updated, { ...shared, providerId: 'anthropic', nativeModeId: 'cowork' }).permitted, false);
});

test('a profile_overrides key is rejected like any unknown policy field', () => {
  const withOverrides = { ...structuredClone(createDefaultPolicy()), profile_overrides: { openai: { models: {} } } };
  assert.throws(() => validatePolicy(withOverrides), /profile_overrides/);
});

test('a toggle for an id named like an Object.prototype member edits only the policy', () => {
  for (const providerId of ['__proto__', 'constructor', 'toString']) {
    const next = updatePolicyToggle(createDefaultPolicy(), { providerId, accountBindingId: providerId }, true);
    assert.equal(Object.hasOwn(next.providers, providerId), true, providerId);
    assert.equal(Object.hasOwn(next.providers[providerId]!.accounts, providerId), true, providerId);
    assert.equal(next.providers[providerId]?.accounts[providerId]?.enabled, true, providerId);
    assert.equal(Object.hasOwn(Object.prototype, 'enabled'), false, providerId);
    assert.equal(Object.hasOwn(Object.prototype, 'accounts'), false, providerId);
    assert.equal(Object.hasOwn(Object, 'accounts'), false, providerId);
  }
});
