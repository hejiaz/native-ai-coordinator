import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import type { BrowserIdentifyOutcome } from '@native-ai/endpoint/native-bridge';
import {
  BRIDGE_EXTENSION_RELOAD, BRIDGE_HOST_UNREACHABLE, BRIDGE_SOCKET_PATH_TOO_LONG, BridgeExtensionReloadError,
  BridgeHostUnreachableError,
} from '@native-ai/native-bridge';
import { bindingIdOf, type AccountBindingRecord, type NativeSessionRecord } from '@native-ai/shared';
import { connectionSummaries } from '../main/coordinator/connections.ts';
import { sessionIdentity, targetIdentity } from '../main/coordinator/seat-identity.ts';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { createProductionBridgeRuntime, type SavedAccounts } from '../main/providers/bridge-runtime.ts';
import type { ProductionProviders } from '../main/providers/endpoint-runtime.ts';
import { extensionStrip } from '../renderer/accounts-model.ts';
import { disconnectConfirmation } from '../renderer/confirmations.ts';
import type { DesktopAppState, ViewProps } from '../renderer/controller.ts';
import { accountNames, rowText, targetLabel, targetRow } from '../renderer/target-display.ts';
import type { ReadResults } from '../shared/contracts.ts';
import { testProviders } from './canonical-fixtures.ts';
import { command, privilegedFacade } from './privileged-test-support.ts';
import { importView } from './tsx-views.ts';

const { AccountsView } = await importView<{ AccountsView: (props: ViewProps) => React.JSX.Element }>(
  '../renderer/views/accounts/accounts-view.tsx');

const OBSERVED_AT = '2026-10-13T00:05:00.000Z';
const OPENAI = {
  providerId: 'openai', providerOrigin: 'https://chatgpt.com', state: 'signed_in', browserProfileId: 'profile-a',
  accountId: 'a@example.com', models: {},
} as const;
const ANTHROPIC = {
  providerId: 'anthropic', providerOrigin: 'https://claude.ai', state: 'signed_in', browserProfileId: 'profile-a',
  accountId: 'b@example.com', models: {},
} as const;
const browserBindingId = (providerId: string, accountId: string) =>
  bindingIdOf({ method: 'browser', providerId, browserProfileId: 'profile-a', accountId });
const OPENAI_ID = browserBindingId('openai', 'a@example.com');
const ANTHROPIC_ID = browserBindingId('anthropic', 'b@example.com');

/** A runtime whose extension identifies the accounts `identify` answers, and whose owners check each one signed in. */
async function browserRuntime(t: TestContext, identify: ProductionProviders['identifyBrowserAccounts']) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-browser-account-connection-'));
  const checked: string[] = [];
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    providers: testProviders({
      identifyBrowserAccounts: identify,
      connectOfficialClient: async (providerId, executable) => {
        const identity = { method: 'official_client', providerId, accountId: 'owner@example.com' } as const;
        return {
          ...identity, bindingId: bindingIdOf(identity), createdAt: OBSERVED_AT,
          executable: { path: executable, sha256: 'a'.repeat(64) },
        };
      },
      accountObserver: {
        observe: async (binding) => {
          checked.push(binding.bindingId);
          return {
            bindingId: binding.bindingId, observedAt: OBSERVED_AT, state: 'signed_in', models: {},
            ...binding.method === 'official_client' ? { billing: 'subscription' } : {},
          };
        },
      },
    }),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await runtime.close();
  };
  // The runtime closes before its folder goes, so nothing it started writes into it then.
  t.after(close);
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const connect = () => runtime.internal({ kind: 'connect_browser_accounts' });
  const connections = async () => (await runtime.facade.read({
    requestId: `request:connections:${checked.length}`, read: 'connection_status', params: {},
  }) as ReadResults['connection_status']).connections;
  /** What the database holds, once the runtime that owns it has closed. */
  const saved = async (): Promise<AccountBindingRecord[]> => {
    await close();
    const database = await CoordinatorDatabase.open({ userDataDir });
    try { return await database.listAccountBindings(); } finally { database.close(); }
  };
  return { runtime, checked, connect, connections, saved, close, userDataDir };
}

