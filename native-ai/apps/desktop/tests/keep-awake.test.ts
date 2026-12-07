import assert from 'node:assert/strict';
import test from 'node:test';

import type { AnyDesktopEventEnvelope } from '../shared/contracts.ts';
import { createKeepAwake, startKeepAwake, type PowerSaveBlocker } from '../main/lifecycle/keep-awake.ts';
import { fakeBackend, privilegedFacade } from './privileged-test-support.ts';

function fakeBlocker() {
  let next = 1;
  const started = new Set<number>();
  const calls: string[] = [];
  const blocker: PowerSaveBlocker = {
    start: (type) => { calls.push(`start:${type}`); started.add(next); return next++; },
    stop: (id) => { calls.push(`stop:${id}`); started.delete(id); },
    isStarted: (id) => started.has(id),
  };
  return { blocker, calls, started, drop: () => started.clear() };
}

test('keep-awake blocks app suspension only while there is work, starting and stopping once', async () => {
  const { blocker, calls, started } = fakeBlocker();
  let working = false;
  const keepAwake = createKeepAwake({ blocker, shouldStayAwake: async () => working });

  await keepAwake.refresh();
  assert.deepEqual(calls, []);
  working = true;
  await keepAwake.refresh();
  await keepAwake.refresh();
  assert.deepEqual(calls, ['start:prevent-app-suspension']);
  assert.equal(started.size, 1);
  working = false;
  await keepAwake.refresh();
  await keepAwake.refresh();
  assert.deepEqual(calls, ['start:prevent-app-suspension', 'stop:1']);
  assert.equal(started.size, 0);
});

test('keep-awake says it keeps the computer awake exactly while it holds a started blocker', async () => {
  const { blocker, drop } = fakeBlocker();
  let working = false;
  const keepAwake = createKeepAwake({ blocker, shouldStayAwake: async () => working });
  assert.equal(keepAwake.holding(), false);
  working = true;
  await keepAwake.refresh();
  assert.equal(keepAwake.holding(), true);
  drop();
  assert.equal(keepAwake.holding(), false, 'a blocker the system released keeps nothing awake');
  await keepAwake.refresh();
  assert.equal(keepAwake.holding(), true);
  keepAwake.close();
  assert.equal(keepAwake.holding(), false);
});

test('the keep-awake read answers from the main process\'s blocker, never from the coordinator', async () => {
  const backend = fakeBackend(async () => { throw new Error('the keep-awake read must not ask the coordinator'); });
  let holding = true;
  const facade = privilegedFacade(backend, {
    keepingAwake: () => holding,
  });
  const read = () => facade.read({ requestId: 'request:awake', read: 'keep_awake', params: {} });
  assert.equal((await read()).keepingAwake, true);
  holding = false;
  assert.equal((await read()).keepingAwake, false);
});

test('keep-awake restarts a blocker the system released and lets the computer sleep when work is unknown', async () => {
  const { blocker, calls, drop } = fakeBlocker();
  const errors: unknown[] = [];
  let answer: () => Promise<boolean> = async () => true;
  const keepAwake = createKeepAwake({ blocker, shouldStayAwake: () => answer(), reportError: (error) => errors.push(error) });

  await keepAwake.refresh();
  drop();
  await keepAwake.refresh();
  assert.deepEqual(calls, ['start:prevent-app-suspension', 'start:prevent-app-suspension']);
  answer = async () => { throw new Error('utility unavailable'); };
  await keepAwake.refresh();
  assert.deepEqual(calls.at(-1), 'stop:2');
  assert.equal(errors.length, 1);
});

test('keep-awake coalesces overlapping refreshes into one follow-up check that sees the latest state', async () => {
  const { blocker, calls } = fakeBlocker();
  let working = true;
  let checks = 0;
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const inCheck = new Promise<void>((resolve) => { entered = resolve; });
  const keepAwake = createKeepAwake({
    blocker,
    shouldStayAwake: async () => {
      const observed = working;
      if (++checks === 1) {
        entered();
        await gate;
      }
      return observed;
    },
  });

  const first = keepAwake.refresh();
  await inCheck;
  const second = keepAwake.refresh();
  const third = keepAwake.refresh();
  working = false;
  release();
  await Promise.all([first, second, third]);
  assert.equal(checks, 2);
  assert.deepEqual(calls, ['start:prevent-app-suspension', 'stop:1']);
});

