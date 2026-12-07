// The whole bridge in one real browser: fixture pages at every provider host, Chrome running the real extension, and
// the package's native host, which the test reaches as the app does, with the installation key.
import { browserProfileSockets, SocketBridgeClient } from '../../../src/broker.ts';
import { EXTENSION_DIRECTORY, launchChrome, registerNativeHost, scratch, until } from './chrome.js';
import { serveFixtures } from './fixtures.js';
import { realHost } from './host-relay.js';

/** claude.ai as its contract reads it on every page: the signed-in account on the user menu, and nothing else. */
export const CLAUDE_ACCOUNT_PAGE = `<!doctype html><html><body>
  <button data-testid="user-menu-button"><span aria-label="Owner Name">O</span></button></body></html>`;

/** A Cowork surface of the claude.ai account the fixture pages show, in the browser profile `browserProfileId`. */
export const claudeGrant = (browserProfileId) => ({
  surfaceKey: {
    providerId: 'anthropic', accountBindingId: 'account-binding-1', nativeModeId: 'cowork',
    modelId: 'provider_default', effortId: 'provider_default',
  },
  providerOrigin: 'https://claude.ai', browserProfileId, accountId: 'Owner Name',
});

/** The payload of a session open: its mode alone, as it opens in the grant's settings. */
export const openPayload = (mode) => ({ mode });

/**
 * The browser profile id extension `extensionId` keeps in `browser`. A starting worker stores it only as it connects to
 * its host, so it is read once it is there.
 */
export function extensionProfileId(browser, extensionId) {
  return until(() => browser.inWorker(extensionId,
    '(async () => (await chrome.storage.local.get(\'nativeAiBrowserProfileId\')).nativeAiBrowserProfileId)()'),
  30_000, 'the extension\'s browser profile id');
}

/**
 * Starts the bridge with `extension` loaded (the shipped one by default) and the pages `pageFor` serves (claude.ai
 * pages showing the account by default), and answers what drives it: the browser, the extension id, its browser
 * profile, and a client on the claude.ai grant.
 */
export async function startBridge(t, {
  extension = EXTENSION_DIRECTORY, args = [],
  pageFor = ({ host }) => (host.startsWith('claude.ai') ? CLAUDE_ACCOUNT_PAGE : undefined),
} = {}) {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t, pageFor);
  const host = await realHost(space);
  await registerNativeHost(space, host.launcher);
  const bridge = { space, fixtures, host, extension };
  /** Starts (or starts again, on the same profile) the browser, and waits until its profile's host serves it. */
  bridge.start = async (startArgs = args) => {
    bridge.browser = await launchChrome(space, fixtures.port, startArgs);
    bridge.extensionId = await bridge.browser.loadExtension(extension);
    bridge.profileId = await extensionProfileId(bridge.browser, bridge.extensionId);
    await until(async () => (await browserProfileSockets(host.socketPath)).length > 0, 30_000, 'the profile socket');
    bridge.client = new SocketBridgeClient({
      socketPath: host.socketPath, installationKey: host.key.privateKey, grant: claudeGrant(bridge.profileId),
    });
    return bridge;
  };
  return bridge.start();
}
