import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

import { browserProfileSockets } from '../src/broker.ts';
import {
  BRIDGE_SOCKET_PATH_TOO_LONG, BridgeSocketPathError, MAX_UNIX_SOCKET_PATH_BYTES, assertProfileSocketsFit,
  bridgeSocketPath, browserProfileSocketPath, hostDataRoot, installationKeyPath, launcherPath, nativeHostConfigPath,
} from '../src/host-layout.ts';
import { hostConfigArgument } from '../src/native-host.ts';

const PROFILE = 'browser-profile:12345678-1234-4234-8234-123456789012';
const tooLong = (error: unknown) =>
  error instanceof BridgeSocketPathError && error.message === BRIDGE_SOCKET_PATH_TOO_LONG;

test('a home whose profile sockets would exceed the Unix socket limit is reported by name, before anything listens',
  async () => {
    // Each profile socket adds a fixed digest suffix, so whether a home fits depends on the home alone.
    const fits = `/${'h'.repeat(41)}`;
    const base = bridgeSocketPath('/data/root', fits);
    assert.equal(Buffer.byteLength(browserProfileSocketPath(base, PROFILE)), MAX_UNIX_SOCKET_PATH_BYTES);
    assert.equal(MAX_UNIX_SOCKET_PATH_BYTES, 103);
    assertProfileSocketsFit(base);

    const over = bridgeSocketPath('/data/root', `${fits}x`);
    assert.throws(() => assertProfileSocketsFit(over), tooLong);
    assert.throws(() => browserProfileSocketPath(over, PROFILE), tooLong);
    // The app's search for served profiles names the reason, rather than reading as an extension not connected.
    await assert.rejects(browserProfileSockets(over), tooLong);
  });

test('the bridge files of a data root live in its one bridge folder', () => {
  assert.equal(nativeHostConfigPath('/data/root'), '/data/root/native-bridge/host.json');
  assert.equal(installationKeyPath('/data/root'), '/data/root/native-bridge/installation-key.bin');
  assert.equal(launcherPath('/data/root'), '/data/root/native-bridge/native-host-launcher');
  assert.equal(hostDataRoot(nativeHostConfigPath('/data/root')), '/data/root');
});

test('a native host takes exactly --config and an absolute path, and nothing else', () => {
  assert.equal(hostConfigArgument(['--config', '/data/root/native-bridge/host.json'], 'entry'),
    '/data/root/native-bridge/host.json');
  for (const args of [
    [], ['--config'], ['--config', 'native-bridge/host.json'], ['--config', '/a/host.json', 'chrome-extension://x/'],
    ['--other', '/a/host.json'], ['/a/host.json'],
  ]) {
    assert.throws(() => hostConfigArgument(args, 'entry'),
      /^Error: usage: entry --config \/absolute\/private\/host\.json$/, args.join(' '));
  }
});

test('the package entry has no default config: without --config it names its usage and exits', async () => {
  const child = spawn(process.execPath, [new URL('../src/native-host-entry.ts', import.meta.url).pathname],
    { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.match(stderr, /usage: native-ai-native-host --config \/absolute\/private\/host\.json/);
});
