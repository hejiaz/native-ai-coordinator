import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import {
  BRIDGE_EXTENSION_RELOADING,
  BRIDGE_HOST_UNREACHABLE,
  browserProfileSocketPath,
  createInstallationKey,
  encodeNativeMessage,
  NativeMessageDecoder,
  startNativeMessagingBroker,
} from '@native-ai/native-bridge';
import { AccountObservation, bindingIdOf, parse, type AccountBindingRecord } from '@native-ai/shared';
import {
  identifyBrowserAccounts,
  observeBrowserAccount,
} from '../src/providers/browser/native-bridge-adapter.ts';

// macOS's per-user tmpdir is too long for a Unix socket path; /tmp keeps these fixtures under the limit.
const socketTmp = process.platform === 'darwin' ? '/tmp' : tmpdir();
const key = createInstallationKey();
const OBSERVED_AT = '2026-10-13T00:05:00.000Z';

/**
 * A host serving one browser profile whose extension answers each identify with `answer(origin)`, at once or when the
 * promise it returns settles: a page that shows it is signed out answers why, one that shows an account answers the
 * models its menu offered, by mode, one the identify could not read (`unread`) answers that it could not, and
 * `undefined` is no answer at all. `build` is the build the extension says it runs, against the host's
 * `extensionBuild`.
 */
