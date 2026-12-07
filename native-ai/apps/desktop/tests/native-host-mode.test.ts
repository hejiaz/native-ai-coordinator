// The main process's two launch modes on macOS, run against stand-ins for Electron and, in the native-host mode, for
// spawn and the host itself. While the browser keeps the windowless host running, Launch Services counts it as the
// app: so the host never activates and hands an app open to a new desktop instance of its bundle, and the desktop app
// stays single, showing its window to every later launch.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  BrowserWindow, app, calls, forks, ipcHandlers, paths, protocolHandlers, standIn,
} from './electron-stand-in.ts';

const BUNDLE = '/Applications/Native AI Coordinator.app';
const EXECUTABLE = `${BUNDLE}/Contents/MacOS/Native AI Coordinator`;
const CONFIG = '/Users/owner/Library/Application Support/Native AI Coordinator/native-bridge/host.json';

/** What the native-host mode started: each spawn with its arguments, and each host it ran. */
const started = { spawned: [] as unknown[][], hosts: [] as unknown[][] };
Object.assign(globalThis, { nativeHostModeStarted: started });
const moduleOf = (source: string) => `data:text/javascript,${encodeURIComponent(source)}`;
const HOST_MODE_STAND_INS: Record<string, string> = {
  'node:child_process': moduleOf(`import { EventEmitter } from 'node:events';
    export function spawn(...args) {
      globalThis.nativeHostModeStarted.spawned.push(args);
      const unref = () => { globalThis.nativeHostModeStarted.spawned.push(['unref']); };
      return Object.assign(new EventEmitter(), { unref });
    }`),
  // The host itself is a stand-in; the data root its config names is the bridge's own layout.
  '@native-ai/native-bridge': moduleOf(`export async function runNativeMessagingHost(...args) {
      globalThis.nativeHostModeStarted.hosts.push(args);
    }
    export { hostDataRoot } from ${JSON.stringify(import.meta.resolve('@native-ai/native-bridge'))};`),
};
const ELECTRON = new URL('./electron-stand-in.ts', import.meta.url).href;
registerHooks({
  resolve: (specifier, context, nextResolve) => {
    if (specifier === 'electron') return { url: ELECTRON, shortCircuit: true };
    const standInUrl = context.parentURL?.endsWith('/main/providers/native-host-mode.ts')
      ? HOST_MODE_STAND_INS[specifier] : undefined;
    return standInUrl ? { url: standInUrl, shortCircuit: true } : nextResolve(specifier, context);
  },
});

/** Sets a property of `process` for the rest of the test. */
function processAs(t: TestContext, key: 'platform' | 'execPath', value: string): void {
  const original = Object.getOwnPropertyDescriptor(process, key)!;
  Object.defineProperty(process, key, { ...original, value });
  t.after(() => { Object.defineProperty(process, key, original); });
}

/** The main-process entry as a launch of its own: a module instance that runs its start again. */
const launch = (name: string) => new URL(`../main/electron-entry.ts?launch=${name}`, import.meta.url).href;

async function until(probe: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 10_000; !probe();) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

/**
 * A temporary home for a desktop launch on macOS: the values the bundler defines for the main-process entry, the
 * CommonJS directory it is built to run in beside the renderer folder it serves app:// from, and a login shell that
 * answers at once (its PATH is not what these tests are about).
 */
