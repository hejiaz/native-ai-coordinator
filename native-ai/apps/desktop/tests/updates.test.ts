import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createDesktopUpdateController, validateUpdateFeedUrl } from '../main/lifecycle/updates.ts';

test('downloaded updates are staged and cannot install while coordinator work is active', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const staged: string[] = [];
  let status: { state: 'deferred'; version: string; reason: string } | { state: 'ready'; version: string } = {
    state: 'deferred', version: '2.0.0', reason: 'active native turns or local jobs',
  };
  let installs = 0;
  const installOrder: string[] = [];
  const controller = createDesktopUpdateController({
    setFeedURL: ({ url }) => assert.equal(url, 'https://updates.example/native-ai'),
    checkForUpdates: async () => undefined,
    quitAndInstall: () => { installs += 1; installOrder.push('quit'); },
    on: (event, listener) => { listeners.set(event, listener); },
    removeListener: (event) => { listeners.delete(event); },
  }, {
    internal: async (request) => {
      if (request.kind === 'stage_update') {
        staged.push(request.version);
        return { state: 'ready', version: request.version };
      }
      if (request.kind === 'update_status') return status;
      if (request.kind === 'begin_update_install') {
        installOrder.push('begin');
        return { state: 'installing', version: '2.0.0' };
      }
      throw new Error(`unexpected request: ${request.kind}`);
    },
  }, { packaged: true, feedUrl: 'https://updates.example/native-ai' });

  assert.equal(await controller.start(), 'checking');
  listeners.get('update-downloaded')?.({}, '', '2.0.0');
  await controller.settle();
  assert.deepEqual(staged, ['2.0.0']);
  assert.deepEqual(await controller.apply(), status);
  assert.equal(installs, 0);

  status = { state: 'ready', version: '2.0.0' };
  assert.deepEqual(await controller.apply(), { state: 'installing', version: '2.0.0' });
  assert.equal(installs, 1);
  assert.deepEqual(installOrder, ['begin', 'quit']);
  controller.close();
  assert.equal(listeners.size, 0);
});

test('apply reads the update status only after a staging write already under way settles', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const requests: string[] = [];
  let finishStaging!: () => void;
  const staging = new Promise<void>((resolve) => { finishStaging = resolve; });
  const controller = createDesktopUpdateController({
    setFeedURL: () => {}, checkForUpdates: async () => undefined, quitAndInstall: () => {},
    on: (event, listener) => { listeners.set(event, listener); }, removeListener: () => {},
  }, {
    internal: async (request) => {
      requests.push(request.kind);
      if (request.kind === 'stage_update') {
        await staging;
        requests.push('staged');
        return { state: 'ready', version: request.version };
      }
      if (request.kind === 'update_status') return { state: 'idle' };
      throw new Error(`unexpected request: ${request.kind}`);
    },
  }, { packaged: true, feedUrl: 'https://updates.example/native-ai' });

  await controller.start();
  listeners.get('update-downloaded')?.({}, '', '2.0.0');
  const applied = controller.apply();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, ['stage_update'], 'apply waits while the staging write is pending');
  finishStaging();
  assert.deepEqual(await applied, { state: 'idle' });
  assert.deepEqual(requests, ['stage_update', 'staged', 'update_status']);
});

test('failed updater launch restores the staged version for a visible retry', async () => {
  const requests: string[] = [];
  const controller = createDesktopUpdateController({
    setFeedURL: () => {},
    checkForUpdates: async () => undefined,
    quitAndInstall: () => { throw new Error('launch failed'); },
    on: () => {},
    removeListener: () => {},
  }, {
    internal: async (request) => {
      requests.push(request.kind);
      if (request.kind === 'update_status') return { state: 'ready', version: '2.0.0' };
      if (request.kind === 'begin_update_install') return { state: 'installing', version: '2.0.0' };
      if (request.kind === 'stage_update') return { state: 'ready', version: request.version };
      throw new Error(`unexpected request: ${request.kind}`);
    },
  }, { packaged: true, feedUrl: 'https://updates.example/native-ai' });

  await assert.rejects(() => controller.apply(), /launch failed/);
  assert.deepEqual(requests, ['update_status', 'begin_update_install', 'stage_update']);
});