type PageAnswer = Record<string, unknown> | { unread: string } | undefined;
async function profileHost(
  t: TestContext,
  browserProfileId: string,
  answer: (providerOrigin: string) => PageAnswer | Promise<PageAnswer>,
  { directory, responseTimeoutMs, extensionBuild, build }:
    { directory?: string; responseTimeoutMs?: number; extensionBuild?: string; build?: string } = {},
) {
  const root = directory ?? await mkdtemp(join(socketTmp, 'native-bridge-accounts-'));
  if (!directory) t.after(() => rm(root, { recursive: true, force: true }));
  const socketPath = join(root, 'bridge.sock');
  const browserInput = new PassThrough();
  const browserOutput = new PassThrough();
  const relayed: Array<{ requestId: string; operation: string; binding: { providerOrigin: string } }> = [];
  const decoder = new NativeMessageDecoder('toChrome');
  browserOutput.on('data', (chunk: Buffer) => {
    for (const request of decoder.push(chunk) as typeof relayed) {
      if (!request.requestId) continue;
      relayed.push(request);
      void Promise.resolve(answer(request.binding.providerOrigin)).then((answered) => {
        if (!answered) return;
        if ('unread' in answered) {
          browserInput.write(encodeNativeMessage({
            requestId: request.requestId, status: 'unknown', detail: answered.unread,
          }, 'fromChrome'));
          return;
        }
        browserInput.write(encodeNativeMessage({
          requestId: request.requestId, status: 'ok',
          value: {
            browserProfileId, providerOrigin: request.binding.providerOrigin,
            ...answered.accountId === null ? { reason: 'the page asks to sign in' } : { models: {} },
            ...answered,
          },
        }, 'fromChrome'));
      });
    }
  });
  const broker = await startNativeMessagingBroker({
    socketPath, installationKey: async () => key.publicKey, browserInput, browserOutput, responseTimeoutMs,
    extensionBuild,
  });
  t.after(() => broker.close());
  browserInput.write(encodeNativeMessage({
    kind: 'browser_profile_hello', browserProfileId, ...build ? { build } : {},
  }, 'fromChrome'));
  const scoped = browserProfileSocketPath(socketPath, browserProfileId);
  for (let wait = 0; wait < 200; wait += 1) {
    try {
      await (await import('node:fs/promises')).access(scoped);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return { root, socketPath, relayed };
}

function browserBinding(
  browserProfileId = 'profile-1', accountId = 'user@example.com',
): Extract<AccountBindingRecord, { method: 'browser' }> {
  const identity = { method: 'browser', providerId: 'openai', browserProfileId, accountId } as const;
  return { ...identity, bindingId: bindingIdOf(identity), createdAt: OBSERVED_AT };
}

test('a browser account is observed by the extension\'s identify at its origin, with its model menu', async (t) => {
  const models = { chat: ['Latest', 'GPT-5.6 Sol'] };
  const host = await profileHost(t, 'profile-1', () => ({ accountId: 'user@example.com', models }));
  const binding = browserBinding();
  const observation = await observeBrowserAccount(binding, host.socketPath, key.privateKey, OBSERVED_AT);
  assert.deepEqual(observation, {
    bindingId: binding.bindingId, observedAt: OBSERVED_AT, state: 'signed_in',
    models: { chat: [{ model: 'Latest' }, { model: 'GPT-5.6 Sol' }] },
  });
  assert.doesNotThrow(() => parse(AccountObservation, observation, 'observation'));
  assert.deepEqual(host.relayed.map(({ operation, binding: { providerOrigin } }) => [operation, providerOrigin]),
    [['identify', 'https://chatgpt.com']]);
});

test('a page signed in to another account, or one that shows it is signed out, observes this account signed out, ' +
  'saying which', async (t) => {
  let signedIn: string | null = 'someone-else@example.com';
  const host = await profileHost(t, 'profile-1', () => ({ accountId: signedIn }));
  const binding = browserBinding();
  assert.deepEqual(await observeBrowserAccount(binding, host.socketPath, key.privateKey, OBSERVED_AT), {
    bindingId: binding.bindingId, observedAt: OBSERVED_AT, state: 'signed_out', models: {},
    reason: 'Another account is signed in at chatgpt.com.',
  });
  signedIn = null;
  assert.equal((await observeBrowserAccount(binding, host.socketPath, key.privateKey, OBSERVED_AT)).reason,
    'No account is signed in at chatgpt.com (the page asks to sign in).');
});

test('a page the identify could not read is unread: its account is unreachable, saying what the page showed, never ' +
  'signed out', async (t) => {
  // A hidden page, as the extension's identify answers once its time is spent.
  const unread = 'the page shows no account: page is hidden: Chrome is not drawing it';
  const host = await profileHost(t, 'profile-1', () => ({ unread }));
  const binding = browserBinding();
  assert.deepEqual(await observeBrowserAccount(binding, host.socketPath, key.privateKey, OBSERVED_AT), {
    bindingId: binding.bindingId, observedAt: OBSERVED_AT, state: 'unreachable', reason: unread, models: {},
  });
  assert.deepEqual((await identifyBrowserAccounts(host.socketPath, key.privateKey, ['profile-1']))
    .filter(({ providerOrigin }) => providerOrigin === 'https://chatgpt.com'), [{
    providerId: 'openai', providerOrigin: 'https://chatgpt.com', state: 'unreachable', reason: unread,
    browserProfileId: 'profile-1',
  }]);
});

test('a browser profile no extension serves cannot answer: its account is unreachable, saying why', async () => {
  const directory = await mkdtemp(join(socketTmp, 'native-bridge-accounts-none-'));
  try {
    const binding = browserBinding();
    assert.deepEqual(await observeBrowserAccount(binding, join(directory, 'bridge.sock'), key.privateKey, OBSERVED_AT),
      { bindingId: binding.bindingId, observedAt: OBSERVED_AT, state: 'unreachable', reason: BRIDGE_HOST_UNREACHABLE,
        models: {} });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('an identify answer naming another browser profile than its socket serves is refused', async (t) => {
  const host = await profileHost(t, 'profile-2',
    () => ({ accountId: 'user@example.com', browserProfileId: 'profile-1' }));
  const observed = await observeBrowserAccount(browserBinding('profile-2'), host.socketPath, key.privateKey,
    OBSERVED_AT);
  assert.deepEqual([observed.state, observed.reason], ['unreachable', 'identify answered for another browser profile']);
});

test('a check whose model menu was not read keeps that mode, saying why, beside the modes it read', async (t) => {
  const models = { chat: { unread: 'the model menu did not open' }, work: ['GPT-5.6 Sol'] };
  const host = await profileHost(t, 'profile-1', () => ({ accountId: 'user@example.com', models }));
  const observation = await observeBrowserAccount(browserBinding(), host.socketPath, key.privateKey, OBSERVED_AT);
  assert.deepEqual(observation.models,
    { chat: { unread: 'the model menu did not open' }, work: [{ model: 'GPT-5.6 Sol' }] });
  assert.doesNotThrow(() => parse(AccountObservation, observation, 'observation'));
});

test('an extension reloading into the installed build is not serving yet: alone, the extension is not connected',
  async (t) => {
    const reloading = await profileHost(t, 'profile-1', () => ({ accountId: 'user@example.com' }),
      { extensionBuild: 'build-b', build: 'build-a' });
    await assert.rejects(identifyBrowserAccounts(reloading.socketPath, key.privateKey),
      new RegExp(BRIDGE_HOST_UNREACHABLE.replace('.', '\\.')));
    const observed = await observeBrowserAccount(browserBinding(), reloading.socketPath, key.privateKey, OBSERVED_AT);
    assert.deepEqual([observed.state, observed.reason], ['unreachable', BRIDGE_EXTENSION_RELOADING]);

    const claude = (origin: string) => ({ accountId: origin === 'https://claude.ai' ? 'claude-user' : null });
    await profileHost(t, 'profile-2', claude, { directory: reloading.root });
    const outcomes = await identifyBrowserAccounts(reloading.socketPath, key.privateKey);
    assert.deepEqual(new Set(outcomes.map(({ browserProfileId }) => browserProfileId)), new Set(['profile-2']));
    assert.equal(outcomes.length, 7);
  });

test('one origin that never answers leaves every other origin identified, and says why it is unreachable',
  async (t) => {
    const host = await profileHost(t, 'profile-1', (origin) => origin === 'https://www.kimi.ai' ? undefined
      : origin === 'https://grok.com' ? { accountId: 'grok-user', models: { chat: [] } }
        : { accountId: origin === 'https://chatgpt.com' ? 'chatgpt-user' : null }, { responseTimeoutMs: 200 });
    const outcomes = await identifyBrowserAccounts(host.socketPath, key.privateKey);
    const byProvider = Object.fromEntries(outcomes.map(({ providerId, ...outcome }) => [providerId, outcome]));
    assert.deepEqual(byProvider.openai, {
      providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1', state: 'signed_in',
      accountId: 'chatgpt-user', models: {},
    });
    assert.deepEqual(byProvider.moonshot, {
      providerOrigin: 'https://www.kimi.ai', browserProfileId: 'profile-1', state: 'unreachable',
      reason: 'browser bridge response timed out',
    });
    assert.deepEqual(byProvider.anthropic, {
      providerOrigin: 'https://claude.ai', browserProfileId: 'profile-1', state: 'signed_out',
      reason: 'the page asks to sign in',
    });
    assert.deepEqual(byProvider.xai, {
      providerOrigin: 'https://grok.com', browserProfileId: 'profile-1', state: 'unreachable',
      reason: 'identify result.models is invalid',
    }, 'an answer outside its wire contract is that origin\'s alone');
    assert.equal(outcomes.length, 7);
  });

test('a serving profile none of whose pages answer is named by the known profile whose socket it serves', async (t) => {
  const host = await profileHost(t, 'profile-1', () => undefined, { responseTimeoutMs: 100 });
  const profiles = async (known: string[]) => [...new Set((await identifyBrowserAccounts(host.socketPath,
    key.privateKey, known)).map(({ state, browserProfileId }) => `${browserProfileId}:${state}`))];
  assert.deepEqual(await profiles(['profile-0', 'profile-1']), ['profile-1:unreachable']);
  assert.deepEqual(await profiles(['profile-0']), ['undefined:unreachable'], 'an unknown profile stays unnamed');
});

test('every browser profile the hosts serve answers at every provider origin: an account signed in, or signed out ' +
  'and why', async (t) => {
    const first = await profileHost(t, 'profile-1', (origin) =>
      ({ accountId: origin === 'https://claude.ai' ? 'claude-user' : null }));
    await profileHost(t, 'profile-2', (origin) => ({
      accountId: origin === 'https://chatgpt.com' ? 'chatgpt-user' : null,
      ...origin === 'https://chatgpt.com' ? { models: { chat: ['Latest'] } } : {},
    }), { directory: first.root });
    const outcomes = await identifyBrowserAccounts(first.socketPath, key.privateKey);
    assert.deepEqual(outcomes.filter(({ state }) => state === 'signed_in')
      .sort((a, b) => a.providerId.localeCompare(b.providerId)), [
      {
        providerId: 'anthropic', providerOrigin: 'https://claude.ai', browserProfileId: 'profile-1',
        state: 'signed_in', accountId: 'claude-user', models: {},
      },
      {
        providerId: 'openai', providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-2',
        state: 'signed_in', accountId: 'chatgpt-user', models: { chat: [{ model: 'Latest' }] },
      },
    ]);
    assert.equal(outcomes.length, 14, 'one outcome per profile and provider origin');
    assert.ok(outcomes.every((outcome) => outcome.state === 'signed_in' ||
      (outcome.state === 'signed_out' && outcome.reason === 'the page asks to sign in')));
    assert.equal(first.relayed.length, 7, 'every provider with a browser surface is asked once per profile');
  });

test('a profile\'s provider pages are identified one at a time: the next origin is asked once the one before answered',
  async (t) => {
    let waiting = 0;
    let most = 0;
    const host = await profileHost(t, 'profile-1', async () => {
      waiting += 1;
      most = Math.max(most, waiting);
      await new Promise((resolve) => setTimeout(resolve, 20));
      waiting -= 1;
      return { accountId: null };
    });
    const outcomes = await identifyBrowserAccounts(host.socketPath, key.privateKey);
    assert.equal(outcomes.length, 7);
    assert.equal(most, 1,
      'the extension shows one page at a time, and each identify\'s time runs from when it is asked, not from its turn');
  });

test('only the provider origins asked for are identified', async (t) => {
  const host = await profileHost(t, 'profile-1', (origin) =>
    ({ accountId: origin === 'https://claude.ai' ? 'claude-user' : null }));
  const outcomes = await identifyBrowserAccounts(host.socketPath, key.privateKey, [], ['anthropic', 'xai']);
  assert.deepEqual(host.relayed.map(({ binding }) => binding.providerOrigin).sort(),
    ['https://claude.ai', 'https://grok.com']);
  assert.deepEqual(outcomes.map(({ providerId, state }) => `${providerId}:${state}`).sort(),
    ['anthropic:signed_in', 'xai:signed_out']);
});

test('with no browser profile served, identifying accounts says the extension is not connected', async () => {
  const directory = await mkdtemp(join(socketTmp, 'native-bridge-accounts-empty-'));
  try {
    await assert.rejects(identifyBrowserAccounts(join(directory, 'bridge.sock'), key.privateKey),
      new RegExp(BRIDGE_HOST_UNREACHABLE.replace('.', '\\.')));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
