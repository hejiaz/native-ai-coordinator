import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createOwnedTabStore, ownedTabRestorer } from '../extension/owned-tabs.js';

function memoryStorage(initial = {}) {
  const data = structuredClone(initial);
  const reads = [];
  const writes = [];
  const storage = {
    data,
    reads,
    writes,
    failGet: false,
    failSet: false,
    get: async (keys) => {
      reads.push(keys);
      if (storage.failGet) throw new Error('storage read failed');
      return Object.fromEntries([keys].flat().filter((key) => Object.hasOwn(data, key))
        .map((key) => [key, structuredClone(data[key])]));
    },
    set: async (items) => {
      if (storage.failSet) throw new Error('storage write failed');
      writes.push(structuredClone(items));
      Object.assign(data, structuredClone(items));
    },
  };
  return storage;
}

const anyTab = async () => true;

function store(local = memoryStorage(), session = memoryStorage(), restore) {
  return { local, session, tabs: createOwnedTabStore(local, session, restore) };
}

test('the opened tab ids live under their own key, and no other key is ever read', async () => {
  const local = memoryStorage({ 'native-ai.tabs': [7] });
  const { tabs } = store(local);
  assert.deepEqual(await tabs.tabIds(), [], 'a key this store does not write names no tab');
  await tabs.record(8);
  assert.deepEqual(local.data['native-ai.openedTabs'], [8]);
  assert.deepEqual(local.reads.flat(), ['native-ai.openedTabs']);
});

test('a tab record holds its id alone; only a pending chat\'s claim names it, in browser-session storage', async () => {
  const { local, session, tabs } = store();
  await tabs.record(1);
  await tabs.record(2, { claim: 'claim-2' });

  assert.deepEqual(local.data['native-ai.openedTabs'], [1, 2]);
  assert.deepEqual(session.data['native-ai.pendingChats'], { 'claim-2': 2 });
  assert.equal(await tabs.claimedTab('claim-2'), 2);
  assert.equal(await tabs.claimOf(2), 'claim-2');
  assert.equal(await tabs.claimOf(1), undefined);
  assert.equal(await tabs.owns(1), true);
  assert.equal(await tabs.owns(9), false);
});

test('concurrent claims hand one spare tab to one pending chat only', async () => {
  const { tabs } = store();
  await tabs.record(1);
  await tabs.record(2, { claim: 'claim-held' });

  const [first, second] = await Promise.all([tabs.claimSpare('claim-a', anyTab), tabs.claimSpare('claim-b', anyTab)]);
  assert.deepEqual([first, second], [1, undefined], 'a held tab is no spare, and one spare serves one chat');
  assert.equal(await tabs.claimedTab('claim-a'), 1);
});

test('a released claim leaves its tab a spare, and a claim picker reads its candidates together', async () => {
  const { tabs } = store();
  for (const tabId of [1, 2, 3]) await tabs.record(tabId);
  let inFlight = 0;
  let peak = 0;
  const taken = await tabs.claimSpare('claim-1', async (tabId) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 1));
    inFlight -= 1;
    return tabId >= 2;
  });
  assert.equal(taken, 2, 'the first accepted tab in record order wins');
  assert.equal(peak, 3);

  assert.equal(await tabs.releaseClaim('claim-1'), true);
  assert.equal(await tabs.claimedTab('claim-1'), undefined);
  assert.equal(await tabs.claimSpare('claim-2', async (tabId) => tabId === 2), 2);
});

test('a borrowed spare serves one operation: no claim takes it, nothing is stored, and overlapping borrowers leave one',
  async () => {
    const { local, session, tabs } = store();
    await tabs.record(1);
    await tabs.record(2);
    const written = local.writes.length + session.writes.length;
    assert.equal(await tabs.borrowSpare(async (tabId) => tabId === 1), 1);
    assert.equal(await tabs.claimSpare('claim-1', async (tabId) => tabId === 1), undefined, 'a borrowed tab is taken');
    assert.equal(local.writes.length + session.writes.length, written, 'a borrow writes nothing');

    // Another spare is idle, so the borrower stops owning its own tab, and the caller closes it.
    assert.equal(await tabs.returnSpare(1, anyTab), 'retired');
    assert.deepEqual(await tabs.tabIds(), [2]);
    assert.equal(await tabs.borrowSpare(anyTab), 2);
    assert.equal(await tabs.returnSpare(2, anyTab), 'kept', 'the last spare stays');
    assert.equal(await tabs.claimSpare('claim-2', anyTab), 2);

    // A tab opened for a borrow is recorded borrowed at once, so a create never takes it mid-read.
    await tabs.record(3, { borrowed: true });
    assert.equal(await tabs.claimSpare('claim-3', anyTab), undefined);
    assert.equal(await tabs.returnSpare(3, async () => false), 'kept');
    assert.equal(await tabs.claimSpare('claim-3', anyTab), 3);
  });

