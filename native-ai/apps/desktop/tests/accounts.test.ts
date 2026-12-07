import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { accountGroupParticipation, accountRows, extensionStrip } from '../renderer/accounts-model.ts';
import {
  createDesktopAppController, type DesktopAppController, type DesktopAppState, type ViewProps,
} from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { activeElement, mount, text } from './dom.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');
const { AccountsView } = await importView<{ AccountsView: View<ViewProps> }>(
  '../renderer/views/accounts/accounts-view.tsx');

/** The fixture's app after launch, and after the owner's Check when `detect`. */
async function launched(fixture: string, detect = false): Promise<DesktopAppController> {
  const { api, initialView } = createVisualFixture(`?fixture=${fixture}`);
  const controller = createDesktopAppController(api);
  controller.selectView(initialView);
  await controller.start();
  if (detect) await controller.connectDetectedAccounts();
  return controller;
}

/** A controller stand-in that records each call by name and answers it at once. */
function recordingApp(): { app: ViewProps['app']; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]);
    return Promise.resolve();
  } }) as ViewProps['app'];
  return { app, calls };
}
const called = (calls: Array<[string, unknown[]]>, name: string) => calls.filter(([method]) => method === name)
  .map(([, args]) => args);

/** One account row's words, found by its name. */
function row(page: Awaited<ReturnType<typeof mount>>, name: string): string {
  return text([...page.root.querySelectorAll('.account-row')]
    .find((element) => element.querySelector('.account-name')?.textContent === name));
}

test('accounts stand in order of attention: needs sign-in, then can\'t check now, then connected', async () => {
  const state = (await launched('accounts')).getState();
  const words = (current: DesktopAppState) => accountRows(current).map(({ title, state: shown }) =>
    `${title}: ${shown}`);
  assert.deepEqual(words(state), ['Gemini: needs_sign_in', 'Claude: connected',
    'ChatGPT Chat: connected', 'Codex + Work: connected', 'DeepSeek: connected', 'Kimi: connected'],
  'with the extension\'s state unknown, every signed-in account reads connected');
  assert.equal(extensionStrip(state), undefined, 'and no strip');
  const detected = (await launched('accounts', true)).getState();
  assert.deepEqual(words(detected), ['Gemini: needs_sign_in', 'Claude: cant_check', 'ChatGPT Chat: cant_check', 'Codex + Work: cant_check',
    'DeepSeek: cant_check', 'Kimi: cant_check'],
  'an entry reports the unavailable browser member even when its client member remains connected');
  assert.equal(extensionStrip(detected),
    'The Native AI Coordinator extension is not connected yet. Open Chrome; detection runs again in a minute.');
});