async function desktopHome(t: TestContext): Promise<string> {
  processAs(t, 'platform', 'darwin');
  const home = await mkdtemp(join(tmpdir(), 'native-ai-host-mode-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const shell = join(home, 'login-shell');
  await writeFile(shell, '#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n', { mode: 0o755 });
  const inheritedShell = process.env.SHELL;
  t.after(() => {
    if (inheritedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = inheritedShell;
  });
  process.env.SHELL = shell;
  Object.assign(globalThis, {
    __dirname: join(home, 'build'), MAIN_WINDOW_VITE_DEV_SERVER_URL: undefined, MAIN_WINDOW_VITE_NAME: 'main_window',
    NATIVE_AI_UPDATE_FEED_URL: '',
  });
  // The home is $HOME, as the keychain and the bridge's sockets read it; Electron's own reads the account's home.
  const inheritedHome = process.env.HOME;
  t.after(() => { process.env.HOME = inheritedHome; });
  process.env.HOME = home;
  Object.assign(paths, { home: join(home, 'account-home'), userData: join(home, 'app-data') });
  return home;
}

test('on macOS the native host never activates, and an app open that reaches it starts a new instance of its bundle',
  async (t) => {
    processAs(t, 'platform', 'darwin');
    processAs(t, 'execPath', EXECUTABLE);
    t.after(() => {
      app.removeAllListeners(); calls.length = 0; started.spawned.length = 0;
      delete paths.userData; delete paths.sessionData;
    });
    const { runAsNativeHostIfRequested } = await import('../main/providers/native-host-mode.ts');
    // The app's own userData is the desktop's data root, the one the host's config lives under.
    const desktopData = dirname(dirname(CONFIG));
    paths.userData = desktopData;
    const exitListeners = process.listeners('exit');

    assert.equal(runAsNativeHostIfRequested([EXECUTABLE, '--native-messaging-host', '--config', CONFIG]), true);
    assert.deepEqual(calls[0], ['setActivationPolicy', 'prohibited'], 'it never shows in the Dock or takes focus');
    assert.deepEqual(started.hosts, [[CONFIG, undefined]]);
    assert.equal(calls.some(([name]) => name === 'requestSingleInstanceLock'), false,
      'the host never holds the desktop app\'s single-instance lock');
    const profile = paths.userData!;
    assert.ok(profile.startsWith(join(tmpdir(), 'native-ai-native-host-')) && profile !== desktopData &&
      paths.sessionData === profile, 'it runs on a throwaway profile of its own, off the desktop app\'s');
    assert.equal(existsSync(profile), true);
    for (const atExit of process.listeners('exit').filter((listener) => !exitListeners.includes(listener))) {
      atExit(0);
    }
    assert.equal(existsSync(profile), false, 'the profile goes with the host process');
    assert.deepEqual(started.spawned, []);

    // Launch Services makes this host a foreground app on every open that reaches it: it becomes active on a plain
    // open, while a background open (`open -g`) arrives as a reopen or a document alone. Each leaves the Dock again, or
    // the account sees two app icons.
    // Only a reopen opens a desktop instance: a plain open fires both did-become-active and activate.
    for (const event of ['did-become-active', 'open-file', 'activate'] as const) {
      calls.length = 0;
      app.emit(event, { preventDefault() {} }, '/Users/owner/notes.txt');
      assert.deepEqual(calls.filter(([name]) => name === 'setActivationPolicy'),
        [['setActivationPolicy', 'prohibited']], `${event} takes the host out of the Dock again`);
      if (event !== 'activate') assert.deepEqual(started.spawned, [], `${event} opens no desktop instance`);
    }

    // Opening the app while the browser keeps this host running reaches the host as a reopen.
    assert.deepEqual(started.spawned, [
      ['/usr/bin/open', ['-n', BUNDLE, '--args', `--user-data-dir=${dirname(dirname(CONFIG))}`],
        { detached: true, stdio: 'ignore' }], ['unref'],
    ]);
  });

test('the native host opens a new desktop instance only of the macOS bundle it runs from, on the data root it serves',
  async () => {
    const { desktopAppOpenCommand } = await import('../main/providers/native-host-mode.ts');
    const root = dirname(dirname(CONFIG));
    assert.deepEqual(desktopAppOpenCommand(EXECUTABLE, CONFIG), {
      command: '/usr/bin/open', args: ['-n', BUNDLE, '--args', `--user-data-dir=${root}`],
    });
    for (const executable of ['/usr/local/bin/electron', '/Applications/X.app/Contents/Frameworks/X Helper', 'relative/X.app/Contents/MacOS/X']) {
      assert.equal(desktopAppOpenCommand(executable, CONFIG), undefined, executable);
    }
    assert.throws(() => desktopAppOpenCommand('/Applications/X.app/Contents/MacOS/X', '/tmp/host.json'), /data root/);
  });

test('a packaged host runs from its bundle, publishing the extension that bundle ships', async (t) => {
  processAs(t, 'platform', 'darwin');
  processAs(t, 'execPath', EXECUTABLE);
  const resources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  Object.defineProperty(process, 'resourcesPath', { value: `${BUNDLE}/Contents/Resources`, configurable: true });
  app.isPackaged = true;
  t.after(() => {
    app.isPackaged = false;
    if (resources) Object.defineProperty(process, 'resourcesPath', resources);
    else delete (process as { resourcesPath?: string }).resourcesPath;
    app.removeAllListeners();
    calls.length = 0;
  });
  const { runAsNativeHostIfRequested } = await import('../main/providers/native-host-mode.ts');
  started.hosts.length = 0;
  assert.equal(runAsNativeHostIfRequested([EXECUTABLE, '--native-messaging-host', '--config', CONFIG]), true);
  assert.deepEqual(started.hosts, [
    [CONFIG, { executable: EXECUTABLE, extensionDirectory: `${BUNDLE}/Contents/Resources/extension` }],
  ]);
});

test('an application quit cannot end the native host while its browser owns the connection', async (t) => {
  processAs(t, 'platform', 'darwin');
  processAs(t, 'execPath', EXECUTABLE);
  t.after(() => { app.removeAllListeners(); calls.length = 0; started.spawned.length = 0; });
  const { runAsNativeHostIfRequested } = await import('../main/providers/native-host-mode.ts');
  started.hosts.length = 0;
  assert.equal(runAsNativeHostIfRequested([EXECUTABLE, '--native-messaging-host', '--config', CONFIG]), true);

  const capture = JSON.parse(await readFile(new URL('./fixtures/native-host-quit.json', import.meta.url), 'utf8')) as {
    quitRequests: Array<{ received: string; accepted: string }>;
  };
  // Replay each captured AppKit quit at Electron's cancellable lifecycle boundary. The connection's own shutdown
  // remains in the native host; these independent application requests cannot replace it or open a desktop.
  for (const request of capture.quitRequests) {
    assert.match(request.received, /Handling Quit AppleEvent$/);
    assert.match(request.accepted, /replyToApplicationShouldTerminate:YES$/);
    let prevented = false;
    app.emit('before-quit', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, 'the browser-owned host must decline an unrelated application quit');
  }
  assert.deepEqual(started.hosts, [[CONFIG, undefined]]);
  assert.deepEqual(started.spawned, []);
  assert.equal(calls.some(([name]) => name === 'quit' || name === 'exit'), false);
});

test('an ordinary launch is the desktop app, and a malformed host launch exits without running a host', async (t) => {
  processAs(t, 'platform', 'darwin');
  t.after(() => { calls.length = 0; });
  const { runAsNativeHostIfRequested } = await import('../main/providers/native-host-mode.ts');
  started.hosts.length = 0;
  assert.equal(runAsNativeHostIfRequested([EXECUTABLE]), false);
  assert.deepEqual(calls, []);
  assert.equal(app.listenerCount('before-quit'), 0, 'ordinary desktop quit remains owned by its lifecycle');
  t.mock.method(process.stderr, 'write', () => true);
  assert.equal(runAsNativeHostIfRequested([EXECUTABLE, '--native-messaging-host', '--config', 'host.json']), true);
  assert.deepEqual(calls, [['exit', 1]]);
  assert.deepEqual(started.hosts, []);
});

test('a desktop launch refused the single-instance lock quits, and the one holding it answers every later launch',
  async (t) => {
    calls.length = 0;
    t.after(() => { app.removeAllListeners('second-instance'); calls.length = 0; standIn.singleInstance = true; });
    const { holdDesktopInstance } = await import('../main/providers/native-host-mode.ts');
    const later: string[] = [];

    standIn.singleInstance = false;
    assert.equal(holdDesktopInstance(() => { later.push('refused'); }), false);
    assert.deepEqual(calls, [['requestSingleInstanceLock'], ['quit']]);
    assert.equal(app.listenerCount('second-instance'), 0, 'a launch that quits answers no later launch');

    calls.length = 0;
    standIn.singleInstance = true;
    assert.equal(holdDesktopInstance(() => { later.push('held'); }), true);
    assert.deepEqual(calls, [['requestSingleInstanceLock']]);
    // A later launch, including the one the native host hands an app open to, reaches the holder.
    app.emit('second-instance', {}, [EXECUTABLE, `--user-data-dir=${dirname(dirname(CONFIG))}`], '/');
    assert.deepEqual(later, ['held']);
  });

test('a later desktop launch quits at once, and the running one shows its window to it, opening one if none is open',
  async (t) => {
    await desktopHome(t);
    // Another desktop instance holds the lock: this launch starts nothing and quits.
    standIn.singleInstance = false;
    await import(launch('later'));
    assert.deepEqual(calls, [['requestSingleInstanceLock'], ['quit']]);
    assert.equal(app.listenerCount('second-instance'), 0);
    assert.equal(forks.length, 0, 'no coordinator utility is started');

    calls.length = 0;
    standIn.singleInstance = true;
    await import(launch('first'));
    standIn.ready();
    await until(() => BrowserWindow.getAllWindows().length === 1, 'the first window');
    const [first] = BrowserWindow.getAllWindows();
    first!.minimized = true;
    app.emit('second-instance');
    await until(() => first!.focused, 'the window shown');
    assert.equal(first!.minimized, false);

    // With its window closed, the running app opens one for the next launch.
    first!.destroyed = true;
    first!.emit('closed');
    app.emit('second-instance');
    await until(() => BrowserWindow.getAllWindows().length === 1, 'a new window');
    const [second] = BrowserWindow.getAllWindows();
    await until(() => second!.focused, 'the new window shown');
    assert.notEqual(second, first);
    assert.equal(second!.url, 'app://native-ai/index.html');
    assert.equal(forks.length, 1, 'one coordinator utility serves every window');
  });

test('the desktop app serves app:// only from files whose real path is inside its renderer folder', async (t) => {
  const home = await desktopHome(t);
  const renderer = join(home, 'renderer', 'main_window');
  await mkdir(renderer, { recursive: true });
  await writeFile(join(renderer, 'index.html'), '<!doctype html>');
  await mkdir(join(home, 'outside'));
  await writeFile(join(home, 'outside', 'secret.txt'), 'secret');
  await symlink(join(home, 'outside'), join(renderer, 'linked'));
  // A launch registers the handler once the app is ready, serving the renderer folder beside its build folder.
  delete protocolHandlers.app;
  const utilities = forks.length;
  standIn.singleInstance = true;
  await import(launch('app-protocol'));
  standIn.ready();
  await until(() => forks.length > utilities, 'its coordinator utility');
  const serve = async (url: string) => protocolHandlers.app!(new Request(url));
  assert.equal(await (await serve('app://native-ai/index.html')).text(),
    pathToFileURL(await realpath(join(renderer, 'index.html'))).href);
  for (const url of ['app://native-ai/linked/secret.txt', 'app://native-ai/..%2Foutside%2Fsecret.txt']) {
    assert.equal((await serve(url)).status, 404, url);
  }
});

test('a desktop launch reads the version the app reports into its window\'s update status', async (t) => {
  await desktopHome(t);
  // The app opens a window at launch only when none is open: close those earlier launches left.
  for (const window of BrowserWindow.getAllWindows()) {
    window.destroyed = true;
    window.emit('closed');
  }
  // Every runtime started from here reports this version; an earlier launch's reports the stand-in's own.
  t.mock.method(app, 'getVersion', () => '7.3.1');
  standIn.singleInstance = true;
  await import(launch('app-version'));
  standIn.ready();
  // The window's renderer asks through its read handler, as the app's main frame.
  const frame = { url: 'app://native-ai/index.html' };
  const read = { requestId: 'request:update-status', read: 'update_status', params: {} };
  const statuses = () => Promise.all(ipcHandlers.filter(([channel]) => channel === 'native-ai:read')
    .map(([, handle]) => handle({ senderFrame: frame, sender: { id: 1, mainFrame: frame } }, read) as
      Promise<{ runningVersion?: string }>));
  const ours = async () => (await statuses()).find(({ runningVersion }) => runningVersion === '7.3.1');
  for (const deadline = Date.now() + 10_000; !await ours();) {
    if (Date.now() > deadline) throw new Error('no window read the version the app reports');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.deepEqual(await ours(), { state: 'disabled', runningVersion: '7.3.1', revision: 0 },
    'this build has no update feed, and still names the version it runs');
});

test('a packaged desktop installs its Chrome manifest under $HOME, the home its keychain is found in', async (t) => {
  const home = await desktopHome(t);
  // The launcher it installs names the app's executable by its real path, so the app is one on disk.
  const executable = join(home, 'Native AI Coordinator.app', 'Contents', 'MacOS', 'Native AI Coordinator');
  await mkdir(dirname(executable), { recursive: true });
  await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
  processAs(t, 'execPath', executable);
  app.isPackaged = true;
  t.after(() => { app.isPackaged = false; });
  standIn.singleInstance = true;
  await import(launch('manifest-home'));
  standIn.ready();
  const manifest = (root: string) =>
    join(root, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts', 'com.native_ai.coordinator.json');
  await until(() => existsSync(manifest(home)), 'the manifest under $HOME');
  assert.equal(existsSync(manifest(paths.home!)), false, 'nothing is installed under the account home Electron reads');
});

test('a packaged desktop publishes the extension at start, so the path setup shows is a folder Load unpacked takes',
  async (t) => {
    const home = await desktopHome(t);
    const executable = join(home, 'Native AI Coordinator.app', 'Contents', 'MacOS', 'Native AI Coordinator');
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, '#!/bin/sh\n', { mode: 0o755 });
    processAs(t, 'execPath', executable);
    // The bundle's resources hold a copy of the extension the app ships; never a link, which a publish would write
    // through into the source.
    const resources = join(home, 'Resources');
    await cp(new URL('../../../packages/native-bridge/extension', import.meta.url).pathname,
      join(resources, 'extension'), { recursive: true });
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
    t.after(() => { delete (process as { resourcesPath?: string }).resourcesPath; });
    app.isPackaged = true;
    t.after(() => { app.isPackaged = false; });
    standIn.singleInstance = true;
    await import(launch('extension-at-start'));
    standIn.ready();
    await until(() => existsSync(join(paths.userData!, 'extension', 'manifest.json')),
      'the extension published under the app\'s data folder before anyone presses Copy');
  });
