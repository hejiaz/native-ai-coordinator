import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  asksPlanReload, dispatchBrowserOperation, requestProfile, validateBrowserRequest,
} from '../extension/dispatcher.js';
import {
  HOST_RESPONSE_TIMEOUT_MS, OutcomeError, SESSION_BUSY, SESSION_TAB_LOST, TURN_FAILED, TURN_NOT_SENT,
} from '../extension/protocol-contract.js';
import { checkBridgeFailure } from '../extension/bridge-results.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { createOwnedTabStore } from '../extension/owned-tabs.js';
import { createTabUsage, discardIdleTabs, IDLE_DISCARD_MS } from '../extension/idle-tabs.js';
import { validateBridgeHandlerResult } from '../src/protocol.ts';
// What the worker answers itself, and the gate on a submit's Send press, read as the worker defines them.
import * as dispatcher from '../extension/dispatcher.js';
import * as worker from '../extension/background-tab.js';
import { PAGE_PRESS_MESSAGE } from '../extension/content-operations.js';

const grant = {
  surfaceKey: { nativeModeId: 'chat', modelId: 'provider_default', effortId: 'provider_default' },
  providerOrigin: 'https://claude.ai',
  browserProfileId: 'profile-work',
  accountId: 'account-17',
};
const NEW_CHAT = 'https://claude.ai/new';
const LOCATOR = 'https://claude.ai/chat/conversation-42';
const MINTED = 'https://claude.ai/chat/minted-1';
const profile = {
  schemaVersion: 1,
  id: 'claude-fixture-v1',
  providerOrigin: grant.providerOrigin,
  newChatUrl: NEW_CHAT,
  browserProfileId: grant.browserProfileId,
  identity: {
    account: { selector: '#account', attribute: 'aria-label' },
    conversation: { source: 'location_path', prefix: '/chat/' },
  },
  selection: { nativeMode: { source: 'presence_map', absentValue: 'chat', markers: {} } },
  controls: {
    composer: '#composer', submit: '#send', busy: null, userTurn: '#user-turn',
    response: { selector: '#reply', finished: '#finished' },
  },
};
const noSettings = { observedNativeModeId: null, observedModelId: null, observedEffortId: null };
const fast = { sleep: async () => {}, readyTimeoutMs: 1_000 };

function memoryStorage() {
  const data = {};
  return {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => Object.hasOwn(data, key))
      .map((key) => [key, structuredClone(data[key])])),
    set: async (items) => { Object.assign(data, structuredClone(items)); },
  };
}

/** Browser-session storage as Chrome's answers: each read and write completes a moment later, a round trip away. */
function roundTripStorage() {
  const storage = memoryStorage();
  const later = () => new Promise((resolve) => setTimeout(resolve, 1));
  return {
    get: async (keys) => {
      await later();
      return storage.get(keys);
    },
    set: async (items) => {
      const written = structuredClone(items);
      await later();
      await storage.set(written);
    },
  };
}

/** The static page of the extension's window, its active tab, as `chrome.runtime.getURL` names it. */
const WINDOW_PAGE = 'chrome-extension://bridge-extension/window.html';

/**
 * A browser whose tabs answer content requests from the URL they are on; it has one normal window unless `windowless`.
 * `reply(request, tab, { emulated })` is told whether the tab had focus emulation when its page was sent the request.
 */
function fakeBrowser({
  reply = defaultReply, tabs: initial = {}, windowless = false, windows: initialWindows, lastFocused = 1,
} = {}) {
  const tabs = new Map(Object.entries(initial).map(([id, tab]) => [
    Number(id), { id: Number(id), status: 'complete', ...(typeof tab === 'string' ? { url: tab } : tab) },
  ]));
  const calls = [];
  const deadlines = [];
  let nextId = 100;
  // The page a new window opens at takes an id of its own, so provider tabs are numbered from 100 whatever opens.
  let nextPageId = 900;
  // Chrome's record of the tabs this extension's debugger is attached to, and of those with focus emulation on.
  const attached = new Set();
  const emulated = new Set();
  const noTab = (tabId) => {
    if (!tabs.has(tabId)) throw new Error(`No tab with given id ${tabId}.`);
  };
  const windows = windowless ? [] : initialWindows ?? [{ id: 1, type: 'normal' }];
  // A window shows one active tab.
  const activate = (tab) => {
    for (const other of tabs.values()) if (other.windowId === tab.windowId) other.active = other === tab;
  };
  // Where each window opened, by its asked bounds.
  const bounds = [];
  const chromeApi = {
    // A laptop's built-in display, its work area below the menu bar, and a second display that is not primary.
    system: {
      display: {
        getInfo: async () => [
          { isPrimary: false, workArea: { left: -1920, top: 0, width: 1920, height: 1080 } },
          { isPrimary: true, workArea: { left: 0, top: 25, width: 1512, height: 920 } },
        ],
      },
    },
    windows: {
      getAll: async (filter) => windows.filter((window) => filter?.windowTypes?.includes(window.type) ?? true)
        .map((window) => ({
          ...window,
          ...(filter?.populate ? { tabs: [...tabs.values()].filter(({ windowId }) => windowId === window.id)
            .map((tab) => ({ ...tab })) } : {}),
        })),
      // Chrome's last-focused window of the asked types; the fake's `lastFocused` names it.
      getLastFocused: async (filter) => {
        const window = windows.find(({ id, type }) => id === lastFocused && (filter?.windowTypes?.includes(type) ?? true));
        if (!window) throw new Error('No last-focused window');
        return { ...window };
      },
      update: async (windowId, properties) => {
        calls.push(['updateWindow', windowId, properties]);
        const window = windows.find(({ id }) => id === windowId);
        if (!window) throw new Error(`No window with id: ${windowId}`);
        Object.assign(window, properties);
        return { ...window };
      },
      create: async ({ url, focused, type, state, left, top, width, height }) => {
        calls.push(['createWindow', url, focused, type, state]);
        bounds.push({ left, top, width, height });
        const window = { id: 2 + windows.length, type, state, focused, left, top, width, height };
        // A window opens at its page, its one tab and so its active tab. Chrome names a page that has not committed
        // yet by its pending URL alone, as it reports a new window's page (real Chrome 155, five windows in a row).
        const tab = { id: nextPageId++, url: '', pendingUrl: url, status: 'loading', windowId: window.id, active: true };
        tabs.set(tab.id, tab);
        windows.push(window);
        return { ...window, tabs: [{ ...tab }] };
      },
    },
    runtime: { getURL: (path) => `chrome-extension://bridge-extension/${path}` },
    debugger: {
      attach: async ({ tabId }, version) => {
        calls.push(['attach', tabId, version]);
        noTab(tabId);
        if (attached.has(tabId)) throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
        attached.add(tabId);
      },
      sendCommand: async ({ tabId }, method, params) => {
        calls.push(['sendCommand', tabId, method, params]);
        noTab(tabId);
        if (!attached.has(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
        // A discarded tab has no page to take a command: real Chrome 155 attaches at once, leaves the command
        // unanswered and applies it once the tab loads again. Here it fails at once.
        if (tabs.get(tabId).discarded) throw new Error('the command waits for the discarded tab to load again');
        if (method === 'Emulation.setFocusEmulationEnabled' && params?.enabled) emulated.add(tabId);
        return {};
      },
      detach: async ({ tabId }) => {
        calls.push(['detach', tabId]);
        noTab(tabId);
        if (!attached.delete(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
        emulated.delete(tabId);
      },
    },
    tabs: {
      create: async ({ url, active, windowId }) => {
        calls.push(['create', url, active]);
        // Chrome puts a tab with no window named in its current window, a new one when that window takes no tabs.
        const tab = { id: nextId++, url, status: 'loading', windowId };
        tabs.set(tab.id, tab);
        if (active) activate(tab);
        return { ...tab };
      },
      update: async (tabId, properties) => {
        calls.push(['update', tabId, properties]);
        if (properties.active) activate(tabs.get(tabId));
        if (Object.hasOwn(properties, 'autoDiscardable')) tabs.get(tabId).autoDiscardable = properties.autoDiscardable;
      },
      move: async (tabId, { windowId }) => {
        calls.push(['move', tabId, windowId]);
        Object.assign(tabs.get(tabId), { windowId, active: false });
      },
      remove: async (tabId) => {
        calls.push(['remove', tabId]);
        if (!tabs.delete(tabId)) throw new Error(`No tab with id: ${tabId}`);
        // A closed tab takes its debugger session, and its focus emulation, with it.
        attached.delete(tabId);
        emulated.delete(tabId);
      },
      get: async (tabId) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        const snapshot = { ...tab };
        if (tab.status === 'loading') tab.status = 'complete';
        return snapshot;
      },
      // Chrome answers a match pattern; this one answers every tab at the pattern's origin.
      query: async ({ url }) => [...tabs.values()].filter((tab) => tab.url?.startsWith(new URL(url).origin))
        .map((tab) => ({ ...tab })),
      sendMessage: async (tabId, message, options) => {
        calls.push(['sendMessage', tabId, message.request, options]);
        deadlines.push(message.deadlineMs);
        return reply(message.request, tabs.get(tabId), { emulated: emulated.has(tabId) });
      },
    },
  };
  return { chromeApi, tabs, windows, calls, deadlines, bounds, attached, emulated };
}

function identityAt(url) {
  const pending = new URL(url).pathname === '/new';
  return {
    providerOrigin: grant.providerOrigin,
    accountId: grant.accountId,
    conversationId: pending ? null : new URL(url).pathname.split('/').pop(),
    conversationLocator: pending ? null : url,
    ...noSettings,
  };
}

function defaultReply(request, tab) {
  const identity = identityAt(tab.url);
  const base = { requestId: request.requestId, operation: request.operation, status: 'ok', identity };
  switch (request.operation) {
    case 'identify': {
      // An identify carries the page once, as its value.
      const { identity: _named, ...answer } = base;
      return { ...answer, value: { profileId: profile.id, ...identity } };
    }
    case 'create_or_attach':
    case 'reopen':
      return { ...base, value: { conversationId: identity.conversationId, ...noSettings } };
    case 'prepare':
      return { ...base, value: { attemptId: request.payload.attemptId, nativeAttemptAnchor: ANCHOR } };
    case 'submit':
      return { ...base, value: { attemptId: request.payload.attemptId } };
    default:
      return { ...base, value: { attemptId: request.payload.attemptId, state: 'running' } };
  }
}

const CLAIM = 'session:aaaa';
const OTHER_CLAIM = 'session:bbbb';
const ANCHOR = 'turn-anchor:none';
// What a reading of the turn carries from the app's turn record.
const READING = { attemptId: 'attempt-1', nativeAttemptAnchor: ANCHOR, textStart: 'go', startedAtMs: 1 };

/** Entries are `[tabId, claim?]`: tabs this extension opened, a claimed one held for that pending chat. */
async function ownedStore(entries = []) {
  const store = createOwnedTabStore(memoryStorage(), memoryStorage());
  for (const [tabId, claim] of entries) await store.record(tabId, claim ? { claim } : undefined);
  return store;
}

const request = (operation, session = {}, payload = {}, requestId = 'request-1') =>
  ({ requestId, operation, binding: { ...grant, ...session }, payload });
const createRequest = (requestId = 'request-1', claim = CLAIM) =>
  request('open_session', { sessionClaim: claim }, { mode: 'create' }, requestId);
const attachRequest = (claim = CLAIM, requestId = 'request-1') =>
  request('open_session', { sessionClaim: claim, conversationLocator: LOCATOR }, { mode: 'attach' }, requestId);
const observeRequest = (session) => request('observe', session, READING);
const sendTurn = (session = { sessionClaim: CLAIM }) =>
  request('send_turn', session, { attemptId: 'attempt-1', text: 'go', nativeAttemptAnchor: ANCHOR });
// A session bound to its conversation.
const BOUND = { sessionClaim: CLAIM, conversationLocator: LOCATOR };
// Provider tabs opened at a page, each behind the page of the window of this extension's tabs.
const opened = (calls) => calls.filter(([kind]) => kind === 'create');
// The window of this extension's tabs, opened at its own page: unfocused, normal, never minimized.
const OPENED_WINDOW = ['createWindow', WINDOW_PAGE, false, 'normal', 'normal'];
const openedWindows = (calls) => calls.filter(([kind]) => kind === 'createWindow');
const sentTabs = (calls) => calls.filter(([kind]) => kind === 'sendMessage').map(([, tabId]) => tabId);
const sentOperations = (calls) => calls.filter(([kind]) => kind === 'sendMessage')
  .map(([, , content]) => content.operation);

test('every content step of an operation must end by one deadline set before the host stops waiting for it', async () => {
  const { chromeApi, deadlines } = fakeBrowser();
  await dispatchBrowserOperation(chromeApi, createRequest(), profile, await ownedStore(), { ...fast, now: () => 1_000 });
  assert.ok(deadlines.length > 0);
  // The host waits 30 s; the page stops 3 s sooner so its named failure arrives first.
  assert.deepEqual(new Set(deadlines), new Set([28_000]));
});

test('a page that never answers fails its operation by name before the host stops waiting, and frees the create tab', async () => {
  const { chromeApi } = fakeBrowser({ reply: () => new Promise(() => {}) });
  const store = await ownedStore();
  const waits = [];
  await assert.rejects(dispatchBrowserOperation(chromeApi, createRequest(), profile, store, {
    ...fast, now: () => 1_000, answerTimer: async (ms) => { waits.push(ms); },
  }), /page did not answer before its deadline/);
  // The page's deadline is 28 s; the worker waits half the margin past it, still inside the host's 30 s.
  assert.deepEqual(waits, [28_500]);
  assert.equal(await store.claimedTab(CLAIM), undefined, 'the refused create\'s tab is held by no claim');
});

test('loading polls end at the operation deadline even when each poll runs late', async () => {
  let clock = 1_000;
  const { chromeApi } = fakeBrowser();
  chromeApi.tabs.get = async (tabId) => ({ id: tabId, url: 'https://claude.ai/new', status: 'loading' });
  await assert.rejects(dispatchBrowserOperation(chromeApi, createRequest(), profile, await ownedStore(), {
    sleep: async () => { clock += 5_000; }, readyTimeoutMs: 20_000, now: () => clock,
  }), /did not finish loading/);
  // One late poll may overrun by its own length; a poll count alone would have run 80 of them (400 s).
  assert.ok(clock - 1_000 <= 28_000 + 5_000, `stopped at ${clock - 1_000} ms, past the 28 s deadline`);
});

test('create opens a tab at the new-chat page, in an unfocused window of its own, held by its pending chat\'s claim, '
  + 'and kept loaded from before its page is sent the create, as every session\'s tab its operation drives',
async () => {
  const { chromeApi, calls, tabs } = fakeBrowser();
  const owned = await ownedStore();

  const response = await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);

  assert.deepEqual(response, {
    requestId: 'request-1', status: 'ok',
    value: { conversationId: null, ...noSettings },
    session: { browserTargetId: 'tab:100' },
  });
  assert.deepEqual(calls.slice(0, 2), [OPENED_WINDOW, ['create', NEW_CHAT, false]]);
  const [check, sent] = calls.filter(([kind]) => kind === 'sendMessage');
  assert.equal(check[2].operation, 'identify', 'the opened page is read before it is driven');
  assert.deepEqual(sent.slice(1), [100, {
    ...createRequest(), operation: 'create_or_attach', binding: { ...grant, sessionClaim: CLAIM, browserTargetId: 'tab:100' },
  }, { frameId: 0 }]);
  assert.equal(await owned.claimedTab(CLAIM), 100);
  assert.deepEqual(calls.filter(([kind]) => kind === 'update'), [['update', 100, { autoDiscardable: false }]]);
  assert.ok(calls.findIndex(([kind]) => kind === 'update') < calls.indexOf(sent),
    'the hold comes before the page is sent the create');
  assert.equal(tabs.get(100).autoDiscardable, false);
});

test('with no browser window open, a create opens its tab in a new unfocused window, owned like any other', async () => {
  const { chromeApi, calls } = fakeBrowser({ windowless: true });
  const owned = await ownedStore();

  const response = await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);

  assert.deepEqual(response.session, { browserTargetId: 'tab:100' });
  assert.deepEqual(openedWindows(calls), [OPENED_WINDOW], 'the window opens unfocused, never minimized');
  assert.equal(await owned.claimedTab(CLAIM), 100);

  const discovered = await dispatchBrowserOperation(chromeApi, request('discover', {}, {}, 'request-2'), profile,
    owned, fast);
  assert.deepEqual(discovered.session, { browserTargetId: 'tab:101' });
  assert.deepEqual(opened(calls), [['create', NEW_CHAT, false], ['create', NEW_CHAT, false]],
    'tabs open in that window, each behind its page');
  assert.equal(openedWindows(calls).length, 1);
});

test('the window of this extension\'s tabs opens over the primary display\'s work area', async () => {
  // Its pages lay out as in a browser window over the work area; once it is open, the window is the account-holder's.
  const { chromeApi, bounds } = fakeBrowser({ windowless: true });
  const { workArea } = (await chromeApi.system.display.getInfo()).find(({ isPrimary }) => isPrimary);

  await dispatchBrowserOperation(chromeApi, createRequest(), profile, await ownedStore(), fast);

  assert.deepEqual(bounds, [workArea]);
});

test('a session tab opens beside this extension\'s other tabs, never in a window of its own', async () => {
  // A new session joins the window of the other session tabs, even when the last-focused window takes no tabs.
  const { chromeApi, tabs, calls } = fakeBrowser({
    tabs: { 7: { url: 'https://claude.ai/chat/other', windowId: 5 } },
    windows: [{ id: 1, type: 'normal' }, { id: 5, type: 'normal' }, { id: 9, type: 'app' }],
    lastFocused: 9,
  });
  const owned = await ownedStore([[7]]);

  const response = await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);

  assert.deepEqual(response.session, { browserTargetId: 'tab:100' });
  assert.equal(tabs.get(100).windowId, 5, 'the tab joins the window holding the other session tabs');
  assert.equal(calls.some(([kind]) => kind === 'createWindow'), false);
});

test('the first session tab opens in a new unfocused window, leaving the user\'s windows as they were', async () => {
  const { chromeApi, tabs, calls } = fakeBrowser({
    windows: [{ id: 1, type: 'normal' }, { id: 3, type: 'normal' }, { id: 9, type: 'popup' }], lastFocused: 3,
  });

  await dispatchBrowserOperation(chromeApi, createRequest(), profile, await ownedStore(), fast);

  assert.ok(![1, 3, 9].includes(tabs.get(100).windowId));
  assert.deepEqual(openedWindows(calls), [OPENED_WINDOW]);
});

test('every session operation needs its session claim; an app request never names a tab', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 7: NEW_CHAT } });
  const owned = await ownedStore([[7, CLAIM]]);

  // The request check refuses a binding that names a tab (see validateBrowserRequest's test).
  for (const operation of [observeRequest({}), observeRequest({ conversationLocator: LOCATOR }),
    request('open_session', {}, { mode: 'create' }), request('close_session')]) {
    await assert.rejects(dispatchBrowserOperation(chromeApi, operation, profile, owned, fast), /session claim/);
  }
  assert.equal(calls.length, 0);
});

test('a session\'s tab is the one this extension opened at its conversation, never the user\'s', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 6: LOCATOR, 7: 'https://claude.ai/chat/other', 8: LOCATOR } });
  const owned = await ownedStore([[7], [8]]);

  const response = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);

  assert.deepEqual(response.session, { browserTargetId: 'tab:8', conversationLocator: LOCATOR });
  assert.deepEqual(sentTabs(calls), [8], 'the account-holder\'s own tab 6 at the conversation is never driven');
  assert.equal(calls.find(([kind]) => kind === 'sendMessage')[2].binding.sessionClaim, CLAIM);
});

test('after a browser start, the tab restored at the conversation is driven, not a second one', async () => {
  // A browser start restores the session's tab under an id this extension no longer owns, and not yet loaded.
  const { chromeApi, calls, tabs } = fakeBrowser({ tabs: { 5: { url: LOCATOR, status: 'unloaded' } } });
  chromeApi.tabs.reload = async (tabId) => { calls.push(['reload', tabId]); tabs.get(tabId).status = 'loading'; };
  const owned = await ownedStore();

  const response = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.deepEqual(response.session, { browserTargetId: 'tab:5', conversationLocator: LOCATOR });
  assert.equal(opened(calls).length, 0, 'no second tab opens');
  assert.deepEqual(calls.filter(([kind]) => kind === 'reload'), [['reload', 5]]);
  assert.deepEqual(sentOperations(calls), ['identify', 'observe'], 'driven once its page has rendered');
  assert.deepEqual(await owned.tabIds(), [5]);
});