test('Accounts: Check for new accounts, Add account, the extension strip, and each row\'s state, reason and fix',
  async () => {
    const state = (await launched('accounts', true)).getState();
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(AccountsView, { app, state }));
    try {
      assert.ok(page.has('h1', 'Accounts'));
      assert.match(text(page.find('.strip')), /The Native AI Coordinator extension is not connected yet\./);
      assert.match(row(page, 'Gemini'), /work@example\.com Gemini Deep Research: Often slow.* Needs sign-in/);
      assert.match(row(page, 'Gemini'),
        /Signed out of gemini\.google\.com in Chrome at 09:12, at the last check\. Sign in there, then check again\./,
        'the reason, in an amber band');
      assert.match(row(page, 'Claude'),
        /team@example\.com · Team Out of date · checked 14 min ago Can't check now/);
      assert.match(row(page, 'Codex + Work'), /owner@example\.com · Personal Plus Out of date.*Can't check now/);
      assert.doesNotMatch(row(page, 'Codex + Work'), /%|Out of usage/, 'a healthy allowance is silent');
      assert.ok(page.has('.account-columns', 'Use in Studio launch'), 'the switch column names the workspace');

      await page.click(page.find('button', 'Check for new accounts')!);
      await page.click(page.find('.account-band button', 'Open Gemini · Chrome')!);
      await page.click(page.find('.account-band button', 'Check again')!);
      assert.deepEqual(called(calls, 'connectDetectedAccounts'), [[]]);
      assert.deepEqual(called(calls, 'beginConnection'), [['google', 'browser']]);
      assert.deepEqual(called(calls, 'checkConnection'), [['google-work']]);
      await page.click(page.find('button[role=switch][aria-label="Use Gemini in Studio launch"]')!);
      assert.deepEqual(called(calls, 'setWorkspaceAccountParticipation'), [[[{ accountBindingId: 'google-work', accountGroupId: 'google' }], false]]);

      assert.ok(page.has('summary', 'Not installed (1) · Claude Code client'));
      assert.ok(page.has('summary', 'Not supported yet (1) · Gemini Spark'), 'folded, each named in a quiet summary');
    } finally { await page.unmount(); }
  });

test('Accounts says no polling sentence: Check for new accounts says itself that it is checking', async () => {
  const state = (await launched('accounts', true)).getState();
  const html = renderToStaticMarkup(React.createElement(AccountsView, { app: recordingApp().app, state }));
  assert.doesNotMatch(text({ innerHTML: html }), /Checking again|Checking for new accounts…/);
  assert.doesNotMatch(html, /page-health/);
  const checking = await mount(React.createElement(AccountsView, { app: recordingApp().app,
    state: { ...state, detectingAccounts: true } }));
  try {
    assert.ok(checking.has('.head-actions button:disabled', 'Checking for new accounts…'));
    assert.equal(checking.has('.page-health'), false);
  } finally { await checking.unmount(); }
});

test('each account\'s badge names its declared product group', async () => {
  const state = (await launched('accounts', true)).getState();
  const page = await mount(React.createElement(AccountsView, { app: recordingApp().app, state }));
  try {
    const badge = (name: string) => text([...page.root.querySelectorAll('.account-row')]
      .find((element) => element.querySelector('.account-name')?.textContent === name)?.querySelector('.monogram'));
    assert.deepEqual(['Codex + Work', 'Claude', 'Gemini', 'DeepSeek'].map(badge),
      ['Cw', 'Cl', 'Ge', 'Ds']);
  } finally { await page.unmount(); }
});

test('an account that needs sign-in draws the warning mark beside its word, where a connected one draws a dot',
  async () => {
    const state = (await launched('accounts')).getState();
    const page = await mount(React.createElement(AccountsView, { app: recordingApp().app, state }));
    try {
      const signIn = '.account-row[data-state=needs_sign_in] .account-state .status';
      assert.ok(page.has(`${signIn}.tone-attention.mark-warn`, 'Needs sign-in'));
      assert.ok(page.has(`${signIn} svg.icon`), 'the warning glyph stands in for the dot');
      const connected = '.account-row[data-state=connected] .account-state .status';
      assert.ok(page.has(connected, 'Connected'));
      assert.equal(page.has(`${connected}.mark-warn`) || page.has(`${connected} svg`), false, 'a dot, no mark');
    } finally { await page.unmount(); }
  });

test('a browser account that can\'t be checked now says how old its state is, in amber', async () => {
  const state = (await launched('accounts', true)).getState();
  const page = await mount(React.createElement(AccountsView, { app: recordingApp().app, state }));
  try {
    assert.ok(page.has('.account-row[data-state=cant_check] .account-note.tone-attention',
      'Out of date · checked 14 min ago'));
  } finally { await page.unmount(); }
});

test('an account outside the folder cannot let its product read and write the folder\'s files, and says why',
  async () => {
    const loaded = (await launched('accounts')).getState();
    // The Codex client reads and writes workspace files, and its account is not used in the folder.
    const targets = loaded.connections!.targets.map((target) => target.identity.accountBindingId === 'openai-client'
      ? { ...target, reachesWorkspace: true, supportedOperations: [...target.supportedOperations,
        'workspace_read' as const, 'workspace_write' as const] } : target);
    const state: DesktopAppState = { ...loaded, connections: { ...loaded.connections!, targets },
      workspaceParticipation: { ...loaded.workspaceParticipation!, accountParticipation: loaded.workspaceParticipation!
        .accountParticipation.filter(({ accountBindingId }) => !accountBindingId.startsWith('openai-')) } };
    const page = await mount(React.createElement(AccountsView, { app: recordingApp().app, state }));
    try {
      await page.click(page.find('button[aria-label="What this account may use with Codex + Work"]')!);
      const fold = [...page.root.querySelectorAll('.account-expand summary')]
        .find((summary) => summary.textContent === 'Advanced: let Codex app read and write Studio launch files')!;
      await page.toggle(fold.parentElement!);
      const bridge = page.find('.account-connection[data-connection-id="openai-client"] button[role=switch]')!;
      assert.match(text(bridge), /^Let Codex app read and write Studio launch files$/);
      assert.ok(page.has('.account-expand .fold button[role=switch]:disabled'), 'not while the account is outside');
      assert.match(text(page.find('.account-expand')), /Use this account in Studio launch first\./);
    } finally { await page.unmount(); }
  });

test('an account that ran out of usage says when it is back, in neutral words', async () => {
  const state = (await launched('accounts')).getState();
  const html = renderToStaticMarkup(React.createElement(AccountsView, { app: recordingApp().app, state }));
  const deepseek = html.slice(html.indexOf('>DeepSeek<'));
  assert.match(text({ innerHTML: deepseek.slice(0, deepseek.indexOf('account-row')) }),
    /DeepSeek Out of usage · back in 35 min/);
  assert.doesNotMatch(deepseek.slice(0, deepseek.indexOf('account-row')), /tone-attention|attention/);
});

// Seen live 2026-12-01: a Gemini Deep research run took over an hour, and another stalled. The account says what to
// expect of that mode, in neutral words, beside whatever else is not as usual.
test('an account whose mode is often slow says so under its address, naming the mode, in neutral words', async () => {
  const state = (await launched('accounts')).getState();
  const html = renderToStaticMarkup(React.createElement(AccountsView, { app: recordingApp().app, state }));
  const gemini = html.slice(html.indexOf('>Gemini<'));
  const shown = gemini.slice(0, gemini.indexOf('account-row'));
  assert.match(text({ innerHTML: shown }), /Gemini Deep Research: Often slow, and sometimes stalls/);
  assert.match(shown, /<span class="account-note">Gemini Deep Research: Often slow/, 'in neutral words');
  assert.equal(html.match(/Often slow/g)?.length, 1, 'only the account offering that mode says it');
});

test('an expanded account holds what accounts may use: a switch per mode and model, efforts only where a model '
  + 'offers more than one, and Off only when off, with no mark on a setting only a maintainer tried', async () => {
  const state = (await launched('accounts')).getState();
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AccountsView, { app, state }));
  try {
    assert.equal(page.has('.policy-tree'), false, 'rows start folded');
    await page.click(page.find('button[aria-label="What this account may use with ChatGPT Chat"]')!);
    assert.match(text(page.find('.policy-tree')), /ChatGPT gpt-6 Effort High Extended/,
      'two efforts, as chips, each a word in sentence case');
    assert.ok(state.connections!.targets.some(({ identity, settingEvidence }) => identity.nativeModeId === 'chat'
      && settingEvidence === 'maintainer_experiment'), 'a Chat effort only a maintainer tried');
    assert.equal(page.has('.policy-tree .hint [aria-label="Not confirmed yet"]'), false,
      'whether a setting holds is checked when a session opens, not marked in the tree');
    await page.click(page.find('button[aria-label="What this account may use with Codex + Work"]')!);
    const tree = text(page.find('.policy-tree'));
    assert.match(tree, /^What this account may use Allow all models/);
    assert.match(tree, /ChatGPT Work gpt-6 Off/);
    assert.match(tree, /Codex gpt-6-codex gpt-6-codex-mini Off/, 'one effort draws no chips');
    await page.click(page.find('.policy-tree button[role=switch][aria-label="gpt-6-codex-mini"]')!);
    assert.deepEqual(called(calls, 'editPolicyTree'), [[{ providerId: 'openai', accountBindingId: 'openai-client',
      nativeModeId: 'coding_agent', modelId: 'gpt-6-codex-mini' }, true]]);
    await page.click(page.find('.policy-tree button', 'Allow all models')!);
    assert.deepEqual(called(calls, 'enableAllPolicyTargets'), [['openai', state.connections!.targets
      .filter(({ identity }) => identity.providerId === 'openai' && ['work', 'coding_agent'].includes(identity.nativeModeId))
      .map(({ identity: { providerId, accountBindingId, nativeModeId, modelId, effortId } }) =>
        ({ providerId, accountBindingId, nativeModeId, modelId, effortId }))]]);
    assert.ok(page.has('.account-expand summary', 'Technical details'));
  } finally { await page.unmount(); }
});

