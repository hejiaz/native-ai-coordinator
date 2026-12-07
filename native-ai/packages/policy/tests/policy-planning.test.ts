import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDefaultPolicy,
  taskPlanningPreferencesFromPolicy,
  validatePolicy,
  validateTaskPlanningPreferences,
} from '../src/index.ts';

test('the canonical version 1 policy sets no planner until the user chooses one, and new tasks start with two seats '
  + 'working at once and the allowance posture', () => {
  const policy = createDefaultPolicy();
  assert.equal(policy.schema_version, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(policy.router)), { planner: null, reuse_session: true });
  assert.deepEqual(JSON.parse(JSON.stringify(policy.model_notes)), { refresh_target: null },
    'no chat refreshes the model notes until the user sets one');
  assert.deepEqual(JSON.parse(JSON.stringify(policy.planning_defaults)), {
    max_concurrent_workers: 2, allowance: { unknown_behavior: 'allow_with_local_budget', reserve_percent: 10 },
  }, 'no preset and no planning setting nothing reads');
  assert.doesNotThrow(() => validatePolicy(policy));
});

test('the policy holds no planning preset and no setting nothing reads', () => {
  const policy = createDefaultPolicy();
  const removed: Array<[string, string, unknown]> = [
    ['planning_defaults', 'preset', 'auto'], ['planning_defaults', 'optimization', 'balanced'],
    ['planning_defaults', 'review_policy', 'planner_selected'], ['planning_defaults', 'vendor_diversity', 'allow'],
    ['planning_defaults', 'response_time_preference', 'normal'], ['', 'new_catalog_entries', 'disabled_until_enabled'],
    ['', 'inference_billing', 'subscription_only'], ['autonomy', 'on_budget_exhaustion', 'pause_and_report'],
    ['efficiency', 'handoff', 'filesystem_references'], ['efficiency', 'send_cache_warming_messages', false],
    ['permissions', 'local_reads', 'within_project_grant'],
    ['permissions', 'local_writes', 'within_preapproved_assignment_scope'],
    ['permissions', 'computer_use', 'per_native_session_grant'],
  ];
  for (const [section, field, value] of removed) {
    const raw = JSON.parse(JSON.stringify(policy)) as Record<string, Record<string, unknown>>;
    if (section) raw[section]![field] = value; else (raw as Record<string, unknown>)[field] = value;
    const path = section ? `${section}.${field}` : field;
    assert.throws(() => validatePolicy(raw), { message: `policy.${path} is not recognized` }, path);
  }
});

test('a new task may take 100 turns by default, planner turns included, and the user may set another limit', () => {
  // A task handed across several products spends a planner turn around every worker turn, so a few-turn default
  // would pause the first real task.
  const policy = createDefaultPolicy();
  assert.equal(policy.autonomy.max_autonomous_native_turns_per_task, 100);
  assert.equal(taskPlanningPreferencesFromPolicy(policy).maxNativeTurns, 100, 'each new task starts with it');
  const raised = validatePolicy({ ...policy, autonomy: { ...policy.autonomy, max_autonomous_native_turns_per_task: 400 } });
  assert.equal(taskPlanningPreferencesFromPolicy(raised).maxNativeTurns, 400, 'the limit is the user\'s to set');
});

test('a new task may open 20 worker assignments by default, and the user may set another limit', () => {
  // Research, implementation and review in three products are three assignments, so a default of 2 would pause the
  // task.
  const policy = createDefaultPolicy();
  assert.equal(policy.autonomy.max_new_assignments_per_task, 20);
  const raised = validatePolicy({ ...policy, autonomy: { ...policy.autonomy, max_new_assignments_per_task: 50 } });
  assert.equal(raised.autonomy.max_new_assignments_per_task, 50, 'the limit is the user\'s to set');
});