test('closing keep-awake releases the blocker and later refreshes never take it again', async () => {
  const { blocker, calls, started } = fakeBlocker();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let checks = 0;
  const keepAwake = createKeepAwake({
    blocker,
    shouldStayAwake: async () => { if (++checks === 2) await gate; return true; },
  });

  await keepAwake.refresh();
  const inFlight = keepAwake.refresh();
  keepAwake.close();
  assert.equal(started.size, 0, 'closing releases the blocker at once');
  release();
  await inFlight;
  await keepAwake.refresh();
  assert.deepEqual(calls, ['start:prevent-app-suspension', 'stop:1']);
  assert.equal(started.size, 0);
});

test('a refresh that lands just as a check finishes still gets its own check', async () => {
  const { blocker, calls } = fakeBlocker();
  let working = true;
  let checks = 0;
  let answer!: (value: boolean) => void;
  let entered!: () => void;
  const first = new Promise<boolean>((resolve) => { answer = resolve; });
  const inCheck = new Promise<void>((resolve) => { entered = resolve; });
  const keepAwake = createKeepAwake({
    blocker,
    shouldStayAwake: () => {
      if (++checks > 1) return Promise.resolve(working);
      entered();
      return first;
    },
  });

  const running = keepAwake.refresh();
  await inCheck;
  let late: Promise<void> | undefined;
  // Registered after the check awaits `first`, so this runs right after the check's last loop test.
  void first.then(() => { working = false; late = keepAwake.refresh(); });
  answer(true);
  await running;
  await late;
  assert.equal(checks, 2);
  assert.deepEqual(calls, ['start:prevent-app-suspension', 'stop:1']);
});

test('a blocker that throws is reported and never escapes a refresh', async () => {
  const errors: unknown[] = [];
  const blocker: PowerSaveBlocker = {
    start: () => { throw new Error('power assertion refused'); },
    stop: () => {},
    isStarted: () => false,
  };
  const keepAwake = createKeepAwake({ blocker, shouldStayAwake: async () => true, reportError: (error) => errors.push(error) });

  await keepAwake.refresh();
  assert.equal(errors.length, 1);
});

test('a host that throws before returning a promise never wedges later refreshes', async () => {
  const { blocker } = fakeBlocker();
  let checks = 0;
  const keepAwake = createKeepAwake({ blocker, shouldStayAwake: () => { checks += 1; throw new Error('not ready'); } });

  await keepAwake.refresh();
  await keepAwake.refresh();
  assert.equal(checks, 2);
});

test('the wiring checks on task, session, policy, and job events, never on file events, and stops cleanly', async () => {
  const { blocker, started } = fakeBlocker();
  const listeners = new Set<(event: AnyDesktopEventEnvelope) => void>();
  let working = true;
  let checks = 0;
  const utility = {
    internal: async () => { checks += 1; return { keepAwake: working }; },
    subscribe: (listener: (event: AnyDesktopEventEnvelope) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  } as unknown as Parameters<typeof startKeepAwake>[0];
  const emit = async (event: AnyDesktopEventEnvelope) => {
    for (const listener of listeners) listener(event);
    await new Promise((resolve) => setImmediate(resolve));
  };

  const running = startKeepAwake(utility, blocker, 60_000);
  await new Promise((resolve) => setImmediate(resolve));
  await emit({ event: 'state_changed', cursor: 1, payload: { scope: 'files' } } as AnyDesktopEventEnvelope);
  assert.equal(checks, 1, 'only the initial check');
  assert.equal(started.size, 1);
  working = false;
  await emit({ event: 'detection_changed', cursor: 2, payload: {} } as AnyDesktopEventEnvelope);
  assert.equal(started.size, 1);
  await emit({ event: 'job_changed', cursor: 3, payload: { jobId: 'job:1' } } as AnyDesktopEventEnvelope);
  assert.equal(checks, 2);
  assert.equal(started.size, 0);
  working = true;
  await emit({ event: 'state_changed', cursor: 4, payload: { scope: 'task' } } as AnyDesktopEventEnvelope);
  assert.equal(started.size, 1);
  assert.equal(running.holding(), true);

  running.stop();
  assert.equal(started.size, 0);
  assert.equal(running.holding(), false);
  assert.equal(listeners.size, 0);
});
