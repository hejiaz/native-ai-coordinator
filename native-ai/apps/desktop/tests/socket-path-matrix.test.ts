// Where the browser bridge's sockets land for the homes and data roots a Mac gives the app, run on any host: the
// packaged userData path, a temporary folder reached through the /var -> /private/var link, Finder's minimal
// environment for the app and Chrome's for the native host. The app's utility and the host Chrome starts must derive
// one socket path from what each is given, and a home too long for the socket limit is named, not read as no browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import {
  BRIDGE_SOCKET_PATH_TOO_LONG, BridgeSocketPathError, NativeMessageDecoder,
  bridgeSocketPath, browserProfileSocketPath, encodeNativeMessage, startNativeMessagingBroker,
} from '@native-ai/native-bridge';
import { activateProductionBridge } from '../main/providers/browser-bridge.ts';
import { createProductionBridgeRuntime } from '../main/providers/bridge-runtime.ts';
import { utilityEnvironment } from '../main/providers/login-shell-path.ts';
import { NATIVE_AI_EXTENSION_ID, installNativeMessagingHost } from '../main/providers/native-host-install.ts';
import { safeStorage } from './safe-storage-stand-in.ts';

const PROFILE = 'browser-profile:12345678-1234-4234-8234-123456789012';
/** macOS holds a socket path in 104 bytes, its terminator included. */
const MACOS_SOCKET_PATH_BYTES = 103;
/** launchd's PATH: what an app opened from Finder, and a Chrome opened from the Dock, inherit. */
const LAUNCHD_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const packagedUserData = (home: string) => join(home, 'Library', 'Application Support', 'Native AI Coordinator');
const tooLong = (error: unknown) =>
  error instanceof BridgeSocketPathError && error.message === BRIDGE_SOCKET_PATH_TOO_LONG;

/** The profile socket a home gives the packaged app, or the error that names why it cannot have one. */
function profileSocketFor(home: string): string | Error {
  try {
    return browserProfileSocketPath(bridgeSocketPath(packagedUserData(home), home), PROFILE);
  } catch (error) {
    return error as Error;
  }
}

test('every home whose sockets fit the macOS limit gets them, and every longer home is named, on any user data path',
  () => {
    const homes = Array.from({ length: 40 }, (_, index) => `/Users/${'u'.repeat(index + 1)}`);
    const sockets = homes.map(profileSocketFor);
    const fitting = sockets.filter((socket) => typeof socket === 'string');
    assert.ok(fitting.length > 0 && fitting.length < homes.length, 'the user names span the limit');
    assert.deepEqual(sockets.slice(0, fitting.length), fitting, 'every shorter home fits');
    assert.equal(Buffer.byteLength(fitting.at(-1)!), MACOS_SOCKET_PATH_BYTES, 'the longest fitting home uses them all');
    for (const refused of sockets.slice(fitting.length)) assert.ok(tooLong(refused), String(refused));

    assert.equal(typeof profileSocketFor('/var/root'), 'string');
    assert.ok(tooLong(profileSocketFor('/private/var/folders/zz/zyxvpxvq6csfxvn_n0000000000000/T')));
    // The data root is named by a fixed-length digest, so a longer userData path never costs socket bytes.
    const home = '/Users/owner';
    assert.equal(bridgeSocketPath(join(home, 'd'), home).length,
      bridgeSocketPath(packagedUserData(`${home}${'/longer'.repeat(30)}`), home).length);
  });

/** A home of exactly `length` bytes under a short scratch folder, owner-only, removed after the test. */
async function homeOfLength(t: TestContext, length: number): Promise<string> {
  // The real path, since macOS's /tmp is itself a link to /private/tmp.
  const base = await realpath(await mkdtemp(join('/tmp', 'nsm-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  assert.ok(length > base.length + 1, `a ${length}-byte home fits under ${base}`);
  const home = join(base, 'h'.repeat(length - base.length - 1));
  await mkdir(home, { mode: 0o700 });
  assert.equal(Buffer.byteLength(home), length);
  return home;
}

/** The native host's broker on `socketPath`, given one profile's hello as the extension sends it. */
async function hostGreeted(t: TestContext, socketPath: string) {
  const browserInput = new PassThrough();
  const broker = await startNativeMessagingBroker({
    socketPath, installationKey: async () => undefined, browserInput, browserOutput: new PassThrough(),
  });
  t.after(() => broker.close());
  browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: PROFILE },
    'fromChrome'));
}

async function accepts(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path, () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { resolve(false); });
  });
}

async function until(probe: () => Promise<boolean>, what: string): Promise<void> {
  for (const deadline = Date.now() + 30_000; !await probe();) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
}

