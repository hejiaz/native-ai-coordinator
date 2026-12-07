import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { createDefaultPolicy, policyPermits, validatePolicy } from '@native-ai/policy/policy';
import { accountSurfaceId, catalogTargetId, subscriptionAccountIdOf, type SurfaceKey } from '@native-ai/shared';

import { accountRows } from '../renderer/accounts-model.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { mount, text } from './dom.ts';
import { importView } from './tsx-views.ts';

const { AccountsView } = await importView<{ AccountsView: (props: ViewProps) => React.JSX.Element }>(
  '../renderer/views/accounts/accounts-view.tsx');
const chatGroup = { id: 'openai-chat', label: 'ChatGPT Chat' };
const workGroup = { id: 'openai-codex-work', label: 'Codex + Work' };
const browserId = 'account:browser';
const clientId = 'account:client';
const key = (accountBindingId: string, nativeModeId: string, modelId: string): SurfaceKey =>
  ({ providerId: 'openai', accountBindingId, nativeModeId, modelId, effortId: 'provider_default' });
const chat = key(browserId, 'chat', 'chat-model');
const research = key(browserId, 'deep_research', 'research-model');
const work = key(browserId, 'work', 'work-model');
const codex = key(clientId, 'coding_agent', 'coding-model');

/** Synthetic saved identities; no real account names or automatic identity matching. */
async function fixture(linked = true) {
  const base = createVisualFixture('?fixture=accounts').api;
  const loaded = createDesktopAppController(base);
  await loaded.start();
  const initial = loaded.getState();
  const source = initial.connections!.targets[0]!;
  const targets = [chat, research, work, codex].map((target) => {
    const surfaceId = accountSurfaceId(target.accountBindingId, `${target.nativeModeId}/${target.modelId}`);
    return { ...source, surfaceId, identity: { ...source.identity, ...target,
      targetId: catalogTargetId(surfaceId, target.effortId), displayName: target.nativeModeId === 'work'
        ? 'ChatGPT Work' : target.nativeModeId === 'coding_agent' ? 'Codex' : target.nativeModeId,
      accountGroup: target === chat || target === research ? chatGroup : workGroup } };
  });
  const connection = initial.connections!.connections[0]!;
  const connections = {
    revision: 12,
    connections: [
      { ...connection, connectionId: browserId, providerId: 'openai', method: 'browser' as const,
        label: 'ChatGPT browser', accountName: 'Browser Owner', status: 'connected' as const, modes: [
          { nativeModeId: 'chat', accountGroup: chatGroup },
          { nativeModeId: 'deep_research', accountGroup: chatGroup },
          { nativeModeId: 'work', accountGroup: workGroup },
        ] },
      { ...connection, connectionId: clientId, providerId: 'openai', method: 'official_client' as const,
        label: 'OpenAI Codex client', accountName: 'client@example.test', status: 'connected' as const,
        modes: [{ nativeModeId: 'coding_agent', accountGroup: workGroup }] },
    ],
    targets,
    subscriptionAccounts: linked ? [{ providerId: 'openai', accountBindingIds: [browserId, clientId],
      subscriptionAccountId: subscriptionAccountIdOf('openai', [browserId, clientId]) }] : [],
  };
  const state = { ...initial, connections,
    policyDraft: JSON.stringify(createDefaultPolicy()),
    subscriptionResources: { ...initial.subscriptionResources!, items: [], accountChecks: [] },
    workspaceParticipation: { ...initial.workspaceParticipation!, revision: 10,
      accountParticipation: [{ accountBindingId: browserId, accountGroupId: workGroup.id }] },
  } as unknown as DesktopAppState;
  const app = createDesktopAppController({ ...base, read: async (request) =>
    request.read === 'connection_status' ? connections as never : base.read(request) });
  await app.start();
  app.editPolicy(JSON.stringify(createDefaultPolicy()));
  return { state, app, targets };
}

test('an explicit association yields Chat and Codex + Work entries without guessing from native identities', async () => {
  const linked = await fixture();
  assert.deepEqual(accountRows(linked.state).map(({ title }) => title), ['ChatGPT Chat', 'Codex + Work']);
  const separate = await fixture(false);
  assert.deepEqual(accountRows(separate.state).map(({ title }) => title),
    ['ChatGPT Chat', 'Codex + Work', 'Codex + Work'], 'unassociated browser Work and Codex remain separate');
});