test('the planner is one exact target the user sets, each new task starts with it, and nothing chooses one instead',
  () => {
  const policy = createDefaultPolicy();
  const chat = {
    providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'chat', modelId: 'gpt', effortId: 'high',
  };
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
  assert.equal(taskPlanningPreferencesFromPolicy(policy).planner, null, 'with none set, a new task has none');
  const chosen = validatePolicy({ ...policy, router: { ...policy.router, planner: chat } });
  assert.deepEqual(plain(chosen.router.planner), chat);
  assert.deepEqual(plain(taskPlanningPreferencesFromPolicy(chosen).planner), chat,
    'a task starts from the planner the user set, unchanged');
  assert.throws(() => validatePolicy({ ...policy, router: { ...policy.router, planner: { providerId: 'openai' } } }),
    /router\.planner/);
  assert.throws(() => validatePolicy({ ...policy, router: { ...policy.router, planner: {
    provider: 'openai', account: 'account:one', mode: 'chat', model: 'gpt', effort: 'high',
  } } }), /router\.planner\.providerId is required/, 'no second set of names');
  assert.throws(() => validatePolicy({ ...policy, router: {
    selection: { mode: 'auto' }, fallback: 'another_enabled_native_target', reuse_session: true,
  } }), /router/, 'no automatic choice and no fallback');
});

test('noncanonical policy shapes are rejected without conversion', () => {
  const canonical = createDefaultPolicy();
  assert.throws(() => validatePolicy({ ...canonical, schema_version: 2 }), /schema_version/);
  assert.throws(() => validatePolicy({
    schema_version: 1,
    providers: {},
    router: {
      preferred_target: { provider: 'openai', mode: 'work', model: 'model', effort: 'high' },
      fallback: 'another_enabled_native_target', reuse_session: true,
    },
    autonomy: {
      dispatch_without_per_step_confirmation: true, max_parallel_native_turns: 2,
      max_new_assignments_per_task: 4, max_autonomous_native_turns_per_task: 8,
      max_retries_per_attempt: 1,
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
  }), /planning_defaults|router/);
});

test('planning defaults reject unbounded concurrency and invalid reserve percentages', () => {
  const policy = createDefaultPolicy();
  assert.throws(() => validatePolicy({
    ...policy, planning_defaults: { ...policy.planning_defaults, max_concurrent_workers: 0 },
  }), /max_concurrent_workers/);
  assert.throws(() => validatePolicy({
    ...policy,
    planning_defaults: {
      ...policy.planning_defaults,
      allowance: { ...policy.planning_defaults.allowance, reserve_percent: 101 },
    },
  }), /reserve_percent/);
});

test('a policy is rejected when the task preferences it derives would be rejected at task creation', () => {
  const policy = createDefaultPolicy();
  for (const turns of [0, 10_001]) {
    assert.throws(() => validatePolicy({
      ...policy, autonomy: { ...policy.autonomy, max_autonomous_native_turns_per_task: turns },
    }), /autonomy\.max_autonomous_native_turns_per_task/);
  }
  assert.throws(() => validatePolicy({
    ...policy,
    router: { ...policy.router, planner: {
      providerId: 'p'.repeat(513), accountBindingId: 'a', nativeModeId: 'm', modelId: 'x', effortId: 'e',
    } },
  }), /providerId/);
});

test('task planning preferences use one canonical conversion and validation path', () => {
  const preferences = taskPlanningPreferencesFromPolicy(createDefaultPolicy());
  assert.equal(preferences.maxConcurrentWorkers, 2);
  assert.equal(preferences.maxNativeTurns, createDefaultPolicy().autonomy.max_autonomous_native_turns_per_task);
  assert.equal(preferences.planner, null);
  assert.deepEqual(preferences.preferredTargetIds, []);
  assert.deepEqual(validateTaskPlanningPreferences(preferences), preferences);
  assert.throws(() => validateTaskPlanningPreferences({ ...preferences, maxConcurrentWorkers: 0 }),
    /maxConcurrentWorkers/);
  assert.throws(() => validateTaskPlanningPreferences({ ...preferences, planner: {} }), /planner/);
  assert.throws(() => validateTaskPlanningPreferences({
    ...preferences, planner: { selection: { mode: 'auto' }, fallback: 'pause_and_report' },
  }), /planner/, 'no automatic choice and no fallback');
});