test('each account the extension identifies is saved once, its id derived from its identity, and each browser account '
  + 'is checked', async (t) => {
  const browser = await browserRuntime(t, async () => [OPENAI, ANTHROPIC]);
  await browser.runtime.internal({
    kind: 'connect_official_client', providerId: 'openai', executable: '/usr/local/bin/codex',
  });
  const client = browser.checked.slice();

  const { accounts, unreachable } = await browser.connect();
  assert.deepEqual(unreachable, []);
  const byId = <T extends { connectionId: string }>(items: T[]) =>
    items.sort((a, b) => a.connectionId.localeCompare(b.connectionId));
  assert.deepEqual(byId(accounts), byId([
    { connectionId: OPENAI_ID, providerId: 'openai', connected: true },
    { connectionId: ANTHROPIC_ID, providerId: 'anthropic', connected: true },
  ]));
  assert.deepEqual(browser.checked.slice(client.length), [],
    'each browser account is observed from the identify answer, with no second identify');

  const saved = (await browser.saved()).filter((binding) => binding.method === 'browser');
  assert.deepEqual(byId(saved.map((binding) => ({
    connectionId: binding.bindingId, providerId: binding.providerId,
    browserProfileId: binding.method === 'browser' && binding.browserProfileId, accountId: binding.accountId,
  }))), byId([
    { connectionId: OPENAI_ID, providerId: 'openai', browserProfileId: 'profile-a', accountId: 'a@example.com' },
    { connectionId: ANTHROPIC_ID, providerId: 'anthropic', browserProfileId: 'profile-a', accountId: 'b@example.com' },
  ]));
});

test('an account whose page shows it only by an avatar id is never named by that id, and a named account still is',
  async (t) => {
    // DeepSeek's page shows no name or email; the extension reads its account from the avatar's image address.
    const avatar = 'abCd1e2FghIjKl_MnOpQRs-t';
    const browser = await browserRuntime(t, async () => [OPENAI, {
      providerId: 'deepseek', providerOrigin: 'https://chat.deepseek.com', state: 'signed_in',
      browserProfileId: 'profile-a', accountId: avatar, models: {},
    }]);
    await browser.connect();
    const connections = await browser.runtime.facade.read({
      requestId: 'request:named', read: 'connection_status', params: {},
    }) as ReadResults['connection_status'];
    const state = { connections } as DesktopAppState;
    const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
    const page = renderToStaticMarkup(React.createElement(AccountsView, { app, state }));
    assert.match(page, /a@example\.com/, 'Accounts names an account by the name its page shows');
    assert.doesNotMatch(page, new RegExp(avatar), 'and never by an avatar id');
    const deepseek = connections.connections.find(({ providerId }) => providerId === 'deepseek')!;
    assert.equal(disconnectConfirmation(deepseek, state).body,
      'This account will no longer be used. You can connect it again later.');

    const key = {
      providerId: 'deepseek', accountBindingId: deepseek.connectionId, nativeModeId: 'chat',
      modelId: 'provider_default', effortId: 'provider_default',
    };
    const requested = { targetId: 'deepseek/chat#provider_default', surfaceId: 'deepseek/chat', key };
    assert.equal(rowText(targetRow(targetIdentity(requested), { accounts: accountNames(connections) })),
      'DeepSeek · Native default', 'a target offered in a list is named by its product and model alone');
    const session = (target: typeof requested, observedAccountAlias: string) => sessionIdentity({
      requested: target, observedAccountAlias, observedModel: null, observedEffort: null,
    } as unknown as NativeSessionRecord);
    assert.equal(targetLabel(session(requested, avatar), { account: 'always' }), 'DeepSeek',
      'a session names no account its page showed only by an avatar id');
    const chat = { ...requested, key: { ...key, providerId: 'openai', accountBindingId: OPENAI_ID } };
    assert.equal(targetLabel(session(chat, 'a@example.com'), { account: 'always' }), 'ChatGPT · a@example.com');
  });

