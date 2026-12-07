import assert from 'node:assert/strict';
import test from 'node:test';

import type { DesktopAppState } from '../renderer/controller.ts';
import { groupPolicyTargets } from '../renderer/policy-tree-model.ts';
import { seatIdentity } from './canonical-fixtures.ts';

type Target = NonNullable<DesktopAppState['connections']>['targets'][number];

test('policy tree keeps same-provider accounts as distinct stable branches', () => {
  const target = (accountBindingId: string): Target => ({
    identity: seatIdentity({ targetId: `openai/chat/default#${accountBindingId}`, providerId: 'openai',
      accountBindingId, nativeModeId: 'chat', modelId: 'model', effortId: 'high' }),
    surfaceId: `openai/chat/${accountBindingId}`, availability: 'available', policyStatus: 'disabled', plans: false,
    searchesWeb: false, reachesWorkspace: false, supportedOperations: ['submit'],
    settingEvidence: 'maintainer_experiment', confidence: 'high',
  });

  const grouped = groupPolicyTargets([target('account:personal'), target('account:work')]);

  assert.deepEqual(grouped.map(({ key, id, accountBindingId }) => ({ key, id, accountBindingId })), [{
    key: 'openai\0account:personal', id: 'openai', accountBindingId: 'account:personal',
  }, {
    key: 'openai\0account:work', id: 'openai', accountBindingId: 'account:work',
  }]);
});

test('policy tree buckets distinct models and accumulates efforts within one mode/account', () => {
  const target = (modelId: string, effortId: string): Target => ({
    identity: seatIdentity({ targetId: `openai/chat/${modelId}/${effortId}`, providerId: 'openai',
      accountBindingId: 'account:personal', nativeModeId: 'chat', modelId, effortId }),
    surfaceId: `openai/chat/${modelId}/${effortId}`, availability: 'available', policyStatus: 'disabled', plans: false,
    searchesWeb: false, reachesWorkspace: false, supportedOperations: ['submit'],
    settingEvidence: 'maintainer_experiment', confidence: 'high',
  });

  // Two distinct models plus a second effort on the first model, all under one provider/account/mode.
  const grouped = groupPolicyTargets([
    target('gpt-a', 'high'), target('gpt-b', 'high'), target('gpt-a', 'low'),
  ]);

  // Everything collapses into a single provider/account key with one mode.
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].modes.length, 1);
  const mode = grouped[0].modes[0];
  assert.equal(mode.id, 'chat');

  // The model match in groupPolicyTargets must produce two distinct model branches, not one merged branch.
  assert.deepEqual(mode.models.map(({ id }) => id), ['gpt-a', 'gpt-b']);

  const modelA = mode.models.find(({ id }) => id === 'gpt-a');
  const modelB = mode.models.find(({ id }) => id === 'gpt-b');
  assert.ok(modelA && modelB);

  // gpt-a accumulates both efforts under a single model branch; gpt-b stays separate with one.
  assert.deepEqual(modelA.efforts.map(({ id }) => id), ['high', 'low']);
  assert.deepEqual(modelA.targets.map(({ id }) => id), ['high', 'low']);
  assert.deepEqual(modelB.efforts.map(({ id }) => id), ['high']);
  assert.deepEqual(modelB.targets.map(({ id }) => id), ['high']);
});