// A file dropped into a composer stays there when its turn is not sent (the take-back clears only the text), and would
// go with the next turn: a bound conversation's tab is loaded again, which drops it. A pending chat's page is its only
// copy and is never loaded again; a send without files, or one whose page may have sent it, loads nothing.
test('a send whose page did not send it and dropped files into its composer loads its conversation again', async () => {
  const unsent = (content, tab) => (content.operation === 'submit'
    ? { ...defaultReply(content, tab), status: 'unknown', detail: 'the turn was not sent', sent: false, value: undefined }
    : defaultReply(content, tab));
  const send = (session, attachments, reply = unsent) => {
    const browser = reloadingBrowser({ reply, tabs: { 8: session.conversationLocator ?? NEW_CHAT } });
    const payload = { attemptId: 'attempt-1', text: 'go', nativeAttemptAnchor: ANCHOR,
      ...(attachments ? { attachments } : {}) };
    return { browser, run: async (owned) => dispatchBrowserOperation(browser.chromeApi,
      request('send_turn', session, payload), profile, owned, fast) };
  };
  const reloads = ({ calls }) => calls.filter(([kind]) => kind === 'reload');
  const files = [{ name: 'notes.md', text: 'notes' }];

  const bound = send(BOUND, files);
  const answer = await bound.run(await ownedStore([[8]]));
  assert.deepEqual([answer.status, answer.sent], ['unknown', false]);
  assert.deepEqual(reloads(bound.browser), [['reload', 8]], 'the dropped file leaves with the page');

  const plain = send(BOUND, undefined);
  await plain.run(await ownedStore([[8]]));
  assert.deepEqual(reloads(plain.browser), [], 'a send without files leaves its page as it is');

  const maybe = send(BOUND, files, (content, tab) => (content.operation === 'submit'
    ? { ...defaultReply(content, tab), status: 'unknown', detail: 'send unclear', sent: 'unknown', value: undefined }
    : defaultReply(content, tab)));
  await maybe.run(await ownedStore([[8]]));
  assert.deepEqual(reloads(maybe.browser), [], 'a page that may have sent its turn is never loaded again');
});

// A pending chat's page is its only copy, so loading it again would lose the chat it was opened as; a page that kept
// a dropped file of a turn it did not send is closed instead, and the chat is lost, never sent the stale file.
test('a pending chat whose page did not send its turn and holds dropped files is closed and its chat lost', async () => {
  const unsent = (content, tab) => (content.operation === 'submit'
    ? { ...defaultReply(content, tab), status: 'unknown', detail: 'the turn was not sent', sent: false, value: undefined }
    : defaultReply(content, tab));
  const browser = reloadingBrowser({ reply: unsent, tabs: { 8: NEW_CHAT } });
  const owned = await ownedStore([[8, CLAIM]]);
  const pending = { sessionClaim: CLAIM };
  const answer = await dispatchBrowserOperation(browser.chromeApi, request('send_turn', pending,
    { attemptId: 'attempt-1', text: 'go', nativeAttemptAnchor: ANCHOR, attachments: [{ name: 'notes.md', text: 'n' }] }),
  profile, owned, fast);
  assert.deepEqual([answer.status, answer.sent], ['unknown', false]);
  assert.deepEqual(browser.calls.filter(([kind]) => kind === 'reload' || kind === 'remove'), [['remove', 8]]);
  assert.deepEqual(await owned.tabIds(), [], 'the closed page is no session\'s');
});

// Seen 2026-12-03 evening: a Gemini turn with four files was read unsent at its send deadline by an
// observation, and its retry, on the same pending chat, was unsent too; a new chat sent it. A turn its reading proves
// unsent leaves on its page what its send left there, as a send answered unsent does, so its page is dropped alike: a
// bound conversation's loaded again, a pending chat's closed, whose retry then opens a new chat.
test('a turn an observation reads unsent drops its page as an unsent send does: loaded again, or closed if pending',
  async () => {
    const unsentRead = (content, tab) => (content.operation === 'observe'
      ? { ...defaultReply(content, tab), status: 'unknown', detail: `${TURN_NOT_SENT}: this turn's message not seen`,
        sent: false, value: undefined }
      : defaultReply(content, tab));
    const pendingBrowser = reloadingBrowser({ reply: unsentRead, tabs: { 8: NEW_CHAT } });
    const pendingOwned = await ownedStore([[8, CLAIM]]);
    const pending = await dispatchBrowserOperation(pendingBrowser.chromeApi, observeRequest({ sessionClaim: CLAIM }),
      profile, pendingOwned, fast);
    assert.deepEqual([pending.status, pending.sent], ['unknown', false]);
    assert.deepEqual(pendingBrowser.calls.filter(([kind]) => kind === 'reload' || kind === 'remove'), [['remove', 8]]);
    assert.equal(await pendingOwned.claimedTab(CLAIM), undefined, 'the retry opens a new chat');

    const boundBrowser = reloadingBrowser({ reply: unsentRead, tabs: { 8: LOCATOR } });
    const bound = await dispatchBrowserOperation(boundBrowser.chromeApi, observeRequest(BOUND), profile,
      await ownedStore([[8]]), fast);
    assert.deepEqual([bound.status, bound.sent], ['unknown', false]);
    assert.deepEqual(boundBrowser.calls.filter(([kind]) => kind === 'reload' || kind === 'remove'), [['reload', 8]]);
  });

/** A page's answer that its turn failed: the provider ended the reply without an answer. */
function failedReply(content, tab) {
  const { value: _value, ...answer } = defaultReply(content, tab);
  return { ...answer, status: 'unknown', detail: TURN_FAILED };
}

// Gemini's sending tab can draw no Deep Research plan by the plan limit, Stop still showing, and whether loading the
// page again draws one is not known. An observe whose page asks to be loaded again for its plan reloads the tab once
// and answers from the new page, which fails the turn where it still shows no plan.
test('an observe whose page asks to be reloaded for its plan reloads the tab once and answers from the new page',
  async () => {
  let loads = 0;
  const reply = (content, tab) => {
    if (content.operation !== 'observe') return defaultReply(content, tab);
    if (loads > 0) return failedReply(content, tab);
    return { ...defaultReply(content, tab),
      value: { attemptId: content.payload.attemptId, state: 'running', stage: 'plan_overdue' } };
  };
  const { chromeApi, calls, tabs } = fakeBrowser({ reply, tabs: { 8: LOCATOR } });
  chromeApi.tabs.reload = async (tabId) => {
    calls.push(['reload', tabId]);
    loads += 1;
    tabs.get(tabId).status = 'loading';
  };
  const owned = await ownedStore([[8]]);

  const response = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);

  assert.deepEqual([response.status, response.detail], ['unknown', TURN_FAILED], 'the answer is the reloaded page\'s');
  assert.deepEqual(calls.filter(([kind]) => kind === 'reload'), [['reload', 8]]);
  assert.deepEqual(sentOperations(calls), ['observe', 'identify', 'observe'],
    'the reloaded page is read once it has rendered, then observed again');
});

// A page that reads its turn failed, as a page loaded again that still shows no plan does, is answered so: nothing is
// loaded again for it.
// Seen 2026-12-04: Gemini drew a pending chat's first turn, then took it back from that page, and had answered it in a
// chat of its own, which the page's recent-chats list named. A reading that names the chat its page took the turn into
// (`conversationPath`) moves the tab there and reads the turn again from that chat, whose answer binds the session; a
// page that names none, or a bound session's, is answered as read.
test('a pending chat whose page names the chat it took its turn into is moved there and read again from it',
  async (t) => {
  const pathReply = (path) => (content, tab) => {
    if (content.operation !== 'observe' || tab.url !== NEW_CHAT) return defaultReply(content, tab);
    return { ...defaultReply(content, tab), value: { attemptId: content.payload.attemptId, state: 'unknown',
      detail: "the page showed this turn's message, then took it back", conversationPath: path } };
  };
  const navigatingBrowser = (options) => {
    const browser = fakeBrowser(options);
    const update = browser.chromeApi.tabs.update;
    browser.chromeApi.tabs.update = async (tabId, properties) => {
      await update(tabId, properties);
      if (properties.url) Object.assign(browser.tabs.get(tabId), { url: properties.url, status: 'loading' });
    };
    return browser;
  };
  const navigations = (calls) => calls.filter(([kind, , properties]) => kind === 'update' && properties?.url);

  await t.test('pending: moved to the named chat, read again as loaded, and bound to it', async () => {
    const { chromeApi, calls } = navigatingBrowser({ reply: pathReply('/chat/conversation-42'), tabs: { 8: NEW_CHAT } });
    const response = await dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile,
      await ownedStore([[8, CLAIM]]), fast);

    assert.equal(response.status, 'ok', response.detail);
    assert.deepEqual(navigations(calls), [['update', 8, { url: LOCATOR }]]);
    assert.deepEqual(sentOperations(calls), ['observe', 'identify', 'observe'],
      'the chat is read once it has rendered, then observed again');
    const reads = calls.filter(([kind, , content]) => kind === 'sendMessage' && content.operation === 'observe');
    assert.equal(reads.at(-1)[2].payload.reload, true, 'the chat is read as loaded again');
    assert.equal(response.value.state, 'running');
    assert.equal(response.value.conversationPath, undefined, 'the path is the page\'s, never the app\'s');
    assert.equal(response.session.conversationLocator, LOCATOR, 'the session binds the chat its turn went to');
  });

  await t.test('pending: a page that names no chat is answered as read, and stays where it is', async () => {
    const { chromeApi, calls } = navigatingBrowser({ reply: pathReply(undefined), tabs: { 8: NEW_CHAT } });
    const response = await dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile,
      await ownedStore([[8, CLAIM]]), fast);
    assert.deepEqual([response.status, response.value.state], ['ok', 'unknown']);
    assert.deepEqual(navigations(calls), []);
    assert.deepEqual(sentOperations(calls), ['observe']);
  });

  await t.test('a tab that never loads the named chat is never read there', async () => {
    const { chromeApi, calls } = fakeBrowser({ reply: pathReply('/chat/conversation-42'), tabs: { 8: NEW_CHAT } });
    await assert.rejects(dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile,
      await ownedStore([[8, CLAIM]]), fast), /the tab did not load the chat its page named/);
    assert.deepEqual(sentOperations(calls), ['observe'], 'the page it left is never read as the chat');
  });

  await t.test('a path that leaves the provider\'s origin is never followed', async () => {
    const { chromeApi, calls } = navigatingBrowser({ reply: pathReply('//elsewhere.example/chat/1'),
      tabs: { 8: NEW_CHAT } });
    const response = await dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile,
      await ownedStore([[8, CLAIM]]), fast);
    assert.deepEqual(navigations(calls), []);
    assert.equal(response.value?.conversationPath, undefined);
  });
});

test('an observe whose page reads its turn failed is answered so, and its tab is never reloaded', async () => {
  const reply = (content, tab) => (content.operation === 'observe' ? failedReply(content, tab)
    : defaultReply(content, tab));
  const { chromeApi, calls } = fakeBrowser({ reply, tabs: { 8: LOCATOR } });
  chromeApi.tabs.reload = async (tabId) => { calls.push(['reload', tabId]); };
  const owned = await ownedStore([[8]]);

  const response = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);

  assert.deepEqual([response.status, response.detail], ['unknown', TURN_FAILED]);
  assert.deepEqual(calls.filter(([kind]) => kind === 'reload'), []);
});

// A turn whose delivery stayed unknown is read once on its conversation loaded again, so the page reads the
// transcript the provider keeps, not what the sending page drew. A tab opened for the read is already loaded so; a
// pending chat's page is its only copy and is never loaded again.
test('an observe that asks for its conversation loaded again reloads the session\'s tab once, then reads it',
  async () => {
    const reloading = reloadingBrowser({ tabs: { 8: LOCATOR } });
    const owned = await ownedStore([[8]]);
    const reread = request('observe', BOUND, { ...READING, reload: true });

    const response = await dispatchBrowserOperation(reloading.chromeApi, reread, profile, owned, fast);

    assert.equal(response.status, 'ok');
    assert.deepEqual(reloading.calls.filter(([kind]) => kind === 'reload'), [['reload', 8]]);
    assert.deepEqual(sentOperations(reloading.calls), ['identify', 'observe'],
      'the page loaded again is read once it has rendered');
    assert.equal(reloading.calls.find(([kind, , content]) => kind === 'sendMessage' && content.operation === 'observe')[2]
      .payload.reload, true, 'the page is told it reads its conversation loaded again');

    const plain = reloadingBrowser({ tabs: { 8: LOCATOR } });
    await dispatchBrowserOperation(plain.chromeApi, observeRequest(BOUND), profile, await ownedStore([[8]]), fast);
    assert.deepEqual(plain.calls.filter(([kind]) => kind === 'reload'), [], 'any other observe loads nothing again');

    const opening = reloadingBrowser({ tabs: {} });
    await dispatchBrowserOperation(opening.chromeApi, reread, profile, await ownedStore(), fast);
    assert.equal(opened(opening.calls).length, 1);
    assert.deepEqual(opening.calls.filter(([kind]) => kind === 'reload'), [], 'a tab opened for the read is not reloaded');

    const pending = reloadingBrowser({ tabs: { 8: NEW_CHAT } });
    await dispatchBrowserOperation(pending.chromeApi, request('observe', { sessionClaim: CLAIM }, { ...READING,
      reload: true }), profile, await ownedStore([[8, CLAIM]]), fast);
    assert.deepEqual(pending.calls.filter(([kind]) => kind === 'reload'), [], 'a pending chat is never loaded again');
  });

// The worker's one rule for loading a tab again for its plan (asksPlanReload): only a page's answer that its turn is
// running and overdue for its plan asks for it.
test('only a running observe naming its plan overdue asks for its tab to be loaded again', () => {
  const observed = (value) => ({ requestId: 'r-1', operation: 'observe', status: 'ok', value });
  assert.equal(asksPlanReload(observed({ attemptId: 'a-1', state: 'running', stage: 'plan_overdue' })), true);
  assert.equal(asksPlanReload(observed({ attemptId: 'a-1', state: 'running' })), false, 'drafting, or a plan drawn');
  assert.equal(asksPlanReload(observed({ attemptId: 'a-1', state: 'completed', responseId: 'r-1' })), false);
  assert.equal(asksPlanReload({ requestId: 'r-1', operation: 'observe', status: 'unknown', detail: TURN_FAILED }), false,
    'a failed turn');
  assert.equal(asksPlanReload(undefined), false, 'not yet observed');
});

test('a tab is adopted only at the conversation\'s exact URL', async () => {
  const { chromeApi, calls } = fakeBrowser({
    tabs: {
      5: `${LOCATOR}?model=x`, 6: `${LOCATOR}#reply`, 7: `${LOCATOR}/more`, 8: 'https://claude.ai/chat/other',
      9: NEW_CHAT, 10: LOCATOR.replace('https://claude.ai', 'https://example.com'),
    },
  });
  const owned = await ownedStore();
  const response = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.equal(response.session.browserTargetId, 'tab:100');
  assert.deepEqual(opened(calls), [['create', LOCATOR, false]]);
  assert.deepEqual(await owned.tabIds(), [100]);
});

test('a session with no tab reopens its conversation by its next operation, and every session of it shares one tab',
  async () => {
    const { chromeApi, calls } = fakeBrowser();
    const owned = await ownedStore();

    const observed = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
    assert.deepEqual(observed.session, { browserTargetId: 'tab:100', conversationLocator: LOCATOR });
    assert.deepEqual(calls.filter(([kind]) => ['createWindow', 'create', 'update'].includes(kind)),
      [OPENED_WINDOW, ['create', LOCATOR, false], ['update', 100, { autoDiscardable: false }]]);

    const reopened = await dispatchBrowserOperation(
      chromeApi, request('reopen', { sessionClaim: OTHER_CLAIM, conversationLocator: LOCATOR }), profile, owned, fast,
    );
    assert.equal(reopened.session.browserTargetId, 'tab:100', 'reopen finds the open conversation tab');
    assert.equal(opened(calls).length, 1);
  });

test('a pending chat is found by its claim until its conversation is named, then by that alone', async () => {
  const { chromeApi } = fakeBrowser({
    reply: (content, tab) => {
      if (content.operation === 'submit') tab.url = MINTED;
      return defaultReply(content, tab);
    },
  });
  const owned = await ownedStore();
  await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);

  const sent = await dispatchBrowserOperation(chromeApi, sendTurn(), profile, owned, fast);
  assert.deepEqual(sent.session, { browserTargetId: 'tab:100', conversationLocator: MINTED },
    'the conversation the provider minted is reported');
  assert.equal(await owned.claimedTab(CLAIM), 100, 'until the app records it, the claim still names the chat');

  const observed = await dispatchBrowserOperation(chromeApi,
    observeRequest({ sessionClaim: CLAIM, conversationLocator: MINTED }), profile, owned, fast);
  assert.equal(observed.session.browserTargetId, 'tab:100');
  assert.equal(await owned.claimedTab(CLAIM), undefined, 'a chat with a conversation holds no claim');
});

test('a pending chat whose tab is gone before its conversation was recorded is lost, exactly', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 7: NEW_CHAT } });
  const owned = await ownedStore([[7, OTHER_CLAIM]]);
  await assert.rejects(
    dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile, owned, fast),
    { message: SESSION_TAB_LOST });
  assert.equal(sentTabs(calls).length, 0, 'another pending chat\'s tab is never taken');
});

test('create is idempotent per session: a repeated create reuses the tab its pending chat holds', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 7: NEW_CHAT } });
  const owned = await ownedStore([[7, CLAIM]]);

  const response = await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);

  assert.equal(response.session.browserTargetId, 'tab:7');
  assert.equal(opened(calls).length, 0);
});

test('two concurrent creates for different sessions get two separate tabs', async () => {
  const { chromeApi } = fakeBrowser({ tabs: { 7: NEW_CHAT } });
  const owned = await ownedStore([[7]]);

  const [first, second] = await Promise.all([
    dispatchBrowserOperation(chromeApi, createRequest('request-a', CLAIM), profile, owned, fast),
    dispatchBrowserOperation(chromeApi, createRequest('request-b', OTHER_CLAIM), profile, owned, fast),
  ]);

  assert.notEqual(first.session.browserTargetId, second.session.browserTargetId);
  assert.deepEqual([await owned.claimedTab(CLAIM), await owned.claimedTab(OTHER_CLAIM)],
    [first, second].map(({ session }) => Number(session.browserTargetId.slice('tab:'.length))));
});

test('a create takes a spare once, and a spare that navigated away, was discarded, or closed never', async () => {
  const { chromeApi, calls } = fakeBrowser({
    tabs: { 6: LOCATOR, 7: NEW_CHAT, 8: { url: NEW_CHAT, discarded: true } },
  });
  const owned = await ownedStore([[6], [7], [8], [9]]);

  const first = await dispatchBrowserOperation(chromeApi, createRequest('request-a'), profile, owned, fast);
  const second = await dispatchBrowserOperation(chromeApi, createRequest('request-b', OTHER_CLAIM), profile, owned, fast);

  assert.equal(first.session.browserTargetId, 'tab:7');
  assert.equal(second.session.browserTargetId, 'tab:100');
  assert.equal(opened(calls).length, 1);
});

test('concurrent attaches of one conversation open one tab', async () => {
  const { chromeApi, calls } = fakeBrowser();
  const owned = await ownedStore();

  const responses = await Promise.all([
    dispatchBrowserOperation(chromeApi, attachRequest(CLAIM, 'request-a'), profile, owned, fast),
    dispatchBrowserOperation(chromeApi, attachRequest(OTHER_CLAIM, 'request-b'), profile, owned, fast),
  ]);

  assert.deepEqual(responses.map(({ session }) => session.browserTargetId), ['tab:100', 'tab:100']);
  assert.equal(opened(calls).length, 1);
});

test('reattaching the conversation a tab already shows keeps that tab', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 8: LOCATOR } });
  const owned = await ownedStore([[8]]);

  const response = await dispatchBrowserOperation(chromeApi, attachRequest(), profile, owned, fast);

  assert.equal(response.session.browserTargetId, 'tab:8');
  assert.deepEqual(calls.filter(([kind]) => kind === 'create' || kind === 'remove'), []);
  // The app reattaches a session it may no longer hold, as it reopens a closed one, and then lets it go once.
  assert.deepEqual(calls.filter(([kind]) => kind === 'update'), [['update', 8, { autoDiscardable: false }]],
    'the attach keeps the tab loaded, as every operation of a session does');
});

