import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDesktopLifecycle,
  QUIT_INSPECTION_TIMEOUT_MS,
  type QuitImpact,
} from '../main/lifecycle/electron-lifecycle.ts';

const IMPACT: QuitImpact = {
  localJobIds: ['job:running'],
  unobservedSessionIds: ['session:cloud'],
};

const INTERRUPTION_HOST = {
  pauseRuntimeForInterruption: async () => {},
  reconcileRuntimeAfterInterruption: async () => {},
};

function quitEvent() {
  let prevented = false;
  return {
    event: { preventDefault: () => { prevented = true; } },
    prevented: () => prevented,
  };
}

test('closing the last macOS window keeps the runtime alive and activate recreates only a missing window', async () => {
  let windows = 0;
  let created = 0;
  let closed = 0;
  let quitRequests = 0;
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'darwin',
    windowCount: () => windows,
    createWindow: async () => { created++; windows++; },
    requestQuit: () => { quitRequests++; },
    inspectQuitImpact: async () => IMPACT,
    confirmQuit: async () => true,
    closeRuntime: async () => { closed++; },
  });

  lifecycle.windowAllClosed();
  assert.equal(quitRequests, 0);
  assert.equal(closed, 0);

  await lifecycle.activate();
  assert.equal(created, 1);
  await lifecycle.activate();
  assert.equal(created, 1, 'activate must not create a duplicate window');
  assert.equal(closed, 0, 'window lifecycle must not own the coordinator runtime');
});

test('actual quit inspects impact, obtains confirmation, then closes runtime before retrying quit', async () => {
  const order: string[] = [];
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'linux',
    windowCount: () => 0,
    createWindow: async () => {},
    requestQuit: () => { order.push('quit'); },
    inspectQuitImpact: async () => { order.push('inspect'); return IMPACT; },
    confirmQuit: async (impact) => {
      assert.deepEqual(impact, IMPACT);
      order.push('confirm');
      return true;
    },
    closeRuntime: async (options) => { order.push(options?.unresponsive ? 'close-unresponsive' : 'close'); },
  });
  const first = quitEvent();

  await lifecycle.beforeQuit(first.event);

  assert.equal(first.prevented(), true);
  assert.deepEqual(order, ['inspect', 'confirm', 'close', 'quit']);

  const approvedRetry = quitEvent();
  await lifecycle.beforeQuit(approvedRetry.event);
  assert.equal(approvedRetry.prevented(), false, 'the approved retry must be allowed to exit');
  assert.deepEqual(order, ['inspect', 'confirm', 'close', 'quit']);
});

test('cancelled or failed quit inspection leaves the runtime alive', async () => {
  let closeCalls = 0;
  let quitCalls = 0;
  let windowCreates = 0;
  let windows = 0;
  const errors: string[] = [];
  let inspectionFails = false;
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'linux',
    windowCount: () => windows,
    createWindow: async () => { windowCreates++; windows = 1; },
    requestQuit: () => { quitCalls++; },
    inspectQuitImpact: async () => {
      if (inspectionFails) throw new Error('coordinator unavailable');
      return IMPACT;
    },
    confirmQuit: async () => false,
    closeRuntime: async () => { closeCalls++; },
    reportQuitError: (error) => { errors.push(error instanceof Error ? error.message : String(error)); },
  });

  const cancelled = quitEvent();
  await lifecycle.beforeQuit(cancelled.event);
  assert.equal(cancelled.prevented(), true);
  assert.equal(closeCalls, 0);
  assert.equal(quitCalls, 0);
  assert.equal(windowCreates, 1, 'cancelling exit with no windows must restore a usable UI');

  inspectionFails = true;
  windows = 0;
  const failed = quitEvent();
  await lifecycle.beforeQuit(failed.event);
  assert.equal(failed.prevented(), true);
  assert.equal(closeCalls, 0);
  assert.equal(quitCalls, 0);
  assert.equal(windowCreates, 2, 'an inspection failure must also leave a usable UI');
  assert.deepEqual(errors, ['coordinator unavailable']);
});

const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