/** The length of the longest home whose sockets fit: their names add a folder, the root digest and a profile digest. */
const LONGEST_HOME = MACOS_SOCKET_PATH_BYTES
  - (Buffer.byteLength(browserProfileSocketPath(bridgeSocketPath('/data', 'h'), PROFILE)) - 'h'.length);

test('the host binds a profile socket at exactly the 103-byte limit', async (t) => {
  const home = await homeOfLength(t, LONGEST_HOME);
  const socketPath = bridgeSocketPath(packagedUserData(home), home);
  const profileSocket = browserProfileSocketPath(socketPath, PROFILE);
  assert.equal(Buffer.byteLength(profileSocket), MACOS_SOCKET_PATH_BYTES);
  await hostGreeted(t, socketPath);
  await until(() => accepts(profileSocket), 'the profile socket');
});

test('the reason a home is too long names the longest home whose sockets fit, which the owner can change', () => {
  assert.match(BRIDGE_SOCKET_PATH_TOO_LONG, new RegExp(`home folder path of at most ${LONGEST_HOME} bytes`));
  assert.equal(typeof profileSocketFor(`/${'u'.repeat(LONGEST_HOME - 1)}`), 'string');
  assert.ok(tooLong(profileSocketFor(`/${'u'.repeat(LONGEST_HOME)}`)));
});

test('a home too long for the sockets is named by the app\'s browser detection, not read as no browser connected',
  async (t) => {
    const home = await homeOfLength(t, 60);
    const inherited = process.env.HOME;
    t.after(() => { if (inherited === undefined) delete process.env.HOME; else process.env.HOME = inherited; });
    process.env.HOME = home;
    const runtime = createProductionBridgeRuntime(packagedUserData(home), {} as never,
      { status: 'ready', value: { installationKey: 'unused' } });
    await assert.rejects(runtime.identifyAccounts([]), tooLong);
  });

/**
 * The app's side, as packaged: main creates the bridge key and installs the native host for an app executable that,
 * like the packaged app, runs the main-process entry's host mode (here under Node, with the Electron stand-in).
 */
async function installedApp(base: string, manifestHome: string, userData: string) {
  const bridge = await activateProductionBridge(userData, safeStorage);
  assert.equal(bridge.status, 'ready');
  const runner = join(base, 'host-mode.mjs');
  await writeFile(runner, [
    `import { registerHooks } from 'node:module';`,
    `const standIn = ${JSON.stringify(new URL('./electron-stand-in.ts', import.meta.url).href)};`,
    `registerHooks({ resolve: (specifier, context, next) =>`,
    `  specifier === 'electron' ? { url: standIn, shortCircuit: true } : next(specifier, context) });`,
    `const { app } = await import(standIn);`,
    `app.exit = (code) => process.exit(code);`,
    `const hostMode = ${JSON.stringify(new URL('../main/providers/native-host-mode.ts', import.meta.url).href)};`,
    `if (!(await import(hostMode)).runAsNativeHostIfRequested(process.argv)) process.exit(2);`,
  ].join('\n'));
  await mkdir(join(base, 'app'));
  const appExecutable = join(base, 'app', 'Native AI Coordinator');
  await writeFile(appExecutable, `#!/bin/sh\nexec '${process.execPath}' '${runner}' "$@"\n`, { mode: 0o700 });
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux';
  const installed = await installNativeMessagingHost({
    platform, browser: 'chrome', homeDir: manifestHome, userDataDir: userData, appExecutable,
  });
  return { installationKey: bridge.status === 'ready' ? bridge.value.installationKey : '', ...installed };
}

/**
 * Chrome's side: the native host its manifest names, started as Chrome starts it, with Chrome's environment and the
 * caller's origin as its argument, greeted by one profile's extension that answers each identify as signed out.
 */
async function hostChromeStarted(t: TestContext, manifestPath: string, env: Record<string, string>) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { path: string };
  const host = spawn(manifest.path, [`chrome-extension://${NATIVE_AI_EXTENSION_ID}/`],
    { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  host.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });
  t.after(async () => {
    if (host.exitCode === null && host.signalCode === null) {
      host.stdin.end();
      await Promise.race([once(host, 'exit'), new Promise((resolve) => { setTimeout(resolve, 5_000).unref(); })]);
      host.kill('SIGKILL');
    }
  });
  const decoder = new NativeMessageDecoder('toChrome');
  host.stdout.on('data', (chunk: Buffer) => {
    for (const request of decoder.push(chunk) as Array<{ requestId: string; binding: { providerOrigin: string } }>) {
      host.stdin.write(encodeNativeMessage({ requestId: request.requestId, status: 'ok', value: {
        browserProfileId: PROFILE, providerOrigin: request.binding.providerOrigin, accountId: null,
        reason: 'not signed in',
      } }, 'fromChrome'));
    }
  });
  host.stdin.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: PROFILE },
    'fromChrome'));
  return { host, stderr: () => stderr };
}

