import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTabUsage, discardIdleTabs, IDLE_DISCARD_MS } from '../extension/idle-tabs.js';
import { createOwnedTabStore, TAB_LIFECYCLE } from '../extension/owned-tabs.js';

const USED = 'native-ai.tabUsedAt.';
const usedKeys = storage => Object.keys(storage.data).filter(key => key.startsWith(USED)).sort();
function storage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    async get(keys) {
      if (keys == null) return structuredClone(data);
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys])
        .filter(key => Object.hasOwn(data, key)).map(key => [key, structuredClone(data[key])]));
    },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; },
  };
}
// An entry of a tab no longer owned goes once it is older than the idle limit; `later()` moves the clock past it.
function setup({ local = storage(), session = storage(), restore } = {}) {
  const owned = createOwnedTabStore(local, session, restore);
  let clock = 123456;
  const usage = createTabUsage(session, () => clock);
  const browser = { tabs: {
    // These tests concern orphaned metadata only. Every still-owned tab remains protected from discarding.
    get: async id => ({ id, active: false, autoDiscardable: false, url: 'https://chatgpt.com/c/retained' }),
    discard: async () => { throw new Error('live tab discard must not be needed for timestamp cleanup'); },
    remove: async () => { throw new Error('live tab close must not be needed for timestamp cleanup'); },
  } };
  return { local, session, owned, usage, alarm: () => discardIdleTabs(browser, owned, usage),
    later: () => { clock += IDLE_DISCARD_MS; } };
}

// The production store reclaims a large set of obsolete usage timestamps. No browser process is created: this covers
// metadata cleanup only.
test('idle alarm reclaims 1000 obsolete usage timestamps when no tab remains owned', async () => {
  const p = setup();
  for (let id = 1; id <= 1000; id += 1) {
    await p.owned.record(id);
    await p.usage.note(id);
    await p.owned.forget(id);
  }
  assert.equal((await p.owned.tabIds()).length, 0);
  assert.equal(usedKeys(p.session).length, 1000, 'the confirmed pre-alarm accumulation is present');
  p.later();
  await p.alarm();
  assert.equal(usedKeys(p.session).length, 0, 'no timestamp may persist indefinitely for unowned tab identities');
});

test('reconciliation preserves all owned timestamps and unrelated browser-session facts', async () => {
  const session = storage({ 'native-ai.extensionRun': true, 'other-extension-fact': { keep: true },
    'native-ai.tabUsedAtElsewhere.77': 987 });
  const p = setup({ session });
  await p.owned.record(1, { claim: 'session:held' });
  await p.owned.record(2, { borrowed: true });
  await p.owned.record(3);
  for (const id of [1, 2, 3, 99]) await p.usage.note(id);
  const claims = structuredClone(session.data['native-ai.pendingChats']);
  p.later();
  await p.alarm();
  assert.deepEqual(usedKeys(session), [USED + '1', USED + '2', USED + '3']);
  assert.equal(session.data['native-ai.extensionRun'], true);
  assert.deepEqual(session.data['other-extension-fact'], { keep: true });
  assert.equal(session.data['native-ai.tabUsedAtElsewhere.77'], 987);
  assert.deepEqual(session.data['native-ai.pendingChats'], claims);
  assert.equal(await p.owned.claimedTab('session:held'), 1);
  assert.deepEqual(await p.owned.tabIds(), [1, 2, 3]);
});

test('a late operation-end note after ownership ended is reclaimed by the first alarm once it is past the idle limit',
  async () => {
    const p = setup();
    await p.owned.record(7);
    await p.usage.note(7);
    await p.owned.forget(7);
    p.later();
    await p.alarm();
    assert.deepEqual(usedKeys(p.session), []);
    // driveTab may finish after a close/removal event. Event-only deletion cannot reclaim this later write.
    await p.usage.note(7);
    await p.alarm();
    assert.deepEqual(usedKeys(p.session), [USED + '7'], 'a fresh note stays');
    p.later();
    await p.alarm();
    assert.deepEqual(usedKeys(p.session), []);
  });