test('close_session closes the tab of its conversation, or of its pending chat, and nothing else', async () => {
  const { chromeApi, calls, tabs } = fakeBrowser({
    tabs: { 7: 'https://claude.ai/chat/other', 8: LOCATOR, 9: NEW_CHAT },
  });
  const owned = await ownedStore([[7], [8], [9, OTHER_CLAIM]]);
  const close = (session) => dispatchBrowserOperation(chromeApi, request('close_session', session), profile, owned,
    fast);

  assert.deepEqual(await close(BOUND),
    { requestId: 'request-1', status: 'ok', value: { closed: true }, session: { browserTargetId: 'tab:8' } });
  assert.deepEqual(await close(BOUND), { requestId: 'request-1', status: 'ok', value: { closed: false } });
  assert.deepEqual(await close({ sessionClaim: OTHER_CLAIM }),
    { requestId: 'request-1', status: 'ok', value: { closed: true }, session: { browserTargetId: 'tab:9' } });
  assert.deepEqual([...tabs.keys()], [7]);
  assert.deepEqual(await owned.tabIds(), [7]);
  assert.equal(await owned.claimedTab(OTHER_CLAIM), undefined);
  assert.equal(sentTabs(calls).length, 0, 'closing a tab never drives its page');
});

test('a tab the user already closed is forgotten by close_session', async () => {
  const { chromeApi } = fakeBrowser();
  const owned = await ownedStore([[8, CLAIM]]);

  const closed = await dispatchBrowserOperation(chromeApi, request('close_session', { sessionClaim: CLAIM }), profile, owned, fast);

  assert.equal(closed.value.closed, true);
  assert.equal(await owned.owns(8), false);
});

test('a request is checked once: its exact shape, this browser profile, and a provider origin and mode', () => {
  const cowork = { ...grant, surfaceKey: { ...grant.surfaceKey, nativeModeId: 'cowork' }, sessionClaim: CLAIM };
  const valid = { requestId: 'request-1', operation: 'observe', binding: cowork, payload: READING };
  assert.deepEqual(validateBrowserRequest(valid, grant.browserProfileId), { ...valid, offeredModelNames: [] });
  assert.equal(Object.isFrozen(validateBrowserRequest(valid, grant.browserProfileId).binding), true);
  const named = { ...valid, offeredModelNames: ['Opus 5.5'] };
  assert.deepEqual(validateBrowserRequest(named, grant.browserProfileId), named);
  // The models a page offers are carried however many there are and however long a name.
  const many = {
    ...valid, offeredModelNames: [...Array.from({ length: 30 }, (_, index) => `Model ${index}`), 'x'.repeat(200)],
  };
  assert.deepEqual(validateBrowserRequest(many, grant.browserProfileId), many);
  // An identify names only the origin it reads, in whichever profile the request reaches.
  const identify = {
    requestId: 'request-2', operation: 'identify', binding: { providerOrigin: grant.providerOrigin }, payload: {},
  };
  assert.deepEqual(validateBrowserRequest(identify, 'profile-home'), identify);

  for (const [input, error] of [
    [{ ...valid, requestId: 'has spaces' }, /request id is invalid$/],
    [{ ...valid, operation: 'eval_script' }, /browser operation is not allowlisted$/],
    [{ ...valid, payload: { ...READING, selector: '#send' } }, /observe payload\.selector is not recognized$/],
    [{ ...valid, operation: 'restore_attempt' }, /browser operation is not allowlisted$/],
    [{ ...valid, nonce: 'n' }, /browser request has unknown field nonce$/],
    [{ ...valid, binding: { ...cowork, browserTargetId: 'tab:7' } }, /binding has unknown field browserTargetId$/],
    [{ ...valid, binding: { ...cowork, browserProfileId: 'profile-home' } }, /browser request names another browser profile$/],
    [{ ...valid, binding: { ...cowork, providerOrigin: 'https://claude.com' } }, /browser request origin is not a provider origin$/],
    [{ ...valid, binding: { ...cowork, surfaceKey: { ...cowork.surfaceKey, nativeModeId: 'chat' } } },
      /browser request mode chat is not one its provider declares$/],
    [{ ...valid, offeredModelNames: ['Opus 5.5', 7] }, /browser request offeredModelNames is invalid$/],
    [{ ...valid, offeredModelNames: 'Opus 5.5' }, /browser request offeredModelNames is invalid$/],
    [{ ...valid, offeredModelNames: ['Two\nlines'] }, /browser request offeredModelNames is invalid$/],
    [{ ...identify, binding: cowork }, /binding has unknown field surfaceKey$/],
    [{ ...identify, binding: { providerOrigin: 'https://claude.com' } },
      /browser request origin is not a provider origin$/],
    [{ ...identify, payload: { attemptId: 'attempt-1' } }, /identify payload\.attemptId is not recognized$/],
    [null, /browser request must be an object$/],
    [[valid], /browser request must be an object$/],
  ]) {
    assert.throws(() => validateBrowserRequest(input, grant.browserProfileId), error, JSON.stringify(input));
  }
});

test('a request runs with its provider\'s own contract for its mode, naming the models its account was offered', () => {
  const contract = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai').contract;
  const binding = {
    surfaceKey: {
      providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId: 'work', modelId: 'gpt-5-5',
      effortId: 'provider_default',
    },
    providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-work', accountId: 'account-1',
  };
  const profileOf = (request) => requestProfile(request, 'profile-work');
  assert.deepEqual(profileOf({ operation: 'observe', binding, offeredModelNames: ['GPT-5.5'] }), resolveSurfaceProfile(
    contract, { browserProfileId: 'profile-work', nativeModeId: 'work', offeredModelNames: ['GPT-5.5'] }));
  assert.equal(profileOf({ operation: 'observe', binding, offeredModelNames: [] }).selection.model.options, undefined,
    'no menu read names no model');
  // An identify names only its origin; the account and the model menu are the provider's, read in any of its modes.
  assert.deepEqual(profileOf({ operation: 'identify', binding: { providerOrigin: 'https://chatgpt.com' } }),
    resolveSurfaceProfile(contract, { browserProfileId: 'profile-work', nativeModeId: 'chat' }));
});

test('a create may not name an existing conversation', async () => {
  const { chromeApi, calls } = fakeBrowser();
  const owned = await ownedStore();

  await assert.rejects(
    dispatchBrowserOperation(
      chromeApi, request('open_session', { sessionClaim: CLAIM, conversationLocator: LOCATOR }, { mode: 'create' }),
      profile, owned, fast,
    ),
    /must not name an existing conversation/,
  );
  assert.equal(calls.length, 0);
});

test('session-less discovery borrows a spare new-chat tab and returns it, never touching a session tab', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 7: NEW_CHAT, 8: LOCATOR } });
  const owned = await ownedStore([[7, CLAIM], [8]]);

  const first = await dispatchBrowserOperation(chromeApi, request('discover'), profile, owned, fast);
  assert.equal(first.session.browserTargetId, 'tab:100');
  assert.deepEqual(calls.slice(0, 2), [OPENED_WINDOW, ['create', NEW_CHAT, false]]);

  const second = await dispatchBrowserOperation(chromeApi, request('discover', {}, {}, 'request-2'), profile, owned, fast);
  assert.equal(second.session.browserTargetId, 'tab:100');
  assert.equal(opened(calls).length, 1);
  assert.equal(calls.filter(([kind]) => kind === 'update').length, 0, 'a spare keeps the browser\'s default discard policy');
  assert.equal(await owned.claimedTab(CLAIM), 7);
  assert.equal(await owned.claimOf(100), undefined);
});

test('discovery reads again while a loaded page has not yet rendered what identifies it, within the load budget', async () => {
  const unrendered = (request) => ({
    requestId: request.requestId, operation: request.operation, status: 'unknown',
    detail: 'browser operation could not be verified',
  });
  let reads = 0;
  const rendersLate = fakeBrowser({ reply: (request, tab) => (++reads < 3 ? unrendered(request) : defaultReply(request, tab)) });
  const discovered = await dispatchBrowserOperation(
    rendersLate.chromeApi, request('discover'), profile, await ownedStore(), fast);
  assert.equal(discovered.status, 'ok');
  assert.equal(reads, 3);

  const neverRenders = fakeBrowser({ reply: unrendered });
  const owned = await ownedStore();
  const gaveUp = await dispatchBrowserOperation(neverRenders.chromeApi, request('discover'), profile, owned, fast);
  assert.equal(gaveUp.status, 'unknown');
  assert.equal(neverRenders.calls.filter(([kind]) => kind === 'sendMessage').length <= 4, true,
    'reads stop with the one-second load budget');
  assert.equal(await owned.claimSpare('claim-x', async () => true), 100, 'the tab is left a spare');

  let unsupportedReads = 0;
  const unsupported = fakeBrowser({ reply: (request, tab) => {
    unsupportedReads += 1;
    return {
      requestId: request.requestId, operation: request.operation, status: 'unsupported', detail: 'not offered',
      identity: identityAt(tab.url),
    };
  } });
  assert.equal((await dispatchBrowserOperation(
    unsupported.chromeApi, request('discover'), profile, await ownedStore(), fast)).status, 'unsupported');
  assert.equal(unsupportedReads, 1, 'only an unverified read is retried');
});

test('a tab that never finishes loading is left a spare, so a discovery or create that gives up on it leaks no claim', async () => {
  const browser = fakeBrowser();
  const get = browser.chromeApi.tabs.get;
  browser.chromeApi.tabs.get = async (tabId) => ({ ...(await get(tabId)), status: 'loading' });
  const owned = await ownedStore();

  await assert.rejects(
    dispatchBrowserOperation(browser.chromeApi, request('discover'), profile, owned, fast), /did not finish loading/);
  assert.equal(await owned.claimSpare('claim-x', async () => true), 100, 'a discovery that gave up borrows it no more');
  const creating = await ownedStore();
  await assert.rejects(
    dispatchBrowserOperation(browser.chromeApi, createRequest(), profile, creating, fast), /did not finish loading/);
  assert.equal(await creating.claimedTab(CLAIM), undefined);
  assert.deepEqual(await creating.tabIds(), [101]);
});

test('a tab this operation opened or reloaded is driven only once its page has rendered what the profile reads',
  async () => {
  // A chat reopened in a new tab can reach load complete before DeepSeek draws its account or composer; read then,
  // the reopen would fail although the account is signed in.
  let checks = 0;
  const notDrawn = (content) => ({ requestId: content.requestId, operation: 'identify', status: 'unknown',
    detail: 'account is not shown' });
  const rendersLate = (content, tab) => content.operation === 'identify' && ++checks < 3
    ? notDrawn(content) : defaultReply(content, tab);
  const opened = fakeBrowser({ reply: rendersLate });
  const attached = await dispatchBrowserOperation(
    opened.chromeApi, attachRequest(), profile, await ownedStore(), fast,
  );
  assert.equal(attached.status, 'ok');
  assert.deepEqual(sentOperations(opened.calls), ['identify', 'identify', 'identify', 'create_or_attach'],
    'the operation itself is sent once, never retried');

  const never = fakeBrowser({ reply: (content, tab) => content.operation === 'identify'
    ? notDrawn(content) : defaultReply(content, tab) });
  await dispatchBrowserOperation(never.chromeApi, attachRequest(), profile, await ownedStore(), fast);
  const sent = sentOperations(never.calls);
  assert.equal(sent.at(-1), 'create_or_attach', 'within the load budget, the operation then reads the page as it is');
  assert.equal(sent.filter((operation) => operation === 'create_or_attach').length, 1);

  const open = fakeBrowser({ reply: rendersLate, tabs: { 8: LOCATOR } });
  await dispatchBrowserOperation(open.chromeApi, observeRequest(BOUND), profile, await ownedStore([[8]]), fast);
  assert.deepEqual(sentOperations(open.calls), ['observe'], 'a tab already open and drawn is driven at once');
});

test('a create never takes the spare a discovery is reading', async () => {
  let releaseDiscovery;
  const { chromeApi } = fakeBrowser({
    tabs: { 7: NEW_CHAT },
    reply: async (content, tab) => {
      if (content.operation === 'identify' && !releaseDiscovery) {
        await new Promise((resolve) => { releaseDiscovery = resolve; });
      }
      return defaultReply(content, tab);
    },
  });
  const owned = await ownedStore([[7]]);

  const discovery = dispatchBrowserOperation(chromeApi, request('discover'), profile, owned, fast);
  while (!releaseDiscovery) await new Promise((resolve) => setTimeout(resolve, 0));
  // The create waits its turn in the one window, and still never takes the spare the discovery borrowed.
  const creating = dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  releaseDiscovery();
  const created = await creating;

  assert.equal((await discovery).session.browserTargetId, 'tab:7');
  assert.equal(created.session.browserTargetId, 'tab:100');
  assert.equal(await owned.claimOf(7), undefined, 'the borrowed spare is returned');
});

test('concurrent discoveries leave a single idle new-chat spare, never one per discovery', async () => {
  const waiting = [];
  const { chromeApi, calls } = fakeBrowser({
    tabs: { 7: NEW_CHAT },
    reply: async (content, tab) => {
      if (content.operation === 'identify') await new Promise((resolve) => { waiting.push(resolve); });
      return defaultReply(content, tab);
    },
  });
  const owned = await ownedStore([[7]]);

  const first = dispatchBrowserOperation(chromeApi, request('discover'), profile, owned, fast);
  const second = dispatchBrowserOperation(chromeApi, request('discover', {}, {}, 'request-2'), profile, owned, fast);
  // Each read takes its turn in the one window; the second borrowed no spare, so it opened a tab of its own.
  let done = false;
  const both = Promise.all([first, second]).finally(() => { done = true; });
  while (!done) {
    for (const resolve of waiting.splice(0)) resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const targets = [(await first).session.browserTargetId, (await second).session.browserTargetId].sort();
  await both;

  assert.deepEqual(targets, ['tab:100', 'tab:7'], 'each discovery read its own tab');
  // Whichever discovery finishes last finds the other's tab an idle spare and closes its own.
  const removed = calls.filter(([kind]) => kind === 'remove').map(([, tabId]) => tabId);
  assert.equal(removed.length, 1);
  assert.deepEqual(await owned.tabIds(), [7, 100].filter((tabId) => tabId !== removed[0]));
});

test('a discovery keeps its tab as the spare when the other idle tab is not on the new-chat page', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 7: LOCATOR } });
  const owned = await ownedStore([[7]]);

  const response = await dispatchBrowserOperation(chromeApi, request('discover'), profile, owned, fast);

  assert.equal(response.session.browserTargetId, 'tab:100');
  assert.equal(calls.filter(([kind]) => kind === 'remove').length, 0);
  assert.deepEqual(await owned.tabIds(), [7, 100]);
});

test('discovery with a session claim reads that session\'s own tab', async () => {
  const { chromeApi, calls } = fakeBrowser({ tabs: { 7: NEW_CHAT, 8: NEW_CHAT } });
  const owned = await ownedStore([[7], [8, CLAIM]]);

  const response = await dispatchBrowserOperation(chromeApi, request('discover', { sessionClaim: CLAIM }), profile, owned, fast);

  assert.equal(response.session.browserTargetId, 'tab:8');
  assert.deepEqual(sentTabs(calls), [8]);
});

/** Whether an operation touched its tab: kept it loaded, reloaded it, or messaged its page. */
const touched = (calls) => calls.filter(([kind]) => ['update', 'reload', 'sendMessage'].includes(kind));

/** A browser that records a reload; it has none of its own. */
function reloadingBrowser(options) {
  const browser = fakeBrowser(options);
  browser.chromeApi.tabs.reload = async (tabId) => {
    browser.calls.push(['reload', tabId]);
    Object.assign(browser.tabs.get(tabId), { discarded: false, status: 'loading' });
  };
  return browser;
}

/**
 * A browser that also discards as Chrome does: the tab's page is unloaded and the tab replaced under a new id, so the
 * old id names no tab, and a call naming it fails with Chrome's own message (real Chrome 155; see
 * tests/chrome/tab-replace.test.js). The page a discarded tab loads again is a new page.
 */
