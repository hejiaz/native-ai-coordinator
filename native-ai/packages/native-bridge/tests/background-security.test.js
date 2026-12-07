import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_DETAIL_LENGTH, SESSION_TAB_LOST } from '../extension/protocol-contract.js';

function memoryStorage() {
  const data = {};
  return {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => Object.hasOwn(data, key))
      .map((key) => [key, structuredClone(data[key])])),
    set: async (items) => { Object.assign(data, structuredClone(items)); },
  };
}

test('browser operations are accepted only from the authenticated native host channel', async () => {
  let onMessage;
  const tabCalls = [];
  const tabs = new Proxy({
    onRemoved: { addListener: () => {} }, onReplaced: { addListener: () => {} }, onUpdated: { addListener: () => {} },
  }, {
    get: (target, name) => target[name] ?? (async (...args) => {
      tabCalls.push([name, ...args]);
      return { id: args[0], url: 'https://claude.ai/new' };
    }),
  });
  globalThis.chrome = {
    runtime: {
      id: 'extension-id',
      getURL: (path) => `chrome-extension://extension-id/${path}`,
      onMessage: { addListener: (listener) => { onMessage = listener; } },
    },
    storage: { local: memoryStorage(), session: memoryStorage() },
    tabs,
  };
  try {
    await import(`../extension/background.js?security-test=${Date.now()}`);
    const page = { id: 'extension-id', frameId: 0, tab: { id: 4 } };
    const operation = { requestId: 'request-1', operation: 'discover', binding: {}, payload: {} };
    const replies = [];
    const respond = (reply) => { replies.push(reply); };

    // No runtime message runs an operation.
    assert.equal(onMessage(operation, page, respond), false);
    assert.equal(onMessage({ type: 'native-ai.owned-tab.hello', token: '0123456789abcdef0123' }, page, respond), false);
    assert.deepEqual(tabCalls, []);

    // A page's own content script may ask the worker to time one bounded wait; it runs nothing and reads no tab.
    const wait = (ms) => ({ type: 'native-ai.page-wait', ms });
    assert.equal(onMessage(wait(5), { ...page, id: 'other-extension' }, respond), false);
    assert.equal(onMessage(wait(5), { id: 'extension-id', frameId: 0 }, respond), false);
    assert.equal(onMessage(wait('5'), page, respond), false);
    replies.length = 0;
    const startedAt = Date.now();
    assert.equal(onMessage(wait(20), page, respond), true);
    assert.equal(onMessage(wait(60_000), page, respond), true);
    while (replies.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(replies, [{}, {}]);
    assert.ok(Date.now() - startedAt >= 15 && Date.now() - startedAt < 2_000, 'a wait is bounded to one poll\'s length');
    assert.deepEqual(tabCalls, []);
  } finally {
    delete globalThis.chrome;
  }
});

// A valid v4 UUID browser-profile identity that storage.local returns unchanged, so the worker accepts requests for
// exactly this profile.
const BROWSER_PROFILE_ID = 'browser-profile:12345678-1234-4234-8234-123456789012';

const grant = {
  surfaceKey: {
    providerId: 'anthropic', accountBindingId: 'account-binding-17', nativeModeId: 'cowork',
    modelId: 'provider_default', effortId: 'provider_default',
  },
  providerOrigin: 'https://claude.ai',
  browserProfileId: BROWSER_PROFILE_ID,
  accountId: 'account-17',
};
const binding = { ...grant, conversationLocator: 'https://claude.ai/chat/conversation-42', sessionClaim: 'session:2718' };
const NEW_CHAT = 'https://claude.ai/new';

// The profile the worker resolves for claude.ai from its own provider contracts.
const PROFILE_ID = 'native-ai/anthropic/browser-extension@1';

const observedSelection = { observedNativeModeId: null, observedModelId: null, observedEffortId: null };

// Mirrors the exact content-operation ack shape the dispatcher accepts for a create (see dispatcher.test.js).
function createdContentResponse(requestId) {
  return {
    requestId,
    operation: 'create_or_attach',
    status: 'ok',
    identity: {
      providerOrigin: grant.providerOrigin, accountId: grant.accountId,
      conversationId: null, conversationLocator: null, ...observedSelection,
    },
    value: { conversationId: null, ...observedSelection },
  };
}

// A freshly opened tab is driven only once its page shows what the profile reads.
function renderedPageResponse(requestId) {
  return {
    requestId,
    operation: 'identify',
    status: 'ok',
    value: {
      profileId: PROFILE_ID, providerOrigin: grant.providerOrigin, accountId: grant.accountId,
      conversationId: null, conversationLocator: null, ...observedSelection,
    },
  };
}

/** chrome.debugger as Chrome answers it, over its record of the tabs this extension is attached to. */
function fakeDebugger(attached = new Set()) {
  const notAttached = (tabId) => new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
  return {
    attach: async ({ tabId }) => { attached.add(tabId); },
    sendCommand: async ({ tabId }) => {
      if (!attached.has(tabId)) throw notAttached(tabId);
      return {};
    },
    detach: async ({ tabId }) => {
      if (!attached.delete(tabId)) throw notAttached(tabId);
    },
  };
}

// Loads background.js with a chrome stub whose connectNative is a function, so
// connectCoordinatorHost() runs, registers its native-port onMessage listener, and posts
// the profile hello. Returns the captured listener, every message posted to the port, and each runtime reload.
// This loads unpublished source; build-identity replays exercise published modules in extension-build.test.js.
async function startBackground({ tabs, local = memoryStorage(), session = memoryStorage() } = {}) {
  const posted = [];
  const reloads = [];
  let listener = null;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const port = {
    onMessage: { addListener: (fn) => { listener = fn; resolveReady(); } },
    onDisconnect: { addListener: () => {} },
    postMessage: (message) => { posted.push(message); },
  };
  await local.set({ nativeAiBrowserProfileId: BROWSER_PROFILE_ID });
  globalThis.chrome = {
    runtime: {
      id: 'extension-id',
      getURL: (path) => `chrome-extension://extension-id/${path}`,
      reload: () => { reloads.push(true); },
      getManifest: () => ({ manifest_version: 3, version: '0.1.0' }),
      connectNative: () => port,
      onMessage: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onInstalled: { addListener: () => {} },
    },
    storage: { local, session },
    system: { display: { getInfo: async () => [{ isPrimary: true, workArea: { left: 0, top: 0, width: 1440, height: 900 } }] } },
    windows: {
      getAll: async () => [{ id: 1, type: 'normal' }], getLastFocused: async () => ({ id: 1, type: 'normal' }),
      // Every page is driven behind the page of a window of this extension's own, which opens at that page; a tab opens
      // there (by tabs.create, so a test sees each tab opened), and a tab elsewhere is moved there.
      create: async ({ url }) => ({ id: 2, tabs: [{ id: 900, url, active: true, windowId: 2 }] }),
    },
    debugger: fakeDebugger(),
    tabs: {
      onRemoved: { addListener: () => {} },
      move: async () => {},
      ...(tabs ?? {
        create: async () => { throw new Error('tabs.create must not be reached'); },
        get: async () => { throw new Error('tabs.get must not be reached'); },
        sendMessage: async () => { throw new Error('tabs.sendMessage must not be reached'); },
      }),
    },
  };
  await import(`../extension/background.js?bg=${Date.now()}-${Math.random()}`);
  await ready;
  return { listener, posted, port, reloads };
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

test('an unpublished worker says hello without a build, naming its manifest\'s version, and reloads when the host '
  + 'asks for the installed one', async () => {
    try {
      const { listener, posted, reloads } = await startBackground();
      assert.deepEqual(posted,
        [{ kind: 'browser_profile_hello', browserProfileId: BROWSER_PROFILE_ID, version: '0.1.0' }]);
      listener({ kind: 'reload', build: 'build-b' });
      await flush();
      assert.deepEqual(reloads, [true]);
      assert.deepEqual(posted.slice(1), [], 'a reload request is no operation, and nothing answers it');
    } finally {
      delete globalThis.chrome;
    }
  });

test('a second reload request for the same build shows the instruction instead of reloading', async () => {
  const local = memoryStorage();
  try {
    const first = await startBackground({ local });
    first.listener({ kind: 'reload', build: 'build-b' });
    await flush();
    assert.deepEqual(first.reloads, [true]);

    // The next worker still reports another build after an attempted reload, and declines another attempt.
    const second = await startBackground({ local });
    second.listener({ kind: 'reload', build: 'build-b' });
    await flush();
    assert.deepEqual(second.reloads, []);
    assert.deepEqual(second.posted.slice(1), [{ kind: 'reload_declined' }]);

    // A later installed build is worth one reload of its own.
    second.listener({ kind: 'reload', build: 'build-c' });
    await flush();
    assert.deepEqual(second.reloads, [true]);
  } finally {
    delete globalThis.chrome;
  }
});

test('the worker keeps no grant registry: a registration is refused like any malformed request', async () => {
  try {
    const { listener, posted } = await startBackground();
    assert.deepEqual(posted,
      [{ kind: 'browser_profile_hello', browserProfileId: BROWSER_PROFILE_ID, version: '0.1.0' }]);

    // Nothing registers grants or profiles with this extension: such a message is checked as a request and refused.
    listener({ kind: 'register_grants', entries: [{ grant }] });
    await flush();
    assert.deepEqual(posted.slice(1), [{
      requestId: 'unknown', status: 'unknown',
      detail: 'browser operation failed closed: browser request has unknown field kind', stage: 'no_page_answer', sent: false,
    }]);
  } finally {
    delete globalThis.chrome;
  }
});

// What a reading of a turn carries from the app's turn record.
const READING = {
  attemptId: 'attempt-1', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'go', startedAtMs: 1,
};

test('the worker checks each request once, before any tab: shape, profile, provider origin and mode', async () => {
  try {
    const { listener, posted } = await startBackground();
    const refused = async (request) => {
      listener(request);
      await flush();
      return posted.at(-1);
    };
    const observe = (change) => ({
      requestId: 'request-checked', operation: 'observe', binding: { ...binding, ...change }, payload: READING,
    });
    for (const [request, reason] of [
      [observe({ browserProfileId: 'browser-profile:other' }), 'browser request names another browser profile'],
      [observe({ providerOrigin: 'https://example.com', conversationLocator: 'https://example.com/chat/1' }),
        'browser request origin is not a provider origin'],
      [observe({ surfaceKey: { ...grant.surfaceKey, nativeModeId: 'chat' } }),
        'browser request mode chat is not one its provider declares'],
      [observe({ conversationLocator: 'https://example.com/chat/1' }),
        'binding conversationLocator is invalid'],
      [{ ...observe({}), payload: { attemptId: 'attempt-1', selector: '#send' } },
        'observe payload.selector is not recognized'],
      [{ ...observe({}), operation: 'eval_script' }, 'browser operation is not allowlisted'],
      [{ ...observe({}), signature: 'x' }, 'browser request has unknown field signature'],
      [{ ...observe({}), operation: 'identify', payload: {} }, 'binding has unknown field surfaceKey'],
      [{ ...observe({}), operation: 'identify', binding: { providerOrigin: 'https://example.com' }, payload: {} },
        'browser request origin is not a provider origin'],
    ]) {
      // A request refused before any tab sent nothing; a read of a turn, refused so, cannot say whether its turn was.
      assert.deepEqual(await refused(request), {
        requestId: 'request-checked', status: 'unknown', detail: `browser operation failed closed: ${reason}`,
        stage: 'no_page_answer', sent: request.operation === 'observe' ? 'unknown' : false,
      }, reason);
    }
  } finally {
    delete globalThis.chrome;
  }
});

test('a request for a pinned model runs with the model names the request carries for its mode', async () => {
  const sent = [];
  const tabs = {
    create: async ({ url }) => ({ id: 51, url, status: 'complete' }),
    update: async () => {},
    get: async (tabId) => ({ id: tabId, url: 'https://chatgpt.com/', status: 'complete' }),
    sendMessage: async (_tabId, message) => { sent.push(message); throw new Error('page is gone'); },
  };
  const pinned = {
    surfaceKey: {
      providerId: 'openai', accountBindingId: 'account-binding-9', nativeModeId: 'chat',
      modelId: 'gpt-5-6-sol', effortId: 'provider_default',
    },
    providerOrigin: 'https://chatgpt.com', browserProfileId: BROWSER_PROFILE_ID, accountId: 'chatgpt-account',
  };
  try {
    const { listener, posted } = await startBackground({ tabs });
    listener({
      requestId: 'request-pinned', operation: 'discover', binding: pinned, payload: {},
      offeredModelNames: ['Latest', 'GPT-5.6 Sol'],
    });
    while (sent.length === 0) await flush();
    const { profile } = sent[0];
    assert.equal(profile.id, 'native-ai/openai/browser-extension@1');
    assert.equal(profile.browserProfileId, BROWSER_PROFILE_ID);
    assert.deepEqual(profile.selection.model.options['gpt-5-6-sol'],
      { selector: '[role="menuitemradio"]', accessibleName: 'GPT-5.6 Sol' });
    assert.equal(profile.selection.model.values['GPT-5.6 Sol'], 'gpt-5-6-sol');

    // A request that carries no names names no model; names that are not a list of text are refused before any tab.
    listener({ requestId: 'request-unnamed', operation: 'discover', binding: pinned, payload: {} });
    while (sent.length === 1) await flush();
    assert.equal(sent[1].profile.selection.model.options, undefined);
    listener({ requestId: 'request-bad-names', operation: 'discover', binding: pinned, payload: {},
      offeredModelNames: 'Latest' });
    await flush();
    assert.deepEqual(posted.at(-1), { requestId: 'request-bad-names', status: 'unknown',
      detail: 'browser operation failed closed: browser request offeredModelNames is invalid', stage: 'no_page_answer',
      sent: false });
  } finally {
    delete globalThis.chrome;
  }
});

// A valid create runs with the profile this extension resolves from its own provider contract, opens an owned
// tab behind the page of a window of its own, and returns an { status: 'ok' } response naming that tab to the native host: the positive
// counterpart to the fail-closed paths.
test('a valid browser operation returns an ok response, with no registration before it', async () => {
  const tabs = {
    create: async ({ url, active }) => {
      assert.deepEqual([url, active], [NEW_CHAT, false]);
      return { id: 31, url, status: 'loading' };
    },
    update: async () => {},
    get: async (tabId) => ({ id: tabId, url: NEW_CHAT, status: 'complete' }),
    sendMessage: async (_tabId, { request }) => request.operation === 'identify'
      ? renderedPageResponse(request.requestId)
      : createdContentResponse(request.requestId),
  };
  const create = {
    requestId: 'request-1', operation: 'open_session', binding: { ...grant, sessionClaim: 'session:1' },
    payload: { mode: 'create' },
  };
  try {
    const { listener, posted } = await startBackground({ tabs });
    listener(create);
    await flush();
    assert.equal(posted.length, 2);
    assert.equal(posted[1].requestId, 'request-1');
    assert.equal(posted[1].status, 'ok');
    assert.deepEqual(posted[1].session, { browserTargetId: 'tab:31' });
  } finally {
    delete globalThis.chrome;
  }
});

test('an operation on a session whose tab is gone before its conversation was recorded reports it lost, exactly', async () => {
  try {
    const { listener, posted } = await startBackground();
    listener({
      requestId: 'request-lost', operation: 'observe', binding: { ...grant, sessionClaim: 'session:lost' },
      payload: READING,
    });
    await flush();
    assert.deepEqual(posted.at(-1),
      { requestId: 'request-lost', status: 'unknown', detail: SESSION_TAB_LOST, stage: 'no_page_answer', sent: 'unknown' });
  } finally {
    delete globalThis.chrome;
  }
});

test('only the extension\'s own lost-session outcome reads as lost; a browser failure that says the same does not',
  async () => {
    const tabs = {
      // A browser call that fails with text that happens to be the lost-session outcome's.
      create: async () => { throw new Error(SESSION_TAB_LOST); },
      get: async () => { throw new Error('tabs.get must not be reached'); },
    };
    try {
      const { listener, posted } = await startBackground({ tabs });
      listener({
        requestId: 'request-create', operation: 'open_session', binding: { ...grant, sessionClaim: 'session:new' },
        payload: { mode: 'create' },
      });
      while (posted.length < 2) await flush();
      assert.deepEqual(posted.at(-1), {
        requestId: 'request-create', status: 'unknown',
        detail: `browser operation failed closed: ${SESSION_TAB_LOST}`, stage: 'no_page_answer', sent: false,
      });
    } finally {
      delete globalThis.chrome;
    }
  });

test('a browser failure is relayed in the browser\'s own words, whole up to the length a detail may be', async () => {
  const outcome = 'browser operation failed closed: ';
  const refusal = `Invalid value for "state" <minimized>: ${'the window cannot take that state now. '.repeat(8)}`;
  try {
    for (const [thrown, detail] of [
      [refusal, `${outcome}${refusal}`],
      ['x'.repeat(MAX_DETAIL_LENGTH), `${outcome}${'x'.repeat(MAX_DETAIL_LENGTH - outcome.length)}`],
    ]) {
      const tabs = {
        create: async () => { throw new Error(thrown); },
        get: async () => { throw new Error('tabs.get must not be reached'); },
      };
      const { listener, posted } = await startBackground({ tabs });
      listener({
        requestId: 'request-create', operation: 'open_session', binding: { ...grant, sessionClaim: 'session:new' },
        payload: { mode: 'create' },
      });
      while (posted.length < 2) await flush();
      assert.deepEqual(posted.at(-1),
        { requestId: 'request-create', status: 'unknown', detail, stage: 'no_page_answer', sent: false });
    }
  } finally {
    delete globalThis.chrome;
  }
});

test('failed browser operations echo only a strictly validated requestId back to the native host', async () => {
  try {
    // A binding at an origin no provider contract names, so every forwarded operation fails closed in closedResponse().
    const foreign = {
      ...binding, providerOrigin: 'https://example.com', conversationLocator: 'https://example.com/chat/1',
    };
    const { listener, posted } = await startBackground();
    assert.equal(posted.length, 1); // profile hello only

    // Malformed/attacker-influenced requestId is replaced with 'unknown'.
    listener({ requestId: 'attacker id with spaces & <script>', operation: 'discover', binding: foreign, payload: {} });
    await flush();
    assert.equal(posted.length, 2);
    assert.deepEqual(posted[1], {
      requestId: 'unknown',
      status: 'unknown',
      detail: 'browser operation failed closed: request id is invalid', stage: 'no_page_answer', sent: false,
    }, 'the check that failed is named');

    // A valid requestId (matching the strict field pattern) is echoed verbatim.
    listener({ requestId: 'request-7', operation: 'discover', binding: foreign, payload: {} });
    await flush();
    assert.equal(posted.length, 3);
    assert.deepEqual(posted[2], {
      requestId: 'request-7', status: 'unknown',
      detail: 'browser operation failed closed: browser request origin is not a provider origin', stage: 'no_page_answer',
      sent: false,
    });

    // A non-string requestId is replaced with 'unknown'.
    listener({ requestId: 42, operation: 'discover', binding: foreign, payload: {} });
    await flush();
    assert.equal(posted.length, 4);
    assert.equal(posted[3].requestId, 'unknown');

    // A missing requestId is replaced with 'unknown'.
    listener({ operation: 'discover', binding: foreign, payload: {} });
    await flush();
    assert.equal(posted.length, 5);
    assert.equal(posted[4].requestId, 'unknown');
  } finally {
    delete globalThis.chrome;
  }
});

// A host that exits at once (its launch config is not provisioned yet, or its manifest was removed) must not have
// Chrome relaunch it every second for the whole browser session; a host that answered is reconnected quickly.
test('the native-host reconnect backs off while the host keeps exiting and resets once the host speaks', async () => {
  const ports = [];
  const delays = [];
  const reconnects = [];
  let lastErrorReads = 0;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms < 1_000) return realSetTimeout(callback, ms, ...args);
    // A request's answer timer, armed as it arrives and longer than any reconnect delay, runs as it would.
    if (ms > 20_000) return realSetTimeout(callback, ms, ...args).unref();
    delays.push(ms);
    reconnects.push(callback);
    return 0;
  };
  const connectNative = () => {
    const port = { posted: [] };
    port.onMessage = { addListener: (fn) => { port.message = fn; } };
    port.onDisconnect = { addListener: (fn) => { port.disconnect = fn; } };
    port.postMessage = (message) => { port.posted.push(message); };
    ports.push(port);
    return port;
  };
  globalThis.chrome = {
    runtime: {
      id: 'extension-id',
      getURL: (path) => `chrome-extension://extension-id/${path}`,
      connectNative,
      getManifest: () => ({ manifest_version: 3, version: '0.1.0' }),
      get lastError() { lastErrorReads += 1; return { message: 'Native host has exited.' }; },
      onMessage: { addListener: () => {} },
    },
    storage: {
      local: { get: async () => ({ nativeAiBrowserProfileId: BROWSER_PROFILE_ID }), set: async () => {} },
      session: memoryStorage(),
    },
    tabs: { onRemoved: { addListener: () => {} } },
  };
  const exitAndReconnect = async () => {
    const count = ports.length;
    ports.at(-1).disconnect();
    reconnects.shift()();
    while (ports.length === count) await flush();
  };
  try {
    await import(`../extension/background.js?backoff=${Date.now()}`);
    while (ports.length === 0) await flush();
    for (let exits = 0; exits < 8; exits += 1) await exitAndReconnect();
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 20_000, 20_000, 20_000]);
    assert.ok(lastErrorReads >= 8, 'every disconnect consumes its runtime error');

    ports.at(-1).message({ requestId: 'request-1', operation: 'discover', binding: grant, payload: {} });
    await exitAndReconnect();
    assert.equal(delays.at(-1), 1_000, 'a host that answered is reconnected at the short delay');
    await exitAndReconnect();
    assert.equal(delays.at(-1), 2_000);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    delete globalThis.chrome;
  }
});

