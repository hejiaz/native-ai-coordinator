// Chrome hides a tab that is not its window's active tab, and so every provider tab, which sits behind the page of the
// extension's window. Focus emulation, given to a tab while it is driven, makes Chrome read its page visible and draw
// it; a tab the browser keeps loaded for a session keeps it, so its reply draws while it is generated.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startBridge } from './harness/bridge.js';
import { NOT_RUN, until } from './harness/chrome.js';
import { drawingPage, inTabPage } from './pages/drawing.js';
import { ok, openChat, providerAt, sendTurn, surfaceClient } from './pages/turns.js';

test('a page in a tab behind its window\'s own page reads visible and draws while an operation runs in it; after, a '
  + 'held tab still reads visible and one let go reads hidden', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
  // Gemini's send does nothing while its page reads hidden.
  const bridge = await startBridge(t, {
    pageFor: ({ host }) => (providerAt(host) === 'google'
      ? drawingPage('google', { behaviour: { sendOnlyWhenVisible: true } }) : undefined),
  });
  const { browser, extensionId } = bridge;
  const client = surfaceClient(bridge, 'google', { nativeModeId: 'chat' });

  const session = await openChat(client);
  const tabs = await browser.tabs(extensionId);
  const tab = tabs.find(({ url }) => new URL(url).host === 'gemini.google.com');
  assert.deepEqual(tabs.filter(({ windowId, active }) => windowId === tab.windowId && active).map(({ url }) => url),
    [`chrome-extension://${extensionId}/window.html`], 'the tab sits behind its window\'s own page');
  const inPage = (func) => inTabPage(bridge, tab.id, func);
  const visibility = () => inPage('() => document.visibilityState');
  const frames = () => inPage('() => window.drawing.frames()');
  assert.equal(await visibility(), 'visible',
    'the created tab is held for its session, so it keeps its focus emulation once its operation ended');

  await sendTurn(client, session, 'Draw this.');
  const [atSend] = await inPage('() => window.drawing.atSend');
  assert.equal(atSend?.visibility, 'visible', 'Send was pressed in a page that read visible');
  assert.ok(atSend.frames > 0, `the page had drawn ${atSend.frames} frames by then`);
  assert.equal(await inPage('() => window.fixtureLog.sends'), 1, 'the page took the send');

  // The session holds its tab, which keeps its focus emulation between operations. Headless Chrome displays no tab
  // behind its window's page and, once such a page has drawn a few changes (the typed and sent turn), gives it a frame
  // about every second, so the held page is read until it draws its next frame; a tab let go reads hidden and draws
  // none.
  const before = await frames();
  await until(async () => await frames() > before, 5_000, 'the held page to keep drawing');
  assert.equal(await visibility(), 'visible');

  await ok(client, 'release_hold', {}, session);
  await until(async () => await visibility() === 'hidden', 5_000, 'the tab let go to read hidden');
});