function discardingBrowser(options) {
  const browser = reloadingBrowser(options);
  const { chromeApi, tabs, calls } = browser;
  let nextId = 500;
  chromeApi.tabs.discard = async (tabId) => {
    calls.push(['discard', tabId]);
    const replaced = { ...tabs.get(tabId), id: nextId++, discarded: true };
    tabs.delete(tabId);
    tabs.set(replaced.id, replaced);
    return { ...replaced };
  };
  for (const method of ['get', 'move', 'update']) {
    const call = chromeApi.tabs[method];
    chromeApi.tabs[method] = async (tabId, ...rest) => {
      if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}.`);
      return call(tabId, ...rest);
    };
  }
  return browser;
}

test('a tab this extension no longer owns is refused before it is touched, as when a close forgets it mid-operation',
  async () => {
    const { chromeApi, calls } = reloadingBrowser({ tabs: { 7: { url: NEW_CHAT, discarded: true } } });
    // The pending chat's claim still names the tab, but a close has since forgotten it.
    const owned = { ...await ownedStore([[7, CLAIM]]), owns: async () => false };
    await assert.rejects(
      dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile, owned, fast),
      /tab was not opened by this extension/,
    );
    assert.deepEqual(touched(calls), []);
  });

test('a pending chat\'s tab now at another origin is refused before it is kept loaded, reloaded or messaged',
  async () => {
    const { chromeApi, calls } = reloadingBrowser({ tabs: { 7: { url: 'https://example.com/new', discarded: true } } });
    const owned = await ownedStore([[7, CLAIM]]);
    await assert.rejects(
      dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile, owned, fast),
      /resolved tab has the wrong provider origin/,
    );
    assert.deepEqual(touched(calls), []);
  });

test('a conversation\'s tab that opened at another conversation, or at the new-chat page, is refused before it is '
  + 'kept loaded or messaged', async () => {
  for (const redirect of [MINTED, NEW_CHAT]) {
    const { chromeApi, calls, tabs } = fakeBrowser();
    const create = chromeApi.tabs.create;
    chromeApi.tabs.create = async (options) => {
      const tab = await create(options);
      tabs.get(tab.id).url = redirect;
      return tab;
    };
    await assert.rejects(dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, await ownedStore(), fast),
      /resolved tab has the wrong conversation/, redirect);
    assert.deepEqual(touched(calls), [], redirect);
  }
});

// The content script is this extension's own code: its answer goes on as it gave it.
test('the worker relays a page\'s open and send answers as the page gave them', async () => {
  const { chromeApi } = fakeBrowser({ tabs: { 8: LOCATOR } });
  const owned = await ownedStore([[8]]);
  const opened = await dispatchBrowserOperation(chromeApi, attachRequest(), profile, owned, fast);
  assert.equal(opened.status, 'ok', opened.detail);
  assert.deepEqual(opened.value, { conversationId: 'conversation-42', ...noSettings });
  const sent = await dispatchBrowserOperation(chromeApi, sendTurn(BOUND), profile, owned, fast);
  assert.equal(sent.status, 'ok', sent.detail);
  assert.deepEqual(sent.value, { attemptId: 'attempt-1' });
});

// A pinned model the page no longer offers names what its menu listed in a field of its own, which the worker relays and
// the app's strict reader keeps, so the app saves those names without reading the detail's words.
test('the worker relays a model_gone answer\'s listed models, and the app reads them from its checked field', async () => {
  const offeredModels = { chat: ['GPT-5.6 Sol', 'GPT-5.6 Pro'] };
  const { chromeApi } = fakeBrowser({ tabs: { 8: LOCATOR }, reply: (content) => ({
    requestId: content.requestId, operation: content.operation, status: 'unknown', stage: 'model_gone', sent: false,
    detail: 'model selection could not be verified', offeredModels,
  }) });
  const result = await dispatchBrowserOperation(chromeApi, attachRequest(), profile, await ownedStore([[8]]), fast);
  const { requestId, ...body } = result;
  assert.equal(requestId, attachRequest().requestId);
  assert.deepEqual(validateBridgeHandlerResult(body, grant.providerOrigin), { status: 'unknown', stage: 'model_gone',
    sent: false, detail: 'model selection could not be verified', offeredModels });
  assert.deepEqual(checkBridgeFailure(result), { stage: 'model_gone', sent: false, offeredModels });
});

// The worker names the file a report's export downloaded, from the download itself (see the export test below).
test('a page answer that names an exported file is refused before it reaches the host', async () => {
  const exported = { attemptId: 'attempt-1', responseId: 'resp-1', text: 'Done.',
    exportedFile: '/Users/owner/Downloads/report.pdf' };
  const { chromeApi } = fakeBrowser({
    tabs: { 8: LOCATOR }, reply: (content, tab) => ({ ...defaultReply(content, tab), value: exported }),
  });
  const owned = await ownedStore([[8]]);
  await assert.rejects(dispatchBrowserOperation(chromeApi, request('collect', BOUND, READING), profile, owned, fast),
    /a page names no exported file/);
});

// Chrome gives a tab it discards a new id. Were the old id kept, each later reopen of the conversation would find no
// tab, open another, and leave the discarded tab open and unowned.
test('a browser-replaced idle tab stays owned until acquisition replaces it with its one conversation', async () => {
  const { chromeApi, calls, tabs } = fakeBrowser({ tabs: { 7: LOCATOR } });
  chromeApi.tabs.reload = async (tabId) => { Object.assign(tabs.get(tabId), { discarded: false, status: 'loading' }); };
  const owned = await ownedStore([[7]]);
  tabs.delete(7);
  tabs.set(8, { id: 8, url: LOCATOR, status: 'complete', discarded: true });
  assert.equal(await owned.replace(7, 8), true);

  const response = await dispatchBrowserOperation(chromeApi, attachRequest(), profile, owned, fast);

  assert.equal(response.session.browserTargetId, 'tab:100');
  assert.deepEqual(calls.filter(([kind]) => kind === 'create' || kind === 'remove'),
    [['create', LOCATOR, false], ['remove', 8]]);
  assert.deepEqual(await owned.tabIds(), [100]);
});

test('acquiring an idle discarded owned conversation reopens the exact locator inactive and closes its renderer', async () => {
  const { chromeApi, calls } = reloadingBrowser({ tabs: { 7: { url: LOCATOR, discarded: true, active: false } } });
  const owned = await ownedStore([[7]]);
  const answer = await dispatchBrowserOperation(chromeApi, attachRequest(), profile, owned, fast);
  assert.equal(answer.status, 'ok');
  assert.equal(answer.session.browserTargetId, 'tab:100');
  assert.equal(answer.session.conversationLocator, LOCATOR);
  assert.deepEqual(await owned.tabIds(), [100]);
  assert.deepEqual(calls.filter(([kind]) => ['remove', 'create', 'reload'].includes(kind)),
    [['create', LOCATOR, false], ['remove', 7]], 'replacement before close; no defective renderer reload');
  assert.equal(sentTabs(calls).includes(7), false);
});

// Retiring a session's idle discarded tab reopens the session's own tab. A tab the account-holder opened at the same
// conversation is theirs and is never taken over: adoption is for a tab a browser start restored under a new id.
test('reopening an idle discarded conversation never adopts the account-holder\'s own tab at the same address',
  async () => {
    const { chromeApi, calls } = reloadingBrowser({
      tabs: { 7: { url: LOCATOR, discarded: true, windowId: 1 }, 20: { url: LOCATOR, windowId: 5, active: true } },
      windows: [{ id: 1, type: 'normal' }, { id: 5, type: 'normal' }],
    });
    const owned = await ownedStore([[7]]);

    const answer = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);

    assert.equal(answer.session.browserTargetId, 'tab:100');
    assert.deepEqual(await owned.tabIds(), [100]);
    assert.deepEqual(calls.filter(([kind]) => ['remove', 'create'].includes(kind)),
      [['create', LOCATOR, false], ['remove', 7]]);
    assert.equal(sentTabs(calls).includes(20), false, 'the account-holder\'s tab is never driven');
    assert.equal(calls.some(([kind, tabId]) => ['move', 'update'].includes(kind) && tabId === 20), false);
  });

// The replaced tab is let go once its replacement is recorded, not once that replacement has loaded: one that never
// finishes loading is still the conversation's one owned tab, so the next operation drives it rather than replacing the
// replaced tab again.
test('a replacement that never finishes loading is still the conversation\'s one tab, and the replaced tab is closed',
  async () => {
    const { chromeApi, calls, tabs } = reloadingBrowser({ tabs: { 7: { url: LOCATOR, discarded: true } } });
    const get = chromeApi.tabs.get;
    let stalled = true;
    chromeApi.tabs.get = async (tabId) => (stalled && tabId === 100 ? { ...tabs.get(tabId) } : get(tabId));
    const owned = await ownedStore([[7]]);

    await assert.rejects(dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast),
      /did not finish loading/);
    assert.deepEqual(await owned.tabIds(), [100]);
    assert.equal(tabs.has(7), false);

    stalled = false;
    const next = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
    assert.equal(next.session.browserTargetId, 'tab:100');
    assert.equal(opened(calls).length, 1, 'no second replacement opens');
  });

// The session's own discarded tab is its tab until a replacement is recorded. Were it let go first, a replacement that
// failed to open would leave no owned tab at the conversation, and the next operation would adopt whatever tab sits at
// that address: the account-holder's own.
test('a discarded conversation tab stays the session\'s until its replacement is recorded, so no failed reopen hands '
  + 'the conversation to the account-holder\'s tab at the same address', async (t) => {
  for (const failure of ['open refused', 'deadline passed while the reopen waits to show its page', 'close refused'])
    await t.test(failure, async () => {
      let clock = 1_000_000;
      const { chromeApi, calls } = reloadingBrowser({
        tabs: { 7: { url: LOCATOR, discarded: true, windowId: 1 }, 20: { url: LOCATOR, windowId: 5, active: true } },
        windows: [{ id: 1, type: 'normal' }, { id: 5, type: 'normal' }],
      });
      const store = await ownedStore([[7]]);
      let owned = store;
      let shown;
      if (failure === 'open refused') {
        const create = chromeApi.tabs.create;
        let refuse = true;
        chromeApi.tabs.create = async (properties) => {
          if (!refuse) return create(properties);
          refuse = false;
          calls.push(['create refused', properties.url]);
          throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
        };
      } else if (failure === 'close refused') {
        chromeApi.tabs.remove = async (tabId) => {
          calls.push(['remove', tabId]);
          throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
        };
      } else {
        // Another operation's page is shown until the deadline has passed.
        let reached, release;
        const waiting = new Promise((resolve) => { reached = resolve; });
        const other = store.exclusive('shown', () => new Promise((resolve) => { release = resolve; }));
        owned = { ...store, exclusive(key, turn) {
          if (key === 'shown') reached();
          return store.exclusive(key, turn);
        } };
        shown = waiting.then(async () => {
          clock += HOST_RESPONSE_TIMEOUT_MS;
          release();
          await other;
        });
      }
      const options = { ...fast, now: () => clock };

      const first = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, options)
        .catch((error) => ({ error }));
      await shown;
      if (failure === 'close refused') {
        assert.equal(first.session?.browserTargetId, 'tab:100', first.error?.message);
        assert.deepEqual(await store.tabIds(), [100], 'the replaced tab is no longer the session\'s, closed or not');
      } else {
        assert.ok(first.error, 'the operation fails');
        if (failure !== 'open refused') assert.match(first.error.message, new RegExp(SESSION_BUSY));
        assert.deepEqual(await store.tabIds(), [7], 'the session\'s own tab is still its tab');
        assert.equal(calls.some(([kind]) => kind === 'remove'), false, 'nothing is closed before a replacement exists');
        const next = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, store, options);
        assert.equal(next.session.browserTargetId, 'tab:100');
        assert.deepEqual(await store.tabIds(), [100]);
      }
      assert.deepEqual(calls.filter(([kind]) => kind === 'create' || kind === 'remove'),
        [['create', LOCATOR, false], ['remove', 7]], 'the replacement opens before the replaced tab is closed');
      assert.equal(sentTabs(calls).includes(20), false, 'the account-holder\'s tab is never driven');
      assert.equal(calls.some(([kind, tabId]) => ['move', 'update'].includes(kind) && tabId === 20), false);
    });
});

// A discarded renderer cannot serve its conversation: an inactive tab Chrome loads again in place lays out at 0x0
// (real Chrome 157, normal and minimized windows, headless and windowed). Acquisition replaces it whatever else is
// true of it; nothing loads it again in place.
test('a discarded conversation tab, held or active, is replaced by a tab opened at its conversation, never loaded '
  + 'again in place, and the replacement is held as the session\'s operation drives it', async (t) => {
  for (const kind of ['held', 'active']) await t.test(kind, async () => {
    const { chromeApi, calls, tabs, emulated } = reloadingBrowser({ tabs: { 8: {
      url: LOCATOR, discarded: true, ...(kind === 'held' ? { autoDiscardable: false } : { active: true }),
    } } });
    const owned = await ownedStore([[8]]);

    const reopened = await dispatchBrowserOperation(chromeApi, request('reopen', BOUND), profile, owned, fast);

    assert.equal(reopened.status, 'ok', reopened.detail);
    assert.equal(reopened.session.browserTargetId, 'tab:100');
    assert.deepEqual(calls.filter(([kind]) => ['reload', 'create', 'remove'].includes(kind)),
      [['create', LOCATOR, false], ['remove', 8]]);
    assert.deepEqual(await owned.tabIds(), [100]);
    assert.equal(tabs.get(100).autoDiscardable, false, 'the replacement is held, whatever the replaced tab was');
    assert.ok(emulated.has(100), 'and keeps its focus emulation between operations');
  });
});

test('a discarded tab at the conversation\'s exact URL that this extension does not own is left as it is, and the '
  + 'conversation opens in a tab of its own', async () => {
  const { chromeApi, calls } = reloadingBrowser({ tabs: { 7: { url: LOCATOR, discarded: true } } });
  const owned = await ownedStore();

  const response = await dispatchBrowserOperation(chromeApi, attachRequest(), profile, owned, fast);

  assert.equal(response.session.browserTargetId, 'tab:100');
  assert.deepEqual(await owned.tabIds(), [100]);
  assert.deepEqual(calls.filter(([, tabId]) => tabId === 7), [], 'tab 7 is neither adopted, loaded, moved nor driven');
});

// Until its first turn mints a conversation, a pending chat's loaded page is its only copy, and nothing can open it
// again: one discarded (by hand while it is held, or by the idle check once release_hold lets a chat that is still
// pending go) is lost, as a pending chat whose tab is gone is. Its page is never loaded again in place, and a discarded
// tab takes no focus emulation until it loads, so it is never given any, nor held for the session it can no longer
// serve.
test('a pending chat whose tab Chrome discarded is lost, never loaded again in place, held or given focus emulation',
  async (t) => {
    for (const held of [true, false]) await t.test(held ? 'held' : 'let go', async () => {
      const { chromeApi, calls } = reloadingBrowser({ tabs: { 7: {
        url: NEW_CHAT, discarded: true, ...(held ? { autoDiscardable: false } : {}),
      } } });
      const owned = await ownedStore([[7, CLAIM]]);

      await assert.rejects(
        dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile, owned, fast),
        (error) => error instanceof OutcomeError && error.message === SESSION_TAB_LOST,
      );
      const touching = ['reload', 'update', 'attach', 'sendCommand', 'sendMessage'];
      assert.deepEqual(calls.filter(([kind]) => touching.includes(kind)), []);
    });
  });

test('a discarded tab that changes conversation after lookup is refused without retiring its current page', async () => {
  const { chromeApi, calls, tabs } = reloadingBrowser({ tabs: { 7: { url: LOCATOR, discarded: true } } });
  const get = chromeApi.tabs.get;
  let reads = 0;
  chromeApi.tabs.get = async tabId => {
    if (tabId === 7 && ++reads === 2) tabs.get(7).url = 'https://claude.ai/chat/another-conversation';
    return get(tabId);
  };
  const owned = await ownedStore([[7]]);
  await assert.rejects(dispatchBrowserOperation(chromeApi, attachRequest(), profile, owned, fast),
    /resolved tab has the wrong conversation/);
  assert.deepEqual(await owned.tabIds(), [7]);
  assert.deepEqual(calls.filter(([kind]) => ['remove', 'create', 'reload', 'sendMessage'].includes(kind)), []);
});

test('releasing an already unheld discarded conversation does not acquire, retire, reload, or reopen it', async () => {
  const { chromeApi, calls } = reloadingBrowser({ tabs: { 7: { url: LOCATOR, discarded: true } } });
  const owned = await ownedStore([[7]]);
  const answer = await dispatchBrowserOperation(chromeApi, request('release_hold', BOUND), profile, owned, fast);
  assert.deepEqual(answer.value, { released: false });
  assert.deepEqual(await owned.tabIds(), [7]);
  assert.deepEqual(calls.filter(([kind]) => ['remove', 'create', 'reload', 'sendMessage'].includes(kind)), []);
});

test('dispatcher returns a well-formed non-ok content response as typed status and detail with no value', async () => {
  const { chromeApi } = fakeBrowser({
    tabs: { 8: LOCATOR },
    reply: (content, tab) => ({
      requestId: content.requestId, operation: content.operation, status: 'unsupported',
      identity: identityAt(tab.url), detail: 'exact surface profile cannot verify this operation',
    }),
  });
  const owned = await ownedStore([[8]]);

  const response = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);

  assert.deepEqual(response, {
    requestId: 'request-1', status: 'unsupported', detail: 'exact surface profile cannot verify this operation',
  });
});

test('a freshly opened tab is retried only while its content listener is not yet registered', async () => {
  let attempts = 0;
  const { chromeApi } = fakeBrowser({
    reply: (content, tab) => {
      attempts += 1;
      if (attempts < 3) throw new Error('Could not establish connection. Receiving end does not exist.');
      return defaultReply(content, tab);
    },
  });
  const owned = await ownedStore();
  assert.equal((await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast)).status, 'ok');
  assert.equal(attempts, 4, 'two undelivered sends, then the page check and the create, each delivered once');

  const failing = fakeBrowser({ tabs: { 8: LOCATOR }, reply: () => { attempts += 1; throw new Error('script crashed'); } });
  attempts = 0;
  await assert.rejects(
    dispatchBrowserOperation(failing.chromeApi, attachRequest(), profile, await ownedStore([[8]]), fast),
    /script crashed/,
  );
  assert.equal(attempts, 1, 'a delivered message is never resent');
});

test('a tab the owned-tab record refuses is closed, never left behind unowned', async () => {
  const { chromeApi, calls, tabs } = fakeBrowser();
  const owned = { ...await ownedStore(), record: async () => { throw new Error('owned tab limit reached'); } };

  await assert.rejects(dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast), /limit reached/);
  assert.deepEqual(calls.filter(([kind]) => kind === 'remove'), [['remove', 100]]);
  assert.equal(tabs.has(100), false);
});

test('a create the page refuses closes the tab it took, so its retry reads a page loaded afresh, but keeps the tab '
  + 'its pending chat already held', async () => {
    let refuse = true;
    const { chromeApi, calls, tabs } = fakeBrowser({
      tabs: { 7: NEW_CHAT },
      reply: (content, tab) => refuse && content.operation === 'create_or_attach'
        ? {
          requestId: content.requestId, operation: content.operation, status: 'unknown',
          detail: 'the page shows no account: account identity marker is missing or ambiguous',
        }
        : defaultReply(content, tab),
    });
    const owned = await ownedStore([[7, OTHER_CLAIM]]);

    assert.equal((await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast)).status, 'unknown');
    assert.equal(await owned.claimedTab(CLAIM), undefined);
    // Its page is the one that just failed: a retry given it again would read the same page at once (2026-12-02,
    // claude.ai's create retried 0.3 s after the first, on the tab that had shown no account for 20 s).
    assert.equal(tabs.has(100), false, 'the refused create\'s tab is closed, never left a spare');
    assert.equal(await owned.owns(100), false);
    assert.equal(
      (await dispatchBrowserOperation(chromeApi, createRequest('request-2', OTHER_CLAIM), profile, owned, fast)).status,
      'unknown');
    assert.equal(await owned.claimedTab(OTHER_CLAIM), 7);
    assert.equal(tabs.get(7).autoDiscardable, false, 'the pending chat\'s tab stays its session\'s, held');

    refuse = false;
    const retried = await dispatchBrowserOperation(chromeApi, createRequest('request-3'), profile, owned, fast);
    assert.deepEqual(retried.session, { browserTargetId: 'tab:101' });
    assert.equal(opened(calls).length, 2, 'the retry opens a tab of its own');
    assert.equal(tabs.get(101).autoDiscardable, false, 'the create its page accepted keeps its tab loaded');
  });

test('a create whose tab the browser replaces before the page refuses it frees its claim, so its retry opens a tab',
  async () => {
    let refuse = true;
    let owned;
    const { chromeApi, calls } = fakeBrowser({
      reply: async (content, tab) => {
        if (!refuse || content.operation !== 'create_or_attach') return defaultReply(content, tab);
        // Chrome discarded the tab mid-create and gave it a new id: the record moves its claim to that id.
        await owned.replace(100, 200);
        return {
          requestId: content.requestId, operation: content.operation, status: 'unknown',
          detail: 'the page shows no account: account identity marker is missing or ambiguous',
        };
      },
    });
    owned = await ownedStore();
    assert.equal((await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast)).status, 'unknown');
    assert.equal(await owned.claimedTab(CLAIM), undefined, 'no claim is left on the replacement tab');
    refuse = false;
    const retried = await dispatchBrowserOperation(chromeApi, createRequest('request-2'), profile, owned, fast);
    assert.equal(retried.status, 'ok', retried.detail);
    assert.equal(opened(calls).length, 2, 'the retry opens a tab of its own, never the lost one');
  });

test('a create that takes a spare reads it only once its page shows its account, as it reads a tab it opened',
  async () => {
    // The spare's page draws its account only after two reads of it.
    let reads = 0;
    const { chromeApi, calls } = fakeBrowser({
      tabs: { 7: NEW_CHAT },
      reply: (content, tab) => ++reads <= 2
        ? {
          requestId: content.requestId, operation: content.operation, status: 'unknown',
          detail: 'the page shows no account: account identity marker is missing or ambiguous',
        }
        : defaultReply(content, tab),
    });
    const owned = await ownedStore([[7]]);

    const created = await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);
    assert.equal(created.status, 'ok', created.detail);
    assert.equal(created.session.browserTargetId, 'tab:7');
    assert.deepEqual(sentOperations(calls), ['identify', 'identify', 'identify', 'create_or_attach']);
    assert.equal(opened(calls).length, 0);
  });

test('page loading and content delivery share one readiness budget, below the host response timeout', async () => {
  let deliveries = 0;
  const browser = fakeBrowser({
    reply: (content, tab) => {
      deliveries += 1;
      if (deliveries <= 3) throw new Error('Could not establish connection. Receiving end does not exist.');
      return defaultReply(content, tab);
    },
  });
  const get = browser.chromeApi.tabs.get;
  let loads = 0;
  browser.chromeApi.tabs.get = async (tabId) => ({ ...(await get(tabId)), ...(loads++ < 3 ? { status: 'loading' } : {}) });

  await assert.rejects(
    dispatchBrowserOperation(browser.chromeApi, createRequest(), profile, await ownedStore(), fast),
    /Receiving end does not exist/,
  );
  assert.equal(deliveries, 1, 'three load polls and one delivery spend the four-poll budget');

  let waited = 0;
  browser.chromeApi.tabs.get = async (tabId) => ({ ...(await get(tabId)), status: 'loading' });
  await assert.rejects(
    dispatchBrowserOperation(browser.chromeApi, createRequest(), profile, await ownedStore(), {
      sleep: async (ms) => { waited += ms; },
    }),
    /did not finish loading/,
  );
  assert.ok(waited < HOST_RESPONSE_TIMEOUT_MS, `the default budget (${waited} ms) ends before the host stops waiting`);
});

test('a turn\'s operations keep its tab loaded and drawing until the app lets the session go, which touches no page',
  async () => {
  const { chromeApi, calls, tabs, attached, emulated } = fakeBrowser({ tabs: { 8: LOCATOR } });
  const owned = await ownedStore([[8]]);
  const pins = () => calls.filter(([kind]) => kind === 'update').map(([, tabId, { autoDiscardable }]) => [tabId, autoDiscardable]);
  const release = (session) => dispatchBrowserOperation(chromeApi, request('release_hold', session, {}), profile, owned,
    fast);

  await dispatchBrowserOperation(chromeApi, request('prepare_turn', BOUND, { attemptId: 'attempt-1' }), profile, owned,
    fast);
  await dispatchBrowserOperation(chromeApi, sendTurn(BOUND), profile, owned, fast);
  await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.deepEqual(pins(), [[8, false]], 'the browser keeps the tab loaded from the turn\'s first operation');
  assert.ok(emulated.has(8), 'between its operations, the held tab keeps its focus emulation, so its reply draws');
  assert.deepEqual(calls.filter(([kind]) => kind === 'detach'), []);

  const sent = calls.length;
  assert.deepEqual(await release({ sessionClaim: CLAIM }),
    { requestId: 'request-1', status: 'ok', value: { released: false } },
    'a bound session\'s tab is found by its conversation, not its claim');
  assert.ok(emulated.has(8), 'a release that finds no tab of its session ends no emulation');
  assert.deepEqual(await release(BOUND), { requestId: 'request-1', status: 'ok', value: { released: true } });
  assert.deepEqual(pins().at(-1), [8, true], 'a released session frees its tab to be discarded');
  assert.equal(tabs.get(8).autoDiscardable, true);
  assert.equal(attached.has(8), false, 'and ends its focus emulation');
  assert.deepEqual(await release(BOUND), { requestId: 'request-1', status: 'ok', value: { released: false } });
  assert.equal(sentTabs(calls.slice(sent)).length, 0, 'a release touches no page');
});

test('a release whose unpinning fails is refused, so it is asked again, and a tab closed meanwhile holds nothing',
  async () => {
    const { chromeApi, tabs } = fakeBrowser({ tabs: { 8: LOCATOR } });
    const owned = await ownedStore([[8]]);
    const release = () => dispatchBrowserOperation(chromeApi, request('release_hold', BOUND, {}), profile, owned, fast);
    await dispatchBrowserOperation(chromeApi, request('prepare_turn', BOUND, { attemptId: 'attempt-1' }), profile,
      owned, fast);
    const update = chromeApi.tabs.update;

    chromeApi.tabs.update = async () => { throw new Error('Tabs cannot be edited right now'); };
    await assert.rejects(release(), /Tabs cannot be edited right now/);
    assert.equal(tabs.get(8).autoDiscardable, false, 'the tab is still held, as the refusal says');

    chromeApi.tabs.update = async (tabId) => {
      tabs.delete(tabId);
      throw new Error(`No tab with id: ${tabId}.`);
    };
    assert.deepEqual(await release(), { requestId: 'request-1', status: 'ok', value: { released: false } });
    chromeApi.tabs.update = update;
  });

// The app lets a session go once its task ended, and may give it a turn again: an Ask to the finished task's chat, or a
// new instruction to it.
test('a session the app let go is held again by its next turn, until the app lets it go again', async () => {
  const { chromeApi, tabs } = fakeBrowser({ tabs: { 8: LOCATOR } });
  const owned = await ownedStore([[8]]);
  const release = () => dispatchBrowserOperation(chromeApi, request('release_hold', BOUND, {}), profile, owned, fast);
  await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.deepEqual(await release(), { requestId: 'request-1', status: 'ok', value: { released: true } });
  assert.equal(tabs.get(8).autoDiscardable, true);

  await dispatchBrowserOperation(chromeApi, request('prepare_turn', BOUND, { attemptId: 'attempt-2' }), profile, owned,
    fast);
  assert.equal(tabs.get(8).autoDiscardable, false, 'the next turn holds the tab again');
  assert.deepEqual(await release(), { requestId: 'request-1', status: 'ok', value: { released: true } });
  assert.equal(tabs.get(8).autoDiscardable, true);
});

/** ChatGPT's Deep research surface of the account the fixture pages show, and its contract's profile. */
const research = {
  grant: {
    surfaceKey: { nativeModeId: 'deep_research', modelId: 'provider_default', effortId: 'provider_default' },
    providerOrigin: 'https://chatgpt.com', browserProfileId: grant.browserProfileId, accountId: grant.accountId,
  },
  profile: resolveSurfaceProfile(PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai').contract,
    { browserProfileId: grant.browserProfileId, nativeModeId: 'deep_research' }),
};
const researchRequest = (operation, payload, requestId = 'request-1') =>
  ({ requestId, operation, binding: { ...research.grant, sessionClaim: CLAIM }, payload });

/**
 * ChatGPT's new chat as each page of it answers: a create chooses Deep research into the composer of the page it runs
 * on, and the page a tab loads again is the new chat as it opens, in Chat. A prepare reads the mode its page shows.
 */
function researchReply() {
  const chosen = new WeakSet();
  return (content, tab) => {
    if (content.operation === 'create_or_attach') chosen.add(tab);
    const identity = {
      providerOrigin: research.grant.providerOrigin, accountId: grant.accountId, conversationId: null,
      conversationLocator: null, observedNativeModeId: chosen.has(tab) ? 'deep_research' : 'chat',
      observedModelId: null, observedEffortId: null,
    };
    const base = { requestId: content.requestId, operation: content.operation, status: 'ok', identity };
    switch (content.operation) {
      case 'identify': {
        const { identity: _named, ...answer } = base;
        return { ...answer, value: { profileId: research.profile.id, ...identity } };
      }
      case 'create_or_attach':
        return { ...base, value: { conversationId: null, ...noSettings } };
      case 'prepare':
        // What the content script answers a prepare whose page no longer shows the session's mode (checkSettings).
        return chosen.has(tab)
          ? { ...base, value: { attemptId: content.payload.attemptId, nativeAttemptAnchor: ANCHOR } }
          : { ...base, status: 'unknown',
            detail: 'browser operation could not be verified: native mode changed after exact-session binding' };
      default:
        throw new Error(`unexpected ${content.operation}`);
    }
  };
}

// A pending chat (a ChatGPT Deep research chat, say) may wait queued for its first turn longer than the idle limit. It
// has no conversation to load again: until its first turn mints one, its loaded page, holding the mode its create
// chose, is its only copy. Loaded again in place, the page opens in Chat, and its prepare is refused.
test('a pending chat\'s tab is kept loaded from the create its page accepted, so the idle check never discards it and '
  + 'its first prepare runs on the page its create left, until the app lets the session go', async () => {
  let clock = 1_000_000;
  const tabUsage = createTabUsage(memoryStorage(), () => clock);
  const { chromeApi, calls, tabs } = discardingBrowser({ reply: researchReply() });
  const owned = await ownedStore();
  const run = (operation, payload) => dispatchBrowserOperation(chromeApi, researchRequest(operation, payload),
    research.profile, owned, { ...fast, now: () => clock, tabUsage });

  const opened = await run('open_session', { mode: 'create' });
  assert.equal(opened.status, 'ok', opened.detail);
  // Nothing drives the pending chat for longer than the idle limit; the extension's alarm then runs its idle check.
  clock += IDLE_DISCARD_MS + 60_000;
  await discardIdleTabs(chromeApi, owned, tabUsage);
  const prepared = await run('prepare_turn', { attemptId: 'attempt-1' });

  assert.deepEqual(calls.filter(([kind]) => kind === 'discard' || kind === 'reload'), [],
    `the pending chat's tab is neither discarded nor loaded again (its prepare answered ${prepared.status}` +
    `${prepared.detail ? `: ${prepared.detail}` : ''})`);
  assert.equal(prepared.status, 'ok', prepared.detail);
  assert.equal(prepared.session.browserTargetId, opened.session.browserTargetId, 'in the tab its create opened');
  assert.equal(tabs.get(100).autoDiscardable, false);

  // The app lets a session go once its task ended; the release names the pending chat by its claim.
  const released = await run('release_hold', {});
  assert.deepEqual(released.value, { released: true });
  assert.equal(tabs.get(100).autoDiscardable, true);
});