test('Grok, GLM and DeepSeek accounts, read from an avatar\'s address, go unnamed; every other browser account is '
  + 'named as its page shows it', async (t) => {
  // What each provider's page gives the extension: Grok's user UUID, GLM's Google photo id and DeepSeek's avatar id
  // from an image address; a name or an email for the rest.
  const shown = [
    ['openai', 'https://chatgpt.com', 'a@example.com'],
    ['anthropic', 'https://claude.ai', 'Ada Owner'],
    ['google', 'https://gemini.google.com', 'c@example.com'],
    ['moonshot', 'https://www.kimi.ai', 'Kimi Owner'],
    ['xai', 'https://grok.com', '0f8fad5b-d9cb-469f-a165-70867728950e'],
    ['zhipu', 'https://chat.z.ai', 'ACg8ocKx1yZ2AbCdEfGhIjKlMnOp'],
    ['deepseek', 'https://chat.deepseek.com', 'abCd1e2FghIjKl_MnOpQRs-t'],
  ] as const;
  const browser = await browserRuntime(t, async () => shown.map(([providerId, providerOrigin, accountId]) => ({
    providerId, providerOrigin, state: 'signed_in' as const, browserProfileId: 'profile-a', accountId, models: {},
  })));
  await browser.connect();
  const connections = await browser.runtime.facade.read({
    requestId: 'request:every-provider', read: 'connection_status', params: {},
  }) as ReadResults['connection_status'];
  const names = Object.fromEntries(connections.connections.map(({ providerId, accountName }) =>
    [providerId, accountName ?? null]));
  assert.deepEqual(names, {
    openai: 'a@example.com', anthropic: 'Ada Owner', google: 'c@example.com', moonshot: 'Kimi Owner',
    xai: null, zhipu: null, deepseek: null,
  });
  const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
  const state = { connections } as DesktopAppState;
  const page = renderToStaticMarkup(React.createElement(AccountsView, { app, state }));
  for (const [providerId, , accountId] of shown.slice(4)) {
    assert.ok(!page.includes(accountId), `Accounts never names the ${providerId} account by its avatar's id`);
  }
});

test('an account identified again keeps the binding it was first saved as, and its connection as it was', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-13T00:00:00.000Z') });
  const browser = await browserRuntime(t, async () => [OPENAI]);
  // A connection's revision and check time cover its latest observation, which each identify renews.
  const connections = async () => (await browser.connections())
    .map(({ revision: _revision, checkedAt: _checkedAt, ...rest }) => rest);
  await browser.connect();
  const first = await connections();

  t.mock.timers.setTime(Date.parse('2026-10-13T01:00:00.000Z'));
  await browser.connect();
  assert.deepEqual(await connections(), first, 'the same account is saved once, as it was');
  assert.deepEqual((await browser.connections()).map(({ checkedAt }) => checkedAt), ['2026-10-13T01:00:00.000Z']);
  assert.deepEqual((await browser.saved()).map(({ bindingId, createdAt }) => [bindingId, createdAt]),
    [[OPENAI_ID, '2026-10-13T00:00:00.000Z']], 'it keeps the time it was first connected');
});

test('while the Chrome extension is not connected, nothing is saved or checked, and detection defers the browser half',
  async (t) => {
    let reachable = true;
    const browser = await browserRuntime(t, async () => {
      if (!reachable) throw new BridgeHostUnreachableError();
      return [OPENAI];
    });
    await browser.connect();
    const before = await browser.connections();
    const checks = browser.checked.length;

    reachable = false;
    await assert.rejects(browser.connect(), { message: BRIDGE_HOST_UNREACHABLE });
    const { runtime } = browser;
    const detection = privilegedFacade(
      { ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe },
      {
        detectOfficialClient: async () => undefined,
      },
    );
    const setup = await runtime.facade.read({ requestId: 'request:setup', read: 'provider_setup', params: {} });
    const { results } = await detection.command(command('connect_detected_accounts', {}, setup.revision));
    assert.deepEqual(results.filter(({ method }) => method === 'browser'),
      [{ method: 'browser', outcome: 'deferred', detail: BRIDGE_HOST_UNREACHABLE }]);

    assert.equal(browser.checked.length, checks, 'no saved account is checked');
    assert.deepEqual(await browser.connections(), before, 'no binding or observation is written');
    assert.deepEqual((await browser.saved()).map(({ bindingId }) => bindingId), [OPENAI_ID]);
  });

