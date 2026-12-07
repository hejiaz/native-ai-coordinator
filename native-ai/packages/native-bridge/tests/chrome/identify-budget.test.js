import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { PROVIDER_CONTRACTS } from '../../extension/provider-contracts.js';
import { HOST_RESPONSE_TIMEOUT_MS } from '../../extension/protocol-contract.js';
import { browserProfileSockets, invokeBrowserProfile } from '../../src/broker.ts';
import {
  EXTENSION_DIRECTORY, NOT_RUN, launchChrome, registerNativeHost, scratch, until,
} from './harness/chrome.js';
import { serveFixtures } from './harness/fixtures.js';
import { realHost } from './harness/host-relay.js';

/** claude.ai's new chat as its contract reads it: the account on the user menu, and a model menu a press opens. */
const CLAUDE_NEW_CHAT = `<!doctype html><html><body>
  <button data-testid="user-menu-button"><span aria-label="Owner Name">O</span></button>
  <button data-testid="model-selector-dropdown" aria-expanded="false">Model: Opus 5.5 High</button>
  <div id="menu"></div>
  <script>
    const button = document.querySelector('[data-testid="model-selector-dropdown"]');
    const menu = document.getElementById('menu');
    button.addEventListener('pointerdown', () => {
      button.setAttribute('aria-expanded', 'true');
      menu.innerHTML = '<div role="menuitemradio" aria-checked="true">Opus 5.5</div>' +
        '<div role="menuitemradio" aria-checked="false">Sonnet 5</div>';
    });
    button.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { button.setAttribute('aria-expanded', 'false'); menu.textContent = ''; }
    });
  </script></body></html>`;

/**
 * chatgpt.com showing its account only in the menu of a profile button that ignores every press, as a page still
 * starting does: each read spends the reveal's whole patience, so only the operation's deadline bounds the reads.
 */
const CHATGPT_STARTING = `<!doctype html><html><body>
  <button aria-label="Open profile menu" aria-expanded="false">P</button></body></html>`;

const identify = (socket, key, providerOrigin) => invokeBrowserProfile(socket, key.privateKey, {
  requestId: `bridge:${randomUUID()}`, operation: 'identify', binding: { providerOrigin }, payload: {},
});

test('every origin\'s identify is answered within the host\'s wait, a page that never shows its account by name, '
  + 'and every tab it opened is closed', { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
  const space = await scratch(t);
  const fixtures = await serveFixtures(t, ({ host, path }) => {
    if (host.startsWith('claude.ai') && path === '/new') return CLAUDE_NEW_CHAT;
    if (host.startsWith('chatgpt.com') && path === '/') return CHATGPT_STARTING;
    return undefined;
  });
  const host = await realHost(space);
  await registerNativeHost(space, host.launcher);
  // Before the browser runs the extension, no host serves a profile: the app reads the extension as not connected.
  assert.deepEqual(await browserProfileSockets(host.socketPath), []);

  const browser = await launchChrome(space, fixtures.port);
  const extensionId = await browser.loadExtension(EXTENSION_DIRECTORY);
  const [socket] = await until(async () => {
    const sockets = await browserProfileSockets(host.socketPath);
    return sockets.length > 0 && sockets;
  }, 30_000, 'the profile socket');
  // The page of the extension's window, which the first identify opens, stays with its window.
  const windowPage = `chrome-extension://${extensionId}/window.html`;
  const tabCount = async () => (await browser.tabs(extensionId)).filter(({ url }) => url !== windowPage).length;
  const before = await tabCount();

  // One origin at a time, as the app's identify pass asks them (native-bridge-accounts.ts).
  const answers = [];
  for (const { contract: { providerOrigin } } of PROVIDER_CONTRACTS) {
    const startedAt = Date.now();
    const result = await identify(socket, host.key, providerOrigin);
    answers.push({ providerOrigin, result, elapsedMs: Date.now() - startedAt });
  }
  for (const { providerOrigin, result, elapsedMs } of answers) {
    assert.ok(elapsedMs < HOST_RESPONSE_TIMEOUT_MS, `${providerOrigin} answered after ${elapsedMs} ms`);
    if (providerOrigin === 'https://claude.ai') {
      assert.equal(result.status, 'ok', `${providerOrigin}: ${JSON.stringify(result)}`);
      assert.deepEqual({ ...result.value, browserProfileId: undefined }, {
        browserProfileId: undefined, providerOrigin, accountId: 'Owner Name',
        models: { cowork: ['Opus 5.5', 'Sonnet 5'] },
      });
    } else {
      // A page that never shows its account is unread, never signed out.
      assert.equal(result.status, 'unknown', `${providerOrigin}: ${JSON.stringify(result)}`);
      assert.match(result.detail, /^the page shows no account/, providerOrigin);
    }
    if (providerOrigin === 'https://chatgpt.com') {
      assert.match(result.detail, /menu expanded: false/, 'the reveal says what the button reported');
    }
  }
  await until(async () => await tabCount() === before, 10_000, 'the identify tabs to close');
});