test('forgetting a tab drops the claim it was held for, and a never-owned tab is answered at once', async () => {
  const { session, tabs } = store();
  await tabs.record(1, { claim: 'claim-1' });
  assert.equal(await tabs.forget(1), true);
  assert.deepEqual(session.data['native-ai.pendingChats'], {});
  assert.equal(await tabs.forget(1), false);
});

test('a tab the browser replaced under a new id keeps its ownership and its pending chat there', async () => {
  const { tabs } = store();
  await tabs.record(1, { claim: 'claim-1' });
  await tabs.record(2);

  assert.equal(await tabs.replace(1, 9), true);
  assert.deepEqual(await tabs.tabIds(), [9, 2]);
  assert.equal(await tabs.claimedTab('claim-1'), 9);
  assert.equal(await tabs.replace(7, 8), false, 'a tab this extension never opened is not adopted');
  assert.equal(await tabs.replace(2, 9), false, 'an id already owned is never taken over');
});

test('reads after a queued tab replacement cannot return the removed tab while its record is being stored', async () => {
  const { local, tabs } = store();
  await tabs.record(1, { claim: 'claim-1' });
  const write = local.set;
  let writeStarted;
  const writing = new Promise((resolve) => { writeStarted = resolve; });
  let finishWrite;
  const heldWrite = new Promise((resolve) => { finishWrite = resolve; });
  local.set = async (items) => {
    writeStarted();
    await heldWrite;
    await write(items);
  };

  // Chrome has removed tab 1 and reported its replacement. A request arriving while that update is persisted must
  // observe tab 9, not ask Chrome to operate on the removed id. The existing store owns both the update and reads.
  const replaced = tabs.replace(1, 9);
  await writing;
  const readings = Promise.all([
    tabs.claimedTab('claim-1'), tabs.tabIds(), tabs.owns(9), tabs.owns(1), tabs.claimOf(9), tabs.claimOf(1),
  ]);
  // Give the reads an event-loop turn while persistence is held, without introducing a wall-clock delay.
  await new Promise((resolve) => { setImmediate(resolve); });
  finishWrite();
  assert.equal(await replaced, true);
  assert.deepEqual(await readings, [9, [9], true, false, 'claim-1', undefined]);
});

test('a spare is retired only while no claim holds it and no operation borrows it', async () => {
  const { tabs } = store();
  await tabs.record(1);
  await tabs.record(2, { claim: 'claim-2' });
  await tabs.record(3, { borrowed: true });
  assert.equal(await tabs.retireSpare(2, async () => {}), false);
  assert.equal(await tabs.retireSpare(3, async () => {}), false);
  assert.equal(await tabs.retireSpare(1, async () => {}), true);
  assert.deepEqual(await tabs.tabIds(), [2, 3]);
});

