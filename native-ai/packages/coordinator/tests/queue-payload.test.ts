import assert from 'node:assert/strict';
import test from 'node:test';

import type { CoordinatorDatabase, QueueItemRecord } from '../src/index.ts';
import { capacityWait, queuePollCount, queueRetryCount, routingEventIds } from '../src/runtime/queue-payload.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from '../src/runtime/processor-base.ts';
import { terminalRoutingPayload } from '../src/storage/repository-helpers.ts';

test('a routing run names the events it was started for under one name', () => {
  assert.deepEqual(routingEventIds({ triggerEventIds: ['event:1'] }), ['event:1']);
  assert.throws(() => routingEventIds({ pendingEventIds: ['event:1'] }), /routing run lacks an exact pending-event/);
  const ended = (stored: Record<string, unknown>) => terminalRoutingPayload(JSON.stringify(stored), { kind: 'finish' });
  assert.deepEqual(ended({ triggerEventIds: ['event:1'] }), { kind: 'finish', triggerEventIds: ['event:1'] });
  assert.deepEqual(ended({ pendingEventIds: ['event:1'] }), { kind: 'finish' });
});

test('an ended routing run keeps its trigger events as recorded; routing from a run refuses a bad record', () => {
  // A stop or a failure ends the run whatever it holds; only the read that routes from it refuses.
  const stored = { triggerEventIds: ['event:1', 2] };
  assert.deepEqual(terminalRoutingPayload(JSON.stringify(stored), { reason: 'task is stopped' }),
    { reason: 'task is stopped', triggerEventIds: ['event:1', 2] });
  assert.throws(() => routingEventIds(stored), /routing run lacks an exact pending-event snapshot/);
});

test('a wait for what another turn holds doubles from one second up to its cap, counted once in its payload', () => {
  const delays = (capMs?: number) => {
    let payload: Record<string, unknown> = { retryCount: 2 };
    return Array.from({ length: 7 }, () => {
      const wait = capacityWait(payload, capMs);
      payload = wait.payload;
      return wait.delayMs;
    }).concat(queueRetryCount(payload)!, payload.capacityWaitCount as number);
  };
  assert.deepEqual(delays(), [1_000, 2_000, 4_000, 5_000, 5_000, 5_000, 5_000, 2, 7]);
  assert.deepEqual(delays(30_000), [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 2, 7]);
});

test('a poll is spaced by its own count, never by the retries an unknown reading spent', () => {
  assert.equal(queuePollCount({ pollCount: 2, retryCount: 5 }), 2);
  assert.equal(queuePollCount({ retryCount: 5 }), 0);
});

const AT = '2026-09-19T00:01:00.000Z';

/** A processor over a database fake that records what a retry does with an item of a task in `state`. */
function retrier(state: string) {
  const done: string[] = [];
  const database = {
    readTask: async () => ({ state }),
    readPolicy: async () => ({ policy: { autonomy: { max_retries_per_attempt: 3 } } }),
    requeue: async (_id: string, availableAt: string, _at: string, payload: Record<string, unknown>) => {
      done.push(`requeue +${(Date.parse(availableAt) - Date.parse(AT)) / 1000}s ${JSON.stringify(payload)}`);
    },
    pauseForOwner: async (event: { type: string; payload: unknown }) => {
      done.push(`pause ${event.type} ${JSON.stringify(event.payload)}`);
    },
  } as unknown as CoordinatorDatabase;
  class Retrier extends CoordinatorProcessorBase {
    constructor(state: CoordinatorProcessorState) { super(state); }

    retry(item: QueueItemRecord) {
      return this.retryWithinPolicy(item);
    }
  }
  const processor = new Retrier({
    database, clock: { now: () => AT, after: (ms: number) => new Date(Date.parse(AT) + ms).toISOString() },
    ids: { next: (prefix: string) => prefix }, instanceId: 'test', subscribers: new Set(),
  } as unknown as CoordinatorProcessorState);
  return { done, retry: processor.retry.bind(processor) };
}

const queued = (kind: QueueItemRecord['kind'], payload: Record<string, unknown>): QueueItemRecord => ({
  queueItemId: kind, taskId: 'task', kind, urgency: 1, availableAt: AT, leaseOwner: 'controller',
  leaseExpiresAt: AT, state: 'leased', payload, createdAt: AT, updatedAt: AT,
});

test('a queue item whose retry count is malformed is never retried as if it had made none', async () => {
  assert.equal(queueRetryCount({}), 0);
  assert.equal(queueRetryCount({ retryCount: 1 }), 1);
  const { done, retry } = retrier('active');
  for (const retryCount of ['1', -1, 1.5]) {
    assert.equal(queueRetryCount({ retryCount }), null);
    assert.equal(await retry(queued('observe', { attemptId: 'attempt', retryCount })), false);
  }
  assert.deepEqual(done, []);
});

test('a retry stays within the policy and its task: at the ceiling it is left to its caller, never paused', async () => {
  const read = (retryCount: number) => queued('observe', { attemptId: 'attempt', retryCount });
  const active = retrier('active');
  assert.equal(await active.retry(read(1)), true);
  assert.equal(await active.retry(read(3)), false, 'the item is left to its caller at the ceiling');
  assert.deepEqual(active.done, ['requeue +0.5s {"attemptId":"attempt","retryCount":2}']);

  const paused = retrier('paused');
  assert.equal(await paused.retry(read(0)), true, 'a paused task\'s held turn is still read, slowly');
  assert.equal(await paused.retry(queued('open_session', {})), false, 'nothing else of a paused task retries');
  assert.deepEqual(paused.done, ['requeue +60s {"attemptId":"attempt","retryCount":0}']);

  const stopped = retrier('stopped');
  assert.equal(await stopped.retry(read(0)), false, 'a stopped task retries nothing');
  assert.deepEqual(stopped.done, []);
});
