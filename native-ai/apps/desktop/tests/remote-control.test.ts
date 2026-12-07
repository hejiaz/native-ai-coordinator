import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { CommandEnvelope, CommandName, CommandResults, ReadEnvelope, ReadName, ReadResults } from '../shared/contracts.ts';
import { PAIRING_CODE_PATTERN, REMOTE_DEFAULT_PORT, REMOTE_MAX_DEVICES, remoteServeCommand } from '../shared/contracts/remote.ts';
import { createDispatchCore } from '../main/ipc/dispatch-core.ts';
import { startRemoteControl } from '../main/remote/control.ts';
import {
  DEFAULT_REMOTE_SETTINGS, loadRemoteSettings, REMOTE_SETTINGS_FILE, saveRemoteSettings,
} from '../main/remote/settings.ts';
import type { RemoteServer, RemoteServerOptions } from '../main/remote/server.ts';
import { TEST_ROOTS } from './canonical-fixtures.ts';
import { command } from './privileged-test-support.ts';

class InnerFacade {
  readonly calls: string[] = [];
  async command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]> {
    this.calls.push(`command:${request.command}`);
    return { acceptedRevision: 1 } as CommandResults[K];
  }
  async read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]> {
    this.calls.push(`read:${request.read}`);
    return { revision: 1 } as unknown as ReadResults[K];
  }
}

interface FakeServer {
  options: RemoteServerOptions;
  port?: number;
  closed: boolean;
  closedStreams: string[];
}

function fakeServers(failListen = false) {
  const created: FakeServer[] = [];
  const factory = (options: RemoteServerOptions): RemoteServer => {
    const record: FakeServer = { options, closed: false, closedStreams: [] };
    created.push(record);
    return {
      listen: async (port) => {
        if (failListen) throw new Error('listen EADDRINUSE: address already in use 127.0.0.1:47615 /Users/owner/x');
        record.port = port;
        return port;
      },
      close: async () => { record.closed = true; },
      address: () => undefined,
      closeDeviceStreams: (deviceId) => { record.closedStreams.push(deviceId); },
    };
  };
  return { created, factory };
}

const read = <K extends ReadName>(name: K, params: ReadEnvelope<K>['params']) =>
  ({ requestId: `read:${name}`, read: name, params }) as ReadEnvelope<K>;

const ENABLE = { enabled: true, port: 48_000, ownerLogin: 'owner@example.com', tailnetHost: 'laptop.example-tailnet.ts.net' };

async function setup(
  t: TestContext, options: { failListen?: boolean; seed?: string; prepare?(path: string): Promise<void>;
    publish?(port: number, host: string): Promise<() => Promise<void>> } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'remote-control-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (options.seed !== undefined) await writeFile(join(dir, REMOTE_SETTINGS_FILE), options.seed, { mode: 0o600 });
  await options.prepare?.(join(dir, REMOTE_SETTINGS_FILE));
  const inner = new InnerFacade();
  const servers = fakeServers(options.failListen);
  const runtime = startRemoteControl({
    stateDir: dir, facade: inner, events: { subscribe: () => () => {} }, createServer: servers.factory,
    publish: options.publish ?? (async () => async () => {}),
  });
  t.after(() => runtime.close());
  await runtime.ready;
  const status = () => runtime.facade.read(read('remote_control', {}));
  const persisted = async () => JSON.parse(await readFile(join(dir, REMOTE_SETTINGS_FILE), 'utf8')) as Record<string, unknown>;
  return { dir, inner, servers, runtime, status, persisted };
}

test('remote control starts disabled and forwards every other command and read unchanged', async (t) => {
  const { runtime, inner, servers, status } = await setup(t);
  const initial = await status();
  assert.deepEqual(initial, {
    revision: 0, enabled: false, port: REMOTE_DEFAULT_PORT, ownerLogin: '', tailnetHost: '', state: 'stopped',
    serveCommand: remoteServeCommand(REMOTE_DEFAULT_PORT), devices: [],
  });
  assert.equal(servers.created.length, 0, 'no listener exists until the owner enables it');
  await runtime.facade.command(command('pause_task', { taskId: 'task:1' }, 3));
  await runtime.facade.read(read('task', { taskId: 'task:1' }));
  assert.deepEqual(inner.calls, ['command:pause_task', 'read:task']);
});