// An operation notes a tab it opens or adopts just before the tab is recorded as owned, outside the lifecycle exclusion
// (see take in dispatcher.js). An idle pass between the two must not drop that note: the tab would count as idle at
// once, and the next pass would discard or close it a minute later instead of five.
test('a tab noted just before it is recorded as owned keeps its note through an idle pass between the two', async () => {
  const p = setup();
  await p.usage.note(5);
  await p.alarm();
  await p.owned.record(5);
  assert.deepEqual(usedKeys(p.session), [USED + '5']);
  assert.equal(await p.usage.idleFor(5), 0);
});

test('replacement, spare retirement and surplus return reclaim only the departed IDs', async () => {
  const p = setup();
  await p.owned.record(1, { claim: 'session:pending' });
  await p.owned.record(2);
  await p.owned.record(3, { borrowed: true });
  await p.owned.record(4);
  for (const id of [1, 2, 3, 4]) await p.usage.note(id);
  assert.equal(await p.owned.replace(1, 101), true);
  await p.usage.note(101);
  assert.equal(await p.owned.retireSpare(2, async () => {}), true);
  assert.equal(await p.owned.returnSpare(3, async () => true), 'retired');
  p.later();
  await p.alarm();
  assert.deepEqual(usedKeys(p.session), [USED + '101', USED + '4']);
  assert.deepEqual(await p.owned.tabIds(), [101, 4]);
  assert.equal(await p.owned.claimedTab('session:pending'), 101);
});

test('restoration that rejects an old tab identity also bounds its leftover session timestamp', async () => {
  const local = storage({ 'native-ai.openedTabs': [8, 9] });
  const session = storage({ [USED + '8']: 1000, [USED + '9']: 123456 });
  const p = setup({ local, session, restore: async ids => ids.filter(id => id === 9) });
  assert.deepEqual(await p.owned.tabIds(), [9]);
  p.later();
  await p.alarm();
  assert.deepEqual(usedKeys(session), [USED + '9']);
  assert.equal(session.data[USED + '9'], 123456);
});

test('usage reconciliation shares the existing lifecycle exclusion with acquisition and its use note',
  { timeout: 1000 }, async () => {
    const p = setup();
    await p.owned.record(1);
    await p.usage.note(1);
    await p.usage.note(99);
    let began;
    const started = new Promise(resolve => { began = resolve; });
    let resume;
    const held = new Promise(resolve => { resume = resolve; });
    const get = p.session.get;
    p.session.get = async keys => {
      // Delay enumeration itself, not merely its answer: an unguarded acquisition can otherwise write after an
      // already captured snapshot, hiding the very fresh-note deletion this exclusion must prevent.
      if (keys == null) { began(); await held; }
      return get(keys);
    };
    p.later();
    const alarm = p.alarm();
    // An alarm that never reconciles settles without enumerating, so the test fails at once instead of hanging.
    const reconciles = await Promise.race([started.then(() => true), alarm.then(() => false)]);
    try {
      assert.equal(reconciles, true, 'the actual alarm must reconcile its orphaned usage keys');
      let acquired = false;
      const acquisition = p.owned.exclusive(TAB_LIFECYCLE, async () => {
        await p.owned.record(3);
        await p.usage.note(3);
        acquired = true;
      });
      // Fake storage uses only resolved Promises. One Node check-phase barrier drains all runnable microtasks,
      // including record() and note(), without sleeps or an assumed number of Promise continuations. With the
      // lifecycle lock, acquisition alone remains blocked on the held enumeration above.
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(acquired, false, 'acquisition must not overtake the ownership snapshot/removal');
      resume();
      await alarm;
      await acquisition;
      assert.deepEqual(usedKeys(p.session), [USED + '1', USED + '3']);
      assert.deepEqual(await p.owned.tabIds(), [1, 3]);
    } finally { resume(); await alarm; }
  });