test('a quit inspection that never settles asks to confirm an unknown impact, then closes the unresponsive runtime', {
  timeout: 5_000,
}, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const order: string[] = [];
  const confirmed: Array<QuitImpact | undefined> = [];
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'darwin',
    windowCount: () => 1,
    createWindow: async () => {},
    requestQuit: () => { order.push('quit'); },
    inspectQuitImpact: () => new Promise<QuitImpact>(() => {}),
    confirmQuit: async (impact) => { confirmed.push(impact); order.push('confirm'); return true; },
    closeRuntime: async (options) => { order.push(options?.unresponsive ? 'close-unresponsive' : 'close'); },
  });
  const event = quitEvent();

  const quitting = lifecycle.beforeQuit(event.event);
  await settle();
  t.mock.timers.tick(QUIT_INSPECTION_TIMEOUT_MS - 1);
  await settle();
  assert.deepEqual(order, [], 'quit waits for the inspection until its bound elapses');
  t.mock.timers.tick(1);
  await quitting;

  assert.equal(event.prevented(), true);
  assert.deepEqual(confirmed, [undefined], 'the account-holder confirms a quit whose impact is unknown');
  assert.deepEqual(order, ['confirm', 'close-unresponsive', 'quit']);
  const retry = quitEvent();
  await lifecycle.beforeQuit(retry.event);
  assert.equal(retry.prevented(), false, 'the approved retry must be allowed to exit');
});

test('declining a quit whose impact is unknown leaves the runtime alive and the UI usable', {
  timeout: 5_000,
}, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let closes = 0;
  let quits = 0;
  let windows = 0;
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'darwin',
    windowCount: () => windows,
    createWindow: async () => { windows = 1; },
    requestQuit: () => { quits++; },
    inspectQuitImpact: () => new Promise<QuitImpact>(() => {}),
    confirmQuit: async () => false,
    closeRuntime: async () => { closes++; },
  });

  const quitting = lifecycle.beforeQuit(quitEvent().event);
  await settle();
  t.mock.timers.tick(QUIT_INSPECTION_TIMEOUT_MS);
  await quitting;

  assert.deepEqual({ closes, quits, windows }, { closes: 0, quits: 0, windows: 1 });
});

test('closing the last non-macOS window requests normal app quit without directly closing the runtime', () => {
  let closeCalls = 0;
  let quitCalls = 0;
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'linux',
    windowCount: () => 0,
    createWindow: async () => {},
    requestQuit: () => { quitCalls++; },
    inspectQuitImpact: async () => IMPACT,
    confirmQuit: async () => true,
    closeRuntime: async () => { closeCalls++; },
  });

  lifecycle.windowAllClosed();

  assert.equal(quitCalls, 1);
  assert.equal(closeCalls, 0, 'before-quit owns the shutdown boundary');
});

test('overlapping quit events share one inspection and one runtime close', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let inspections = 0;
  let confirmations = 0;
  let closes = 0;
  let quits = 0;
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'linux',
    windowCount: () => 0,
    createWindow: async () => {},
    requestQuit: () => { quits++; },
    inspectQuitImpact: async () => { inspections++; await blocked; return IMPACT; },
    confirmQuit: async () => { confirmations++; return true; },
    closeRuntime: async () => { closes++; },
  });
  const first = quitEvent();
  const second = quitEvent();

  const firstQuit = lifecycle.beforeQuit(first.event);
  const secondQuit = lifecycle.beforeQuit(second.event);
  release();
  await Promise.all([firstQuit, secondQuit]);

  assert.equal(first.prevented(), true);
  assert.equal(second.prevented(), true);
  assert.deepEqual({ inspections, confirmations, closes, quits }, {
    inspections: 1, confirmations: 1, closes: 1, quits: 1,
  });
});

test('host resume waits for suspension and reconciles before runtime dispatch resumes', async () => {
  const order: string[] = [];
  let releasePause!: () => void;
  const pauseGate = new Promise<void>((resolve) => { releasePause = resolve; });
  const lifecycle = createDesktopLifecycle({
    platform: 'darwin',
    windowCount: () => 1,
    createWindow: async () => {},
    requestQuit: () => {},
    inspectQuitImpact: async () => IMPACT,
    confirmQuit: async () => true,
    closeRuntime: async () => {},
    pauseRuntimeForInterruption: async () => { order.push('pause'); await pauseGate; },
    reconcileRuntimeAfterInterruption: async () => { order.push('reconcile'); },
  });

  const suspending = lifecycle.suspend();
  const resuming = lifecycle.resume();
  await Promise.resolve();
  assert.deepEqual(order, ['pause']);
  releasePause();
  await Promise.all([suspending, resuming]);

  assert.deepEqual(order, ['pause', 'reconcile']);
});

