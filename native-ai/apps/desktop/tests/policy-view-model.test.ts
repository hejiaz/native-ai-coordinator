import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultPolicy, type UserPolicy } from '@native-ai/policy/policy';
import type { DesktopAppState } from '../renderer/controller.ts';
import type { SeatIdentity } from '../shared/contracts.ts';
import { seatIdentity } from './canonical-fixtures.ts';
import {
  parsedPolicy,
  plannerKey,
  plannerTargets,
  refreshTargets,
  targetIdForKey,
} from '../renderer/policy-view-model.ts';

type Target = NonNullable<DesktopAppState['connections']>['targets'][number];

function target({
  targetId = 'openai/chat/default#provider_default', providerId = 'openai', accountBindingId = 'account:one',
  nativeModeId = 'chat', modelId = 'provider_default', effortId = 'provider_default', ...overrides
}: Partial<SeatIdentity> & Partial<Omit<Target, 'identity'>> = {}): Target {
  return {
    identity: seatIdentity({ targetId, providerId, accountBindingId, nativeModeId, modelId, effortId }),
    surfaceId: 'openai/chat/default', availability: 'available',
    policyStatus: 'enabled', plans: true, searchesWeb: true, reachesWorkspace: false,
    supportedOperations: ['workspace_read', 'workspace_write'],
    settingEvidence: 'maintainer_experiment', confidence: 'high',
    ...overrides,
  };
}

// The planner helpers only read `state.connections?.targets`; wrap targets in the minimal
// state container they consume.
function stateWith(targets: Target[]): DesktopAppState {
  return { view: 'onboarding', busy: false, policyDraft: '', connections: { revision: 1, connections: [], targets } } as unknown as DesktopAppState;
}

test('plannerKey maps catalog identity onto the exact key a planner is held by', () => {
  assert.deepEqual(plannerKey(target({
    providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'chat', modelId: 'm1', effortId: 'e1',
  })), { providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'chat', modelId: 'm1', effortId: 'e1' });
});

// A policy draft that enables exactly openai/account:one/chat/m1/e1.
function enablingDraft(): UserPolicy {
  const policy = structuredClone(createDefaultPolicy());
  policy.providers.openai = { accounts: { 'account:one': {
    enabled: true,
    modes: { chat: { enabled: true, models: { m1: { enabled: true, efforts: { e1: true } } } } },
  } } };
  return policy;
}

test('the planner may be any chat or official client that can plan, is available, and the policy draft permits',
  () => {
  const chosen = { modelId: 'm1', effortId: 'e1' };
  const ids = (targets: Target[], policy = enablingDraft()) =>
    plannerTargets(stateWith(targets), policy).map(({ identity }) => identity.targetId);
  assert.deepEqual(ids([target({ ...chosen, targetId: 'T' })]), ['T']);
  for (const ineligible of [
    target({ ...chosen, modelId: 'm2' }),
    target({ ...chosen, availability: 'unavailable' }),
    target({ ...chosen, plans: false }),
  ]) assert.deepEqual(ids([ineligible]), []);
  // Enabled only in the draft: the saved status still says disabled, yet the draft being edited permits it.
  assert.deepEqual(ids([target({ ...chosen, targetId: 'T', policyStatus: 'disabled' })]), ['T']);
  // Disabled in the draft: a saved 'enabled' status no longer qualifies.
  assert.deepEqual(ids([target({ ...chosen, policyStatus: 'enabled' })], createDefaultPolicy()), []);
});

// The chat set to refresh the model notes also plans the refresh (owner, 2026-11-17), so DeepSeek Search, which searches
// the web but cannot plan, would pause the refresh with no planner.
test('the refresh may be set to a chat that both searches the web and can plan, and the draft permits', () => {
  const chosen = { modelId: 'm1', effortId: 'e1' };
  const ids = (targets: Target[]) =>
    refreshTargets(stateWith(targets), enablingDraft()).map(({ identity }) => identity.targetId);
  assert.deepEqual(ids([target({ ...chosen, targetId: 'T' })]), ['T']);
  for (const ineligible of [target({ ...chosen, plans: false }), target({ ...chosen, searchesWeb: false })]) {
    assert.deepEqual(ids([ineligible]), []);
  }
});

test('targetIdForKey resolves an exact identity match and rejects any single-field mismatch', () => {
  const state = stateWith([target({
    targetId: 'T-match', providerId: 'openai', accountBindingId: 'account:one',
    nativeModeId: 'chat', modelId: 'm1', effortId: 'e1',
  })]);
  const identity = { providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'chat',
    modelId: 'm1', effortId: 'e1' };
  assert.equal(targetIdForKey(state, identity), 'T-match');
  for (const field of ['providerId', 'accountBindingId', 'nativeModeId', 'modelId', 'effortId'] as const) {
    assert.equal(targetIdForKey(state, { ...identity, [field]: 'wrong' }), '');
  }
});

test('parsedPolicy round-trips valid policy JSON and rejects malformed or non-policy input', () => {
  const policy = createDefaultPolicy();
  assert.deepEqual(parsedPolicy(JSON.stringify(policy)), policy);
  assert.equal(parsedPolicy('not json'), undefined);
  assert.equal(parsedPolicy('{"foo":1}'), undefined);
  // A repeated key is refused, as main refuses it at save, rather than the last one silently winning.
  const repeated = JSON.stringify(policy).replace('{', `{"schema_version":${policy.schema_version},`);
  assert.equal(JSON.parse(repeated).schema_version, policy.schema_version, 'JSON.parse alone takes the last one');
  assert.equal(parsedPolicy(repeated), undefined);
});