test('a partial detection saves what it identified, observes each saved account from that pass\'s answers without '
  + 'another identify, and names each origin that did not answer', async (t) => {
  const SILENT = 'claude.ai did not answer within the identify budget';
  const answers: BrowserIdentifyOutcome[][] = [[ANTHROPIC], [
    { ...OPENAI, models: { chat: [{ model: 'GPT-6' }] } },
    { providerId: 'anthropic', providerOrigin: 'https://claude.ai', state: 'unreachable', browserProfileId: 'profile-a',
      reason: SILENT },
    { providerId: 'google', providerOrigin: 'https://gemini.google.com', state: 'signed_out',
      browserProfileId: 'profile-a', reason: 'the page asks to sign in' },
  ]];
  const browser = await browserRuntime(t, async () => answers.shift()!);
  await browser.connect();

  const { accounts, unreachable } = await browser.connect();
  assert.deepEqual(unreachable, [
    { providerId: 'anthropic', providerOrigin: 'https://claude.ai', browserProfileId: 'profile-a', reason: SILENT },
  ]);
  assert.deepEqual(accounts.sort((a, b) => a.connectionId.localeCompare(b.connectionId)), [
    { connectionId: OPENAI_ID, providerId: 'openai', connected: true },
    { connectionId: ANTHROPIC_ID, providerId: 'anthropic', connected: false,
      detail: `This account cannot be used now: its latest check found it unreachable: ${SILENT}.` },
  ].sort((a, b) => a.connectionId.localeCompare(b.connectionId)));
  assert.deepEqual(browser.checked, [], 'no saved account is identified a second time');

  await browser.close();
  const database = await CoordinatorDatabase.open({ userDataDir: browser.userDataDir });
  t.after(() => database.close());
  assert.deepEqual((await database.readAccountObservation(OPENAI_ID))?.models, { chat: [{ model: 'GPT-6' }] },
    'the account keeps the models the identify answer read');
  assert.deepEqual(await database.readAccountObservation(ANTHROPIC_ID).then((observation) =>
    observation && [observation.state, observation.reason]), ['unreachable', SILENT]);
});

test('an account no answer of this pass names by its provider and profile is checked by its owner', async (t) => {
  // Profile b answers for the account's provider, and the account's own profile only for another provider.
  const answers: BrowserIdentifyOutcome[][] = [[OPENAI], [{ ...OPENAI, browserProfileId: 'profile-b' }, ANTHROPIC]];
  const browser = await browserRuntime(t, async () => answers.shift()!);
  await browser.connect();
  await browser.connect();
  assert.deepEqual(browser.checked, [OPENAI_ID], 'only the account no answer named is checked');
});

test('a pass over some providers asks only their pages, and observes only their saved accounts', async (t) => {
  const asked: Array<readonly string[] | undefined> = [];
  const answers: BrowserIdentifyOutcome[][] = [[OPENAI,
    { providerId: 'anthropic', providerOrigin: 'https://claude.ai', state: 'unreachable', browserProfileId: 'profile-a',
      reason: 'no answer' }], [ANTHROPIC]];
  const browser = await browserRuntime(t, async (_profiles, providerIds) => {
    asked.push(providerIds);
    return answers.shift()!;
  });
  await browser.connect();
  const [openai] = await browser.connections();

  const { accounts, unreachable } = await browser.runtime.internal(
    { kind: 'connect_browser_accounts', providerIds: ['anthropic'] });
  assert.deepEqual(asked, [undefined, ['anthropic']]);
  assert.deepEqual(accounts, [{ connectionId: ANTHROPIC_ID, providerId: 'anthropic', connected: true }]);
  assert.deepEqual(unreachable, []);
  assert.deepEqual(browser.checked, [], 'the account of a provider not asked is not checked by its owner either');
  assert.deepEqual((await browser.connections()).find(({ providerId }) => providerId === 'openai'), openai,
    'and keeps the observation its last pass made');
});

test('the browser half names every origin a partial detection did not read, to run again', async (t) => {
  const browser = await browserRuntime(t, async () => [OPENAI,
    { providerId: 'anthropic', providerOrigin: 'https://claude.ai', state: 'unreachable', reason: 'no answer' },
    { providerId: 'xai', providerOrigin: 'https://grok.com', state: 'unreachable', browserProfileId: 'profile-a',
      reason: 'the tab closed' },
  ]);
  assert.deepEqual(await browserHalf(browser), [
    { providerId: 'openai', method: 'browser', connectionId: OPENAI_ID, outcome: 'connected',
      detail: 'Connected and verified.' },
    { method: 'browser', outcome: 'partial',
      detail: 'Some provider pages did not answer: https://claude.ai: no answer; https://grok.com: the tab closed' },
  ]);
});

