// The packaged app under macOS Launch Services while Chrome keeps its windowless native host running: Launch Services
// counts that host as the running app, and the host hands every open it receives to `open -n`. So opening the app must
// still give exactly one desktop instance, showing its window, and every later open must keep that one; and replacing
// the app must end the host instead of leaving it holding the old bundle. The host runs on a throwaway home holding a
// throwaway login keychain and hands each open its data root, so the desktop it opens keeps its key and manifest there,
// and nothing of the account's own. It opens the app, so it runs only when NATIVE_AI_LAUNCH_SERVICES=1 asks for it, on a Mac, with NATIVE_AI_PACKAGED_APP naming the packaged executable.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  createInstallationKey, extensionFolder, installationKeyPath, nativeHostConfigPath,
} from '@native-ai/native-bridge';
import { installNativeMessagingHost } from '../../main/providers/native-host-install.ts';

const PACKAGED_APP = process.env.NATIVE_AI_PACKAGED_APP ?? '';
const NOT_RUN = process.platform !== 'darwin' ? 'NOT_RUN: Launch Services exists only on macOS'
  : !existsSync(PACKAGED_APP) ? 'NOT_RUN: NATIVE_AI_PACKAGED_APP names no packaged app executable'
    : process.env.NATIVE_AI_LAUNCH_SERVICES !== '1' && 'NOT_RUN: set NATIVE_AI_LAUNCH_SERVICES=1 to let it open apps';
/** The bundle `<name>.app` whose Contents/MacOS holds `executable`. */
const bundleOf = (executable: string) => dirname(dirname(dirname(executable)));

async function until(probe: () => boolean, what: string, detail = () => '', timeoutMs = 60_000): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; !probe();) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${detail()}`);
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
}

/** The desktop instances of the app at `executable` running now: its processes that are not native hosts. */
function desktopInstances(executable: string): number[] {
  const listed = spawnSync('/bin/ps', ['-axo', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n');
  return listed.map((line) => line.trim()).filter((line) => {
    const args = line.slice(line.indexOf(' ') + 1);
    return args.startsWith(executable) && !args.includes('--native-messaging-host');
  }).map((line) => Number(line.split(' ')[0]));
}

/** `ps`'s line for the process `pid`: its pid, parent pid, start time and arguments. */
function processLine(pid: number): string {
  const listed = spawnSync('/bin/ps', ['-o', 'pid=,ppid=,lstart=,args=', '-p', String(pid)], { encoding: 'utf8' });
  return listed.stdout.trim() || `${pid}, which ps no longer lists ${listed.stderr.trim()}`.trim();
}

const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

/** What the process `pid` did for a second, by /usr/bin/sample: each thread's stacks, the main thread first. */
function sampled(pid: number): string {
  if (!alive(pid)) return `${pid} is gone, so it was not sampled`;
  const run = spawnSync('/usr/bin/sample', [String(pid), '1', '-mayDie'], { encoding: 'utf8', timeout: 60_000 });
  const lines = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim().split('\n');
  return [`/usr/bin/sample ${pid} 1${run.error ? ` (${run.error.message})` : ''}:`, ...lines.slice(0, 400)].join('\n');
}

/**
 * How many windows of the normal layer the process `pid` has on screen, as the window server lists them (owner and
 * layer only, no titles). A list that cannot be read fails the test with why.
 */
function windowsShown(pid: number): number {
  // 1 is kCGWindowListOptionOnScreenOnly, 0 kCGNullWindowID.
  const script = `ObjC.import('CoreGraphics');
    const listed = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)));
    listed.filter((window) => window.kCGWindowOwnerPID === ${pid} && window.kCGWindowLayer === 0).length;`;
  const read = spawnSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  const count = Number(read.stdout?.trim());
  if (read.status !== 0 || read.stdout?.trim() === '' || !Number.isInteger(count)) {
    throw new Error(`the window server's list could not be read: ${read.stderr?.trim() || read.error?.message}`);
  }
  return count;
}

/**
 * Runs `open` with `args`, then follows the packaged app's desktop instances: `list()` answers them now, keeping each
 * change of the list with its time and each instance's ps line when first seen; `report(first)` names all of that,
 * whether `first` is alive, and what it was doing, so that a failure says what Launch Services left running.
 */