// Whether the app holds a session is the app's to derive, and it lets go, once, any session it reattaches or reopens
// that it no longer holds; the extension cannot know which, so it holds every tab an operation of a session takes,
// until the app lets the session go. After an app restart the app reattaches each session it drives, so an attach holds
// the tab it finds, adopts or opens again; left unheld, a running task's chat would be discarded by the idle check.
test('every tab an operation of a session takes stays loaded until the app lets the session go, so the idle check '
  + 'never discards a session the app holds; a session-less read\'s spare is held by nobody', async (t) => {
  const refusingAttach = (content, tab) => (content.operation === 'create_or_attach'
    ? { requestId: content.requestId, operation: content.operation, status: 'unknown',
      detail: 'browser operation could not be verified: native mode option matched zero' }
    : defaultReply(content, tab));
  const cases = [
    ['an attach that finds its open tab', { 8: LOCATOR }, [[8]], attachRequest()],
    ['an attach that adopts a restored tab', { 5: { url: LOCATOR, status: 'unloaded' } }, [], attachRequest()],
    ['a reopen that opens its conversation in a tab of its own', {}, [], request('reopen', BOUND)],
    ['an attach that replaces its discarded tab', { 7: { url: LOCATOR, discarded: true } }, [[7]], attachRequest()],
    ['a read of its page', { 8: LOCATOR }, [[8]], request('discover', BOUND)],
    ['an attach its page refused', { 8: LOCATOR }, [[8]], attachRequest(), refusingAttach],
    ['a create its page accepted', {}, [], createRequest()],
  ];
  for (const [name, initial, entries, operation, reply] of cases) await t.test(name, async () => {
    let clock = 1_000_000;
    const tabUsage = createTabUsage(memoryStorage(), () => clock);
    const { chromeApi, calls, tabs } = discardingBrowser({ tabs: initial, ...(reply ? { reply } : {}) });
    const owned = await ownedStore(entries);
    const run = (sent) => dispatchBrowserOperation(chromeApi, sent, profile, owned,
      { ...fast, now: () => clock, tabUsage });

    const answer = await run(operation);
    const [tabId] = await owned.tabIds();
    assert.equal(answer.session?.browserTargetId ?? `tab:${tabId}`, `tab:${tabId}`, 'the session has one tab');
    // Nothing drives the session for longer than the idle limit; the extension's alarm then runs its idle check.
    clock += IDLE_DISCARD_MS + 60_000;
    await discardIdleTabs(chromeApi, owned, tabUsage);
    assert.deepEqual(calls.filter(([kind]) => kind === 'discard'), [], 'the idle check discards nothing the app holds');
    assert.equal(tabs.get(tabId).autoDiscardable, false, 'the session\'s tab is kept loaded');

    const released = await run(request('release_hold', operation.binding.conversationLocator ? BOUND
      : { sessionClaim: CLAIM }, {}));
    assert.deepEqual(released.value, { released: true });
    clock += IDLE_DISCARD_MS + 60_000;
    await discardIdleTabs(chromeApi, owned, tabUsage);
    assert.deepEqual(calls.filter(([kind]) => kind === 'discard'), [['discard', tabId]],
      'once the app lets the session go, the idle check frees its tab');
  });

  await t.test('a session-less read', async () => {
    let clock = 1_000_000;
    const tabUsage = createTabUsage(memoryStorage(), () => clock);
    const { chromeApi, calls, tabs } = discardingBrowser();
    const owned = await ownedStore();
    const read = await dispatchBrowserOperation(chromeApi, request('discover'), profile, owned,
      { ...fast, now: () => clock, tabUsage });
    assert.equal(read.session.browserTargetId, 'tab:100');
    assert.notEqual(tabs.get(100).autoDiscardable, false, 'the spare it read is no session\'s');
    clock += IDLE_DISCARD_MS + 60_000;
    await discardIdleTabs(chromeApi, owned, tabUsage);
    assert.deepEqual(calls.filter(([kind]) => kind === 'remove'), [['remove', 100]], 'the idle check closes the spare');
  });
});

test('a tab reopened at the conversation mid-turn is read by what the turn\'s reading carries; nothing is sent again',
  async () => {
    const { chromeApi, calls } = fakeBrowser({ tabs: {
      8: { url: LOCATOR, discarded: true, autoDiscardable: false },
    } });
    const owned = await ownedStore([[8]]);

    const observed = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);

    assert.equal(observed.status, 'ok');
    assert.equal(observed.session.browserTargetId, 'tab:100', 'the discarded tab is replaced, never loaded again');
    assert.deepEqual(sentOperations(calls), ['identify', 'observe']);
    assert.deepEqual(calls.filter(([kind]) => kind === 'sendMessage').at(-1)[2].payload, READING,
      'the page gets the turn\'s anchor, text and start from the request alone');
  });

test('every operation on a session tab notes it as used, so an idle check never discards a tab mid-operation', async () => {
  const { chromeApi } = fakeBrowser({ tabs: { 7: LOCATOR } });
  const owned = await ownedStore([[7]]);
  const notes = [];
  const tabUsage = { note: async (tabId) => { notes.push(tabId); } };

  await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, { ...fast, tabUsage });

  assert.deepEqual(notes, [7, 7], 'before and after the page is driven');
});

// The idle check, run every minute, takes an owned tab with no recent recorded use for idle. A tab an operation has
// taken but not yet driven must count as in use: discarded under it, Chrome replaces the tab under a new id, the
// owned-tab record follows, and the operation goes on naming the old id ("No tab with id: …").

/** An operation's options whose first wait between two polls of a loading page is when the idle check runs. */
function idleCheckWhileLoading(chromeApi, owned, tabUsage) {
  const ran = [];
  const sleep = async () => {
    if (ran.length > 0) return;
    ran.push('idle check');
    // The real alarm runs concurrently; it never blocks a page's own load poll.
    alarm = discardIdleTabs(chromeApi, owned, tabUsage);
  };
  let alarm;
  return { options: { ...fast, sleep, tabUsage }, ran, settled: () => alarm };
}

test('a tab a create opens is in use while its page loads, so the idle check never discards it under the create',
  async () => {
    const tabUsage = createTabUsage(memoryStorage(), () => 10 * IDLE_DISCARD_MS);
    const { chromeApi, calls } = discardingBrowser();
    const owned = await ownedStore();
    const { options, ran, settled } = idleCheckWhileLoading(chromeApi, owned, tabUsage);

    const created = await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, options);
    await settled();

    assert.deepEqual(ran, ['idle check'], 'the idle check ran while the new page loaded');
    assert.deepEqual(calls.filter(([kind]) => kind === 'discard'), []);
    assert.equal(created.status, 'ok', created.detail);
    assert.deepEqual(created.session, { browserTargetId: 'tab:100' });
  });

test('a restored tab an operation adopts is in use while it loads again, so the idle check never discards it under '
  + 'the operation', async () => {
  const tabUsage = createTabUsage(memoryStorage(), () => 10 * IDLE_DISCARD_MS);
  // As a browser start restores it: at the conversation's exact URL, under a new id this extension never owned, and
  // not loaded yet.
  const { chromeApi, calls } = discardingBrowser({ tabs: { 7: { url: LOCATOR, status: 'unloaded' } } });
  const owned = await ownedStore();
  const { options, ran, settled } = idleCheckWhileLoading(chromeApi, owned, tabUsage);

  const observed = await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, options);
  await settled();

  assert.deepEqual(ran, ['idle check'], 'the idle check ran while the adopted page loaded');
  assert.deepEqual(calls.filter(([kind]) => kind === 'discard'), []);
  assert.equal(observed.status, 'ok', observed.detail);
  assert.equal(observed.session.browserTargetId, 'tab:7');
});

test('a tab an operation claims or finds is in use while it waits for its turn to show it, so the idle check never '
  + 'discards it under the operation', async () => {
  const LET_GO = 'https://claude.ai/chat/conversation-7';
  const waiting = [
    // A create claims the idle spare.
    ['a claimed spare', NEW_CHAT, createRequest('request-2', OTHER_CLAIM)],
    // An Ask to a session the app let go, whose tab is no longer kept loaded, finds its conversation's tab.
    ['a found conversation tab', LET_GO,
      request('prepare_turn', { sessionClaim: OTHER_CLAIM, conversationLocator: LET_GO }, { attemptId: 'attempt-9' })],
  ];
  for (const [name, url, operation] of waiting) {
    let clock = 1_000_000;
    const tabUsage = createTabUsage(memoryStorage(), () => clock);
    let endTurn;
    const turnHeld = new Promise((resolve) => { endTurn = resolve; });
    let shown = false;
    // Another session's operation shows its page until the test ends its turn.
    const { chromeApi, calls } = discardingBrowser({
      tabs: { 7: url, 8: LOCATOR },
      reply: async (content, tab) => {
        if (tab.id === 8 && !shown) {
          shown = true;
          await turnHeld;
        }
        return defaultReply(content, tab);
      },
    });
    const owned = await ownedStore([[7], [8]]);
    const options = { ...fast, now: () => clock, tabUsage };
    await tabUsage.note(7);
    clock += IDLE_DISCARD_MS - 1_000;
    const ticks = async () => { for (let tick = 0; tick < 20; tick += 1) await new Promise(setImmediate); };

    const other = dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, options);
    while (!shown) await ticks();
    const result = dispatchBrowserOperation(chromeApi, operation, profile, owned, options)
      .catch((error) => ({ status: 'threw', detail: error.message }));
    await ticks();
    // The operation has taken its tab and waits for its turn; the tab's last recorded use passes the idle limit.
    clock += 2_000;
    await discardIdleTabs(chromeApi, owned, tabUsage);
    endTurn();
    assert.equal((await other).status, 'ok');
    const answer = await result;

    assert.equal(answer.status, 'ok', `${name}: ${answer.detail}`);
    assert.deepEqual(calls.filter(([kind]) => kind === 'discard'), [], `${name} is never discarded mid-operation`);
    assert.equal(answer.session.browserTargetId, 'tab:7');
  }
});

test('operations that take their tabs together each note theirs, so the idle check discards neither while they wait '
  + 'for their turn', async () => {
  const conversations = { 7: 'https://claude.ai/chat/conversation-7', 9: 'https://claude.ai/chat/conversation-9' };
  let clock = 1_000_000;
  const tabUsage = createTabUsage(roundTripStorage(), () => clock);
  let endTurn;
  const turnHeld = new Promise((resolve) => { endTurn = resolve; });
  let shown = false;
  // Another session's operation shows its page until the test ends its turn.
  const { chromeApi, calls } = discardingBrowser({
    tabs: { ...conversations, 8: LOCATOR },
    reply: async (content, tab) => {
      if (tab.id === 8 && !shown) {
        shown = true;
        await turnHeld;
      }
      return defaultReply(content, tab);
    },
  });
  const owned = await ownedStore([[7], [9], [8]]);
  const options = { ...fast, now: () => clock, tabUsage };
  await tabUsage.note(7);
  await tabUsage.note(9);
  clock += IDLE_DISCARD_MS - 1_000;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  const other = dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, options);
  while (!shown) await settle();
  // Two sessions the app let go are asked at once; each finds its conversation's tab.
  const asks = Object.entries(conversations).map(([tabId, locator]) => dispatchBrowserOperation(chromeApi,
    request('prepare_turn', { sessionClaim: `session:${tabId}`, conversationLocator: locator },
      { attemptId: `attempt-${tabId}` }), profile, owned, options)
    .catch((error) => ({ status: 'threw', detail: error.message })));
  await settle();
  // Both operations have taken their tabs and wait for their turn; each tab's last recorded use passes the idle limit.
  clock += 2_000;
  await discardIdleTabs(chromeApi, owned, tabUsage);
  endTurn();
  assert.equal((await other).status, 'ok');
  const answers = await Promise.all(asks);

  assert.deepEqual(answers.map(({ status, detail }) => detail ?? status), ['ok', 'ok']);
  assert.deepEqual(calls.filter(([kind]) => kind === 'discard'), [], 'neither tab is discarded mid-operation');
});

// Finding an owned tab is serialized with the idle check, and with every other session's close, release and finding of
// its tab. A tab an operation opens or adopts waits for its turn to be shown and for its page to load outside that.
test('no operation holds another session\'s close behind its new tab\'s turn to be shown or its page load',
  async (t) => {
    for (const [name, operation, tabs, owns] of [
      ['create', createRequest('request-2', OTHER_CLAIM), {}, []],
      ['discovery', request('discover', {}, {}, 'request-2'), {}, []],
      ['identify', identifyRequest, {}, []],
      ['conversation', observeRequest(BOUND), {}, []],
      ['restored conversation adopted', observeRequest(BOUND), { 7: { url: LOCATOR, status: 'unloaded' } }, []],
      ['idle discarded conversation reopened', observeRequest(BOUND), { 7: { url: LOCATOR, discarded: true } }, [[7]]],
    ]) await t.test(name, async () => {
      const DRIVEN = 'https://claude.ai/chat/conversation-8';
      let answer;
      const answered = new Promise((resolve) => { answer = resolve; });
      // Tab 8's page holds the one turn to be shown until the end; tab 9 is the pending chat another session closes.
      const { chromeApi, calls } = reloadingBrowser({
        tabs: { ...tabs, 8: DRIVEN, 9: NEW_CHAT },
        reply: (content, tab) => (tab.id === 8 ? answered.then(() => defaultReply(content, tab))
          : accountReply({ accountId: 'account-17', models: {} })(content, tab)),
      });
      let loaded = false;
      const get = chromeApi.tabs.get;
      chromeApi.tabs.get = async (tabId) => {
        const tab = await get(tabId);
        return [7, 100].includes(tabId) && !loaded ? { ...tab, status: 'loading' } : tab;
      };
      const owned = await ownedStore([...owns, [8], [9, 'session:closing']]);
      const options = { sleep: () => new Promise(setImmediate), readyTimeoutMs: 10_000_000, now: () => 1_000,
        answerTimer: () => new Promise(() => {}) };
      const turns = async (count) => { for (let turn = 0; turn < count; turn += 1) await new Promise(setImmediate); };
      const showing = dispatchBrowserOperation(chromeApi,
        observeRequest({ sessionClaim: 'session:showing', conversationLocator: DRIVEN }), profile, owned, options);
      while (!sentTabs(calls).includes(8)) await turns(1);

      let finished;
      const opening = dispatchBrowserOperation(chromeApi, operation, profile, owned, options)
        .finally(() => { finished = true; });
      await turns(10);
      let closed;
      const closing = dispatchBrowserOperation(chromeApi, request('close_session', { sessionClaim: 'session:closing' }),
        profile, owned, options).then((response) => { closed = response; });
      await turns(100);
      const [closedMeanwhile, finishedMeanwhile] = [closed, finished];
      answer();
      loaded = true;
      const [, done] = await Promise.all([showing, opening, closing]);

      assert.equal(finishedMeanwhile, undefined, 'the operation still waited for its tab');
      assert.deepEqual(closedMeanwhile?.value, { closed: true }, 'the other session\'s close answered meanwhile');
      assert.equal(done.status, 'ok', done.detail);
    });
  });