test('enabling persists owner-private settings and starts the loopback server; disabling stops it', async (t) => {
  const { runtime, servers, status, dir, persisted } = await setup(t);
  await assert.rejects(runtime.facade.command(command('configure_remote_control', ENABLE, 7)), /revision/u);
  const enabled = await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  assert.deepEqual(enabled, { acceptedRevision: 1, state: 'running' });
  assert.equal(servers.created.length, 1);
  assert.equal(servers.created[0]!.port, 48_000);
  assert.deepEqual(servers.created[0]!.options.config(), { ownerLogin: ENABLE.ownerLogin, tailnetHost: ENABLE.tailnetHost });
  assert.equal((await stat(join(dir, REMOTE_SETTINGS_FILE))).mode & 0o777, 0o600);
  assert.deepEqual((await persisted()).configuration, ENABLE);
  assert.equal((await status()).serveCommand, remoteServeCommand(48000));
  const disabled = await runtime.facade.command(command('configure_remote_control', { ...ENABLE, enabled: false }, 1));
  assert.deepEqual(disabled, { acceptedRevision: 2, state: 'stopped' });
  assert.equal(servers.created[0]!.closed, true);
  await assert.rejects(runtime.facade.command(command('create_remote_pairing_code', {}, 2)), /not running/u);
});

test('pairing stores only a digest, lists devices without secrets, and revocation closes streams', async (t) => {
  const { runtime, servers, status, persisted } = await setup(t);
  await assert.rejects(runtime.facade.command(command('create_remote_pairing_code', {}, 0)), /not running/u);
  await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  const { pairingCode, expiresAt } = await runtime.facade.command(command('create_remote_pairing_code', {}, 1));
  assert.match(pairingCode, PAIRING_CODE_PATTERN);
  assert.ok(Date.parse(expiresAt) > Date.now());
  const outcome = await servers.created[0]!.options.devices.pair(pairingCode, 'Phone');
  assert.equal(outcome.status, 'paired');
  if (outcome.status !== 'paired') return;
  const secret = outcome.cookieValue.slice(outcome.cookieValue.indexOf('.') + 1);
  const stored = JSON.stringify(await persisted());
  assert.equal(stored.includes(secret), false, 'the device secret is never persisted');
  assert.equal(stored.includes(pairingCode), false, 'the pairing code is never persisted');
  const listed = await status();
  assert.equal(listed.revision, 2);
  assert.deepEqual(listed.devices.map(({ deviceId, label }) => ({ deviceId, label })), [{ deviceId: outcome.deviceId, label: 'Phone' }]);
  assert.equal(JSON.stringify(listed).includes('tokenHash'), false);
  assert.ok(servers.created[0]!.options.devices.authenticate(`__Host-native-ai-device=${outcome.cookieValue}`));
  await assert.rejects(runtime.facade.command(command('revoke_remote_device', { deviceId: outcome.deviceId }, 1)), /revision/u);
  assert.deepEqual(await runtime.facade.command(command('revoke_remote_device', { deviceId: outcome.deviceId }, 2)), { acceptedRevision: 3 });
  assert.deepEqual(servers.created[0]!.closedStreams, [outcome.deviceId]);
  assert.equal(servers.created[0]!.options.devices.authenticate(`__Host-native-ai-device=${outcome.cookieValue}`), undefined);
  assert.deepEqual((await status()).devices, []);
  await assert.rejects(runtime.facade.command(command('revoke_remote_device', { deviceId: outcome.deviceId }, 3)), /not paired/u);
});

test('changing the owner or tailnet host revokes every paired device', async (t) => {
  const { runtime, servers, status } = await setup(t);
  await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  const { pairingCode } = await runtime.facade.command(command('create_remote_pairing_code', {}, 1));
  await servers.created[0]!.options.devices.pair(pairingCode, 'Phone');
  assert.equal((await status()).devices.length, 1);
  await runtime.facade.command(command('configure_remote_control', { ...ENABLE, ownerLogin: 'other@example.com' }, 2));
  assert.deepEqual((await status()).devices, []);
  assert.equal(servers.created[0]!.closed, true, 'the previous listener is replaced');
  assert.equal(servers.created.length, 2);
});

