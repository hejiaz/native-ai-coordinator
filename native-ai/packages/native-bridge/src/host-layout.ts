import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { sha256, shellWord } from '@native-ai/shared';
import { BridgeProtocolError } from './errors.ts';

/**
 * Where an app data root keeps the bridge's files, and the socket the host serves for that root. The app and the host
 * derive all of them from the data root alone, so the host listens from its first browser hello and never needs the
 * app to tell it where.
 */
function bridgeDirectory(userDataDir: string): string {
  return join(userDataDir, 'native-bridge');
}

/** The host's config: the installation key's public half. */
export function nativeHostConfigPath(userDataDir: string): string {
  return join(bridgeDirectory(userDataDir), 'host.json');
}

/** The installation key's private half, as the app keeps it in its OS-protected credential file. */
export function installationKeyPath(userDataDir: string): string {
  return join(bridgeDirectory(userDataDir), 'installation-key.bin');
}

/** The script Chrome's native-messaging manifest names, which starts the host from the installed app. */
export function launcherPath(userDataDir: string): string {
  return join(bridgeDirectory(userDataDir), 'native-host-launcher');
}

/** Selects the app's windowless native-messaging-host mode; the packaged app's RunAsNode fuse is off. */
export const NATIVE_HOST_SWITCH = '--native-messaging-host';

/**
 * The launcher's script when the app at canonical path `appExecutable` wrote it: it starts that app's host on
 * `configPath`. The app writes it at each start, so whichever copy started last on a data root is the one it names.
 */
export function launcherScript(appExecutable: string, configPath: string): string {
  return `#!/bin/sh\nexec ${shellWord(appExecutable)} ${NATIVE_HOST_SWITCH} --config ${shellWord(configPath)}\n`;
}

/**
 * The packaged userData path alone exceeds macOS's 104-byte Unix socket limit, so the socket lives in a short
 * owner-only home directory the native host creates. It is keyed by the data root so separate roots never share one.
 */
export function bridgeSocketPath(userDataDir: string, home = homedir()): string {
  return join(home, '.native-ai-coordinator', sha256(userDataDir).slice(0, 12));
}

/**
 * The longest Unix socket path the host binds. macOS's sun_path holds 104 bytes and Linux's 108, so 103 keeps room for
 * a terminator on both. macOS binds a 104-byte path without an error, so this limit is the host's own refusal.
 */
export const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const PROFILE_DIGEST_LENGTH = 24;
/** The longest socket path whose profile sockets can be bound: each adds a dot and one fixed-length digest. */
const MAX_BASE_SOCKET_PATH_BYTES = MAX_UNIX_SOCKET_PATH_BYTES - 1 - PROFILE_DIGEST_LENGTH;
/** The longest home folder path whose socket path fits: that path adds a folder and the data root's digest to it. */
const LONGEST_HOME_BYTES = MAX_BASE_SOCKET_PATH_BYTES - (Buffer.byteLength(bridgeSocketPath('', '/h')) - '/h'.length);

/**
 * Why no browser profile can reach the app: the home folder's path is too long for the bridge's sockets, which only
 * the account-holder can change.
 */
export const BRIDGE_SOCKET_PATH_TOO_LONG =
  'The home folder path is too long for the browser bridge: its sockets would exceed the ' +
  `${MAX_UNIX_SOCKET_PATH_BYTES}-byte Unix socket limit. To use browser accounts, open the app from a user account ` +
  `with a home folder path of at most ${LONGEST_HOME_BYTES} bytes.`;
export class BridgeSocketPathError extends BridgeProtocolError {
  constructor() { super(BRIDGE_SOCKET_PATH_TOO_LONG); }
}

/** Refuses, by name, a socket path whose profile sockets cannot be bound. */
export function assertProfileSocketsFit(baseSocketPath: string): void {
  if (Buffer.byteLength(baseSocketPath) > MAX_BASE_SOCKET_PATH_BYTES) throw new BridgeSocketPathError();
}

/** Stable per-profile socket routing; the clear-text profile id never appears in the filesystem name. */
export function browserProfileSocketPath(baseSocketPath: string, browserProfileId: string): string {
  assertProfileSocketsFit(baseSocketPath);
  return `${baseSocketPath}.${sha256(browserProfileId).slice(0, PROFILE_DIGEST_LENGTH)}`;
}

/** The data root a host config path belongs to; a path outside the layout names no root. */
export function hostDataRoot(configPath: string): string {
  const root = dirname(dirname(configPath));
  if (!isAbsolute(configPath) || nativeHostConfigPath(root) !== configPath) {
    throw new Error('native host config path is not inside an app data root');
  }
  return root;
}

/** The folder Chrome loads the extension from: inside the data root, so installing the app never replaces it. */
export function extensionFolder(userDataDir: string): string {
  return join(userDataDir, 'extension');
}