test('retiring a spare closes it while ownership is serialized, before persisting its retirement', async () => {
  const { tabs, local } = store();
  await tabs.record(1);
  let entered;
  const closing = new Promise(resolve => { entered = resolve; });
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  let forget;
  const retiring = tabs.retireSpare(1, async () => {
    assert.deepEqual(local.data['native-ai.openedTabs'], [1], 'close has not yet retired ownership');
    // Chrome onRemoved is fire-and-forget, as background.js registers it; it must queue, not deadlock the close.
    forget = tabs.forget(1);
    entered();
    await closed;
  });
  // An ignored close callback must fail promptly, rather than leave this test waiting forever.
  await Promise.race([closing, retiring.then(() => {
    throw new Error('retirement completed without closing the tab');
  })]);
  let claimed = false;
  const claim = tabs.claimSpare('later', anyTab).then(value => { claimed = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(claimed, false, 'a create cannot claim the tab while its close is pending');
  finish();
  assert.equal(await retiring, true);
  await forget;
  assert.equal(await claim, undefined);
  assert.deepEqual(await tabs.tabIds(), []);
});

test('a close callback that declines retirement leaves the tab owned and available', async () => {
  const { tabs, local } = store();
  await tabs.record(1);
  const writes = local.writes.length;
  assert.equal(await tabs.retireSpare(1, async () => false), false);
  assert.deepEqual(await tabs.tabIds(), [1]);
  assert.equal(local.writes.length, writes, 'declining close persists no retirement');
  assert.equal(await tabs.claimSpare('later', anyTab), 1, 'the retained tab can still be claimed');
});

test('a failed spare close preserves ownership and propagates the original refusal', async () => {
  const { tabs } = store();
  await tabs.record(1);
  const refusal = new Error('Chrome refused close');
  await assert.rejects(tabs.retireSpare(1, async () => { throw refusal; }), error => error === refusal);
  assert.deepEqual(await tabs.tabIds(), [1]);
});

test('spare close callbacks never touch a claimed, borrowed, or unowned tab', async () => {
  const { tabs } = store();
  await tabs.record(1, { claim: 'pending' });
  await tabs.record(2, { borrowed: true });
  const closed = [];
  for (const id of [1, 2, 3]) assert.equal(await tabs.retireSpare(id, async () => { closed.push(id); }), false);
  assert.deepEqual(closed, []);
  assert.deepEqual(await tabs.tabIds(), [1, 2]);
});

test('a tab closed while its record is still queued is forgotten once that record commits', async () => {
  const { tabs } = store();
  await tabs.record(1);
  let pickStarted;
  const picking = new Promise((resolve) => { pickStarted = resolve; });
  let finishPick;
  const claimed = tabs.claimSpare('claim-1', () => {
    pickStarted();
    return new Promise((resolve) => { finishPick = resolve; });
  });
  await picking;

  const recorded = tabs.record(2);
  const forgotten = tabs.forget(2);
  finishPick(false);

  assert.equal(await claimed, undefined);
  await recorded;
  assert.equal(await forgotten, true, 'the queued record is what forget removes');
  assert.equal(await tabs.owns(2), false);
  assert.equal(await tabs.forget(3), false, 'an idle store still answers a never-owned tab at once');
});

test('a failed storage read is retried by the next operation rather than failing every later one', async () => {
  const { local, tabs } = store(memoryStorage({ 'native-ai.openedTabs': [1] }));
  local.failGet = true;
  await assert.rejects(tabs.owns(1), /storage read failed/);
  local.failGet = false;
  assert.equal(await tabs.owns(1), true);
});

test('a change whose write fails leaves the record as stored', async () => {
  const { session, tabs } = store();
  await tabs.record(1);
  session.failSet = true;
  await assert.rejects(tabs.claimSpare('claim-1', anyTab), /storage write failed/);
  assert.equal(await tabs.claimedTab('claim-1'), undefined);
  assert.equal(await tabs.owns(1), true);
});

test('the owned-tab record is bounded', async () => {
  const { tabs } = store();
  for (let tabId = 0; tabId < 256; tabId += 1) await tabs.record(tabId);
  await assert.rejects(tabs.record(999), /limit reached/);
  await tabs.record(0, { claim: 'claim-1' });
  assert.equal(await tabs.claimedTab('claim-1'), 0);
});

test('the store reads storage once and writes every change through', async () => {
  const { local, session, tabs } = store();
  await tabs.record(1);
  await tabs.owns(1);
  await tabs.claimedTab('claim-1');
  await tabs.claimSpare('claim-1', anyTab);
  assert.equal(local.reads.length, 1);
  assert.equal(session.reads.length, 1);
  assert.deepEqual(session.data['native-ai.pendingChats'], { 'claim-1': 1 });
});

test('a pending chat whose tab is no longer owned, as after a browser start, is dropped at load', async () => {
  const { tabs } = store(memoryStorage({ 'native-ai.openedTabs': [1] }),
    memoryStorage({ 'native-ai.pendingChats': { 'claim-1': 1, 'claim-gone': 5 } }));
  assert.equal(await tabs.claimedTab('claim-1'), 1);
  assert.equal(await tabs.claimedTab('claim-gone'), undefined);
});

test('exclusive runs one operation at a time per key and lets other keys proceed', async () => {
  const { tabs } = store();
  const order = [];
  let releaseFirst;
  const first = tabs.exclusive('conversation-1', async () => {
    order.push('first:start');
    await new Promise((resolve) => { releaseFirst = resolve; });
    order.push('first:end');
  });
  const second = tabs.exclusive('conversation-1', async () => { order.push('second'); });
  await tabs.exclusive('conversation-2', async () => { order.push('other'); });
  releaseFirst();
  await Promise.all([first, second]);

  assert.deepEqual(order, ['first:start', 'other', 'first:end', 'second']);
  await assert.rejects(tabs.exclusive('conversation-1', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await tabs.exclusive('conversation-1', async () => 'after'), 'after',
    'a failure does not block the key');
});

const MANIFEST = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
const NEW_CHAT = 'https://claude.ai/new';
const CHAT = 'https://claude.ai/chat/c-1';

/** A browser whose open tabs are `{tabId: url}`, with tabs 1 (a chat) and 3 (a spare) stored as this extension's. */
function restorerFixture({ running = false, startup = false, updated = false, open = { 1: CHAT, 3: NEW_CHAT } } = {}) {
  const session = memoryStorage(running ? { 'native-ai.extensionRun': true } : {});
  const reloaded = [];
  const injected = [];
  const tab = (tabId) => {
    if (!Object.hasOwn(open, tabId)) throw new Error(`No tab with id: ${tabId}`);
    return { id: Number(tabId), url: open[tabId] };
  };
  const chromeApi = {
    storage: { session },
    runtime: { getManifest: () => structuredClone(MANIFEST) },
    tabs: {
      get: async (tabId) => tab(tabId),
      reload: async (tabId) => { tab(tabId); reloaded.push(tabId); },
      query: async ({ url: patterns }) => Object.keys(open).map(tab)
        .filter(({ url }) => patterns.some((pattern) => url.startsWith(pattern.replace(/\*$/, '')))),
    },
    scripting: { executeScript: async ({ target: { tabId }, files }) => { injected.push([tabId, files]); } },
  };
  const tabs = createOwnedTabStore(memoryStorage({ 'native-ai.openedTabs': [1, 3] }), session,
    ownedTabRestorer(chromeApi, { startup, updated }));
  return { chromeApi, tabs, reloaded, injected };
}

/** Re-injection runs after the store has loaded, without holding up its first operation. */
async function injectionsSettled() {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('owned tabs survive a service-worker restart untouched', async () => {
  const { tabs, reloaded, injected } = restorerFixture({ running: true });
  assert.deepEqual(await tabs.tabIds(), [1, 3]);
  await injectionsSettled();
  assert.deepEqual([reloaded, injected], [[], []]);
});

test('after an extension update, tabs still on a provider page stay owned and reload for fresh scripts', async () => {
  const { chromeApi, tabs, reloaded, injected } = restorerFixture({
    updated: true, open: { 1: CHAT, 3: 'https://example.com/elsewhere' },
  });
  assert.deepEqual(await tabs.tabIds(), [1]);
  assert.equal(await tabs.owns(3), false, 'a tab no longer on a provider page is not trusted');
  assert.deepEqual(reloaded, [1]);
  assert.equal(chromeApi.storage.session.data['native-ai.extensionRun'], true);
  await injectionsSettled();
  assert.deepEqual(injected, [], 'a reloaded page loads its own content script');
});

// A discarded tab has no content script to refresh, and one Chrome loads again in place lays out at 0x0 while no longer
// reading discarded: the next operation on it replaces it instead (see the dispatcher's acquisition).
test('after an extension update, a discarded tab on a provider page stays owned and is not loaded again in place',
  async () => {
    const { chromeApi, tabs, reloaded } = restorerFixture({ updated: true });
    const get = chromeApi.tabs.get;
    chromeApi.tabs.get = async (tabId) => ({ ...await get(tabId), ...(tabId === 1 ? { discarded: true } : {}) });
    assert.deepEqual(await tabs.tabIds(), [1, 3]);
    assert.deepEqual(reloaded, [3]);
  });

test('the run is marked only after the reloads, so a worker that dies mid-restore leaves the next start to redo it',
  async () => {
    const { chromeApi, tabs } = restorerFixture({ updated: true });
    const markedDuringReload = [];
    const reload = chromeApi.tabs.reload;
    chromeApi.tabs.reload = async (tabId) => {
      markedDuringReload.push(chromeApi.storage.session.data['native-ai.extensionRun'] === true);
      return reload(tabId);
    };
    await tabs.owns(1);
    assert.deepEqual(markedDuringReload, [false, false]);
    assert.equal(chromeApi.storage.session.data['native-ai.extensionRun'], true);
  });

test('a browser start, or one the extension cannot explain, owns no stored tab id and re-injects provider pages',
  async () => {
    // After a browser start a stored id may name the account-holder's own tab, even at the same page.
    for (const flags of [{ startup: true }, { startup: true, updated: true }, {}]) {
      const { tabs, reloaded, injected } = restorerFixture({
        ...flags, open: { 1: CHAT, 3: NEW_CHAT, 6: 'https://example.com/' },
      });
      assert.deepEqual(await tabs.tabIds(), [], JSON.stringify(flags));
      assert.equal(await tabs.claimSpare('claim-2', anyTab), undefined);
      await injectionsSettled();
      assert.deepEqual(reloaded, []);
      const scripts = ['frame-point.js', 'content-script.js'];
      assert.deepEqual(injected, [[1, scripts], [3, scripts]], 'only provider pages get the content script');
    }
  });
