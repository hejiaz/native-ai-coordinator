import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { CommandEnvelope, CommandResults } from '../../shared/contracts.ts';
import type { DesktopAuthorityAdapter } from './contracts.ts';
import { unsupported } from './helpers.ts';

/** Google Chrome's bundle identifier, by which Launch Services finds the owner's copy wherever it is installed. */
const CHROME_BUNDLE_ID = 'com.google.Chrome';
/**
 * Where Chrome loads an unpacked extension. Chrome may not open a chrome:// page another app hands it, so the install
 * notice names this address too.
 */
const CHROME_EXTENSIONS_PAGE = 'chrome://extensions';

/** Why Google Chrome did not open, in words its owner can act on. */
export class ChromeOpenError extends Error {}

interface ChromeOpener {
  /** Opens Google Chrome, or hands a running Chrome the request; it never quits, kills or restarts it. */
  openChrome(): Promise<void>;
  /** Asks the owner's Chrome for its extensions page. */
  openExtensionsPage(): Promise<void>;
}

/** Runs an executable with its arguments, resolving once it exits successfully. */
export type RunFile = (file: string, args: readonly string[]) => Promise<unknown>;

const runFile: RunFile = (file, args) => promisify(execFile)(file, [...args]);

/**
 * The owner's Google Chrome, opened on macOS through Launch Services (`open -b`, with no flag for a new or fresh
 * instance), which starts Chrome when it is not running and otherwise hands the running Chrome the request. No other
 * platform has one.
 */
export function chromeOpener(platform: NodeJS.Platform, run: RunFile = runFile): ChromeOpener | undefined {
  if (platform !== 'darwin') return undefined;
  const open = async (...urls: string[]) => {
    try {
      await run('/usr/bin/open', ['-b', CHROME_BUNDLE_ID, ...urls]);
    } catch {
      throw new ChromeOpenError('macOS did not open Google Chrome. Is it installed on this Mac?');
    }
  };
  return { openChrome: () => open(), openExtensionsPage: () => open(CHROME_EXTENSIONS_PAGE) };
}

type ChromeCommand = 'open_chrome' | 'install_chrome_extension' | 'open_chrome_extensions';

const UNAVAILABLE: Readonly<Record<ChromeCommand, string>> = {
  open_chrome: 'Opening Google Chrome is unavailable on this computer.',
  install_chrome_extension: 'Installing the Chrome extension is unavailable in this build.',
  open_chrome_extensions: 'Opening Chrome\'s extensions page is unavailable in this build.',
};
const FAILED: Readonly<Record<ChromeCommand, string>> = {
  open_chrome: 'Google Chrome did not open.',
  install_chrome_extension: 'The Chrome extension could not be installed.',
  open_chrome_extensions: 'Chrome\'s extensions page did not open.',
};
const RUNS: Readonly<Record<ChromeCommand, 'openChrome' | 'installChromeExtension' | 'openChromeExtensions'>> = {
  open_chrome: 'openChrome', install_chrome_extension: 'installChromeExtension',
  open_chrome_extensions: 'openChromeExtensions',
};

/**
 * Whether this desktop can install the Chrome extension: where Chrome opens for its extensions page, in a packaged app,
 * which carries the extension. The one answer Install, a browser sign-in and the host installed at start all read.
 */
export function installsChromeExtension(platform: NodeJS.Platform, packaged: boolean): boolean {
  return packaged && chromeOpener(platform) !== undefined;
}

/**
 * The Chrome commands this desktop has, each only where it can work: Open Chrome where an opener exists for the
 * platform; and where installsChromeExtension holds, Install the extension, Chrome's extensions page and the folder
 * the extension is loaded from. Install is the install a browser sign-in runs first, then puts that folder's path on
 * the clipboard, never for an extension it did not install; it opens no folder and no page. Where it cannot install, a
 * browser sign-in installs nothing and says so in Install's words.
 */
export function chromeAuthority(input: {
  platform: NodeJS.Platform;
  packaged: boolean;
  installExtension: () => Promise<void>;
  /** Where installExtension publishes the extension: the folder Load unpacked takes. */
  extensionFolder: string;
  copyText: (text: string) => void;
  /** Opens the provider's sign-in for a new account of `method`. */
  beginOnboarding: DesktopAuthorityAdapter['beginProviderOnboarding'];
  run?: RunFile;
}): Pick<DesktopAuthorityAdapter, 'openChrome' | 'installChromeExtension' | 'openChromeExtensions' | 'extensionFolder'
  | 'beginProviderOnboarding'> {
  const opener = chromeOpener(input.platform, input.run);
  const installs = installsChromeExtension(input.platform, input.packaged);
  return {
    ...opener ? { openChrome: () => opener.openChrome() } : {},
    ...opener && installs ? {
      installChromeExtension: async () => {
        await input.installExtension();
        input.copyText(input.extensionFolder);
      },
      openChromeExtensions: () => opener.openExtensionsPage(),
      extensionFolder: input.extensionFolder,
    } : {},
    beginProviderOnboarding: async (providerId, method) => {
      if (method === 'browser') {
        if (!installs) throw new Error(UNAVAILABLE.install_chrome_extension);
        await input.installExtension();
      }
      await input.beginOnboarding(providerId, method);
    },
  };
}

/**
 * Opens the owner's Google Chrome, installs the bundled extension and copies its folder's path, or asks Chrome for its
 * extensions page, on the desktop's own authority. A failure is named in the opener's words, else the command's; an error's own message,
 * which may hold a path, is never shown.
 */
export async function runChromeCommand<K extends ChromeCommand>(
  command: CommandEnvelope<K>,
  authority: DesktopAuthorityAdapter,
): Promise<CommandResults[K]> {
  const name: ChromeCommand = command.command;
  const run = authority[RUNS[name]];
  if (!run) return unsupported(name, UNAVAILABLE[name]) as CommandResults[K];
  try {
    await run.call(authority);
  } catch (error) {
    return {
      status: 'failed', operation: name, retainedRevision: command.expectedRevision,
      detail: error instanceof ChromeOpenError ? error.message : FAILED[name],
    } as CommandResults[K];
  }
  return { acceptedRevision: command.expectedRevision } as CommandResults[K];
}