test('identify reads which account is signed in at an origin afresh; the worker stores no account', async () => {
  const created = [];
  const removed = [];
  const stores = [];
  const tabs = {
    create: async (options) => { created.push(options); return { id: 61, url: options.url, status: 'complete' }; },
    get: async (tabId) => ({ id: tabId, url: NEW_CHAT, status: 'complete' }),
    remove: async (tabId) => { removed.push(tabId); },
    sendMessage: async (_tabId, { request: content }) => ({
      requestId: content.requestId, operation: content.operation, status: 'ok',
      value: { accountId: grant.accountId, models: { chat: ['Opus 5.5'] } },
    }),
  };
  const local = memoryStorage();
  const recording = {
    get: local.get, set: async (items) => { stores.push(structuredClone(items)); await local.set(items); },
  };
  try {
    const { listener, posted } = await startBackground({ tabs, local: recording });
    listener({ requestId: 'request-identify', operation: 'identify', binding: { providerOrigin: grant.providerOrigin },
      payload: {} });
    while (posted.length < 2) await flush();
    assert.deepEqual(posted, [
      { kind: 'browser_profile_hello', browserProfileId: BROWSER_PROFILE_ID, version: '0.1.0' },
      {
        requestId: 'request-identify', status: 'ok',
        value: {
          browserProfileId: BROWSER_PROFILE_ID, providerOrigin: grant.providerOrigin, accountId: grant.accountId,
          models: { chat: ['Opus 5.5'] },
        },
      },
    ]);
    assert.deepEqual(created, [{ url: NEW_CHAT, active: false, windowId: 2 }],
      'behind the page of a window of its own');
    assert.deepEqual(removed, [61]);
    // Besides the profile's own id, only the tab's record is written while the read holds it; no account is stored.
    assert.deepEqual(stores.filter((items) => !Object.hasOwn(items, 'nativeAiBrowserProfileId')).slice(-2),
      [{ 'native-ai.openedTabs': [61] }, { 'native-ai.openedTabs': [] }]);
    const written = ['nativeAiBrowserProfileId', 'native-ai.openedTabs'];
    assert.ok(stores.every((items) => Object.keys(items).every((key) => written.includes(key))),
      JSON.stringify(stores));
  } finally {
    delete globalThis.chrome;
  }
});