for (const [change, next] of [
  ['a new owner and host', { ...ENABLE, ownerLogin: 'other@example.com', tailnetHost: 'other.example-tailnet.ts.net' }],
  ['disabling remote control', { ...ENABLE, enabled: false }],
] as const) {
  test(`a pairing still in flight when the owner saves ${change} stores no device`, async (t) => {
    const { runtime, servers, status, persisted } = await setup(t);
    await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
    const { pairingCode } = await runtime.facade.command(command('create_remote_pairing_code', {}, 1));
    const saved = runtime.facade.command(command('configure_remote_control', next, 1));
    const outcome = await servers.created[0]!.options.devices.pair(pairingCode, 'Phone');

    assert.deepEqual(await saved, { acceptedRevision: 2, state: next.enabled ? 'running' : 'stopped' });
    assert.deepEqual(outcome, { status: 'invalid' });
    assert.deepEqual((await status()).devices, []);
    assert.deepEqual((await persisted()).devices, []);
    assert.equal((await persisted()).revision, 2, 'the owner\'s next save is not made stale');
  });
}

test('the desktop refuses to show a pairing code once the device list is full', async (t) => {
  const devices = Array.from({ length: REMOTE_MAX_DEVICES }, (_, index) => ({
    deviceId: `device-${index.toString(16).padStart(32, '0')}`, label: `Device ${index}`, tokenHash: 'a'.repeat(64),
    pairedAt: '2026-01-01T00:00:00.000Z',
  }));
  const { runtime, status } = await setup(t, { seed: JSON.stringify({ revision: 4, configuration: ENABLE, devices }) });
  assert.equal((await status()).state, 'running');
  await assert.rejects(runtime.facade.command(command('create_remote_pairing_code', {}, 4)), /device limit reached; revoke a paired device/u);
  await runtime.facade.command(command('revoke_remote_device', { deviceId: devices[0]!.deviceId }, 4));
  const { pairingCode } = await runtime.facade.command(command('create_remote_pairing_code', {}, 5));
  assert.match(pairingCode, PAIRING_CODE_PATTERN);
});

test('a disabled configuration may leave the owner and host blank, while an enabled one may not', async (t) => {
  const { runtime, status, dir } = await setup(t);
  await saveRemoteSettings(dir, DEFAULT_REMOTE_SETTINGS);
  assert.deepEqual(await loadRemoteSettings(dir), DEFAULT_REMOTE_SETTINGS);
  // The desktop window's commands reach remote control through the dispatch that validates them.
  const configure = (payload: typeof ENABLE, revision: number) =>
    createDispatchCore(runtime.facade, TEST_ROOTS)
      .dispatchCommand(command('configure_remote_control', payload, revision));
  await configure(ENABLE, 0);
  assert.deepEqual(await configure({ ...ENABLE, enabled: false, ownerLogin: '', tailnetHost: '' }, 1), {
    acceptedRevision: 2, state: 'stopped',
  });
  assert.equal((await status()).enabled, false);
  await assert.rejects(configure({ ...ENABLE, ownerLogin: '' }, 2), /ownerLogin must be a tailnet login/u);
  await assert.rejects(configure({ ...ENABLE, tailnetHost: '' }, 2), /tailnetHost must be a lower-case/u);
  await assert.rejects(configure({ ...ENABLE, enabled: false, ownerLogin: 'x'.repeat(257) }, 2),
    /ownerLogin must be a string of at most 256 characters/u);
});

test('an enabled configuration restarts its listener on launch and closes it on shutdown', async (t) => {
  const seed = JSON.stringify({ revision: 4, configuration: ENABLE, devices: [] });
  const { runtime, servers, status } = await setup(t, { seed });
  assert.equal(servers.created[0]?.port, 48_000);
  assert.equal((await status()).state, 'running');
  await runtime.close();
  assert.equal(servers.created[0]!.closed, true);
});

test('a listener failure is reported sanitized and leaves remote control stopped', async (t) => {
  const { runtime, status } = await setup(t, { failListen: true });
  const result = await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  assert.equal(result.state, 'failed');
  assert.doesNotMatch(result.detail ?? '', /Users/u);
  assert.equal((await status()).state, 'failed');
  await assert.rejects(runtime.facade.command(command('create_remote_pairing_code', {}, 1)), /not running/u);
});

test('a loose or linked settings file is refused', async (t) => {
  const seed = JSON.stringify({ revision: 4, configuration: ENABLE, devices: [] });
  const loose = await setup(t, { seed, prepare: (path) => chmod(path, 0o644) });
  const linked = await setup(t, {
    prepare: async (path) => {
      await writeFile(`${path}.planted`, seed, { mode: 0o600 });
      await symlink(`${path}.planted`, path);
    },
  });
  for (const { servers, status } of [loose, linked]) {
    assert.equal((await status()).state, 'failed');
    assert.equal(servers.created.length, 0);
  }
});

