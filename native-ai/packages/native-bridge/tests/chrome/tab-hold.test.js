import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IDLE_CHECK_ALARM, IDLE_DISCARD_MS } from '../../extension/idle-tabs.js';
import { startBridge } from './harness/bridge.js';
import { NOT_RUN, sleep, until } from './harness/chrome.js';
import { PROVIDERS, pageOf, replyOf } from './pages/providers.js';
import { collectReply, ok, openChat, providerAt, sendTurn, surfaceClient } from './pages/turns.js';

/** The ids of the tabs Chrome keeps loaded for the extension (autoDiscardable false), as its worker reads them. */
function heldTabs(bridge) {
  return bridge.browser.inWorker(bridge.extensionId, '(async () => (await chrome.tabs.query({}))' +
    '.filter(({ autoDiscardable }) => autoDiscardable === false).map(({ id }) => id))()');
}

/** Evaluates `expression` in the extension's worker and waits until the tab it answers has loaded. */
async function inWorkerUntilLoaded(bridge, expression) {
  const tabId = await bridge.browser.inWorker(bridge.extensionId, expression);
  await until(() => bridge.browser.inWorker(bridge.extensionId,
    `chrome.tabs.get(${tabId}).then(({ status }) => status === 'complete')`), 15_000, `tab ${tabId} to load`);
  return tabId;
}

const tabOf = ({ session }) => Number(session.browserTargetId.slice('tab:'.length));

/**
 * A claude.ai chat whose first turn has answered and is not released, as a running task's chats are kept between turns:
 * answers the bridge, the session's client, the session at its minted conversation, the turn and the tab it ran in.
 */
async function chatHeldAfterATurn(t) {
  const bridge = await startBridge(t, {
    pageFor: ({ host }) => (providerAt(host) === 'anthropic' ? pageOf('anthropic', {
      behaviour: { replyHtml: [replyOf('anthropic', ['First answer.'])] },
    }) : undefined),
  });
  const client = surfaceClient(bridge, 'anthropic', { nativeModeId: 'cowork' });
  const session = await openChat(client);
  const { turn, sent } = await sendTurn(client, session, 'First question.');
  const minted = { ...session, conversationLocator: PROVIDERS.anthropic.minted };
  assert.equal(await collectReply(client, minted, turn, 60_000), 'First answer.');
  const tabId = tabOf(sent);
  assert.deepEqual(await heldTabs(bridge), [tabId], 'the turn keeps its tab loaded');
  return { bridge, client, minted, turn, tabId };
}

// Whether a session's tab stays loaded is the app's to say: a page that changes its own query or fragment while idle
// between turns is still at its conversation, and keeps its hold until the app lets the session go.
test('a held chat tab whose page changes its own address keeps its hold until the app lets the session go',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { bridge, client, minted, tabId } = await chatHeldAfterATurn(t);

    await bridge.browser.inWorker(bridge.extensionId, `chrome.scripting.executeScript({ target: { tabId: ${tabId} }, ` +
      'world: \'MAIN\', func: () => history.pushState({}, \'\', `${location.pathname}?model=next#reply-2`) })' +
      '.then(() => true)');
    await sleep(500);
    assert.deepEqual(await heldTabs(bridge), [tabId], 'the page\'s own address change leaves its hold');

    const next = await ok(client, 'prepare_turn', { attemptId: 'attempt-next' }, minted);
    assert.equal(tabOf(next), tabId, 'the conversation\'s tab is the same');
    await ok(client, 'release_hold', {}, minted);
    assert.deepEqual(await heldTabs(bridge), [], 'the app\'s release lets it go');
  });

test('a held tab reloaded keeps its hold, and an idle discarded conversation is reacquired and held',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { bridge, client, minted, tabId } = await chatHeldAfterATurn(t);

    await inWorkerUntilLoaded(bridge, `chrome.tabs.reload(${tabId}).then(() => ${tabId})`);
    await sleep(500);
    assert.deepEqual(await heldTabs(bridge), [tabId], 'a reload keeps the hold');

    await ok(client, 'release_hold', {}, minted);
    assert.deepEqual(await heldTabs(bridge), []);
    const replaced = await bridge.browser.inWorker(bridge.extensionId,
      `chrome.tabs.discard(${tabId}).then(({ id }) => id)`);
    const next = await ok(client, 'prepare_turn', { attemptId: 'attempt-next' }, minted);
    const fresh = tabOf(next);
    assert.notEqual(fresh, replaced, 'the discarded renderer is retired');
    const tabs = await bridge.browser.inWorker(bridge.extensionId,
      'chrome.tabs.query({}).then((tabs) => tabs.map(({ id, url, active }) => ({ id, url, active })))');
    assert.equal(tabs.some(({ id }) => id === replaced), false, 'the discarded tab is gone');
    assert.deepEqual(tabs.find(({ id }) => id === fresh),
      { id: fresh, url: minted.conversationLocator, active: false },
      'the fresh inactive tab is at the exact canonical conversation');
    await sleep(500);
    assert.deepEqual(await heldTabs(bridge), [fresh], 'the new tab is held');
    await ok(client, 'release_hold', {}, minted);
    assert.deepEqual(await heldTabs(bridge), [], 'the app releases the new tab');
  });

// A pending chat has no conversation to load again: until its first turn mints one, its loaded page is its only copy.
// It may wait queued for its first turn longer than the idle limit, and a prepare on its page loaded again in place is
// refused.
test('a pending chat is kept loaded from its create, passed over by the idle check, and prepared in the page its '
  + 'create left, until the app lets the session go', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  let loads = 0;
  const bridge = await startBridge(t, {
    pageFor: ({ host, path }) => {
      if (providerAt(host) !== 'anthropic') return undefined;
      if (path === new URL(PROVIDERS.anthropic.newChat).pathname) loads += 1;
      return pageOf('anthropic');
    },
  });
  const inWorker = (expression) => bridge.browser.inWorker(bridge.extensionId, expression);
  const client = surfaceClient(bridge, 'anthropic', { nativeModeId: 'cowork' });
  const session = { sessionClaim: 'session:pending-worker' };
  const tabId = tabOf(await ok(client, 'open_session', { mode: 'create' }, session));
  assert.deepEqual(await heldTabs(bridge), [tabId], 'the create keeps its pending chat loaded');

  // Nothing drives the pending chat for longer than the idle limit; the extension's own alarm then runs its idle check.
  await inWorker(`(async () => {
    const used = Object.keys(await chrome.storage.session.get(null))
      .filter((key) => key.startsWith('native-ai.tabUsedAt.'));
    if (used.length === 0) throw new Error('no tab use is recorded');
    const idleSince = Date.now() - ${IDLE_DISCARD_MS} - 60_000;
    await chrome.storage.session.set(Object.fromEntries(used.map((key) => [key, idleSince])));
    await chrome.alarms.create(${JSON.stringify(IDLE_CHECK_ALARM)}, { when: Date.now() + 500 });
  })()`);
  await until(async () => !await inWorker(`chrome.alarms.get(${JSON.stringify(IDLE_CHECK_ALARM)})`), 10_000,
    'the idle check to run');
  await sleep(1_000);

  const prepared = await ok(client, 'prepare_turn', { attemptId: 'attempt-first' }, session);
  assert.equal(tabOf(prepared), tabId, 'the prepare ran in the tab its create opened, never discarded');
  assert.equal(loads, 1, 'and on the page its create left, never loaded again');
  await ok(client, 'release_hold', {}, session);
  assert.deepEqual(await heldTabs(bridge), [], 'the app\'s release lets it go');
});