test('a tab the browser replaces under a new id stays this extension\'s tab under that id', async () => {
  let onReplaced;
  const local = memoryStorage();
  const session = memoryStorage();
  await local.set({ 'native-ai.openedTabs': [4] });
  await session.set({ 'native-ai.extensionRun': true, 'native-ai.pendingChats': { 'session:a': 4 } });
  globalThis.chrome = {
    runtime: { id: 'extension-id', getURL: (path) => `chrome-extension://extension-id/${path}` },
    storage: { local, session },
    tabs: { onReplaced: { addListener: (listener) => { onReplaced = listener; } } },
  };
  try {
    await import(`../extension/background.js?replaced=${Date.now()}`);
    onReplaced(9, 4);
    let stored;
    for (let turn = 0; turn < 50 && !stored?.includes(9); turn += 1) {
      await flush();
      stored = (await local.get('native-ai.openedTabs'))['native-ai.openedTabs'];
    }
    assert.deepEqual(stored, [9]);
    assert.deepEqual((await session.get('native-ai.pendingChats'))['native-ai.pendingChats'], { 'session:a': 9 },
      'its pending chat\'s claim follows it');
  } finally {
    delete globalThis.chrome;
  }
});

test('a session tab the browser closes is no longer this extension\'s', async () => {
  let onRemoved;
  const local = memoryStorage();
  const session = memoryStorage();
  await local.set({ 'native-ai.openedTabs': [4] });
  await session.set({ 'native-ai.extensionRun': true, 'native-ai.pendingChats': { 'session:a': 4 } });
  globalThis.chrome = {
    runtime: { id: 'extension-id', getURL: (path) => `chrome-extension://extension-id/${path}` },
    storage: { local, session },
    tabs: { onRemoved: { addListener: (listener) => { onRemoved = listener; } } },
  };
  try {
    await import(`../extension/background.js?removed=${Date.now()}`);
    onRemoved(4, { windowId: 1, isWindowClosing: true });
    let stored;
    for (let turn = 0; turn < 50 && (!stored || stored.includes(4)); turn += 1) {
      await flush();
      stored = (await local.get('native-ai.openedTabs'))['native-ai.openedTabs'];
    }
    assert.deepEqual(stored, []);
    assert.deepEqual((await session.get('native-ai.pendingChats'))['native-ai.pendingChats'], {});
  } finally {
    delete globalThis.chrome;
  }
});