test('network transitions pause once while offline and reconcile once on reconnect', async () => {
  const order: string[] = [];
  const lifecycle = createDesktopLifecycle({
    platform: 'darwin',
    windowCount: () => 1,
    createWindow: async () => {},
    requestQuit: () => {},
    inspectQuitImpact: async () => IMPACT,
    confirmQuit: async () => true,
    closeRuntime: async () => {},
    pauseRuntimeForInterruption: async () => { order.push('pause'); },
    reconcileRuntimeAfterInterruption: async () => { order.push('reconcile'); },
  }, true);

  await lifecycle.networkChanged(false);
  await lifecycle.networkChanged(false);
  await lifecycle.networkChanged(true);
  await lifecycle.networkChanged(true);

  assert.deepEqual(order, ['pause', 'reconcile']);
});

test('host resume remains interrupted while the network is still offline', async () => {
  const order: string[] = [];
  const lifecycle = createDesktopLifecycle({
    platform: 'darwin',
    windowCount: () => 1,
    createWindow: async () => {},
    requestQuit: () => {},
    inspectQuitImpact: async () => IMPACT,
    confirmQuit: async () => true,
    closeRuntime: async () => {},
    pauseRuntimeForInterruption: async () => { order.push('pause'); },
    reconcileRuntimeAfterInterruption: async () => { order.push('reconcile'); },
  }, true);

  await lifecycle.networkChanged(false);
  await lifecycle.suspend();
  await lifecycle.resume();
  assert.deepEqual(order, ['pause'], 'resume cannot restore dispatch before connectivity returns');

  await lifecycle.networkChanged(true);
  assert.deepEqual(order, ['pause', 'reconcile']);
});

test('a failed interruption step is reported once and the next poll retries instead of replaying it', async () => {
  const order: string[] = [];
  let pauseFails = true;
  let reconcileFails = true;
  const lifecycle = createDesktopLifecycle({
    platform: 'darwin',
    windowCount: () => 1,
    createWindow: async () => {},
    requestQuit: () => {},
    inspectQuitImpact: async () => IMPACT,
    confirmQuit: async () => true,
    closeRuntime: async () => {},
    pauseRuntimeForInterruption: async () => {
      order.push('pause');
      if (pauseFails) throw new Error('worker still bootstrapping');
    },
    reconcileRuntimeAfterInterruption: async () => {
      order.push('reconcile');
      if (reconcileFails) throw new Error('reconcile failed');
    },
  }, true);

  await assert.rejects(lifecycle.networkChanged(false), /worker still bootstrapping/);
  pauseFails = false;
  await lifecycle.networkChanged(false);
  await lifecycle.networkChanged(false);
  assert.deepEqual(order, ['pause', 'pause'], 'the failed pause is retried once by the next poll');

  await assert.rejects(lifecycle.networkChanged(true), /reconcile failed/);
  reconcileFails = false;
  await lifecycle.networkChanged(true);
  await lifecycle.networkChanged(true);
  assert.deepEqual(order, ['pause', 'pause', 'reconcile', 'reconcile'], 'dispatch cannot stay paused after one failure');
});

test('an updater-initiated quit skips the second confirmation and reopens the install gate if it fails', async () => {
  const order: string[] = [];
  let closeFails = false;
  let windows = 0;
  const lifecycle = createDesktopLifecycle({
    ...INTERRUPTION_HOST,
    platform: 'darwin',
    windowCount: () => windows,
    createWindow: async () => { order.push('window'); windows = 1; },
    requestQuit: () => { order.push('quit'); },
    inspectQuitImpact: async () => { order.push('inspect'); return IMPACT; },
    confirmQuit: async () => { order.push('confirm'); return false; },
    closeRuntime: async () => {
      order.push('close');
      if (closeFails) throw new Error('shutdown_jobs failed');
    },
    restoreUpdateGate: async () => { order.push('restore'); },
    reportQuitError: () => { order.push('report'); },
  });

  closeFails = true;
  lifecycle.beginUpdateQuit();
  await lifecycle.beforeQuit(quitEvent().event);
  assert.deepEqual(order, ['close', 'report', 'restore', 'window']);

  order.length = 0;
  windows = 1;
  await lifecycle.beforeQuit(quitEvent().event);
  assert.deepEqual(order, ['inspect', 'confirm'], 'a later ordinary quit still asks for confirmation');

  order.length = 0;
  closeFails = false;
  lifecycle.beginUpdateQuit();
  await lifecycle.beforeQuit(quitEvent().event);
  assert.deepEqual(order, ['close', 'quit']);
});
