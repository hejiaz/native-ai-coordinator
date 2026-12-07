import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createDefaultPolicy, policyPermits, updatePolicyToggle, validatePolicy } from '@native-ai/policy/policy';

import { createDesktopAppController, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { plannerKey } from '../renderer/policy-view-model.ts';
import { mount, text } from './dom.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;
const { PolicyTree } = await importView<{ PolicyTree: View<ViewProps & { providerId: string; targets: unknown[] }> }>(
  '../renderer/views/accounts/policy-tree.tsx');
const { UnsavedChangesBar } = await importView<{ UnsavedChangesBar: View<ViewProps> }>(
  '../renderer/views/settings/unsaved-changes-bar.tsx');

test('an enabled mode with no permitted model says what remains; the save count names its global scope', async () => {
  const app = createDesktopAppController(createVisualFixture('?fixture=accounts').api);
  await app.start();
  const initial = app.getState();
  const other = initial.connections!.targets.find(({ identity }) => identity.providerId === 'openai')!.identity;
  const deepseek = initial.connections!.targets.find(({ identity }) => identity.providerId === 'deepseek')!.identity;
  const key = { providerId: deepseek.providerId, accountBindingId: deepseek.accountBindingId,
    nativeModeId: deepseek.nativeModeId };
  app.editPolicy(JSON.stringify(updatePolicyToggle(createDefaultPolicy(), plannerKey({ identity: other }), true)));
  app.editPolicyTree(key, true);
  const draft = validatePolicy(JSON.parse(app.getState().policyDraft));
  assert.equal(policyPermits(draft, deepseek).permitted, false, 'a group switch does not authorize every model');
  assert.deepEqual(Object.keys(draft.providers.deepseek!.accounts[deepseek.accountBindingId]!
    .modes[deepseek.nativeModeId]!.models), [], 'no model is silently selected');
  const eligibleTargetIds = initial.connections!.targets.filter(({ identity, availability }) =>
    availability === 'available' && policyPermits(draft, identity).permitted).map(({ identity }) => identity.targetId);
  assert.deepEqual(eligibleTargetIds, [other.targetId], 'the one global choice belongs to the other account');
  const state = { ...app.getState(), policyPreview: { revision: 1, 
    eligibleTargetIds, errors: [], affectedQueuedAttemptIds: [], affectedActiveSessionIds: [] } };
  const connection = state.connections!.connections.find(({ connectionId }) => connectionId === deepseek.accountBindingId)!;
  const page = await mount(React.createElement(React.Fragment, {},
    React.createElement(PolicyTree, { app, state, providerId: connection.providerId,
      targets: state.connections!.targets.filter(({ identity }) => identity.accountBindingId === connection.connectionId) }),
    React.createElement(UnsavedChangesBar, { app, state })));
  try {
    assert.match(text(page.find('.tree-mode')), /Choose a model and effort to allow this product\./);
    assert.match(text(page.find('.save-bar')), /1 model\/effort choice available across all accounts for planning and work\./);
    assert.match(text(page.find('.policy-tree')), /^What this account may use/);
    assert.match(text(page.find('.policy-tree')), /These choices apply to planners and workers\./);
  } finally { await page.unmount(); }
  app.editPolicyTree({ ...key, modelId: deepseek.modelId }, true);
  const allowed = validatePolicy(JSON.parse(app.getState().policyDraft));
  assert.equal(policyPermits(allowed, deepseek).permitted, true, 'the Native default model selects its sole effort');
  app.editPolicyTree(key, false);
  assert.equal(policyPermits(validatePolicy(JSON.parse(app.getState().policyDraft)), deepseek).permitted, false);
});