/** The privileged desktop over `browser`'s runtime, on a Mac with no official client installed. */
function detectionFacade(browser: Awaited<ReturnType<typeof browserRuntime>>) {
  const { runtime } = browser;
  return privilegedFacade(
    { ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe },
    {
      detectOfficialClient: async () => undefined,
    },
  );
}

/** The browser half of one detection run against `browser`'s runtime. */
async function browserHalf(browser: Awaited<ReturnType<typeof browserRuntime>>) {
  const setup = await browser.runtime.facade.read({ requestId: 'request:setup', read: 'provider_setup', params: {} });
  const { results } = await detectionFacade(browser)
    .command(command('connect_detected_accounts', {}, setup.revision));
  return results.filter(({ method }) => method === 'browser');
}

test('a failed connection pass says why in its diagnostic entry, as the Accounts strip says it', async (t) => {
  const browser = await browserRuntime(t, async () => { throw new BridgeHostUnreachableError(); });
  const results = await browserHalf(browser);
  assert.equal(extensionStrip({ detectedAccounts: results }), BRIDGE_HOST_UNREACHABLE);
  // The support bundle lists each diagnostic entry with its fields, as the owner reads them.
  const { entries } = await detectionFacade(browser).read({
    requestId: 'request:diagnostics', read: 'diagnostics_preview', params: {},
  }) as ReadResults['diagnostics_preview'];
  assert.deepEqual(entries.filter(({ event }) => event === 'internal_operation_failed').map(({ fields }) => fields),
    [{ operation: 'connect_browser_accounts', detail: BRIDGE_HOST_UNREACHABLE }]);
});

test('a home too long for the bridge sockets needs the account-holder, by name, not a wait for the extension',
  async (t) => {
    const home = process.env.HOME;
    t.after(() => { process.env.HOME = home; });
    // The socket name the app derives under this home leaves no room for a profile's socket suffix.
    process.env.HOME = `/Users/${'h'.repeat(64)}`;
    const accounts = { listAccountBindings: async () => [], readAccountObservation: async () => null,
      readSession: async () => null } as unknown as SavedAccounts;
    const bridge = createProductionBridgeRuntime('/tmp/native-ai-user-data', accounts,
      { status: 'ready', value: { installationKey: 'a'.repeat(64) } });
    const browser = await browserRuntime(t, () => bridge.identifyAccounts([]));
    assert.deepEqual(await browserHalf(browser),
      [{ method: 'browser', outcome: 'needs_attention', detail: BRIDGE_SOCKET_PATH_TOO_LONG }]);
  });

test('an extension Chrome loads from another folder is shown the instruction that fixes it', async (t) => {
  const browser = await browserRuntime(t, async () => { throw new BridgeExtensionReloadError(); });
  assert.deepEqual(await browserHalf(browser),
    [{ method: 'browser', outcome: 'needs_attention', detail: BRIDGE_EXTENSION_RELOAD }]);
});

test('a connection is connected exactly when its targets are available, and says why not as they do', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-connection-targets-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  let available = true;
  const unavailable = 'its latest check found it unreachable: the extension is not connected';
  // Targets offered apart from the saved observations, as development fake mode offers them.
  const database = await CoordinatorDatabase.open({
    userDataDir,
    targets: () => [{ ...!available && { unavailable }, entry: {
      surfaceId: 'surface:openai', providerId: 'openai', accountBindingId: OPENAI_ID, nativeModeId: 'chat',
      modelId: 'provider_default', effortIds: ['provider_default'], operations: {} as never,
      source: 'policy_assessment', confidence: 'medium', timestamp: OBSERVED_AT,
    } }],
  });
  t.after(() => database.close());
  await database.saveAccountBinding({
    bindingId: OPENAI_ID, method: 'browser', providerId: 'openai', browserProfileId: 'profile-a',
    accountId: 'a@example.com', createdAt: OBSERVED_AT,
  });

  const summaries = async () => connectionSummaries(database, await database.readTargets());
  assert.equal((await summaries())[0]?.status, 'connected', 'though it was never checked');
  available = false;
  assert.deepEqual((await summaries()).map(({ status, detail }) => [status, detail]),
    [['not_connected', `This account cannot be used now: ${unavailable}.`]], 'the reason its targets carry');
});