function opened(args: string[]) {
  const start = Date.now();
  spawnSync('/usr/bin/open', args);
  const seen = new Map<number, string>();
  const changes: string[] = [];
  let last: string | undefined;
  return {
    args,
    list(): number[] {
      const pids = desktopInstances(PACKAGED_APP);
      if (pids.join() !== last) {
        last = pids.join();
        changes.push(`+${((Date.now() - start) / 1_000).toFixed(1)} s: ${last || 'none'}`);
        for (const pid of pids) if (!seen.has(pid)) seen.set(pid, processLine(pid));
      }
      return pids;
    },
    report(first?: number): string {
      return ['', `open ${args.join(' ')} at ${new Date(start).toTimeString().slice(0, 8)}`,
        ...(first === undefined ? [] : [`the first instance, ${first}, is ${alive(first) ? 'alive' : 'gone'}`]),
        'each instance seen (pid, ppid, start, args):', ...[...seen.values()].map((line) => `  ${line}`),
        'the instance list after the open:', ...changes.map((change) => `  ${change}`),
        ...(first === undefined ? [] : [sampled(first)])].join('\n');
    },
  };
}
type Opened = ReturnType<typeof opened>;

/**
 * Follows `open` for 15 s, and then until its desktop instances are exactly `[first]` (any one instance when `first`
 * is undefined), failing at the first sample that lists more than `most` or no longer lists `first`. Returns the one
 * instance left.
 */
async function settled(open: Opened, most: number, first?: number): Promise<number> {
  const quiet = Date.now() + 15_000;
  const deadline = Date.now() + 60_000;
  const fail = (why: string, pids: number[]) =>
    assert.fail(`${why} (open ${open.args.join(' ')})${open.report(first ?? pids[0])}`);
  for (;;) {
    const pids = open.list();
    if (pids.length > most) fail(`more than ${most} desktop process${most === 1 ? '' : 'es'}`, pids);
    if (first !== undefined && !pids.includes(first)) fail('the first instance is gone', pids);
    if (Date.now() >= quiet && pids.length === 1) return pids[0]!;
    if (Date.now() > deadline) fail('timed out waiting for one desktop instance', pids);
    await new Promise((resolve) => { setTimeout(resolve, 200); });
  }
}

/** Waits until the instance `pid` has a window on screen after `open`. */
async function windowShown(open: Opened, pid: number): Promise<void> {
  await until(() => windowsShown(pid) > 0, `a window of ${pid} on screen (open ${open.args.join(' ')})`,
    () => open.report(pid));
}

/** Chrome's manifest for the app under `home`. */
const chromeManifest = (home: string) =>
  join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts', 'com.native_ai.coordinator.json');
/** When `path` last changed, or undefined while it does not exist. */
const changed = (path: string) => (existsSync(path) ? statSync(path).mtimeMs : undefined);

