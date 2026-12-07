import assert from 'node:assert/strict';
import test from 'node:test';

import { createTabUsage, discardIdleTabs, IDLE_DISCARD_MS } from '../extension/idle-tabs.js';
import { createOwnedTabStore } from '../extension/owned-tabs.js';

const CHAT = 'https://claude.ai/chat/c-1';
const NEW_CHAT = 'https://claude.ai/new';

function memoryStorage() {
  const items = {};
  return {
    get: async (keys) => Object.fromEntries([keys].flat().filter((key) => key in items).map((key) => [key, items[key]])),
    set: async (next) => { Object.assign(items, structuredClone(next)); },
  };
}

const ownedStore = () => createOwnedTabStore(memoryStorage(), memoryStorage());

function browser(tabs) {
  const discarded = [];
  const closed = [];
  const chromeApi = {
    tabs: {
      get: async (tabId) => {
        if (!tabs[tabId]) throw new Error(`No tab with id: ${tabId}`);
        return { id: tabId, url: CHAT, ...tabs[tabId] };
      },
      discard: async (tabId) => { discarded.push(tabId); },
      remove: async (tabId) => { closed.push(tabId); },
    },
  };
  return { chromeApi, discarded, closed };
}

test('only an idle session tab the browser is not keeping loaded, out of view and not yet discarded, is discarded',
  async () => {
    let clock = 1_000_000;
    const usage = createTabUsage(memoryStorage(), () => clock);
    const owned = ownedStore();
    for (const tabId of [1, 2, 3, 4, 5, 6, 7]) await owned.record(tabId);
    await owned.record(8, { claim: 'session:pending' });
    for (const tabId of [1, 2, 4, 5, 6, 7, 8]) await usage.note(tabId);
    clock += IDLE_DISCARD_MS;
    await usage.note(3);
    const { chromeApi, discarded, closed } = browser({
      1: {}, 2: { autoDiscardable: false }, 3: {}, 4: { active: true }, 5: { url: NEW_CHAT }, 6: { discarded: true },
      7: { autoDiscardable: true }, 8: { url: NEW_CHAT },
    });

    await discardIdleTabs(chromeApi, owned, usage);

    // Whether a session's tab stays loaded is read from the browser's record alone: a pending chat is kept loaded from
    // its create until the app lets its session go (see dispatcher.js), and only then is it discarded once idle.
    assert.deepEqual(discarded, [1, 7, 8], 'a held tab, a recent operation, the viewed tab and a discarded tab stay; ' +
      'a pending chat the app let go is discarded');
    assert.deepEqual(closed, [5], 'the idle spare is closed rather than discarded');
    assert.equal(await owned.owns(5), false);
  });

// Account detection at launch leaves one loaded new-chat spare per browser account. A spare holds no
// conversation, so an idle one is closed; the next create opens a fresh tab.
test('only an idle spare out of view, still unclaimed, is closed', async () => {
  let clock = 1_000_000;
  const usage = createTabUsage(memoryStorage(), () => clock);
  const owned = ownedStore();
  for (const tabId of [11, 12, 13, 14]) await owned.record(tabId);
  for (const tabId of [11, 13, 14]) await usage.note(tabId);
  clock += IDLE_DISCARD_MS;
  await usage.note(12);
  const spare = { url: NEW_CHAT };
  const { chromeApi, closed } = browser({ 11: spare, 12: spare, 13: { ...spare, active: true }, 14: spare });
  const get = chromeApi.tabs.get;
  // A create claims spare 14 while the idle check is looking at it.
  chromeApi.tabs.get = async (tabId) => {
    if (tabId === 14) await owned.claimSpare('session:new', async (candidate) => candidate === 14);
    return get(tabId);
  };

  await discardIdleTabs(chromeApi, owned, usage);

  assert.deepEqual(closed, [11], 'a recently used spare, the viewed spare and a just-claimed spare stay');
  assert.equal(await owned.claimedTab('session:new'), 14);
});

test('a session tab with no recorded use, such as one kept over an extension update, counts as idle', async () => {
  const usage = createTabUsage(memoryStorage(), () => IDLE_DISCARD_MS);
  const owned = ownedStore();
  await owned.record(9);
  const { chromeApi, discarded } = browser({ 9: {} });

  await discardIdleTabs(chromeApi, owned, usage);

  assert.deepEqual(discarded, [9]);
});

// A discarded tab comes back under a new id. Kept under the old one, the session would find no tab and
// open another at its conversation, leaving the discarded tab open and unowned.
test('a discarded session tab stays owned under the id the browser gives it', async () => {
  const usage = createTabUsage(memoryStorage(), () => IDLE_DISCARD_MS);
  const owned = ownedStore();
  await owned.record(9, { claim: 'session:pending' });
  const { chromeApi } = browser({ 9: { url: NEW_CHAT } });
  chromeApi.tabs.discard = async (tabId) => ({ id: tabId + 100, discarded: true });

  await discardIdleTabs(chromeApi, owned, usage);

  assert.equal(await owned.claimedTab('session:pending'), 109);
  assert.deepEqual(await owned.tabIds(), [109]);
});

// Chrome refuses to close a tab while the account-holder drags one. A refused close is one tab's, as a failed read or
// discard is: it must not stop the idle check before the tabs after it are freed.
test('a spare Chrome refuses to close stays owned, and the idle check still frees the other idle tabs', async () => {
  const usage = createTabUsage(memoryStorage(), () => IDLE_DISCARD_MS);
  const owned = ownedStore();
  for (const tabId of [11, 12, 13]) await owned.record(tabId);
  const { chromeApi, discarded, closed } = browser({ 11: { url: NEW_CHAT }, 12: { url: NEW_CHAT }, 13: {} });
  const remove = chromeApi.tabs.remove;
  chromeApi.tabs.remove = async (tabId) => {
    if (tabId === 11) throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    return remove(tabId);
  };

  await discardIdleTabs(chromeApi, owned, usage);

  assert.deepEqual(closed, [12]);
  assert.deepEqual(discarded, [13]);
  assert.deepEqual(await owned.tabIds(), [11, 13], 'the refused spare stays owned for the next pass');
});
