import assert from 'node:assert/strict';
import test from 'node:test';

import { allowanceTargets } from '../main/coordinator/resource-coverage.ts';

const target = (effortId: string, accountBindingId = 'account:one') => ({
  targetId: `${accountBindingId}/openai/codex/gpt#${effortId}`, surfaceId: `${accountBindingId}/openai/codex/gpt`,
  key: { providerId: 'openai', accountBindingId },
});
const targets = [target('low'), target('high')];

const resource = {
  resourceId: 'resource:one', providerId: 'openai', accountBindingId: 'account:one',
  quotaScopeId: 'account:one', quotaPoolId: 'pool:one', surfaceIds: ['account:one/openai/codex/gpt'], state: 'fresh' as const,
  ordinaryUsageAllowed: true, planLabel: 'Plus', remainingPercent: 60,
  source: 'native_control_protocol', confidence: 'reported' as const,
  observedAt: '2026-09-20T00:00:00.000Z',
};

test('a resource refreshes on its lowest covered target, and its account needs no separate check', () => {
  assert.deepEqual(allowanceTargets([resource], targets),
    { refreshTargetIds: ['account:one/openai/codex/gpt#high'], accountChecks: [] });
});

test('a surface scope is never borrowed across provider or account identity', () => {
  assert.deepEqual(allowanceTargets([{ ...resource, surfaceIds: ['account:other/openai/codex/gpt'] }], targets),
    { refreshTargetIds: [undefined], accountChecks: [targets[1]] });

  // Isolate the provider-identity axis: keep accountBindingId and surface matching so only
  // providerId differs. A resource on a different provider must neither resolve a refresh
  // target nor cover the openai targets, otherwise a surface scope would be borrowed across
  // provider identity.
  assert.deepEqual(allowanceTargets([{ ...resource, providerId: 'anthropic' }], targets),
    { refreshTargetIds: [undefined], accountChecks: [targets[1]] });
});

test('an account without a resource is checked once, on its lowest target, however far down the catalog', () => {
  const others = [target('max', 'account:two'), target('a', 'account:two'), target('b', 'account:three')];
  assert.deepEqual(allowanceTargets([], [...others, ...targets]).accountChecks.map(({ targetId, key }) =>
    [key.accountBindingId, targetId]), [
    ['account:one', 'account:one/openai/codex/gpt#high'],
    ['account:three', 'account:three/openai/codex/gpt#b'],
    ['account:two', 'account:two/openai/codex/gpt#a'],
  ]);
});