// A tab an operation opens or adopts is noted in use before it is recorded as owned, and the idle check does not wait
// for either. Run while that note is being taken, the check ends without finding the tab owned and unnoted.
test('an idle check run while a tab being opened or adopted is noted ends meanwhile and discards nothing', async (t) => {
  for (const [name, operation, tabs, newTab] of [
    ['create', createRequest(), {}, 100],
    ['adoption', observeRequest(BOUND), { 7: { url: LOCATOR, status: 'unloaded' } }, 7],
  ]) await t.test(name, async () => {
    const usage = createTabUsage(memoryStorage(), () => 10 * IDLE_DISCARD_MS);
    const { chromeApi, calls } = discardingBrowser({ tabs });
    const owned = await ownedStore();
    let checked;
    const tabUsage = { ...usage, note: async (tabId) => {
      if (tabId === newTab && checked === undefined) {
        checked = false;
        void discardIdleTabs(chromeApi, owned, usage).then(() => { checked = true; });
        for (let turn = 0; turn < 50 && !checked; turn += 1) await new Promise(setImmediate);
      }
      return usage.note(tabId);
    } };

    const answer = await dispatchBrowserOperation(chromeApi, operation, profile, owned, { ...fast, tabUsage });

    assert.equal(checked, true, 'the idle check ended while the tab was being noted');
    assert.deepEqual(calls.filter(([kind]) => kind === 'discard'), []);
    assert.equal(answer.status, 'ok', answer.detail);
  });
});

test('discovery reads a spare again until its page answers, so an account drawn late is still read', async () => {
  let reads = 0;
  const drawsLate = fakeBrowser({ reply: (content, tab) => ++reads < 3
    ? { requestId: content.requestId, operation: content.operation, status: 'unknown', detail: 'account is not shown' }
    : defaultReply(content, tab) });
  const discovered = await dispatchBrowserOperation(drawsLate.chromeApi, request('discover'), profile,
    await ownedStore(), fast);
  assert.equal(discovered.status, 'ok');
  assert.equal(reads, 3);
});

// Every provider page is driven where Chrome reads it visible: pages act, send and draw only then (Gemini, DeepSeek,
// claude.ai's menu). Each tab sits behind its window's own page, and focus emulation makes Chrome read it visible.
const USER_PAGE = 'https://example.com/';
const focusing = (calls) => calls.filter((call) => call.some((part) => part?.focused === true) ||
  (call[0] === 'createWindow' && call[2] !== false));
// Calls that make a tab its window's active tab: a tab opened active, or one updated to be.
const activating = (calls) => calls.filter((call) => (call[0] === 'create' && call[2] !== false) ||
  (call[0] === 'update' && Object.hasOwn(call[2], 'active')));

/** Replies as the default page does, noting each operation's tab and whether that tab had focus emulation. */
function noteEmulated(seen, gate = () => undefined) {
  return async (content, tab, { emulated }) => {
    seen.push([tab.id, content.operation, emulated]);
    await gate(content, tab);
    return defaultReply(content, tab);
  };
}

test('every page opens behind the page of one unfocused window of its own, and no operation makes a tab active',
  async () => {
    const seen = [];
    const { chromeApi, tabs, calls } = fakeBrowser({
      reply: noteEmulated(seen), tabs: { 3: { url: USER_PAGE, windowId: 1, active: true } },
    });
    const owned = await ownedStore();
    const activeIn = (windowId) => [...tabs.values()].filter((tab) => tab.windowId === windowId && tab.active)
      .map(({ url, pendingUrl }) => pendingUrl ?? url);

    const first = await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast);
    assert.equal(first.session.browserTargetId, 'tab:100');
    assert.deepEqual(openedWindows(calls), [OPENED_WINDOW], 'an unfocused normal window, opened at its own page');
    assert.deepEqual(calls.filter(([kind]) => kind === 'updateWindow'), [], 'creation never normalizes native window state');
    const window = tabs.get(100).windowId;
    assert.notEqual(window, 1, 'the user\'s window is left alone');
    assert.deepEqual(activeIn(window), [WINDOW_PAGE], 'the window\'s own page is its active tab');

    const second = await dispatchBrowserOperation(chromeApi, createRequest('request-2', OTHER_CLAIM), profile,
      owned, fast);
    assert.equal(second.session.browserTargetId, 'tab:101');
    assert.equal(tabs.get(101).windowId, window, 'a second session joins the same window');
    assert.equal(openedWindows(calls).length, 1);

    await dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: CLAIM }), profile, owned, fast);
    await dispatchBrowserOperation(chromeApi, request('discover', {}, {}, 'request-3'), profile, owned, fast);
    assert.deepEqual(activeIn(window), [WINDOW_PAGE], 'every tab was driven behind it');
    assert.deepEqual(activating(calls), [], 'no operation makes a tab active');
    assert.deepEqual(seen.filter(([, , emulated]) => !emulated), [], 'every page is driven with focus emulation');
    assert.deepEqual(seen.at(-2), [100, 'observe', true], 'the first session\'s tab has it again for its turn');
    assert.equal(tabs.get(3).active, true, 'the user\'s own tab stays as it was');
    assert.deepEqual(focusing(calls), [], 'nothing is focused or raised');
  });

test('a driven tab gets focus emulation and the work area\'s width before its page is sent anything, attaching only '
  + 'where Chrome says it is not attached', async () => {
  const { chromeApi, calls, attached, emulated } = fakeBrowser({ tabs: { 8: LOCATOR } });
  const owned = await ownedStore([[8]]);
  const debuggerCalls = (from) => calls.slice(from).filter(([kind]) => ['attach', 'sendCommand', 'detach'].includes(kind));
  const FOCUS = ['sendCommand', 8, 'Emulation.setFocusEmulationEnabled', { enabled: true }];
  // The page lays out at the primary display's work-area width (1512 here), the window's height kept.
  const WIDTH = ['sendCommand', 8, 'Emulation.setDeviceMetricsOverride',
    { width: 1512, height: 0, deviceScaleFactor: 0, mobile: false }];

  await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.deepEqual(calls.filter(([kind]) => ['attach', 'sendCommand', 'detach', 'sendMessage'].includes(kind))
    .map((call) => call.slice(0, call[0] === 'sendMessage' ? 2 : 4)),
  [FOCUS, ['attach', 8, '1.3'], FOCUS, WIDTH, ['sendMessage', 8]],
  'Chrome refuses the command to a tab it is not attached to; the tab is attached, then given it');

  // The turn holds the tab, which stays attached: the next operation's command is taken at once, and nothing attaches
  // twice.
  let from = calls.length;
  await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.deepEqual(debuggerCalls(from), [FOCUS, WIDTH]);

  // The bar Chrome shows while a tab is attached has a Cancel, which detaches every tab; the next operation attaches
  // again.
  attached.clear();
  emulated.clear();
  from = calls.length;
  await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.deepEqual(debuggerCalls(from), [FOCUS, ['attach', 8, '1.3'], FOCUS, WIDTH]);
  assert.ok(emulated.has(8));
});

test('a discovery\'s tab ends its focus emulation as its operation ends, a create\'s pending chat keeps it as its '
  + 'session\'s held tab, and an identify\'s goes with its tab', async () => {
  const { chromeApi, calls, attached } = fakeBrowser({ reply: accountReply({ accountId: 'account-17', models: {} }) });
  const owned = await ownedStore();

  assert.equal((await dispatchBrowserOperation(chromeApi, createRequest(), profile, owned, fast)).status, 'ok');
  assert.equal((await dispatchBrowserOperation(chromeApi, request('discover', {}, {}, 'request-2'), profile, owned,
    fast)).status, 'ok');
  assert.equal((await dispatchBrowserOperation(chromeApi, identifyRequest, profile, owned, fast)).status, 'ok');

  assert.deepEqual(calls.filter(([kind]) => kind === 'detach').map(([, tabId]) => tabId), [101],
    'the browser keeps the discovery\'s spare loaded for no session, so it keeps no emulation');
  assert.deepEqual(removed(calls), [102], 'the identify closes its tab, which takes its emulation with it');
  assert.deepEqual([...attached], [100], 'the pending chat keeps its emulation until the app lets the session go');
});

test('a discovery or identify that reads its page again keeps the page drawing while it waits between reads, attached '
  + 'once, its emulation ending only as the operation ends', async () => {
  const unread = (content) => ({
    requestId: content.requestId, operation: content.operation, status: 'unknown', detail: 'account is not shown',
  });
  const reads = [
    ['a discovery', request('discover'), defaultReply, 'detach'],
    ['an identify', identifyRequest, accountReply({ accountId: 'account-17', models: {} }), 'remove'],
  ];
  for (const [name, operation, answer, ending] of reads) {
    let sent = 0;
    const { chromeApi, calls, emulated } = fakeBrowser({
      reply: (content, tab) => (++sent < 3 ? unread(content) : answer(content, tab)),
    });
    // Whether the page had its focus emulation through each wait between two reads of it.
    const waits = [];
    const sleep = async () => { if (sent > 0) waits.push(emulated.has(100)); };
    const response = await dispatchBrowserOperation(chromeApi, operation, profile, await ownedStore(),
      { ...fast, sleep });
    assert.equal(response.status, 'ok', name);
    assert.equal(sent, 3, `${name} reads its page until it answers`);
    assert.deepEqual(waits, [true, true], `${name}'s page keeps drawing while it waits to be read again`);
    assert.deepEqual(calls.filter(([kind]) => ['attach', 'detach', 'sendMessage', 'remove'].includes(kind))
      .map(([kind]) => kind), ['attach', 'sendMessage', 'sendMessage', 'sendMessage', ending],
    `${name} attaches once and ends its emulation once, as it ends`);
  }
});

// A reused minimized window as Chrome reports it: the window's active tab reads hidden.
const windowReuse = JSON.parse(readFileSync(new URL(
  './fixtures/minimized-window.json', import.meta.url), 'utf8'));

// The extension's window is the account-holder's to minimize, move or cover: reuse leaves it as they left it, asks for
// no focus, and focus emulation keeps the pages behind its own page drawing.
test('reusing the extension\'s window, minimized or moved, leaves it so, unfocused, with its bounds unchanged',
  async () => {
    const captured = windowReuse.observations.find(({ phase }) => phase === 'minimized-before-dispatch');
    assert.equal(captured.window.state, 'minimized');
    assert.equal(captured.page.visibility, 'hidden');
    const moved = { state: 'normal', focused: false, left: 10, top: 10, width: 900, height: 700 };
    for (const left of [captured.window, moved]) {
      const ownerWindow = { id: 1, type: 'normal', state: 'normal', focused: true, left: 0, top: 33, width: 700,
        height: 800 };
      const ownedWindow = { id: 2, type: 'normal', ...left };
      const seen = [];
      const browser = fakeBrowser({
        tabs: { 3: { url: USER_PAGE, windowId: 1, active: true }, 6: { url: WINDOW_PAGE, windowId: 2, active: true },
          7: { url: LOCATOR, windowId: 2 } },
        windows: [structuredClone(ownerWindow), structuredClone(ownedWindow)],
        reply: noteEmulated(seen),
      });
      browser.chromeApi.system.display.getInfo = async () => structuredClone(captured.displays);
      const owned = await ownedStore([[7]]);

      const observed = await dispatchBrowserOperation(browser.chromeApi, observeRequest(BOUND), profile, owned, fast);
      assert.equal(observed.status, 'ok', observed.detail);
      const created = await dispatchBrowserOperation(browser.chromeApi, createRequest('request-2', OTHER_CLAIM),
        profile, owned, fast);
      assert.equal(created.status, 'ok', created.detail);

      assert.equal(browser.tabs.get(100).windowId, 2, `the new tab opens in the ${left.state} window`);
      assert.deepEqual(browser.windows, [ownerWindow, ownedWindow], `neither window changed (${left.state})`);
      assert.deepEqual(browser.calls.filter(([kind]) => kind === 'updateWindow' || kind === 'createWindow'), []);
      assert.deepEqual(seen.map(([tabId, , emulated]) => [tabId, emulated]), [[7, true], [100, true], [100, true]],
        'each page is driven with focus emulation');
      assert.deepEqual(activating(browser.calls), []);
      assert.deepEqual(focusing(browser.calls), []);
    }
  });

test('a session\'s tab left in another window is moved behind the extension\'s window page before it is driven',
  async () => {
  const seen = [];
  const { chromeApi, tabs, calls } = fakeBrowser({
    reply: noteEmulated(seen),
    tabs: { 3: { url: USER_PAGE, windowId: 1, active: true }, 7: { url: LOCATOR, windowId: 1 },
      8: { url: NEW_CHAT, windowId: 1 } },
  });
  const owned = await ownedStore([[7], [8, OTHER_CLAIM]]);

  await dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  assert.deepEqual(openedWindows(calls), [OPENED_WINDOW]);
  const window = tabs.get(7).windowId;
  assert.notEqual(window, 1);

  await dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: OTHER_CLAIM }), profile, owned,
    fast);
  assert.deepEqual(calls.filter(([kind]) => kind === 'move'), [['move', 7, window], ['move', 8, window]]);
  assert.deepEqual([tabs.get(7).active, tabs.get(8).active], [false, false]);
  assert.deepEqual(seen.map(([tabId, , emulated]) => [tabId, emulated]), [[7, true], [8, true]]);
  assert.equal(tabs.get(3).active, true);
  assert.deepEqual(activating(calls), []);
  assert.deepEqual(focusing(calls), []);
});

test('two sessions take turns: one tab is driven until its operation ends', async () => {
  const seen = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  // Whichever session reaches its page first holds it until released.
  const { chromeApi, emulated } = fakeBrowser({
    reply: noteEmulated(seen, () => (seen.length === 1 ? held : undefined)),
    tabs: { 6: { url: WINDOW_PAGE, windowId: 2, active: true }, 7: { url: LOCATOR, windowId: 2 },
      8: { url: NEW_CHAT, windowId: 2 } },
    windows: [{ id: 1, type: 'normal' }, { id: 2, type: 'normal', state: 'normal' }],
  });
  const owned = await ownedStore([[7], [8, OTHER_CLAIM]]);

  const turns = Promise.all([
    dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast),
    dispatchBrowserOperation(chromeApi, observeRequest({ sessionClaim: OTHER_CLAIM }), profile, owned, fast),
  ]);
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1, 'the second session waits while the first one\'s tab is driven');
  const [[first]] = seen;
  assert.deepEqual([...emulated], [first]);
  release();
  await turns;
  assert.deepEqual(seen.map(([tabId, , emulatedThen]) => [tabId, emulatedThen]).sort(), [[7, true], [8, true]]);
});

test('an operation whose turn to show a page begins at or past its deadline shows, opens and sends nothing, and ' +
  'answers busy, saying only that', async () => {
  let clock = 1_000;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  // The first operation's page holds the one window until released.
  const { chromeApi, calls, deadlines } = fakeBrowser({
    reply: async (content, tab) => {
      if (content.operation === 'observe') await held;
      return defaultReply(content, tab);
    },
    tabs: { 7: { url: LOCATOR, windowId: 2, active: true }, 8: { url: NEW_CHAT, windowId: 2 } },
    windows: [{ id: 1, type: 'normal' }, { id: 2, type: 'normal', state: 'normal' }],
  });
  const owned = await ownedStore([[7], [8, OTHER_CLAIM]]);
  // A timer already due fires at once; one still to come does not fire in this test.
  const options = { ...fast, now: () => clock, answerTimer: (ms) => (ms > 0 ? new Promise(() => {}) : undefined) };
  const settle = async () => {
    for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  const first = dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, options);
  await settle();
  // A send in another session's tab, and an identify that opens a tab, wait for the window; each deadline is 28 s.
  const waiting = [sendTurn({ sessionClaim: OTHER_CLAIM }), identifyRequest].map((input) =>
    dispatchBrowserOperation(chromeApi, input, profile, owned, options).catch((error) => error));
  await settle();
  // The first page keeps the window until their deadline, before the host stops waiting at 31 s.
  clock = 28_000;
  const before = calls.length;
  release();
  assert.equal((await first).status, 'ok');
  const answers = await Promise.all(waiting);
  assert.deepEqual(calls.slice(before), [], 'no tab is shown, opened or messaged once its operation\'s deadline passed');
  for (const answer of answers) {
    assert.ok(answer instanceof OutcomeError, String(answer));
    assert.equal(answer.message,
      `${SESSION_BUSY}: the operation's deadline passed before its turn to show a page began`);
  }
  assert.deepEqual(sentTabs(calls), [7]);
  assert.deepEqual(deadlines, [28_000]);
  assert.equal(await owned.claimedTab(OTHER_CLAIM), 8, 'the send leaves its pending chat as it was');
  assert.deepEqual(await owned.tabIds(), [7, 8]);
});

test('an identify or discovery alone whose deadline passes in its own wait between reads answers what its page last ' +
  'said, not busy', async () => {
  const reason = 'the page shows no account: account identity marker is missing or ambiguous';
  for (const input of [identifyRequest, request('discover')]) {
    let clock = 1_000;
    const { chromeApi } = fakeBrowser();
    const sentAt = [];
    // A page that never draws its account answers each read in 100 ms, so the 28 s deadline, not the 20 s of polls,
    // ends the reads, and it passes while the operation waits to read again.
    chromeApi.tabs.sendMessage = async (_tabId, { request: content }) => {
      sentAt.push(clock);
      clock += 100;
      return { requestId: content.requestId, operation: content.operation, status: 'unknown', detail: reason };
    };
    const answer = await dispatchBrowserOperation(chromeApi, input, profile, await ownedStore(), {
      sleep: async (ms) => { clock += ms; }, now: () => clock, answerTimer: () => new Promise(() => {}),
      readyTimeoutMs: 20_000,
    }).catch((error) => error);
    assert.deepEqual(answer, { requestId: input.requestId, status: 'unknown', detail: reason }, input.operation);
    assert.ok(clock >= 28_000, `${input.operation} stopped at ${clock}, before its deadline`);
    assert.ok(sentAt.every((at) => at < 28_000), `${input.operation} read its page past its deadline`);
  }
});

test('tabs opened at once with no browser window open share the one window the first of them opens', async () => {
  const { chromeApi, calls } = fakeBrowser({ windowless: true });
  const owned = await ownedStore();
  // Each create records its tab only once it opens, so none of them knows of the others' tabs as it starts.
  await Promise.all(['request-1', 'request-2', 'request-3'].map((requestId, index) =>
    dispatchBrowserOperation(chromeApi, createRequest(requestId, `session:${index}`), profile, owned, fast)));
  assert.equal(openedWindows(calls).length, 1);
  assert.equal(opened(calls).length, 3);
});

test('sessions of two providers take turns in the one window, one tab driven at a time', async () => {
  const OTHER_ORIGIN = 'https://chat.deepseek.com';
  const other = { ...profile, id: 'other-fixture-v1', providerOrigin: OTHER_ORIGIN, newChatUrl: `${OTHER_ORIGIN}/` };
  const seen = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { chromeApi, calls } = fakeBrowser({
    reply: noteEmulated(seen, () => (seen.length === 1 ? held : undefined)),
    tabs: { 6: { url: WINDOW_PAGE, windowId: 2, active: true }, 7: { url: LOCATOR, windowId: 2 } },
    windows: [{ id: 1, type: 'normal' }, { id: 2, type: 'normal', state: 'normal' }],
  });
  const owned = await ownedStore([[7]]);
  const otherCreate = createRequest('request-2', OTHER_CLAIM);
  otherCreate.binding = { ...otherCreate.binding, providerOrigin: OTHER_ORIGIN };

  const first = dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1);
  const second = dispatchBrowserOperation(chromeApi, otherCreate, other, owned, fast).catch((error) => error);
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened(calls), [], 'the other provider opens no tab while the first one\'s is driven');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(opened(calls), [['create', `${OTHER_ORIGIN}/`, false]],
    'then it opens its tab behind the window\'s page');
});

const identifyRequest = {
  requestId: 'request-identify', operation: 'identify', binding: { providerOrigin: grant.providerOrigin }, payload: {},
};
const identified = (value) => ({
  requestId: 'request-identify', status: 'ok',
  value: { browserProfileId: profile.browserProfileId, providerOrigin: grant.providerOrigin, ...value },
});
const accountReply = (value) => (content, tab) => content.operation === 'account'
  ? { requestId: content.requestId, operation: 'account', status: 'ok', value }
  : defaultReply(content, tab);
const removed = (calls) => calls.filter(([kind]) => kind === 'remove').map(([, tabId]) => tabId);