test('Disconnect… sits in the exact connection\'s menu and asks first, naming the account and what it leaves', async () => {
  const state = (await launched('accounts')).getState();
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AccountsView, { app, state }));
  try {
    await page.click(page.find('button[aria-label="What this account may use with Codex + Work"]')!);
    await page.click(page.find('button[aria-label="More for Codex app"]')!);
    const items = [...page.root.querySelectorAll('[role=menuitem]')].map((item) => item.textContent);
    assert.deepEqual(items, ['Check now', 'Use a different app…', 'Disconnect…']);
    await page.click(page.find('[role=menuitem]', 'Disconnect…')!);
    assert.equal(text(page.find('.confirm-dialog h2')), 'Disconnect Codex app?');
    assert.match(text(page.find('.confirm-dialog')),
      /owner@example\.com will no longer be used; it also leaves Studio launch/);
    assert.deepEqual(called(calls, 'disconnectConnection'), [], 'nothing is disconnected before the owner confirms');
    await page.click(page.find('.confirm-dialog button', 'Disconnect')!);
    assert.deepEqual(called(calls, 'disconnectConnection'), [['openai-client']]);
  } finally { await page.unmount(); }
});

test('Add account opens a dialog of the ways to sign in, each on the provider\'s own page or app', async () => {
  const state = (await launched('accounts')).getState();
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AccountsView, { app, state }));
  try {
    const add = page.find('button', 'Add account')!;
    await page.click(add);
    assert.ok(page.has('[role=dialog][aria-modal=true] h2', 'Add account'));
    assert.match(text(page.find('[role=dialog]')),
      /You sign in on the provider's own page or app; this app never sees your password\./);
    assert.ok(page.has('[role=dialog] .sign-in-methods button', 'Codex app'));
    await page.click(page.find('[role=dialog] .sign-in-methods button', 'Codex app')!);
    assert.deepEqual(called(calls, 'beginConnection'), [['openai', 'official_client']]);
    await page.key(activeElement(), 'Escape');
    assert.equal(page.has('[role=dialog]'), false, 'Escape closes it');
  } finally { await page.unmount(); }
});

