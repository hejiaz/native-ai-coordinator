import assert from 'node:assert/strict';
import test from 'node:test';

import { createDefaultPolicy, policyFieldDomain, type UserPolicy } from '@native-ai/policy/policy';

import { POLICY_FORM_FIELDS, policyFormValue, withPolicyFormValue } from '../renderer/policy-view-model.ts';

/** Every leaf of a policy, as a path of keys. */
function leaves(value: unknown, path: string[] = []): string[][] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [path];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, [...path, key]));
}

/** Settings that already have a form: the provider tree, the planner's and the refresh's chat lists, keep-awake and
 * turn minutes. */
const FORMED = ['providers', 'router.planner', 'model_notes.refresh_target', 'autonomy.keep_awake_while_working',
  'autonomy.max_native_turn_minutes'];

test('every policy setting the owner may change has a form field, so none is left to the JSON editor alone', () => {
  const editable = leaves(createDefaultPolicy())
    .filter((path) => !FORMED.some((formed) => path.join('.') === formed || path.join('.').startsWith(`${formed}.`)))
    .filter((path) => policyFieldDomain(path).kind !== 'fixed').map((path) => path.join('.'));
  assert.deepEqual(POLICY_FORM_FIELDS.map(({ path }) => path.join('.')).sort(), editable.sort());
  assert.ok(editable.includes('router.reuse_session'));
  assert.ok(editable.includes('planning_defaults.allowance.reserve_percent'));
  assert.ok(editable.includes('efficiency.avoid_unchanged_uploads'));
  assert.ok(!editable.includes('permissions.external_mutations'), 'a fixed setting needs no form');
  for (const { label } of POLICY_FORM_FIELDS) assert.ok(label.length > 0 && !label.includes('_'), label);
});

test('each form field takes exactly the values its policy schema allows', () => {
  const domain = (path: string) => policyFieldDomain(path.split('.'));
  assert.deepEqual(domain('router.reuse_session'), { kind: 'toggle' });
  assert.deepEqual(domain('planning_defaults.allowance.reserve_percent'), { kind: 'whole', min: 0, max: 100 });
  assert.deepEqual(domain('planning_defaults.max_concurrent_workers'), { kind: 'whole', min: 1, max: 32 });
  assert.deepEqual(domain('planning_defaults.allowance.unknown_behavior'),
    { kind: 'choice', options: ['allow_with_local_budget', 'require_known'] });
  assert.deepEqual(domain('permissions.external_mutations'), { kind: 'fixed' });
});

test('a form field reads and writes its own setting only, and an out-of-range value is refused', () => {
  const policy: UserPolicy = createDefaultPolicy();
  const field = (path: string) => POLICY_FORM_FIELDS.find((candidate) => candidate.path.join('.') === path)!;
  const reserve = field('planning_defaults.allowance.reserve_percent');
  assert.equal(policyFormValue(policy, reserve), 10);
  const edited = withPolicyFormValue(policy, reserve, 25);
  assert.equal(edited.planning_defaults.allowance.reserve_percent, 25);
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
  assert.deepEqual(plain({ ...edited, planning_defaults: policy.planning_defaults }), plain(policy),
    'nothing else moves');
  assert.equal(policy.planning_defaults.allowance.reserve_percent, 10, 'the given policy is not changed');
  assert.throws(() => withPolicyFormValue(policy, reserve, 101), /reserve_percent/);
  const reuse = field('router.reuse_session');
  assert.equal(withPolicyFormValue(policy, reuse, false).router.reuse_session, false);
  assert.throws(() => withPolicyFormValue(policy, reuse, 'no'), /reuse_session/);
});
