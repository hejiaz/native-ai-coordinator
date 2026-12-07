import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { SESSION_TAB_LOST } from '../../extension/protocol-contract.js';
import { openPayload, startBridge } from './harness/bridge.js';
import { NOT_RUN, extensionCopy, scratch } from './harness/chrome.js';

/**
 * A pending new chat whose tab the browser discards, which gives the tab a new id; then a read of that session, and its
 * close. Answers the discarded tab's new id, the read's and the close's results, and the tabs at the new-chat page
 * after the close.
 */
async function discardedPendingChat(t, extension) {
  const bridge = await startBridge(t, extension ? { extension } : {});
  const session = { sessionClaim: 'session:pending' };
  const created = await bridge.client.invoke('open_session', openPayload('create'), session);
  assert.equal(created.status, 'ok', JSON.stringify(created));
  const tabId = Number(created.session.browserTargetId.slice('tab:'.length));
  const replaced = await bridge.browser.inWorker(bridge.extensionId,
    `chrome.tabs.discard(${tabId}).then(({ id }) => id)`);
  assert.notEqual(replaced, tabId, 'Chrome gives a discarded tab a new id');
  const read = await bridge.client.invoke('discover', {}, session);
  const closed = await bridge.client.invoke('close_session', {}, session);
  const tabs = (await bridge.browser.tabs(bridge.extensionId)).filter(({ url }) => url === 'https://claude.ai/new');
  return { replaced, read, closed, tabs: tabs.length };
}

// Until its first turn mints a conversation, a pending chat's loaded page is its only copy: once discarded, it is lost,
// and its page is never loaded again in place. Its session still names that tab under its new id, so its close closes
// it.
test('a pending chat whose tab the browser discarded is lost, and its close finds that tab under its new id',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { replaced, read, closed, tabs } = await discardedPendingChat(t);
    assert.equal(read.detail, SESSION_TAB_LOST, JSON.stringify(read));
    assert.equal(closed.status, 'ok', JSON.stringify(closed));
    assert.equal(closed.session.browserTargetId, `tab:${replaced}`);
    assert.equal(tabs, 0);
  });

test('an extension that does not follow a replaced tab loses track of the pending chat\'s tab, and leaves it open',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const mutant = await extensionCopy(join((await scratch(t)).base, 'mutant'), async (folder) => {
      const file = join(folder, 'background.js');
      const source = await readFile(file, 'utf8');
      await writeFile(file, source.replace(/chrome\.tabs\.onReplaced\?\.addListener\([^\n]*\n/, ''));
    });
    const { replaced, closed, tabs } = await discardedPendingChat(t, mutant);
    assert.notEqual(closed.session?.browserTargetId, `tab:${replaced}`, JSON.stringify(closed));
    assert.equal(tabs, 1);
  });