test('identify reads the account and its models in a tab it opens for that read alone, then closes it', async () => {
  const models = { chat: ['Opus 5.5', 'Sonnet 5'] };
  const { chromeApi, calls, deadlines } = fakeBrowser({ reply: accountReply({ accountId: 'account-17', models }) });
  const owned = await ownedStore([[7, CLAIM]]);
  const options = { ...fast, now: () => 1_000 };
  assert.deepEqual(await dispatchBrowserOperation(chromeApi, identifyRequest, profile, owned, options),
    identified({ accountId: 'account-17', models }));
  assert.deepEqual(opened(calls), [['create', NEW_CHAT, false]]);
  assert.deepEqual(sentOperations(calls), ['account'], 'the read is sent once, with no session check before it');
  assert.deepEqual(deadlines, [28_000], 'the read stops by the operation deadline');
  assert.deepEqual(removed(calls), [100]);
  assert.deepEqual(await owned.tabIds(), [7], 'the read leaves no tab of its own behind');
});

test('identify answers a page that shows it is signed out at once: a null account, and why', async () => {
  const reason = 'the page asks to sign in';
  const { chromeApi, calls } = fakeBrowser({ reply: accountReply({ accountId: null, reason }) });
  const owned = await ownedStore();
  assert.deepEqual(await dispatchBrowserOperation(chromeApi, identifyRequest, profile, owned, fast),
    identified({ accountId: null, reason }));
  assert.deepEqual(sentOperations(calls), ['account'], 'a signed-out page is not read again');
  assert.deepEqual(removed(calls), [100]);
});

test('identify answers a page that never shows its account unread, by name, inside the host budget, never as a ' +
  'null account', async () => {
  let clock = 1_000;
  const reason = 'the page shows no account: page is hidden: Chrome is not drawing it';
  const { chromeApi, calls } = fakeBrowser();
  // Each read spends the page's reveal patience, but never past the deadline its message carries.
  chromeApi.tabs.sendMessage = async (_tabId, { request: content, deadlineMs }) => {
    calls.push(['sendMessage', 100, content]);
    clock = Math.min(clock + 8_000, deadlineMs);
    return { requestId: content.requestId, operation: content.operation, status: 'unknown', detail: reason };
  };
  const owned = await ownedStore();
  const answer = await dispatchBrowserOperation(chromeApi, identifyRequest, profile, owned, {
    sleep: async (ms) => { clock += ms; }, now: () => clock, answerTimer: () => new Promise(() => {}),
  });
  assert.deepEqual(answer, { requestId: 'request-identify', status: 'unknown', detail: reason });
  assert.ok(clock - 1_000 < HOST_RESPONSE_TIMEOUT_MS, `answered after ${clock - 1_000} ms, past the host's wait`);
  assert.ok(sentOperations(calls).length > 1, 'an account the page draws late is read again');
  assert.deepEqual(removed(calls), [100]);
  assert.deepEqual(await owned.tabIds(), []);
});

test('the tab identify opened is closed on every path', async () => {
  // A page that takes the read and never answers fails by name before the host's wait ends.
  const silent = fakeBrowser({ reply: () => new Promise(() => {}) });
  const owned = await ownedStore();
  await assert.rejects(dispatchBrowserOperation(silent.chromeApi, identifyRequest, profile, owned, {
    ...fast, answerTimer: async () => {},
  }), /page did not answer before its deadline/);
  assert.deepEqual(removed(silent.calls), [100]);

  // A page that never finishes loading.
  const loading = fakeBrowser();
  loading.chromeApi.tabs.get = async (tabId) => ({ id: tabId, url: NEW_CHAT, status: 'loading' });
  await assert.rejects(dispatchBrowserOperation(loading.chromeApi, identifyRequest, profile, owned, fast),
    /did not finish loading/);
  assert.deepEqual(removed(loading.calls), [100]);
  assert.deepEqual(await owned.tabIds(), []);
});

test('identify reads its page in a tab behind the page of the extension\'s window, with focus emulation',
  async () => {
    const seen = [];
    const { chromeApi, calls, emulated } = fakeBrowser({ tabs: { 3: { url: USER_PAGE, windowId: 1, active: true } } });
    chromeApi.tabs.sendMessage = async (tabId, { request: content }) => {
      const tab = await chromeApi.tabs.get(tabId);
      seen.push([tabId, content.operation, tab.active === true, emulated.has(tabId)]);
      return accountReply({ accountId: 'account-17', models: {} })(content, tab);
    };
    const answer = await dispatchBrowserOperation(chromeApi, identifyRequest, profile, await ownedStore(), fast);
    assert.deepEqual(answer, identified({ accountId: 'account-17', models: {} }));
    assert.deepEqual(openedWindows(calls), [OPENED_WINDOW]);
    assert.deepEqual(seen, [[100, 'account', false, true]], 'the read reaches a tab behind it, with focus emulation');
    assert.deepEqual(activating(calls), []);
    assert.deepEqual(focusing(calls), [], 'nothing is focused or raised');
    assert.deepEqual(removed(calls), [100]);
  });

test('identifies take turns, each read reaching a tab with focus emulation when it is sent', async () => {
  const seen = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { chromeApi, calls, emulated } = fakeBrowser({
    tabs: { 6: { url: WINDOW_PAGE, windowId: 2, active: true }, 7: { url: LOCATOR, windowId: 2 } },
    windows: [{ id: 1, type: 'normal' }, { id: 2, type: 'normal', state: 'normal' }],
  });
  // Each identify opens its tab behind the window's page, and neither page loads before both are open.
  const opened = () => calls.filter(([kind]) => kind.startsWith('create'));
  const { get } = chromeApi.tabs;
  chromeApi.tabs.get = async (tabId) => ({ ...await get(tabId), ...(opened().length < 2 && { status: 'loading' }) });
  chromeApi.tabs.sendMessage = async (tabId, { request: content }) => {
    const tab = await get(tabId);
    seen.push([tabId, emulated.has(tabId)]);
    if (seen.length === 1) await held;
    return accountReply({ accountId: 'account-17', models: {} })(content, tab);
  };
  const owned = await ownedStore([[7]]);
  const identifies = [identifyRequest, { ...identifyRequest, requestId: 'request-identify-2' }];
  const options = { ...fast, sleep: () => new Promise((resolve) => setImmediate(resolve)) };
  const answers = Promise.all(identifies
    .map((identify) => dispatchBrowserOperation(chromeApi, identify, profile, owned, options)));
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1, 'the second read waits while the first one\'s tab is driven');
  release();
  assert.deepEqual((await answers).map(({ status }) => status), ['ok', 'ok']);
  assert.deepEqual(opened(), [['create', NEW_CHAT, false], ['create', NEW_CHAT, false]],
    'both open in the one window of this extension\'s tabs, behind its page');
  assert.deepEqual(seen.sort(), [[100, true], [101, true]], 'each read reaches a tab with focus emulation');
  assert.deepEqual(removed(calls).sort(), [100, 101]);
  assert.deepEqual(await owned.tabIds(), [7]);
});

