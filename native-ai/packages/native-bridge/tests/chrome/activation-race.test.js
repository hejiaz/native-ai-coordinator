import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { browserProfileSocketPath } from '../../src/host-layout.ts';
import { browserProfileSockets, invokeBrowserProfile } from '../../src/broker.ts';
import { CLAUDE_ACCOUNT_PAGE, extensionProfileId } from './harness/bridge.js';
import {
  EXTENSION_DIRECTORY, NOT_RUN, launchChrome, registerNativeHost, scratch, sleep,
} from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';
import { realHost } from './harness/host-relay.js';

/**
 * Starts a fresh browser on a fresh profile with the package's host (run with `hostOptions`), and answers the result of
 * the first request, sent the moment the profile's socket appears: as the app finds it, a socket that accepts. Its file
 * exists from the host's bind, before the host listens.
 */
async function firstRequest(t, hostOptions) {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t,
    ({ host }) => (host.startsWith('claude.ai') ? CLAUDE_ACCOUNT_PAGE : undefined));
  const host = await realHost(space, undefined, hostOptions);
  await registerNativeHost(space, host.launcher);
  const browser = await launchChrome(space, fixtures.port);
  const extensionId = await browser.loadExtension(EXTENSION_DIRECTORY);
  // The profile id is the extension's own; its socket name is derived from it, so the request waits on that path.
  const profileId = await extensionProfileId(browser, extensionId);
  const socket = browserProfileSocketPath(host.socketPath, profileId);
  for (let poll = 0; poll < 3_000 && !(await browserProfileSockets(host.socketPath)).includes(socket); poll += 1) {
    await sleep(5);
  }
  const result = await invokeBrowserProfile(socket, host.key.privateKey, {
    requestId: `bridge:${randomUUID()}`, operation: 'identify', binding: { providerOrigin: 'https://claude.ai' },
    payload: {},
  });
  await browser.kill();
  return result;
}

test('the first request, sent the moment a fresh browser\'s profile socket appears, is served by the extension',
  { skip: NOT_RUN, timeout: 240_000 }, async (t) => {
    for (let browserStart = 1; browserStart <= 3; browserStart += 1) {
      const result = await firstRequest(t);
      assert.equal(result.status, 'ok', `browser start ${browserStart}: ${JSON.stringify(result)}`);
      assert.equal(result.value.accountId, 'Owner Name', `browser start ${browserStart}`);
    }
  });

test('the first request is served by a host stopped between binding the profile socket and listening on it',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    // Under load the scheduler can stop the host right there, for milliseconds, while the socket's file exists.
    const result = await firstRequest(t, { stalledAfterBindMs: 1_000 });
    assert.equal(result.status, 'ok', JSON.stringify(result));
    assert.equal(result.value.accountId, 'Owner Name');
  });
