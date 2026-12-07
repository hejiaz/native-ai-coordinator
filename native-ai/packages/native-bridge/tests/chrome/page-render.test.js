import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TURN_NOT_SENT } from '../../extension/protocol-contract.js';
import { startBridge } from './harness/bridge.js';
import { NOT_RUN } from './harness/chrome.js';
import { pageOf } from './pages/providers.js';
import { mutant, ok, openChat, pageLog, providerAt, surfaceClient } from './pages/turns.js';

/** A create on a claude.ai page that draws its account and composer three seconds after the tab is complete. */
async function createOnLatePage(t, extension) {
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host }) => (providerAt(host) === 'anthropic'
      ? pageOf('anthropic', { behaviour: { renderDelayMs: 3_000 } }) : undefined),
  });
  return openChat(surfaceClient(bridge, 'anthropic', { nativeModeId: 'cowork' })).catch((error) => ({ error }));
}

test('a tab that completes loading before its page draws is driven only once the page has drawn',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const created = await createOnLatePage(t);
    assert.equal(created.error, undefined, String(created.error));
  });

test('driving a tab as soon as it completes reads a page that has drawn nothing yet',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const eager = await mutant(t, 'dispatcher.js',
      'if (context.loaded.delete(tabId)) await untilRendered(context, deliverOperation);', '');
    const created = await createOnLatePage(t, eager);
    assert.match(String(created.error), /the page shows no account/);
  });

/** A shown chatgpt.com page whose Send never appears: the bounded submit must leave the turn unsent. */
async function submitWithoutSend(t) {
  const bridge = await startBridge(t, {
    pageFor: ({ host }) => (providerAt(host) === 'openai'
      ? pageOf('openai', { behaviour: { editor: 'model', send: 'never' } }) : undefined),
  });
  const client = surfaceClient(bridge, 'openai', { nativeModeId: 'chat' });
  const session = await openChat(client);
  const { value: { nativeAttemptAnchor } } = await ok(client, 'prepare_turn', { attemptId: 'attempt-1' }, session);
  const before = await bridge.browser.inContentScript('https://chatgpt.com/', 'document.visibilityState');
  const startedAt = Date.now();
  const submitted = await client.invoke('send_turn',
    { attemptId: 'attempt-1', text: 'Route this task.', nativeAttemptAnchor }, session);
  const elapsedMs = Date.now() - startedAt;
  const after = await bridge.browser.inContentScript('https://chatgpt.com/', 'document.visibilityState');
  return { submitted, elapsedMs, visibility: [before, after], log: await pageLog(bridge, 'https://chatgpt.com') };
}

test('a shown page whose Send never appears finishes its polls without sending',
  { skip: NOT_RUN, timeout: 180_000 }, async (t) => {
    const { submitted, elapsedMs, visibility, log } = await submitWithoutSend(t);
    assert.deepEqual(visibility, ['visible', 'visible'], 'the dispatcher drives a shown page');
    assert.match(submitted.detail, new RegExp(`^${TURN_NOT_SENT}: submit must resolve to one element`));
    assert.equal(log.sends, 0, 'the fixture received no send');
    assert.ok(elapsedMs < 12_000, `the submit's polls took ${elapsedMs} ms`);
  });
