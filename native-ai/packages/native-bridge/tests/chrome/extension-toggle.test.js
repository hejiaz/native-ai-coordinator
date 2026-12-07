import assert from 'node:assert/strict';
import { test } from 'node:test';

import { browserProfileSockets } from '../../src/broker.ts';
import { startBridge } from './harness/bridge.js';
import { NOT_RUN, until } from './harness/chrome.js';
import { PROVIDERS, pageOf, replyOf } from './pages/providers.js';
import {
  collectReply, mutant, ok, openChat, pageLog, providerAt, sendTurn, surfaceClient,
} from './pages/turns.js';

/**
 * Whether a world of the content script works: its extension still runs it, so it can take the worker's messages, and
 * its listener for them is there. An orphaned world, whose extension was turned off since it ran, works no more.
 */
const WORKS = `(() => {
  try {
    return typeof chrome.runtime?.id === 'string' && chrome.runtime.onMessage.hasListeners();
  } catch {
    return false;
  }
})()`;

/**
 * A session's first turn on the claude.ai page, run by `extension` (the shipped one by default), then the extension
 * turned off and on again, as at chrome://extensions; answers the bridge, the session's client, the session at its
 * minted conversation, and the tab its first turn ran in.
 */
async function toggledAfterATurn(t, extension) {
  const answers = [['First answer.'], ['Second answer.']];
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host }) => (providerAt(host) === 'anthropic' ? pageOf('anthropic', {
      behaviour: { replyHtml: answers.map((paragraphs) => replyOf('anthropic', paragraphs)) },
    }) : undefined),
  });
  const { browser, extensionId, host } = bridge;
  const client = surfaceClient(bridge, 'anthropic', { nativeModeId: 'cowork' });
  const session = await openChat(client);
  const first = await sendTurn(client, session, 'First question.');
  const minted = { ...session, conversationLocator: PROVIDERS.anthropic.minted };
  assert.equal(await collectReply(client, minted, first.turn, 60_000), 'First answer.');
  await ok(client, 'release_hold', {}, minted);
  const page = minted.conversationLocator;
  assert.deepEqual(await browser.inContentScriptWorlds(page, WORKS), [true], 'one working script before the toggle');

  // Off: the worker stops, its host with it, and the page keeps only the script it ran, orphaned.
  await browser.setExtensionEnabled(extensionId, false);
  await until(async () => (await browserProfileSockets(host.socketPath)).length === 0, 30_000, 'the host to stop');
  assert.deepEqual(await browser.inContentScriptWorlds(page, WORKS), [false], 'the orphan is there and works no more');

  // On again: the worker starts and its host serves the profile. The toggle's page stays open, so nothing but the next
  // operation starts the worker's run, which injects the script again as that operation looks for the session's tab.
  await browser.setExtensionEnabled(extensionId, true);
  await until(async () => (await browserProfileSockets(host.socketPath)).length > 0, 30_000, 'the host to serve');
  return { bridge, client, minted, browserTargetId: first.sent.session.browserTargetId };
}

test('after the extension is turned off and on between turns, the session\'s page keeps one working content script, '
  + 'with no reload and no new tab, and its next turn runs there', { skip: NOT_RUN, timeout: 240_000 }, async (t) => {
  const { bridge, client, minted, browserTargetId } = await toggledAfterATurn(t);
  const second = await sendTurn(client, minted, 'Second question.');
  assert.equal(await collectReply(client, minted, second.turn, 60_000), 'Second answer.');
  assert.equal(second.sent.session.browserTargetId, browserTargetId, 'the turn ran in the session\'s tab');
  // The script injected again runs in a world of its own, beside the orphan, which takes no message.
  const worlds = await bridge.browser.inContentScriptWorlds(minted.conversationLocator, WORKS);
  assert.deepEqual(worlds.toSorted(), [false, true], `one working script beside the orphan: ${JSON.stringify(worlds)}`);
  // The page took each turn's Send once, in the one document it loaded: a reload would have started its log again.
  const log = await pageLog(bridge, 'https://claude.ai');
  assert.equal(log.sends, 2);
  assert.deepEqual(log.sent, ['First question.', 'Second question.']);
});

test('an extension that injects no content script at a start it cannot attribute leaves the page unreachable after '
  + 'the toggle', { skip: NOT_RUN, timeout: 240_000 }, async (t) => {
  const extension = await mutant(t, 'owned-tabs.js',
    'if (!updated) void injectContentScripts(chromeApi).catch(() => {});', '');
  const { bridge, client, minted } = await toggledAfterATurn(t, extension);
  const prepared = await client.invoke('prepare_turn', { attemptId: 'attempt-after-toggle' }, minted);
  assert.equal(prepared.status, 'unknown', JSON.stringify(prepared));
  assert.match(prepared.detail, /Receiving end does not exist/, 'no script took the message');
  assert.deepEqual(await bridge.browser.inContentScriptWorlds(minted.conversationLocator, WORKS), [false],
    'the page holds only the orphan');
});