test('a settings file with a duplicate key, a malformed device digest or a repeated device is refused', async (t) => {
  const device = {
    deviceId: `device-${'0'.repeat(32)}`, label: 'Phone', tokenHash: 'a'.repeat(64),
    pairedAt: '2026-01-01T00:00:00.000Z',
  };
  const settings = (devices: unknown[]) => JSON.stringify({ revision: 4, configuration: ENABLE, devices });
  for (const seed of [
    settings([]).replace('"revision":4', '"revision":4,"revision":5'),
    settings([{ ...device, tokenHash: 'A'.repeat(64) }]),
    settings([device, device]),
  ]) {
    const { servers, status } = await setup(t, { seed });
    assert.equal((await status()).state, 'failed', seed);
    assert.equal(servers.created.length, 0);
  }
});

test('an unreadable settings file fails closed to disabled without starting a listener', async (t) => {
  const { servers, status } = await setup(t, { seed: '{"revision":1,"enabled":true,"port":1,"extra":true}' });
  const current = await status();
  assert.equal(current.enabled, false);
  assert.equal(current.state, 'failed');
  assert.match(current.detail ?? '', /settings/u);
  assert.equal(servers.created.length, 0);
});

// A listening loopback socket alone never establishes that the phone can reach it.
test('Turn on publishes privately before running, and Turn off withdraws its publication', async (t) => {
  const calls: string[] = [];
  const { runtime, status, servers } = await setup(t, { publish: async (port, host) => {
    calls.push(`publish:${host}:${port}`);
    return async () => { calls.push('withdraw'); };
  } });
  assert.deepEqual(calls, [], 'disabled setup publishes nothing');
  await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  assert.deepEqual(calls, [`publish:${ENABLE.tailnetHost}:${ENABLE.port}`]);
  assert.equal((await status()).state, 'running');
  await runtime.facade.command(command('configure_remote_control', { ...ENABLE, enabled: false }, 1));
  assert.equal(servers.created[0]!.closed, true);
  assert.deepEqual(calls, [`publish:${ENABLE.tailnetHost}:${ENABLE.port}`, 'withdraw']);
});

test('a private publishing failure closes the listener and prevents pairing', async (t) => {
  const { runtime, servers, status } = await setup(t, { publish: async () => {
    throw new Error('Tailscale already serves another application.');
  } });
  const result = await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  assert.equal(result.state, 'failed');
  assert.match(result.detail!, /Tailscale already serves another application/);
  assert.equal(servers.created[0]!.closed, true);
  assert.equal((await status()).state, 'failed');
  await assert.rejects(runtime.facade.command(command('create_remote_pairing_code', {}, 1)), /not running/);
});

test('pairing waits for publication and shutdown withdraws a successful route', async t => {
  let release!: () => void; const waiting = new Promise<void>(resolve => { release = resolve; });
  let withdraws = 0; let started!: () => void; const publishing = new Promise<void>(resolve => { started = resolve; });
  const { runtime, status } = await setup(t, { publish: async () => {
    started(); await waiting; return async () => { withdraws++; };
  } });
  const enabling = runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  try {
    await publishing;
    assert.notEqual((await status()).state, 'running');
    let paired = false;
    const pairing = runtime.facade.command(command('create_remote_pairing_code', {}, 1)).then(result => {
      paired = true; return result;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(paired, false, 'serialized pairing cannot issue a code before publication completes');
    release();
    await enabling;
    assert.match((await pairing).pairingCode, PAIRING_CODE_PATTERN);
  } finally { release(); }
  await runtime.close();
  assert.equal(withdraws, 1);
});

test('failed withdrawal closes the listener and can be retried without starting another one', async t => {
  let withdraws = 0;
  const { runtime, status, servers } = await setup(t, { publish: async () => async () => {
    if (++withdraws === 1) throw new Error('Tailscale did not withdraw the phone connection.');
  } });
  await runtime.facade.command(command('configure_remote_control', ENABLE, 0));
  const off = { ...ENABLE, enabled: false };
  assert.equal((await runtime.facade.command(command('configure_remote_control', off, 1))).state, 'failed');
  assert.equal(servers.created[0]!.closed, true);
  assert.equal((await status()).state, 'failed');
  assert.equal((await runtime.facade.command(command('configure_remote_control', off, 2))).state, 'stopped');
  assert.equal(withdraws, 2);
  assert.equal(servers.created.length, 1);
});
