// macOS gives the desktop app and its native host one identity: the browser starts the host from the app's own
// executable, so Launch Services, AppKit and Chromium each treat whichever of the two runs as "the app". This module
// owns every accommodation either role makes for that: the host declines an application Quit, never shows in the Dock,
// hands an app open to a new desktop instance on its data root, runs on a throwaway profile and never takes the
// single-instance lock; the desktop holds that lock and answers every later launch.
import { app } from 'electron';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { hostDataRoot, runNativeMessagingHost } from '@native-ai/native-bridge';
import { nativeHostModeConfigPath } from './native-host-install.ts';

/**
 * Runs the Chromium native-messaging host in this main process when the installed launcher started it, and reports
 * whether it did. It replaces ELECTRON_RUN_AS_NODE, which the packaged app's fuses disable, and never opens a
 * window, a Dock icon, or the desktop app's own profile.
 */
export function runAsNativeHostIfRequested(argv: readonly string[]): boolean {
  let configPath: string | undefined;
  try {
    configPath = nativeHostModeConfigPath(argv);
  } catch (error) {
    return failNativeHost(error);
  }
  if (configPath === undefined) return false;
  // Chrome owns this windowless host's lifetime. An application Quit can reach this instance while the desktop
  // opens; only the host's pipe, signal, executable-replacement and launcher paths stop it, using process.exit
  // directly. The launcher path stops it once another copy of the app on its data root rewrites the launcher.
  app.on('before-quit', (event) => { event.preventDefault(); });
  if (process.platform === 'darwin') {
    // Launch Services, not this host, owns whether it shows in the Dock: it makes the host a foreground app on every
    // open that reaches it, whichever event delivers that open (becoming active, a reopen, or a document on a
    // background open). So the host leaves the Dock at start and again on each of them: one app icon, the desktop's.
    const leaveDock = () => { app.setActivationPolicy('prohibited'); };
    leaveDock();
    app.on('did-become-active', leaveDock);
    app.on('open-file', leaveDock);
    // Launch Services counts this host as the running app, so opening the app while the browser keeps the host alive
    // arrives here as a reopen; a new desktop instance on this host's data root takes it, and yields to one already
    // running there.
    app.on('activate', () => {
      leaveDock();
      openDesktopApp(process.execPath, configPath);
    });
  }
  app.disableHardwareAcceleration();
  // A throwaway profile per host process keeps Chromium off the running desktop app's userData.
  const profile = mkdtempSync(join(tmpdir(), 'native-ai-native-host-'));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  process.once('exit', () => { rmSync(profile, { recursive: true, force: true }); });
  // The packaged app bundles the extension; the host publishes it where Chrome loads it, so an update reloads it.
  const installed = app.isPackaged
    ? { executable: process.execPath, extensionDirectory: join(process.resourcesPath, 'extension') }
    : undefined;
  void runNativeMessagingHost(configPath, installed).catch(failNativeHost);
  return true;
}

/**
 * Keeps one desktop instance per data root, and reports whether this launch is it. A launch refused the lock quits;
 * the holder hands each later launch, including the one the native host opens on its data root, to `onLaterLaunch`.
 */
export function holdDesktopInstance(onLaterLaunch: () => void): boolean {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  app.on('second-instance', onLaterLaunch);
  return true;
}

/**
 * How the native host opens a new desktop instance of the macOS bundle it runs from (`<bundle>.app/Contents/MacOS/*`),
 * or `undefined` for an executable outside one. The instance runs on the data root of the host's config: Electron
 * takes its own paths from the account, not from the environment `open -n` hands on, so the root is named.
 */
export function desktopAppOpenCommand(
  executable: string, configPath: string,
): { command: string; args: string[] } | undefined {
  const contents = dirname(dirname(executable));
  const bundle = dirname(contents);
  if (!isAbsolute(executable) || basename(dirname(executable)) !== 'MacOS' || basename(contents) !== 'Contents' ||
      !bundle.endsWith('.app')) return undefined;
  return { command: '/usr/bin/open', args: ['-n', bundle, '--args', `--user-data-dir=${hostDataRoot(configPath)}`] };
}

function openDesktopApp(executable: string, configPath: string): void {
  const open = desktopAppOpenCommand(executable, configPath);
  if (!open) return;
  const child = spawn(open.command, open.args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

function failNativeHost(error: unknown): true {
  process.stderr.write(`native-ai-native-host: ${error instanceof Error ? error.message : 'startup failed'}\n`);
  app.exit(1);
  return true;
}