/** The utility's side: its own process, forked with its environment, asked which browser accounts it can reach. */
async function utilityIdentifies(userData: string, environment: Record<string, string>, installationKey: string) {
  const script = [
    `const { createProductionBridgeRuntime } = await import(${JSON.stringify(
      new URL('../main/providers/bridge-runtime.ts', import.meta.url).href)});`,
    `const runtime = createProductionBridgeRuntime(process.env.NATIVE_AI_USER_DATA_DIR, {},`,
    `  { status: 'ready', value: { installationKey: ${JSON.stringify(installationKey)} } });`,
    `process.stdout.write(JSON.stringify(await runtime.identifyAccounts()));`,
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script],
    { env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk; });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, stderr);
  assert.equal(environment.NATIVE_AI_USER_DATA_DIR, userData);
  return JSON.parse(stdout) as Array<{ browserProfileId?: string; state: string }>;
}

/**
 * Installs the app for `userData`, its Chrome manifest under `manifestHome`, starts the host as Chrome would with
 * `home` as its home, and asks the utility, forked as a Finder launch forks it with the same home, what it reaches.
 */
async function utilityReachesChromeHost(
  t: TestContext, base: string, paths: { home: string; manifestHome: string; userData: string },
) {
  const { home, manifestHome, userData } = paths;
  const app = await installedApp(base, manifestHome, userData);
  const launcher = await readFile(app.launcherPath, 'utf8');
  assert.doesNotMatch(launcher, /\$@|\$\*/, 'Chrome\'s own arguments never reach the app');
  const chrome = await hostChromeStarted(t, app.manifestPath, { HOME: home, PATH: LAUNCHD_PATH });
  const profileSocket = browserProfileSocketPath(bridgeSocketPath(userData, home), PROFILE);
  await until(async () => {
    if (chrome.host.exitCode !== null) throw new Error(`the host exited: ${chrome.stderr()}`);
    return accepts(profileSocket);
  }, 'the host Chrome started to serve its profile');

  // A Finder launch gives the app launchd's environment, and main forks the utility from it: of that environment,
  // only the home and the data root name the sockets.
  const finder = { HOME: home, PATH: LAUNCHD_PATH, USER: 'owner', TMPDIR: `${tmpdir()}/` };
  const outcomes = await utilityIdentifies(userData, utilityEnvironment(finder, userData, undefined),
    app.installationKey);
  assert.ok(outcomes.length > 0);
  for (const outcome of outcomes) assert.deepEqual([outcome.browserProfileId, outcome.state], [PROFILE, 'signed_out']);
}

test('the utility reaches the host Chrome starts, with a home at the limit and a data root under a linked folder',
  async (t) => {
    // As under macOS's /var/folders: the path the app is given runs through a link, and its real path is longer.
    const base = await realpath(await mkdtemp(join('/tmp', 'nsm-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    await mkdir(join(base, 'private', 'var', 'folders'), { recursive: true });
    await symlink(join(base, 'private', 'var'), join(base, 'var'));
    const folder = join(base, 'var', 'folders');
    const home = join(folder, 'h'.repeat(LONGEST_HOME - folder.length - 1));
    await mkdir(home, { mode: 0o700 });
    assert.equal(Buffer.byteLength(home), LONGEST_HOME);
    assert.ok(Buffer.byteLength(await realpath(home)) > LONGEST_HOME, 'only the path as given fits');
    await utilityReachesChromeHost(t, base, { home, manifestHome: home, userData: packagedUserData(home) });
  });

test('on a Mac, the utility reaches the host Chrome starts at the packaged userData path under the real home',
  { skip: process.platform !== 'darwin' ? 'NOT_RUN: needs macOS'
    : !process.env.NATIVE_AI_REAL_HOME_SOCKETS && 'NOT_RUN: set NATIVE_AI_REAL_HOME_SOCKETS=1 to bind under the home' },
  async (t) => {
    // The sockets live under the real home; the data root and Chrome's manifest stay apart from an installed app's.
    const base = await realpath(await mkdtemp(join(tmpdir(), 'nsm-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    const userData = `${packagedUserData(homedir())} socket check`;
    t.after(() => rm(userData, { recursive: true, force: true }));
    await utilityReachesChromeHost(t, base, { home: homedir(), manifestHome: base, userData });
  });
