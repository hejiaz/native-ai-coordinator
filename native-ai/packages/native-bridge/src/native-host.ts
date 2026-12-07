import { unwatchFile, watchFile } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { readNativeHostKey, startNativeMessagingBroker } from './broker.ts';
import { bridgeSocketPath, extensionFolder, hostDataRoot, launcherPath, launcherScript } from './host-layout.ts';
import { publishedExtensionBuild, publishExtension } from './extension-files.ts';

/**
 * The host config a native host's own arguments name: exactly `--config` and an absolute path. Chrome's arguments are
 * never forwarded to a host, so anything else is refused, naming the `command`'s usage.
 */
export function hostConfigArgument(args: readonly string[], command: string): string {
  const [flag, configPath, ...rest] = args;
  if (flag !== '--config' || !configPath || !isAbsolute(configPath) || rest.length > 0) {
    throw new Error(`usage: ${command} --config /absolute/private/host.json`);
  }
  return configPath;
}

/** The installed app a native host runs from: its executable, and the extension it bundles. */
export interface InstalledNativeHostApp {
  executable: string;
  extensionDirectory: string;
}

/**
 * Runs the Chromium native-messaging host on this process's stdio until the browser disconnects or a signal arrives.
 * Shared by the Node CLI entry and the packaged app's windowless native-host mode. The host serves the socket its
 * config's data root names from the first browser hello, and reads the installation key from host.json at each
 * connection, so the app writing or replacing it never restarts the host. A host run from an installed app publishes
 * the extension that app bundles where Chrome loads it, and exits once that app is replaced or the launcher names
 * another copy of the app, so the browser starts the host from the app the launcher names. The build published there is
 * the one the running extension must be.
 */
export async function runNativeMessagingHost(configPath: string, installed?: InstalledNativeHostApp): Promise<void> {
  const root = hostDataRoot(configPath);
  const folder = extensionFolder(root);
  const extensionBuild = installed
    ? await publishExtension(installed.extensionDirectory, folder)
    : await publishedExtensionBuild(folder);
  // Each copy of the app writes the launcher at its start, naming its own canonical executable. Once it names another
  // copy on this data root, that copy's host serves it. With no launcher to read (Windows installs none), this host
  // keeps serving.
  const launcher = launcherPath(root);
  const ownLauncher = installed && launcherScript(await realpath(installed.executable), configPath);
  const broker = await startNativeMessagingBroker({
    socketPath: bridgeSocketPath(root),
    installationKey: () => readNativeHostKey(configPath),
    extensionBuild,
    browserInput: process.stdin,
    browserOutput: process.stdout,
  });
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    if (installed) {
      unwatchFile(installed.executable);
      unwatchFile(launcher);
    }
    void broker.close().finally(() => process.exit());
  };
  if (installed) {
    watchFile(installed.executable, { interval: 1_000, persistent: false }, (current, previous) => {
      if (current.ino !== previous.ino || current.mtimeMs !== previous.mtimeMs) stop();
    });
    watchFile(launcher, { interval: 1_000, persistent: false }, () => {
      void readFile(launcher, 'utf8').then((script) => { if (script !== ownLauncher) stop(); }, () => {});
    });
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.stdin.once('end', stop);
  // The browser closing its end surfaces EPIPE here; pending requests are answered before the stop.
  process.stdout.on('error', stop);
}
