import assert from 'node:assert/strict';
import test from 'node:test';

import { serializeByKey, serialQueue } from '../src/index.ts';

const settle = () => new Promise((resolve) => setImmediate(resolve));

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

test('operations under one key run one at a time in call order, a failure does not block the next, and other keys run freely', { timeout: 5_000 }, async () => {
  const tails = new Map<string, Promise<void>>();
  const events: string[] = [];
  const [holdFirst, holdSecond] = [gate(), gate()];
  const first = serializeByKey(tails, 'a', async () => {
    events.push('a1 start');
    await holdFirst.opened;
    events.push('a1 end');
    throw new Error('a1 failed');
  });
  const second = serializeByKey(tails, 'a', async () => {
    events.push('a2 start');
    await holdSecond.opened;
    events.push('a2 end');
    return 2;
  });
  assert.equal(await serializeByKey(tails, 'b', async () => { events.push('b1'); return 'b'; }), 'b');
  assert.deepEqual(events, ['a1 start', 'b1']);

  holdFirst.open();
  await assert.rejects(first, /a1 failed/u);
  await settle();
  // A caller arriving while the second operation still runs waits for it, even though the first has settled.
  const third = serializeByKey(tails, 'a', async () => { events.push('a3'); return 3; });
  await settle();
  assert.deepEqual(events, ['a1 start', 'b1', 'a1 end', 'a2 start']);
  holdSecond.open();
  assert.deepEqual(await Promise.all([second, third]), [2, 3]);
  assert.deepEqual(events, ['a1 start', 'b1', 'a1 end', 'a2 start', 'a2 end', 'a3']);
  assert.equal(tails.size, 0, 'settled keys leave no tail behind');
});

test('a queue runs its operations one at a time in call order, and a failure does not block the next', async () => {
  const serialized = serialQueue();
  const hold = gate();
  const events: string[] = [];
  const first = serialized(async () => { events.push('first'); await hold.opened; throw new Error('first failed'); });
  const second = serialized(async () => { events.push('second'); return 2; });
  await settle();
  assert.deepEqual(events, ['first']);
  hold.open();
  await assert.rejects(first, /first failed/u);
  assert.equal(await second, 2);
  assert.deepEqual(events, ['first', 'second']);
});
