import { promises as fs } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import {
  hostConfigArgument, launcherPath as hostLauncherPath, launcherScript, NATIVE_HOST_SWITCH, nativeHostConfigPath,
  validateNativeMessagingManifest,
} from '@native-ai/native-bridge';
import { atomicWrite, atomicWritePrivate, canonicalExecutable } from '@native-ai/shared';

export const NATIVE_AI_EXTENSION_ID = 'eanbllcogmljkjeidnfcialadbgcomkj';
const NATIVE_HOST_NAME = 'com.native_ai.coordinator';

export type ChromiumBrowser = 'chrome' | 'chromium' | 'edge' | 'brave';
export type InstallPlatform = 'darwin' | 'linux';

export interface NativeHostInstallLocation {
  platform: InstallPlatform;
  browser: ChromiumBrowser;
  homeDir: string;
  userDataDir: string;
}

export interface NativeHostInstallOptions extends NativeHostInstallLocation {
  appExecutable: string;
}

export async function installNativeMessagingHost(
  options: NativeHostInstallOptions,
): Promise<{ manifestPath: string; launcherPath: string }> {
  assertAbsolute(options.homeDir, 'homeDir');
  assertAbsolute(options.userDataDir, 'userDataDir');
  const appExecutable = await canonicalExecutable(options.appExecutable, 'application executable');
  const manifestPath = nativeMessagingManifestPath(options);
  const launcherPath = hostLauncherPath(options.userDataDir);
  const launcher = launcherScript(appExecutable, nativeHostConfigPath(options.userDataDir));
  await atomicWritePrivate(launcherPath, launcher, 0o700);

  const manifest = validateNativeMessagingManifest({
    name: NATIVE_HOST_NAME,
    description: 'Native AI Coordinator authenticated browser bridge',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${NATIVE_AI_EXTENSION_ID}/`],
  });
  const manifestBytes = `${JSON.stringify(manifest, null, 2)}\n`;
  // The manifest directory belongs to the browser: the file is owner-only, the directory keeps its own mode.
  await atomicWrite(manifestPath, manifestBytes, { fileMode: 0o600 });

  return { manifestPath, launcherPath };
}

/**
 * The host config path when argv is exactly the launcher's native-host invocation, or `undefined` for an ordinary
 * launch. Chrome's own arguments are never forwarded, so anything else after the switch is refused.
 */
export function nativeHostModeConfigPath(argv: readonly string[]): string | undefined {
  const index = argv.indexOf(NATIVE_HOST_SWITCH);
  return index < 0 ? undefined : hostConfigArgument(argv.slice(index + 1), NATIVE_HOST_SWITCH);
}

/** Removes what installNativeMessagingHost wrote. */
export async function uninstallNativeMessagingHost(location: NativeHostInstallLocation): Promise<void> {
  assertAbsolute(location.userDataDir, 'userDataDir');
  await fs.rm(nativeMessagingManifestPath(location), { force: true });
  await fs.rm(hostLauncherPath(location.userDataDir), { force: true });
}

function nativeMessagingManifestPath(location: NativeHostInstallLocation): string {
  assertAbsolute(location.homeDir, 'homeDir');
  const relativeDirectories: Record<InstallPlatform, Record<ChromiumBrowser, string[]>> = {
    darwin: {
      chrome: ['Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'],
      chromium: ['Library', 'Application Support', 'Chromium', 'NativeMessagingHosts'],
      edge: ['Library', 'Application Support', 'Microsoft Edge', 'NativeMessagingHosts'],
      brave: ['Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'],
    },
    linux: {
      chrome: ['.config', 'google-chrome', 'NativeMessagingHosts'],
      chromium: ['.config', 'chromium', 'NativeMessagingHosts'],
      edge: ['.config', 'microsoft-edge', 'NativeMessagingHosts'],
      brave: ['.config', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'],
    },
  };
  return join(location.homeDir, ...relativeDirectories[location.platform][location.browser], `${NATIVE_HOST_NAME}.json`);
}

function assertAbsolute(path: string, label: string): void {
  if (!isAbsolute(path)) throw new Error(`${label} must be absolute`);
}