/** Runs `security` with `home` as its home, so it reaches that home's keychains alone. */
function security(home: string, ...args: string[]) {
  return spawnSync('/usr/bin/security', args, { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
}

/**
 * A throwaway login keychain under `home`, unlocked with no lock timeout and deleted after the test: the Security
 * framework finds keychains under $HOME, so the account's own keychain is never read or written.
 */
function throwawayKeychain(t: TestContext, home: string): void {
  const keychain = join(home, 'Library', 'Keychains', 'login.keychain-db');
  const created = security(home, 'create-keychain', '-p', randomBytes(16).toString('hex'), keychain);
  assert.equal(created.status, 0, `security create-keychain: ${created.stderr}`);
  t.after(() => { security(home, 'delete-keychain', keychain); });
  const settings = security(home, 'set-keychain-settings', keychain);
  assert.equal(settings.status, 0, `security set-keychain-settings: ${settings.stderr}`);
}

/**
 * A native host of the app at `executable`, started as Chrome starts it, through the launcher the app installs, and
 * kept running on an open stdin; with the throwaway home it runs on and the data root it serves.
 */
async function hostRunning(t: TestContext, executable: string) {
  const base = await realpath(await mkdtemp('/tmp/nls-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'h');
  const root = join(base, 'data');
  await mkdir(home, { mode: 0o700 });
  throwawayKeychain(t, home);
  await mkdir(join(root, 'native-bridge'), { recursive: true, mode: 0o700 });
  await writeFile(nativeHostConfigPath(root),
    JSON.stringify({ schemaVersion: 3, publicKey: createInstallationKey().publicKey }), { mode: 0o600 });
  const { launcherPath } = await installNativeMessagingHost({
    platform: 'darwin', browser: 'chrome', homeDir: home, userDataDir: root, appExecutable: executable,
  });
  const host = spawn(launcherPath, [],
    { env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL'); });
  // A packaged host publishes the extension its bundle ships before it serves.
  await until(() => host.exitCode !== null || existsSync(join(extensionFolder(root), 'manifest.json')), 'the host');
  assert.equal(host.exitCode, null, 'the host is running');
  return { host, home, root };
}

test('while the native host runs, opening the app gives one desktop instance showing its window, and later opens keep it',
  { skip: NOT_RUN, timeout: 300_000 }, async (t) => {
    t.after(() => { for (const pid of desktopInstances(PACKAGED_APP)) process.kill(pid, 'SIGKILL'); });
    assert.deepEqual(desktopInstances(PACKAGED_APP), [], 'no desktop instance runs before the test');
    const accountManifest = changed(chromeManifest(homedir()));
    const { home, root } = await hostRunning(t, PACKAGED_APP);
    const hostManifest = changed(chromeManifest(home));
    const bundle = bundleOf(PACKAGED_APP);
    // Launch Services reads the host as the app, so this reaches the host as a reopen, which it hands to `open -n`:
    // one desktop process at every sample.
    const launch = opened([bundle]);
    const first = await settled(launch, 1);
    await windowShown(launch, first);
    // The desktop runs on the host's data root and home: it writes its installation key there, protected by the
    // throwaway keychain, and installs its Chrome manifest again under that home.
    await until(() => existsSync(installationKeyPath(root)), 'the desktop\'s installation key in the host\'s data root',
      () => launch.report(first));
    assert.equal(security(home, 'find-generic-password', '-s', 'Native AI Coordinator Safe Storage').status, 0,
      'its key is protected by the throwaway keychain');
    await until(() => changed(chromeManifest(home)) !== hostManifest, 'the desktop\'s Chrome manifest under the host\'s home',
      () => launch.report(first));
    // A plain open reaches the host too, which hands it to `open -n`; open -n starts a later launch, which the lock
    // refuses while the first instance answers: it quits, and the first instance shows its window to it. Either open
    // may list that later launch beside the first instance on its way out. Our own open -n never reaches the host, so
    // it names the host's data root as the host does: without it, it would run on the account's.
    for (const args of [[bundle], ['-n', bundle, '--args', `--user-data-dir=${root}`]]) {
      const reopen = opened(args);
      await settled(reopen, 2, first);
      await windowShown(reopen, first);
    }
    assert.deepEqual(desktopInstances(PACKAGED_APP), [first]);
    assert.equal(changed(chromeManifest(homedir())), accountManifest, 'the account\'s own Chrome manifest is untouched');
  });

test('replacing the app while its native host runs ends that host, so the browser starts the new one',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    // A copy installed where the test may replace it, as Finder or an updater replaces an app: the new bundle is
    // written beside it and renamed into place.
    const applications = await realpath(await mkdtemp('/tmp/nla-'));
    t.after(() => rm(applications, { recursive: true, force: true }));
    const bundle = join(applications, basename(bundleOf(PACKAGED_APP)));
    const copy = (to: string) => assert.equal(spawnSync('/usr/bin/ditto', [bundleOf(PACKAGED_APP), to]).status, 0);
    copy(bundle);
    const executable = join(bundle, 'Contents', 'MacOS', basename(PACKAGED_APP));
    const { host } = await hostRunning(t, executable);
    copy(`${bundle}.new`);
    await rename(bundle, `${bundle}.old`);
    await rename(`${bundle}.new`, bundle);
    const [code] = await Promise.race([once(host, 'exit'),
      new Promise((resolve) => { setTimeout(resolve, 30_000).unref(); }).then(() => ['still running'])]);
    assert.equal(code, 0, 'the host of the replaced app exits on its own');
    host.stdin.end();
    await hostRunning(t, executable);
  });
