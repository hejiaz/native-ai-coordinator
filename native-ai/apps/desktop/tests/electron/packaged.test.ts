// The packaged app's binary as built: its fuses as Forge flipped them, Node mode refused, and its windowless
// native-host mode speaking Chromium's framing. NATIVE_AI_PACKAGED_APP names the packaged executable (on macOS
// `<bundle>.app/Contents/MacOS/<productName>`); without it each test skips with a NOT_RUN note.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import {
  NativeMessageDecoder, bridgeSocketPath, browserProfileSocketPath, browserProfileSockets, createInstallationKey,
  encodeNativeMessage, extensionFolder, invokeBrowserProfile, nativeHostConfigPath,
} from '@native-ai/native-bridge';
import { ELECTRON_PATH } from './electron-harness.ts';
import { publishedExtensionBuild } from '@native-ai/native-bridge';

const PACKAGED_APP = process.env.NATIVE_AI_PACKAGED_APP;
const NOT_RUN = PACKAGED_APP && existsSync(PACKAGED_APP) ? false
  : 'NOT_RUN: NATIVE_AI_PACKAGED_APP names no packaged app executable';
const PROFILE = 'browser-profile:12345678-1234-4234-8234-123456789012';
/** The fuse wire holds each fuse as the character '1' (enabled) or '0' (disabled). */
const ENABLED = '1'.charCodeAt(0);
const DISABLED = '0'.charCodeAt(0);
/** Linux has no display here; macOS runs the binary as Finder would. */
const HEADLESS = process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox'] : [];
/**
 * The app on Linux starts Chromium's sandbox before it reads its arguments, so a host whose SUID sandbox helper is not
 * configured aborts it there before any refusal, as GitHub's ubuntu-26.04 runner does (seen 2026-10-24).
 */
const NO_SANDBOX = process.platform === 'linux' ? ['--no-sandbox'] : [];

test('the packaged binary carries exactly the fuses the Forge config flips', { skip: NOT_RUN }, async () => {
  const { plugins } = createRequire(import.meta.url)('../../forge.config.cjs') as {
    plugins: Array<{ name: string; config: Record<string, unknown> }>;
  };
  const { version: _version, ...fuses } = plugins.find(({ name }) => name === '@electron-forge/plugin-fuses')!.config;
  const wire = await getCurrentFuseWire(PACKAGED_APP!) as Record<string, unknown>;
  for (const [option, enabled] of Object.entries(fuses)) {
    assert.equal(wire[option], enabled ? ENABLED : DISABLED, FuseV1Options[Number(option)]);
  }
  assert.equal(wire[FuseV1Options.RunAsNode], DISABLED);
});

/**
 * What the binary at `executable` does when asked to run as Node: as Node it prints the marker and ignores the
 * arguments after `--`; as the app it reads them as a native-host launch with a relative config, which it refuses.
 * The request carries no display switches: Node refuses them as bad options before running any code, and the app's
 * native-host mode reads its arguments before it needs a display. Only the app is given `switches`.
 */
function runAsNode(executable: string, switches: readonly string[] = []) {
  return spawnSync(executable, [...switches, '-e', 'process.stdout.write("ran as node")', '--',
    '--native-messaging-host', '--config', 'relative-host.json'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60_000,
  });
}

test('the packaged binary refuses to run as Node, which an unfused Electron allows', { skip: NOT_RUN }, (t) => {
  if (ELECTRON_PATH && existsSync(ELECTRON_PATH)) {
    assert.equal(runAsNode(ELECTRON_PATH).stdout, 'ran as node', 'the same request runs code in an unfused Electron');
  } else {
    t.diagnostic('NOT_RUN: the unfused control needs ELECTRON_PATH');
  }
  const packaged = runAsNode(PACKAGED_APP!, NO_SANDBOX);
  assert.doesNotMatch(packaged.stdout, /ran as node/);
  assert.equal(packaged.status, 1, packaged.stderr);
  assert.match(packaged.stderr, /native-ai-native-host: usage: --native-messaging-host --config/);
});

/** The packaged binary in native-host mode, started as the installed launcher starts it, on a short home. */
async function packagedHost(t: TestContext) {
  const base = await realpath(await mkdtemp(join('/tmp', 'npk-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'h');
  const root = join(base, 'data');
  await mkdir(home, { mode: 0o700 });
  await mkdir(join(root, 'native-bridge'), { recursive: true, mode: 0o700 });
  const key = createInstallationKey();
  await writeFile(nativeHostConfigPath(root), JSON.stringify({ schemaVersion: 3, publicKey: key.publicKey }),
    { mode: 0o600 });
  const argv = [...HEADLESS, '--native-messaging-host', '--config', nativeHostConfigPath(root)];
  const host = spawn(PACKAGED_APP!, argv,
    { env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  host.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  t.after(() => { if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL'); });
  return { host, key, root, socketPath: bridgeSocketPath(root, home), stderr: () => stderr };
}

async function until<T>(probe: () => Promise<T | undefined>, what: string): Promise<T> {
  for (const deadline = Date.now() + 60_000; ;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
}

test('the packaged native host publishes its bundled extension and relays an identify over Chromium\'s framing',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { host, key, root, socketPath, stderr } = await packagedHost(t);
    // A packaged host first publishes the extension its bundle ships; the extension's hello names that build.
    const build = await until(async () => {
      if (host.exitCode !== null) throw new Error(`the host exited: ${stderr()}`);
      return publishedExtensionBuild(extensionFolder(root));
    }, 'the published extension');
    const decoder = new NativeMessageDecoder('toChrome');
    host.stdout.on('data', (chunk: Buffer) => {
      for (const request of decoder.push(chunk) as Array<{ requestId: string; binding: { providerOrigin: string } }>) {
        host.stdin.write(encodeNativeMessage({ requestId: request.requestId, status: 'ok', value: {
          browserProfileId: PROFILE, providerOrigin: request.binding.providerOrigin, accountId: null,
          reason: 'not signed in',
        } }, 'fromChrome'));
      }
    });
    // Chrome runs the manifest published with that build, whose version the hello names.
    const { version } = JSON.parse(await readFile(join(extensionFolder(root), 'manifest.json'), 'utf8')) as {
      version: string;
    };
    host.stdin.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: PROFILE, build, version },
      'fromChrome'));
    const profileSocket = browserProfileSocketPath(socketPath, PROFILE);
    await until(async () => (await browserProfileSockets(socketPath)).includes(profileSocket) || undefined,
      'the profile socket');
    const result = await invokeBrowserProfile(profileSocket, key.privateKey, {
      requestId: 'bridge:packaged-1', operation: 'identify', binding: { providerOrigin: 'https://claude.ai' },
      payload: {},
    });
    assert.deepEqual(result, { status: 'ok', value: {
      browserProfileId: PROFILE, providerOrigin: 'https://claude.ai', accountId: null, reason: 'not signed in',
    } });
    host.stdin.end();
    const [code] = await once(host, 'exit');
    assert.equal(code, 0, stderr());
  });