test('a grouped entry shows only its exact modes, keeps partial admission visible, and toggles its members together',
  async () => {
    const { state } = await fixture();
    const calls: Array<[string, unknown[]]> = [];
    const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
      calls.push([String(name), args]); return Promise.resolve();
    } }) as ViewProps['app'];
    const page = await mount(React.createElement(AccountsView, { app, state }));
    try {
      const expand = page.find('button[aria-label="What this account may use with Codex + Work"]');
      assert.ok(Boolean(expand), 'the shared product entry is visible');
      await page.click(expand!);
      const tree = text(page.find('.policy-tree'));
      assert.match(tree, /work-model/);
      assert.match(tree, /coding-model/);
      assert.doesNotMatch(tree, /chat-model|research-model/);
      assert.match(text(page.find('.account-expand')), /Some connections are in use in this workspace/);
      await page.click(page.find('button[role=switch][aria-label="Use Codex + Work in Studio launch"]')!);
      assert.deepEqual(calls.filter(([name]) => name === 'setWorkspaceAccountParticipation').map(([, args]) => args), [[
        [{ accountBindingId: browserId, accountGroupId: workGroup.id },
          { accountBindingId: clientId, accountGroupId: workGroup.id }], true,
      ]]);
      await page.click(page.find('.policy-tree button', 'Allow all models')!);
      const allowed = calls.find(([name]) => name === 'enableAllPolicyTargets')?.[1];
      assert.deepEqual(allowed, ['openai', [work, codex]], 'bulk permission edits name only this entry’s exact targets');
    } finally { await page.unmount(); }
  });

test('allowing a product group edits both exact connections in one policy draft without permitting Chat', async () => {
  const { app } = await fixture();
  Reflect.apply(app.enableAllPolicyTargets, app, ['openai', [work, codex]]);
  const policy = validatePolicy(JSON.parse(app.getState().policyDraft));
  assert.equal(policyPermits(policy, work).permitted, true, 'Work is allowed through the browser binding');
  assert.equal(policyPermits(policy, codex).permitted, true, 'Codex is allowed through its own client binding');
  assert.equal(policyPermits(policy, chat).permitted, false);
  assert.equal(policyPermits(policy, research).permitted, false);
  assert.equal(app.getState().error, undefined);
});

test('the grouped Connections controls retain each exact native binding', async () => {
  const { state } = await fixture();
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]); return Promise.resolve();
  } }) as ViewProps['app'];
  const page = await mount(React.createElement(AccountsView, { app,
    state: { ...state, workspaceParticipation: undefined } }));
  try {
    const expand = page.find('button[aria-label="What this account may use with Codex + Work"]');
    assert.ok(Boolean(expand), 'the grouped entry retains access to its exact connections');
    await page.click(expand!);
    assert.match(text(page.find(`[data-connection-id="${browserId}"]`)), /Browser Owner/);
    assert.match(text(page.find(`[data-connection-id="${clientId}"]`)), /client@example\.test/);
    await page.click(page.find(`[data-connection-id="${browserId}"] button[aria-haspopup=menu]`)!);
    await page.click(page.find('[role=menuitem]', 'Check now')!);
    assert.deepEqual(calls.find(([name]) => name === 'checkConnection')?.[1], [browserId]);
    await page.click(page.find(`[data-connection-id="${clientId}"] button[aria-haspopup=menu]`)!);
    await page.click(page.find('[role=menuitem]', 'Use a different app…')!);
    assert.deepEqual(calls.find(([name]) => name === 'configureOfficialClientConnection')?.[1], [clientId]);
  } finally { await page.unmount(); }
});

test('linking and separating subscription entries explicitly names the exact native identities', async () => {
  for (const linked of [false, true]) {
    const { state } = await fixture(linked);
    const calls: Array<[string, unknown[]]> = [];
    const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
      calls.push([String(name), args]); return Promise.resolve();
    } }) as ViewProps['app'];
    // This association action does not depend on workspace authority, which linking must never grant.
    const page = await mount(React.createElement(AccountsView, { app,
      state: { ...state, workspaceParticipation: undefined } }));
    try {
      // The pre-grouping page exposes this same exact browser connection under its transport title.
      const expand = page.find('button[aria-label="What this account may use with ChatGPT Chat"]')
        ?? page.find('button[aria-label="What this account may use with ChatGPT · Chrome"]');
      assert.ok(Boolean(expand), 'the saved browser connection is visible');
      await page.click(expand!);
      const control = page.find('button', linked ? 'Separate subscription entries…'
        : 'Use same subscription with client@example.test…');
      assert.ok(Boolean(control), 'the association is an explicit setup action');
      await page.click(control!);
      const dialog = text(page.find('.confirm-dialog'));
      assert.match(dialog, /Browser Owner/);
      assert.match(dialog, /client@example\.test/);
      assert.equal(calls.length, 0, 'opening the dialog grants and links nothing');
      await page.click(page.find('.confirm-dialog button', linked ? 'Separate entries' : 'Use same subscription')!);
      assert.deepEqual(calls, linked ? [['unlinkSubscriptionAccount', [subscriptionAccountIdOf('openai',
        [browserId, clientId])]]] : [['linkSubscriptionAccounts', [[browserId, clientId]]]]);
    } finally { await page.unmount(); }
  }
});