test('a tab opened for a read waits until the operation driving another tab in its window ends', async () => {
  const seen = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { chromeApi, calls, emulated } = fakeBrowser({
    reply: async (content, tab, { emulated: emulatedThen }) => {
      seen.push([tab.id, content.operation, emulatedThen]);
      if (content.operation === 'observe') await held;
      return accountReply({ accountId: 'account-17', models: {} })(content, tab);
    },
    tabs: { 6: { url: WINDOW_PAGE, windowId: 2, active: true }, 7: { url: LOCATOR, windowId: 2 } },
    windows: [{ id: 1, type: 'normal' }, { id: 2, type: 'normal', state: 'normal' }],
  });
  const owned = await ownedStore([[7]]);
  const settle = async () => {
    for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const observing = dispatchBrowserOperation(chromeApi, observeRequest(BOUND), profile, owned, fast);
  await settle();
  const identifying = dispatchBrowserOperation(chromeApi, identifyRequest, profile, owned, fast);
  await settle();
  assert.deepEqual(calls.filter(([kind]) => kind.startsWith('create')), [], 'nothing opens there mid-read');
  assert.ok(emulated.has(7), 'the tab being read keeps its focus emulation');
  release();
  assert.equal((await observing).status, 'ok');
  assert.equal((await identifying).status, 'ok');
  assert.deepEqual(seen, [[7, 'observe', true], [100, 'account', true]]);
});

test('a collect of a report its page exports answers with the one PDF downloaded after the collect began, or fails',
  async (t) => {
    const exporting = {
      ...profile,
      controls: {
        ...profile.controls,
        report: {
          frame: 'iframe', status: 'main', done: 'Done', text: 'main',
          export: { menu: 'button', item: '[role="menuitem"]', name: 'Export to PDF' },
        },
      },
    };
    const collected = { attemptId: 'attempt-1', responseId: 'resp-1', text: 'The report.' };
    const START = Date.parse('2026-10-28T10:00:00.000Z');
    const at = (ms) => new Date(START + ms).toISOString();
    // `downloads(elapsedMs)` is what the browser lists `elapsedMs` after the collect began.
    const collect = async (downloads, { diagnosticUnavailable = false } = {}) => {
      let clock = START;
      const timing = {
        now: () => clock, sleep: async (ms) => { clock += ms; }, answerTimer: () => new Promise(() => {}),
        readyTimeoutMs: 1_000,
      };
      const { chromeApi, calls } = fakeBrowser({
        tabs: { 8: LOCATOR }, reply: (content, tab) => ({ ...defaultReply(content, tab),
          value: { ...collected, ...(content.payload.reportExportPhase ? { reportExportTarget: { x: 40, y: 50 } } : {}) } }),
      });
      // Chrome lists the downloads that started after `startedAfter`.
      chromeApi.downloads = {
        search: async ({ startedAfter, filenameRegex }) => {
          if (filenameRegex === undefined && diagnosticUnavailable) throw new Error('diagnostic unavailable');
          return downloads(clock - START)
            .filter(({ startTime }) => startedAfter !== undefined && startTime > startedAfter)
            .filter(({ filename }) => filenameRegex === undefined || /\.pdf$/i.test(filename));
        },
      };
      const answered = await dispatchBrowserOperation(chromeApi, request('collect', BOUND, READING), exporting,
        await ownedStore([[8]]), timing);
      assert.deepEqual(calls.filter(([kind, , method]) => kind === 'sendCommand' && method === 'Input.dispatchMouseEvent')
        .map(([, , , params]) => params), ['mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased']
        .map(type => ({ type, x: 40, y: 50, button: 'left', clickCount: 1 })),
      'only the checked Export and PDF controls get native left-button input');
      return answered;
    };
    const earlier = { id: 1, filename: '/Users/owner/Downloads/Earlier.pdf', startTime: at(-60_000), state: 'complete' };
    const report = (elapsedMs) => ({
      id: 2, filename: '/Users/owner/Downloads/Report title.pdf', startTime: at(1),
      state: elapsedMs < 3_000 ? 'in_progress' : 'complete',
    });

    const answered = await collect((elapsedMs) => [earlier, report(elapsedMs)]);
    assert.deepEqual(answered.value, { ...collected, exportedFile: '/Users/owner/Downloads/Report title.pdf' },
      'the report\'s PDF, once its download completes; never one downloaded before');
    await assert.rejects(collect(() => [earlier]), /the report's PDF did not download/);
    await assert.rejects(collect(() => [{ ...report(0), state: 'interrupted' }]), /the report's PDF did not download/);
    await assert.rejects(collect((elapsedMs) => [report(elapsedMs), { ...report(elapsedMs), id: 3 }]),
      /more than one PDF/);

    for (const [name, downloads, expected, options] of [
      ['no browser download', () => [], /PDF downloads: none; recent downloads: 0; non-PDF filenames: 0/],
      ['interrupted PDF', () => [{ ...report(0), state: 'interrupted', error: 'NETWORK_FAILED' }],
        /PDF downloads: interrupted \(NETWORK_FAILED\); recent downloads: 1; non-PDF filenames: 0/],
      ['unsafe interruption detail', () => [{ ...report(0), state: 'interrupted',
        error: 'NETWORK_FAILED https://private.invalid/secret /Users/private/secret' }],
        /PDF downloads: interrupted; recent downloads: 1; non-PDF filenames: 0/],
      ['PDF still in progress', () => [report(0)],
        /PDF downloads: in_progress; recent downloads: 1; non-PDF filenames: 0/],
      ['filename excluded by PDF search', () => [{ ...report(0), state: 'complete',
        filename: '/Users/private/Downloads/private-report.html', url: 'https://private.invalid/secret' }],
        /PDF downloads: none; recent downloads: 1; non-PDF filenames: 1/],
      ['diagnostic lookup unavailable', () => [], /PDF downloads: none; recent downloads: unavailable/,
        { diagnosticUnavailable: true }],
    ]) await t.test(name, async () => {
      await assert.rejects(collect(downloads, options), (error) => {
        assert.match(error.message, /the report's PDF did not download before the deadline/);
        assert.match(error.message, expected);
        assert.match(error.message, /export-control acknowledgement: unavailable/,
          'download observations do not invent a receipt from the report frame');
        assert.doesNotMatch(error.message, /private|secret|https:\/\/|Downloads\//,
          'failure evidence contains no source URL or filename');
        return true;
      });
    });
  });

test('a collect whose page downloaded the reply\'s document answers with the one file downloaded after it began',
  async () => {
    const collected = { attemptId: 'attempt-1', responseId: 'resp-1', text: 'I wrote the plan.' };
    const START = Date.parse('2026-12-02T10:00:00.000Z');
    const at = (ms) => new Date(START + ms).toISOString();
    // `downloads(elapsedMs)` is what the browser lists `elapsedMs` after the collect began.
    const collect = async (downloads) => {
      let clock = START;
      const timing = {
        now: () => clock, sleep: async (ms) => { clock += ms; }, answerTimer: () => new Promise(() => {}),
        readyTimeoutMs: 1_000,
      };
      const { chromeApi, calls } = fakeBrowser({
        tabs: { 8: LOCATOR }, reply: (content, tab) => ({ ...defaultReply(content, tab),
          value: { ...collected, downloadsDocument: 'plan.md' } }),
      });
      chromeApi.downloads = {
        search: async ({ startedAfter, filenameRegex }) => downloads(clock - START)
          .filter(({ startTime }) => startedAfter !== undefined && startTime > startedAfter)
          .filter(({ filename }) => filenameRegex === undefined || new RegExp(filenameRegex.replace('(?i)', ''), 'i')
            .test(filename)),
      };
      const answered = await dispatchBrowserOperation(chromeApi, request('collect', BOUND, READING), profile,
        await ownedStore([[8]]), timing);
      assert.deepEqual(calls.filter(([kind, , method]) => kind === 'sendCommand' && method === 'Input.dispatchMouseEvent'),
        [], 'the page pressed its own download; the worker presses nothing');
      return answered;
    };
    const page = `blob:${profile.providerOrigin}/00000000-0000-4000-8000-000000000001`;
    const earlier = { id: 1, filename: '/Users/owner/Downloads/plan.md', url: page, startTime: at(-60_000),
      state: 'complete' };
    const document = (elapsedMs) => ({
      id: 2, filename: '/Users/owner/Downloads/plan (1).md', url: page, startTime: at(1),
      state: elapsedMs < 1_000 ? 'in_progress' : 'complete',
    });
    // The owner's own downloads meanwhile: another name, another file from the provider's page, and a file named alike
    // from another site. None is taken.
    const others = [
      { id: 6, filename: '/Users/owner/Downloads/budget.xlsx', url: `blob:${profile.providerOrigin}/budget`,
        startTime: at(1), state: 'complete' },
      { id: 4, filename: '/Users/owner/Downloads/taxes.pdf', url: 'https://bank.invalid/taxes.pdf', startTime: at(1),
        state: 'complete' },
      { id: 5, filename: '/Users/owner/Downloads/plan (2).md', url: 'https://notes.invalid/plan.md', startTime: at(1),
        state: 'complete' },
    ];

    const answered = await collect((elapsedMs) => [earlier, ...others, document(elapsedMs)]);
    assert.deepEqual(answered.value, { ...collected, exportedFile: '/Users/owner/Downloads/plan (1).md' },
      'the document, once its download completes, never one downloaded before; the page\'s flag is the worker\'s');
    await assert.rejects(collect(() => [earlier, ...others]),
      /the reply's document did not download before the deadline/);
    await assert.rejects(collect((elapsedMs) => [document(elapsedMs), { ...document(elapsedMs), id: 3 }]),
      /more than one file downloaded as the reply's document/);
  });

// Alarm first: the idle alarm has read the old idle age and Chrome's tab snapshot when a request arrives.
// The snapshot stays old while tab ownership and the operation advance asynchronously.
test('an idle alarm already inspecting a tab cannot leave an operation using its removed id', async (t) => {
  for (const [name, url, claim, operation, closing] of [
    ['bound conversation', LOCATOR, undefined, observeRequest(BOUND), false],
    ['pending claim', NEW_CHAT, CLAIM, request('prepare_turn', { sessionClaim: CLAIM }, { attemptId: 'first' }), false],
    ['spare create', NEW_CHAT, undefined, createRequest(), false],
    ['close pending session', NEW_CHAT, CLAIM, request('close_session', { sessionClaim: CLAIM }), true],
  ]) await t.test(name, async () => {
    let clock = 1_000_000;
    const tabUsage = createTabUsage(memoryStorage(), () => clock);
    const owned = await ownedStore([[7, claim]]);
    const { chromeApi, tabs, calls } = discardingBrowser({ tabs: { 7: url } });
    await tabUsage.note(7);
    clock += IDLE_DISCARD_MS;
    let inspected, release;
    const inspecting = new Promise((resolve) => { inspected = resolve; });
    const resume = new Promise((resolve) => { release = resolve; });
    const get = chromeApi.tabs.get;
    let first = true;
    chromeApi.tabs.get = async (id) => {
      const snapshot = await get(id);
      if (id === 7 && first) {
        first = false;
        inspected();
        await resume;
      }
      return snapshot;
    };
    const alarm = discardIdleTabs(chromeApi, owned, tabUsage);
    await inspecting;
    const running = dispatchBrowserOperation(chromeApi, operation, profile, owned,
      { ...fast, now: () => clock, tabUsage }).catch((error) => ({ status: 'threw', detail: error.message }));
    // Let the operation attempt acquisition while the alarm still holds its old snapshot.
    for (let turn = 0; turn < 30; turn += 1) await new Promise(setImmediate);
    release();
    await alarm;
    const answer = await running;
    if (name === 'pending claim') {
      // The alarm took the unheld pending chat for idle before the operation took it, and discarded it under a new id:
      // its page, the pending chat's only copy, is gone, and the operation says so rather than drive either id.
      assert.equal(answer.detail, SESSION_TAB_LOST);
      assert.equal(calls.some(([kind]) => kind === 'sendMessage' || kind === 'reload'), false);
      return;
    }
    assert.equal(answer.status, 'ok', answer.detail);
    if (closing) {
      assert.equal(answer.value.closed, true);
      assert.equal(tabs.has(500), false, 'the close resolves and removes the replacement, leaving no orphan');
      assert.deepEqual(await owned.tabIds(), []);
    } else {
      const id = Number(answer.session.browserTargetId.slice(4));
      assert.equal(tabs.has(id), true, 'the operation ends bound to a tab that still exists');
      assert.ok((await owned.tabIds()).includes(id));
      assert.equal(tabs.get(id).autoDiscardable, false, 'the resulting session keeps its page loaded');
      assert.equal(calls.some(([kind, removed]) => kind === 'discard' && removed === id), false,
        'the alarm never discards the id the operation acquired');
    }
  });
});

test('native PDF input respects current target refusal, the existing deadline, and release cleanup', async (t) => {
  for (const scenario of ['deadline during collect', 'deadline during menu read', 'late content verification',
    'menu refused', 'item refused', 'press fails', 'deadline after press']) await t.test(scenario, async () => {
    let clock = 1000;
    const exporting = { ...profile, controls: { ...profile.controls, report: {
      frame: 'iframe', status: 'main', done: 'Done', text: 'main',
      export: { menu: 'button', item: '[role="menu"] > button', name: 'Export to PDF' },
    } } };
    const fixture = fakeBrowser({ tabs: { 8: LOCATOR }, reply: (content, tab) => {
      const { reportExportPhase: phase, reportExportExpectedPoint: expected } = content.payload;
      if ((scenario === 'menu refused' && phase === 'menu') || (scenario === 'item refused' && phase === 'item'))
        return { requestId: content.requestId, operation: content.operation, status: 'unknown', detail: 'target refused' };
      if (!phase && scenario === 'deadline during collect') clock += HOST_RESPONSE_TIMEOUT_MS;
      if (!expected && phase === 'menu' && scenario === 'deadline during menu read') clock += HOST_RESPONSE_TIMEOUT_MS;
      if (expected && phase === 'menu' && scenario === 'late content verification') clock += HOST_RESPONSE_TIMEOUT_MS;
      return { ...defaultReply(content, tab), value: { attemptId: 'attempt-1', responseId: 'response-1', text: 'Report.',
        ...(phase ? { reportExportTarget: { x: 30, y: 40 } } : {}) } };
    } });
    const { chromeApi, calls } = fixture;
    const command = chromeApi.debugger.sendCommand;
    chromeApi.debugger.sendCommand = async (...args) => {
      await command(...args);
      if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mousePressed') {
        if (scenario === 'press fails') throw new Error('native press failed');
        if (scenario === 'deadline after press') clock += HOST_RESPONSE_TIMEOUT_MS;
      }
    };
    chromeApi.downloads = { search: async () => [{ filename: '/local/report.pdf', state: 'complete' }] };
    const run = () => dispatchBrowserOperation(chromeApi, request('collect', BOUND, READING), exporting,
      owned, { now: () => clock, sleep: async ms => { clock += ms; }, answerTimer: () => new Promise(() => {}) });
    const owned = await ownedStore([[8]]);
    // The export runs within the turn its collect was shown in, so a deadline that overtakes it is never busy, which
    // the app reads as an operation that made nothing: past the Export press it made something. It fails by name, as a
    // PDF that never downloads does, saying how far the export got.
    const late = {
      'deadline during collect': 'the operation\'s deadline passed before the report export\'s menu read',
      'deadline during menu read': 'the operation\'s deadline passed before the report export\'s menu verification',
      'late content verification': 'the operation\'s deadline passed before the report export\'s menu press',
      'deadline after press': 'the operation\'s deadline passed before the report export\'s item read',
    };
    if (scenario.endsWith('refused')) assert.equal((await run()).status, 'unknown');
    else if (scenario === 'press fails') await assert.rejects(run, /native press failed/);
    else await assert.rejects(run, (error) => !(error instanceof OutcomeError) && !error.message.includes(SESSION_BUSY) &&
      error.message === late[scenario]);
    const native = calls.filter(([kind, , method]) => kind === 'sendCommand' && method === 'Input.dispatchMouseEvent')
      .map(([, , , params]) => params.type);
    assert.deepEqual(native, ['item refused', 'press fails', 'deadline after press'].includes(scenario)
      ? ['mousePressed', 'mouseReleased'] : [], 'no new press after expiry/refusal; a started press always releases');
  });
});

test('a PDF control not drawn at its read refuses its press: the menu at once, either control at its verification',
  async (t) => {
    for (const [name, gone, expected] of [
      ['menu not drawn', (phase, verify) => phase === 'menu' && !verify, []],
      ['menu gone at its verification', (phase, verify) => phase === 'menu' && verify, []],
      ['item gone at its verification', (phase, verify) => phase === 'item' && verify, ['mousePressed', 'mouseReleased']],
    ]) await t.test(name, async () => {
      const exporting = { ...profile, controls: { ...profile.controls, report: {
        frame: 'iframe', status: 'main', done: 'Done', text: 'main',
        export: { menu: 'button', item: '[role="menu"] > button', name: 'Export to PDF' },
      } } };
      const reads = [];
      const { chromeApi, calls } = fakeBrowser({ tabs: { 8: LOCATOR }, reply: (content, tab) => {
        const { reportExportPhase: phase, reportExportExpectedPoint: expectedPoint } = content.payload;
        if (phase) reads.push(`${phase} ${expectedPoint ? 'verification' : 'read'}`);
        return { ...defaultReply(content, tab), value: { attemptId: 'attempt-1', responseId: 'response-1',
          text: 'Report.', ...(phase ? { reportExportTarget: gone(phase, Boolean(expectedPoint)) ? null
            : { x: 30, y: 40 } } : {}) } };
      } });
      chromeApi.downloads = { search: async () => [{ filename: '/local/report.pdf', state: 'complete' }] };
      const answer = await dispatchBrowserOperation(chromeApi, request('collect', BOUND, READING), exporting,
        await ownedStore([[8]]), { ...fast, answerTimer: () => new Promise(() => {}) });
      assert.equal(answer.status, 'unknown');
      assert.match(answer.detail, new RegExp(`${name.split(' ')[0]} target is missing`));
      assert.deepEqual(calls.filter(([kind, , method]) => kind === 'sendCommand' && method === 'Input.dispatchMouseEvent')
        .map(([, , , params]) => params.type), expected, 'nothing is pressed at a control the page has not drawn');
      assert.equal(reads.filter((read) => read === reads.at(-1)).length, 1, 'only an item not drawn is read again');
    });
  });

test('private PDF point phases are not public browser-operation inputs', () => {
  assert.throws(() => validateBrowserRequest(request('collect', BOUND,
    { ...READING, reportExportPhase: 'menu', reportExportExpectedPoint: { x: 1, y: 2 } }), profile.browserProfileId),
  /reportExportPhase/);
});

test('every PDF target refusal reaches the actual public bridge result contract', async (t) => {
  for (const phase of ['menu', 'item']) for (const verify of [false, true])
    await t.test(`${phase} ${verify ? 'verification' : 'preparation'}`, async () => {
      const exporting = { ...profile, controls: { ...profile.controls, report: {
        frame: 'iframe', status: 'main', done: 'Done', text: 'main',
        export: { menu: 'button', item: 'button', name: 'Export to PDF' },
      } } };
      const { chromeApi } = fakeBrowser({ tabs: { 8: LOCATOR }, reply: (content, tab) => {
        if (content.payload.reportExportPhase === phase && Boolean(content.payload.reportExportExpectedPoint) === verify)
          return { requestId: content.requestId, operation: content.operation, status: 'unknown',
            detail: 'current report export target refused' };
        return { ...defaultReply(content, tab), value: { attemptId: 'attempt-1', responseId: 'response-1', text: 'Report.',
          ...(content.payload.reportExportPhase ? { reportExportTarget: { x: 20, y: 30 } } : {}) } };
      } });
      const result = await dispatchBrowserOperation(chromeApi, request('collect', BOUND, READING), exporting,
        await ownedStore([[8]]), { ...fast, answerTimer: () => new Promise(() => {}) });
      // The real broker removes only requestId, then applies this strict public result reader.
      const { requestId, ...body } = result;
      assert.equal(requestId, request('collect', BOUND, READING).requestId);
      assert.deepEqual(validateBridgeHandlerResult(body, grant.providerOrigin),
        { status: 'unknown', detail: 'current report export target refused' });
    });
});

test('a PDF item the menu draws after its press is read again only within the operation\'s read budget', async (t) => {
  // A page that has not drawn the control answers its read with no target (see frameExportTarget), never a refusal
  // whose wording the worker would have to read.
  for (const [name, missingReads, expected] of [
    ['drawn on a later read', 2, ['mousePressed', 'mouseReleased', 'mousePressed', 'mouseReleased']],
    ['never drawn within the read budget', Infinity, ['mousePressed', 'mouseReleased']],
  ]) await t.test(name, async () => {
    const exporting = { ...profile, controls: { ...profile.controls, report: {
      frame: 'iframe', status: 'main', done: 'Done', text: 'main',
      export: { menu: 'button', item: '[role="menu"] > button', name: 'Export to PDF' },
    } } };
    let itemReads = 0;
    let clock = 1_000;
    const readyTimeoutMs = 1_000;
    const { chromeApi, calls } = fakeBrowser({ tabs: { 8: LOCATOR }, reply: (content, tab) => {
      const { reportExportPhase: phase, reportExportExpectedPoint: expectedPoint } = content.payload;
      const drawn = !(phase === 'item' && !expectedPoint && (itemReads += 1) <= missingReads);
      return { ...defaultReply(content, tab), value: { attemptId: 'attempt-1', responseId: 'response-1', text: 'Report.',
        ...(phase ? { reportExportTarget: drawn ? { x: 30, y: 40 } : null } : {}) } };
    } });
    chromeApi.downloads = { search: async () => [{ filename: '/local/report.pdf', state: 'complete' }] };
    const answer = await dispatchBrowserOperation(chromeApi, request('collect', BOUND, READING), exporting,
      await ownedStore([[8]]), { sleep: async (ms) => { clock += ms; }, now: () => clock, readyTimeoutMs,
        answerTimer: () => new Promise(() => {}) });
    assert.deepEqual(calls.filter(([kind, , method]) => kind === 'sendCommand' && method === 'Input.dispatchMouseEvent')
      .map(([, , , params]) => params.type), expected);
    // The poll budget, not the host deadline, bounds how long a missing item is read again.
    assert.ok(clock - 1_000 <= readyTimeoutMs, `item reads waited ${clock - 1_000} ms of a ${readyTimeoutMs} ms budget`);
    if (missingReads === Infinity) {
      // The menu was pressed, so the answer names the missing item; busy would say the operation made nothing.
      assert.equal(answer.status, 'unknown');
      assert.match(answer.detail, /item target is missing/);
    } else {
      assert.equal(answer.status, 'ok', answer.detail);
      assert.equal(itemReads, missingReads + 1);
    }
  });
});

// A submit whose page gives no answer the worker can relay is answered by the worker itself, which owns one fact
// of it: whether it sent a Send press for that submit. Its window opens as the worker delivers the submit and closes as
// the worker answers, whatever answers; a Send press the page asks for is sent only while it is open, and recorded
// first. So the worker's own answer says the turn was not sent where no press went, and may have been where one did;
// a Send the page asks for after that answer is refused, and nothing reaches the page.

const WORKER_ID = 'bridge-extension';
const fromPage = (tabId) => ({ id: WORKER_ID, frameId: 0, tab: { id: tabId } });
/** The page's ask for its submit's Send press, naming the submit it belongs to. */
const sendPress = (requestId) => ({ type: PAGE_PRESS_MESSAGE, input: { kind: 'press', x: 4, y: 4, send: requestId } });
const mouseInput = (calls) => calls.filter(([kind, , method]) => kind === 'sendCommand' &&
  method === 'Input.dispatchMouseEvent').map(([, , , params]) => params.type);
const UNDELIVERED = 'Could not establish connection. Receiving end does not exist.';

/**
 * The worker over `browser`: its answer to a request (answerBrowserOperation), and a page's input as its listener
 * sends it (pageInput), sharing one record of submits' Send presses.
 */
function sendingWorker(browser, owned) {
  browser.chromeApi.runtime.id = WORKER_ID;
  const sendWindows = worker.createSendWindows();
  return {
    answer: (input, options = {}) => dispatcher.answerBrowserOperation(browser.chromeApi, input, profile, owned,
      { ...fast, sendWindows, ...options }),
    input: (message, tabId) => worker.pageInput(browser.chromeApi, (id) => owned.owns(id), message, fromPage(tabId),
      sendWindows),
  };
}

/** A timer the test fires: `fire()` ends the wait of the one answer timer an operation arms. */
function firedTimer() {
  const timer = { fire: () => { timer.fired = true; } };
  timer.answerTimer = () => new Promise((resolve) => {
    timer.fire = resolve;
    if (timer.fired) resolve();
  });
  return timer;
}

test('a submit whose page never answers is answered by the worker: not sent where no Send press went, unknown where '
  + 'one did, at a stage', async () => {
  for (const pressing of [false, true]) {
    const timer = firedTimer();
    let sending;
    const browser = fakeBrowser({ tabs: { 8: LOCATOR }, reply: async (content, tab) => {
      if (content.operation !== 'submit') return defaultReply(content, tab);
      if (pressing) assert.deepEqual(await sending.input(sendPress(content.requestId), tab.id), {});
      timer.fire();
      return new Promise(() => {});
    } });
    sending = sendingWorker(browser, await ownedStore([[8]]));
    const answer = await sending.answer(sendTurn(BOUND), { answerTimer: timer.answerTimer });
    const { detail, ...rest } = answer;
    assert.deepEqual(rest, { requestId: 'request-1', status: 'unknown', stage: 'no_page_answer',
      sent: pressing ? 'unknown' : false }, `pressing: ${pressing}`);
    assert.match(detail, /page did not answer before its deadline/);
    assert.deepEqual(mouseInput(browser.calls), pressing ? ['mouseMoved', 'mousePressed', 'mouseReleased'] : []);
  }
});

test('a Send press asked for after the worker answered its submit, or naming another submit, is refused, and no input '
  + 'reaches the page', async () => {
  const timer = firedTimer();
  let sending;
  const refusals = [];
  const browser = fakeBrowser({ tabs: { 8: LOCATOR }, reply: async (content, tab) => {
    if (content.operation !== 'submit') return defaultReply(content, tab);
    refusals.push(await sending.input(sendPress('request-other'), tab.id));
    timer.fire();
    return new Promise(() => {});
  } });
  sending = sendingWorker(browser, await ownedStore([[8]]));
  const answer = await sending.answer(sendTurn(BOUND), { answerTimer: timer.answerTimer });
  assert.equal(answer.sent, false);
  // The page's own operation, still running once the worker answered, asks for its Send now.
  refusals.push(await sending.input(sendPress('request-1'), 8));
  for (const refusal of refusals) assert.equal(typeof refusal?.refused, 'string', JSON.stringify(refusal));
  assert.deepEqual(mouseInput(browser.calls), [], 'no Input.dispatchMouseEvent for a refused Send');
  // Any other press of the page is no Send, and goes as before.
  assert.deepEqual(await sending.input({ type: PAGE_PRESS_MESSAGE, input: { kind: 'press', x: 4, y: 4 } }, 8), {});
  assert.deepEqual(mouseInput(browser.calls), ['mouseMoved', 'mousePressed', 'mouseReleased']);
});

// A turn's observation presses Send again while the page keeps the turn's text (an upload outlasting its submit), so the
// worker lets a Send through while it waits on that observation, as on a submit, and never once it has answered. A
// collect presses no Send.
test('a Send press an observation asks for goes while the worker waits on that observation, and is refused once it '
  + 'answered, or for a collect', async () => {
  for (const [operation, goes] of [['observe', true], ['collect', false]]) {
    let sending;
    let during;
    const browser = fakeBrowser({ tabs: { 8: LOCATOR }, reply: async (content, tab) => {
      if (content.operation === operation) during = await sending.input(sendPress(content.requestId), tab.id);
      return defaultReply(content, tab);
    } });
    sending = sendingWorker(browser, await ownedStore([[8]]));
    await sending.answer(request(operation, BOUND, READING));
    assert.deepEqual(during, goes ? {} : during, operation);
    if (!goes) assert.equal(typeof during?.refused, 'string', `${operation}: ${JSON.stringify(during)}`);
    assert.deepEqual(mouseInput(browser.calls), goes ? ['mouseMoved', 'mousePressed', 'mouseReleased'] : [], operation);
    const after = await sending.input(sendPress('request-1'), 8);
    assert.equal(typeof after?.refused, 'string', `${operation}, after its answer: ${JSON.stringify(after)}`);
  }
});

test('a page the worker could not reach, or whose focus emulation failed, answers that nothing was sent, for a submit '
  + 'and a prepare; a read of a sent turn cannot say', async () => {
  const prepare = request('prepare_turn', BOUND, { attemptId: 'attempt-1' });
  for (const [name, input, sent] of [
    ['submit', sendTurn(BOUND), false], ['prepare', prepare, false],
    ['observe', request('observe', BOUND, READING), 'unknown'],
  ]) {
    const unreached = fakeBrowser({ tabs: { 8: LOCATOR }, reply: () => { throw new Error(UNDELIVERED); } });
    assert.deepEqual(await sendingWorker(unreached, await ownedStore([[8]])).answer(input), {
      requestId: 'request-1', status: 'unknown', detail: `browser operation failed closed: ${UNDELIVERED}`,
      stage: 'no_page_answer', sent,
    }, `${name}, its page never reached`);

    const unfocused = fakeBrowser({ tabs: { 8: LOCATOR } });
    const sendCommand = unfocused.chromeApi.debugger.sendCommand;
    unfocused.chromeApi.debugger.sendCommand = async (target, method, params) => {
      if (method === 'Emulation.setFocusEmulationEnabled') throw new Error('Cannot access a chrome:// URL');
      return sendCommand(target, method, params);
    };
    const answer = await sendingWorker(unfocused, await ownedStore([[8]])).answer(input);
    assert.deepEqual([answer.status, answer.stage, answer.sent], ['unknown', 'no_page_answer', sent], `${name}, unfocused`);
    assert.deepEqual(sentTabs(unfocused.calls), [], 'nothing was delivered');
  }
});

test('a worker step that never ends before the page is sent anything is answered at the operation\'s deadline, as '
  + 'sending nothing', async () => {
  const timer = firedTimer();
  const browser = fakeBrowser({ tabs: { 8: LOCATOR } });
  browser.chromeApi.debugger.sendCommand = async () => {
    timer.fire();
    return new Promise(() => {});
  };
  const answer = await sendingWorker(browser, await ownedStore([[8]])).answer(sendTurn(BOUND),
    { answerTimer: timer.answerTimer });
  assert.deepEqual([answer.status, answer.stage, answer.sent], ['unknown', 'no_page_answer', false]);
  assert.match(answer.detail, /did not answer before its deadline/);
  assert.deepEqual(sentTabs(browser.calls), []);
});

// Once the worker answered a submit unsent, nothing of that submit reaches its page and no Send of it is pressed,
// however late the worker's own steps finish: an answer sent:false the app reads as made nothing, and sends again.
test('a submit the worker answered unsent while its own steps were slow is never delivered, and its Send never pressed',
  async () => {
    const timer = firedTimer();
    let sending;
    let finishUpdate;
    const presses = [];
    const browser = fakeBrowser({ tabs: { 8: LOCATOR }, reply: async (content, tab) => {
      if (content.operation === 'submit') presses.push(await sending.input(sendPress(content.requestId), tab.id));
      return defaultReply(content, tab);
    } });
    const update = browser.chromeApi.tabs.update;
    // Keeping the tab loaded takes past the operation's deadline: the worker answers while it still runs.
    browser.chromeApi.tabs.update = async (tabId, properties) => {
      timer.fire();
      await new Promise((resolve) => { finishUpdate = resolve; });
      return update(tabId, properties);
    };
    sending = sendingWorker(browser, await ownedStore([[8]]));
    const answer = await sending.answer(sendTurn(BOUND), { answerTimer: timer.answerTimer });
    assert.deepEqual([answer.status, answer.sent], ['unknown', false]);
    finishUpdate();
    for (let tick = 0; tick < 50; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sentOperations(browser.calls).filter((operation) => operation === 'submit'), [],
      'no submit is delivered once it was answered');
    for (const refusal of presses) assert.equal(typeof refusal?.refused, 'string', JSON.stringify(refusal));
    assert.deepEqual(mouseInput(browser.calls), [], 'no Send is pressed for a submit answered unsent');
    // And a Send asked for by its request id now is refused.
    assert.equal(typeof (await sending.input(sendPress('request-1'), 8))?.refused, 'string');
    assert.deepEqual(mouseInput(browser.calls), []);
  });

test('a submit\'s Send record opens once and closes for good: opened again it stays closed, and a press it recorded '
  + 'stays recorded', () => {
  const windows = worker.createSendWindows();
  const late = windows.begin();
  late.close();
  late.open(8, 'request-1');
  assert.equal(windows.press(8, 'request-1'), false, 'a record closed before it opened never opens');
  const send = windows.begin();
  send.open(8, 'request-2');
  assert.equal(windows.press(8, 'request-2'), true);
  send.open(8, 'request-2');
  assert.equal(send.pressed, true, 'opened twice, the press it recorded stands');
  send.close();
  assert.equal(windows.press(8, 'request-2'), false);
  assert.equal(send.pressed, true);
});

// Failure evidence: a silence the worker answers names how long the worker waited and for what, so a recurrence
// tells a page that never took its message from one that took it and stalled, and a long turn's text from a short one.
test('the worker\'s answer to a silent page names how long ago the request arrived and its page was last sent an '
  + 'operation, and a submit\'s text length', async () => {
  for (const reaching of [true, false]) {
    let clock = 1_000;
    const timer = firedTimer();
    const browser = fakeBrowser({ tabs: { 8: LOCATOR }, reply: () => {
      clock = 30_500;
      timer.fire();
      return new Promise(() => {});
    } });
    if (!reaching) {
      browser.chromeApi.debugger.sendCommand = async () => {
        clock = 30_500;
        timer.fire();
        return new Promise(() => {});
      };
    }
    const answer = await sendingWorker(browser, await ownedStore([[8]])).answer(sendTurn(BOUND),
      { answerTimer: timer.answerTimer, now: () => clock });
    assert.match(answer.detail, /^browser operation failed closed: page did not answer before its deadline \(worker: /);
    assert.match(answer.detail, /the request arrived 29\.5 s ago/);
    assert.match(answer.detail, reaching ? /its page was last sent an operation 29\.5 s ago/
      : /its page was sent no operation/);
    assert.match(answer.detail, /the turn's text is 2 characters\)$/);
  }
});