test('a failed staging write never wedges shutdown or later updates', async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const staged: string[] = [];
  let failStaging = true;
  const controller = createDesktopUpdateController({
    setFeedURL: () => {}, checkForUpdates: async () => undefined, quitAndInstall: () => {},
    on: (event, listener) => { listeners.set(event, listener); }, removeListener: () => {},
  }, {
    internal: async (request) => {
      if (request.kind === 'stage_update') {
        if (failStaging) throw new Error('coordinator utility process exited');
        staged.push(request.version);
        return { state: 'ready', version: request.version };
      }
      if (request.kind === 'update_status') return { state: 'idle' };
      throw new Error(`unexpected request: ${request.kind}`);
    },
  }, { packaged: true, feedUrl: 'https://updates.example/native-ai' });

  await controller.start();
  listeners.get('update-downloaded')?.({}, '', '2.0.0');
  await controller.settle();
  failStaging = false;
  listeners.get('update-downloaded')?.({}, '', '2.0.1');
  await controller.settle();
  assert.deepEqual(staged, ['2.0.1']);
  assert.deepEqual(await controller.apply(), { state: 'idle' });
});

test('a cancelled updater quit reopens only an installing gate at its staged version', async () => {
  const requests: string[] = [];
  let state: 'installing' | 'ready' = 'installing';
  const controller = createDesktopUpdateController({
    setFeedURL: () => {}, checkForUpdates: async () => undefined, quitAndInstall: () => {},
    on: () => {}, removeListener: () => {},
  }, {
    internal: async (request) => {
      requests.push(request.kind === 'stage_update' ? `stage_update:${request.version}` : request.kind);
      if (request.kind === 'update_status') return { state, version: '2.0.0' };
      if (request.kind === 'stage_update') return { state: 'ready', version: request.version };
      throw new Error(`unexpected request: ${request.kind}`);
    },
  }, { packaged: true, feedUrl: 'https://updates.example/native-ai' });

  await controller.restoreInstall();
  assert.deepEqual(requests, ['update_status', 'stage_update:2.0.0']);
  state = 'ready';
  await controller.restoreInstall();
  assert.deepEqual(requests, ['update_status', 'stage_update:2.0.0', 'update_status']);
});

test('updater stays disabled outside a packaged build or without a pinned HTTPS feed', async () => {
  let checks = 0;
  const updater = {
    setFeedURL: () => { throw new Error('must not configure'); },
    checkForUpdates: async () => { checks += 1; },
    quitAndInstall: () => {},
    on: () => {},
    removeListener: () => {},
  };
  const utility = { internal: async () => ({ state: 'idle' as const }) };
  assert.equal(await createDesktopUpdateController(updater, utility, {
    packaged: false, feedUrl: 'https://updates.example/native-ai',
  }).start(), 'disabled');
  assert.equal(await createDesktopUpdateController(updater, utility, {
    packaged: true, feedUrl: undefined,
  }).start(), 'disabled');
  assert.equal(checks, 0);
});

test('apply fails closed on a malformed coordinator update status', async () => {
  let installs = 0;
  const controller = createDesktopUpdateController({
    setFeedURL: () => {},
    checkForUpdates: async () => undefined,
    quitAndInstall: () => { installs += 1; },
    on: () => {},
    removeListener: () => {},
  }, {
    // Unknown `state` value: not a valid UpdateStatus, so isUpdateStatus must reject it.
    internal: async (request) => {
      if (request.kind === 'update_status') return { state: 'bogus' } as never;
      throw new Error(`unexpected request: ${request.kind}`);
    },
  }, { packaged: true, feedUrl: 'https://updates.example/native-ai' });

  await assert.rejects(() => controller.apply(), /coordinator returned an invalid update status/);
  assert.equal(installs, 0);
});

test('apply fails closed when begin_update_install reports ready instead of entering the install barrier', async () => {
  let installs = 0;
  const requests: string[] = [];
  const controller = createDesktopUpdateController({
    setFeedURL: () => {},
    checkForUpdates: async () => undefined,
    quitAndInstall: () => { installs += 1; },
    on: () => {},
    removeListener: () => {},
  }, {
    internal: async (request) => {
      requests.push(request.kind);
      if (request.kind === 'update_status') return { state: 'ready', version: '2.0.0' };
      if (request.kind === 'begin_update_install') return { state: 'ready', version: '2.0.0' };
      throw new Error(`unexpected request: ${request.kind}`);
    },
  }, { packaged: true, feedUrl: 'https://updates.example/native-ai' });

  await assert.rejects(() => controller.apply(), /did not enter the update install barrier/);
  assert.equal(installs, 0);
  assert.deepEqual(requests, ['update_status', 'begin_update_install']);
});

test('update feed validation rejects credentials, query state, insecure schemes, and malformed URLs', () => {
  assert.equal(validateUpdateFeedUrl('https://updates.example/native-ai'), 'https://updates.example/native-ai');
  for (const value of [
    'http://updates.example/native-ai',
    'https://user:password@updates.example/native-ai',
    'https://updates.example/native-ai?channel=secret',
    'file:///tmp/update',
    'not a URL',
  ]) {
    assert.throws(() => validateUpdateFeedUrl(value), /update feed/);
  }
});
