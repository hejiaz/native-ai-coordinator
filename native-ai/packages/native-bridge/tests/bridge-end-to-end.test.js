import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { SocketBridgeClient, startNativeMessagingBroker } from '../src/broker.ts';
import { browserProfileSocketPath } from '../src/host-layout.ts';
import { NativeMessageDecoder, encodeNativeMessage } from '../src/framing.ts';
import { createInstallationKey } from '../src/protocol.ts';
import { publishExtension } from '../src/extension-files.ts';

// macOS's per-user tmpdir is too long for a Unix socket path; /tmp keeps these fixtures under the limit.
const socketTmp = process.platform === 'darwin' ? '/tmp' : tmpdir();
const BROWSER_PROFILE_ID = 'browser-profile:12345678-1234-4234-8234-123456789012';
const NEW_CHAT = 'https://claude.ai/new';
const grant = {
  surfaceKey: {
    providerId: 'anthropic', accountBindingId: 'account-binding-17', nativeModeId: 'cowork',
    modelId: 'provider_default', effortId: 'provider_default',
  },
  providerOrigin: 'https://claude.ai',
  browserProfileId: BROWSER_PROFILE_ID,
  accountId: 'account-17',
};
const unselected = { observedNativeModeId: null, observedModelId: null, observedEffortId: null };

function memoryStorage(initial = {}) {
  const data = structuredClone(initial);
  return {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => Object.hasOwn(data, key))
      .map((key) => [key, structuredClone(data[key])])),
    set: async (items) => { Object.assign(data, structuredClone(items)); },
  };
}

/** The page a provider tab shows: it answers each content request as the content script would on claude.ai/new. */
function pageReply({ request }) {
  const identity = {
    providerOrigin: grant.providerOrigin, accountId: grant.accountId, conversationId: null, conversationLocator: null,
    ...unselected,
  };
  const base = { requestId: request.requestId, operation: request.operation, status: 'ok' };
  return request.operation === 'identify'
    ? { ...base, value: { profileId: 'page', ...identity } }
    : { ...base, identity, value: { conversationId: null, ...unselected } };
}

test('a request travels the socket on the installation key, runs in the extension, and its result comes back checked',
  async (t) => {
    const directory = await mkdtemp(join(socketTmp, 'native-bridge-e2e-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const key = createInstallationKey();
    const socketPath = join(directory, 'bridge.sock');
    const browserInput = new PassThrough();
    const browserOutput = new PassThrough();
    const extension = join(directory, 'extension');
    const extensionBuild = await publishExtension(new URL('../extension/', import.meta.url).pathname, extension);
    // Chrome runs the published manifest, which the worker names in its hello.
    const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
    const broker = await startNativeMessagingBroker({
      socketPath, installationKey: async () => key.publicKey, extensionBuild, browserInput, browserOutput,
    });
    t.after(() => broker.close());

    // Chrome's native port, joined to the host's stdio: what the extension posts reaches the host, and back.
    const contentMessages = [];
    const attached = new Set();
    const commands = [];
    let deliver;
    const port = {
      onMessage: { addListener: (listener) => { deliver = listener; } },
      onDisconnect: { addListener: () => {} },
      postMessage: (message) => { browserInput.write(encodeNativeMessage(message, 'fromChrome')); },
    };
    const decoder = new NativeMessageDecoder('toChrome');
    browserOutput.on('data', (chunk) => { for (const message of decoder.push(chunk)) deliver(message); });
    globalThis.chrome = {
      runtime: {
        id: 'extension-id',
        getURL: (path) => `chrome-extension://extension-id/${path}`,
        getManifest: () => manifest,
        connectNative: () => port,
        onMessage: { addListener: () => {} },
      },
      storage: { local: memoryStorage({ nativeAiBrowserProfileId: BROWSER_PROFILE_ID }), session: memoryStorage() },
      system: { display: { getInfo: async () => [{ isPrimary: true, workArea: { left: 0, top: 0, width: 1440, height: 900 } }] } },
      windows: {
        getAll: async () => [{ id: 1, type: 'normal' }], getLastFocused: async () => ({ id: 1, type: 'normal' }),
        // A page is driven behind the page of a window of this extension's own, which opens at that page.
        create: async ({ url }) => ({ id: 2, tabs: [{ id: 900, url, active: true, windowId: 2 }] }),
      },
      // Chrome's record of the tabs this extension's debugger is attached to.
      debugger: {
        attach: async ({ tabId }) => { attached.add(tabId); },
        sendCommand: async ({ tabId }, method) => {
          if (!attached.has(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
          commands.push([tabId, method]);
          return {};
        },
        detach: async ({ tabId }) => { attached.delete(tabId); },
      },
      tabs: {
        onRemoved: { addListener: () => {} },
        create: async ({ url, active, windowId }) => ({ id: 31, url, status: 'loading', active, windowId }),
        move: async () => {},
        update: async () => {},
        get: async (tabId) => ({ id: tabId, url: NEW_CHAT, status: 'complete' }),
        sendMessage: async (_tabId, message) => { contentMessages.push(message); return pageReply(message); },
      },
    };
    t.after(() => { delete globalThis.chrome; });
    await import(pathToFileURL(join(extension, 'background.js')).href);
    const scoped = browserProfileSocketPath(socketPath, BROWSER_PROFILE_ID);
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (await access(scoped).then(() => true, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const client = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant });
    const result = await client.invoke('open_session',
      { mode: 'create' },
      { sessionClaim: 'session:2718' });

    assert.deepEqual(result, {
      status: 'ok', value: { conversationId: null, ...unselected },
      session: { browserTargetId: 'tab:31' },
    });
    // The extension ran the request with the profile its own contract gives claude.ai's Cowork mode.
    const created = contentMessages.find(({ request }) => request.operation === 'create_or_attach');
    assert.equal(created.profile.id, 'native-ai/anthropic/browser-extension@1');
    assert.equal(created.profile.browserProfileId, BROWSER_PROFILE_ID);
    // The page is given its target's settings, the part of the app's key the extension reads.
    const { providerId: _provider, accountBindingId: _account, ...settings } = grant.surfaceKey;
    assert.deepEqual(created.request.binding,
      { ...grant, surfaceKey: settings, sessionClaim: 'session:2718', browserTargetId: 'tab:31' });
    // Each message reached a page with focus emulation on, laid out at the work area's width, and a create's tab,
    // held for no turn yet, ends it.
    assert.deepEqual(commands, contentMessages.flatMap(() => [[31, 'Emulation.setFocusEmulationEnabled'],
      [31, 'Emulation.setDeviceMetricsOverride']]));
    assert.deepEqual([...attached], []);

    // A key the host does not hold opens nothing, and nothing more reaches the page.
    const before = contentMessages.length;
    const stranger = new SocketBridgeClient({ socketPath, installationKey: createInstallationKey().privateKey, grant });
    const refused = await stranger.invoke('discover', {});
    assert.deepEqual([refused.status, refused.stage, refused.sent], ['unknown', 'no_page_answer', false]);
    assert.match(refused.detail, /connection authentication failed/);
    assert.equal(contentMessages.length, before);
  });