test('with no folder, accounts show no switch for a workspace', async () => {
  const controller = await launched('accounts-no-workspace');
  const html = renderToStaticMarkup(React.createElement(AppShell, { app: controller, state: controller.getState() }));
  assert.match(html, /<h1[^>]*>Accounts<\/h1>/);
  assert.doesNotMatch(html, /role="switch"|Use in /);
});

test('Accounts is its own page beside the rail', async () => {
  const controller = await launched('running');
  const page = await mount(React.createElement(function Live() {
    const state = React.useSyncExternalStore(controller.subscribe, controller.getState);
    return React.createElement(AppShell, { app: controller, state });
  }));
  try {
    await page.click(page.find('.rail-foot button', 'Accounts1')!);
    assert.equal(controller.getState().view, 'accounts');
    assert.ok(page.has('aside.rail'), 'the rail stays');
    assert.ok(page.has('h1', 'Accounts'));
  } finally { await page.unmount(); }
});

test('Accounts turns every account on in one press while any is off, and offers nothing once all are', async () => {
  const controller = await launched('get-started-accounts');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AccountsView, { app, state: controller.getState() }));
  try {
    await page.click(page.find('.page-head button', 'Turn on all accounts')!);
    assert.deepEqual(called(calls, 'useAllAccounts'),
      [[accountRows(controller.getState()).flatMap(accountGroupParticipation)]]);
  } finally { await page.unmount(); }
  const after = await mount(React.createElement(AccountsView, { app, state: (await launched('accounts')).getState() }));
  try {
    assert.equal(after.has('.page-head button', 'Turn on all accounts'), false);
  } finally { await after.unmount(); }
});