/** What the claude.ai page at `url` shows its content script: the fixture account, and the conversation of its path. */
function claudePageAt(url) {
  const conversationId = new URL(url).pathname.split('/').pop();
  return {
    providerOrigin: grant.providerOrigin, accountId: grant.accountId, conversationId, conversationLocator: url,
    ...observedSelection,
  };
}

/**
 * claude.ai tabs, `initial` by id, whose pages answer every content request from the page they show; a create opens one
 * from id 100 on. `change(tabId, change)` changes a tab and reports it, as Chrome's tabs.onUpdated does.
 */
function claudeTabs(initial) {
  const tabs = new Map(Object.entries(initial).map(([id, tab]) =>
    [Number(id), { id: Number(id), status: 'complete', windowId: 1, ...tab }]));
  let nextId = 100;
  let onUpdated;
  const answer = (request, url) => {
    const page = claudePageAt(url);
    return request.operation === 'identify'
      ? { requestId: request.requestId, operation: 'identify', status: 'ok', value: { profileId: PROFILE_ID, ...page } }
      : { requestId: request.requestId, operation: request.operation, status: 'ok', identity: page,
        value: { attemptId: request.payload.attemptId, state: 'running' } };
  };
  return {
    tabs,
    held: () => [...tabs.values()].filter(({ autoDiscardable }) => autoDiscardable === false).map(({ id }) => id),
    change(tabId, change) {
      if (change.url) tabs.get(tabId).url = change.url;
      onUpdated?.(tabId, change, { ...tabs.get(tabId) });
    },
    api: {
      onUpdated: { addListener: (listener) => { onUpdated = listener; } },
      create: async ({ url, windowId }) => {
        const tab = { id: nextId++, url, status: 'complete', windowId };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      get: async (tabId) => {
        if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
        return { ...tabs.get(tabId) };
      },
      update: async (tabId, properties) => {
        Object.assign(tabs.get(tabId), properties);
        return { ...tabs.get(tabId) };
      },
      query: async () => [...tabs.values()].map((tab) => ({ ...tab })),
      sendMessage: async (tabId, { request }) => answer(request, tabs.get(tabId).url),
    },
  };
}

/** Extension storage holding `tabIds` as the tabs this extension opened in this browser session, and `claims`. */
async function ownedTabStorage(tabIds, claims = {}) {
  const local = memoryStorage();
  const session = memoryStorage();
  await local.set({ 'native-ai.openedTabs': tabIds });
  await session.set({ 'native-ai.extensionRun': true, 'native-ai.pendingChats': claims });
  return { local, session };
}

// Whether a session's tab stays loaded is the app's to say: a provider page that changes its own query or fragment while
// idle between turns is still at its conversation, and the extension lets no hold go of its own.
test('a held session tab keeps its hold as its page changes its own address, until the app lets the session go',
  async () => {
    const browser = claudeTabs({ 8: { url: binding.conversationLocator, autoDiscardable: false } });
    try {
      const { listener, posted } = await startBackground({ tabs: browser.api, ...await ownedTabStorage([8]) });
      browser.change(8, { status: 'loading', url: `${binding.conversationLocator}?model=claude-next` });
      browser.change(8, { url: `${binding.conversationLocator}?model=claude-next#reply-2` });
      await flush();
      assert.deepEqual(browser.held(), [8], 'the page\'s own address changes leave its hold');

      const count = posted.length;
      listener({ requestId: 'request-release', operation: 'release_hold', binding, payload: {} });
      while (posted.length === count) await flush();
      assert.deepEqual(posted.at(-1), { requestId: 'request-release', status: 'ok', value: { released: true } });
      assert.deepEqual(browser.held(), [], 'the app\'s release lets it go');
    } finally {
      delete globalThis.chrome;
    }
  });

