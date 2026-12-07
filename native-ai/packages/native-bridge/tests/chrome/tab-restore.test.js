import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { openPayload, startBridge } from './harness/bridge.js';
import { NOT_RUN, extensionCopy, scratch } from './harness/chrome.js';

const CONVERSATION = 'https://claude.ai/chat/conversation-1';

/**
 * A session attached at its conversation, then three browser restarts that restore the last session, each followed
 * by an operation on the conversation; answers each operation's result and the tabs at the conversation after it.
 */
async function restarts(t, extension) {
  const bridge = await startBridge(t, extension ? { extension } : {});
  const session = { sessionClaim: 'session:restore', conversationLocator: CONVERSATION };
  const attached = await bridge.client.invoke('open_session', openPayload('attach'), session);
  assert.equal(attached.status, 'ok', JSON.stringify(attached));
  const rounds = [];
  for (let restart = 1; restart <= 3; restart += 1) {
    await bridge.browser.close();
    await bridge.start(['--restore-last-session']);
    const result = await bridge.client.invoke('reopen', {}, session);
    const tabs = (await bridge.browser.tabs(bridge.extensionId)).filter(({ url }) => url === CONVERSATION);
    rounds.push({ status: result.status, tabs: tabs.length });
  }
  return rounds;
}

test('after each browser start, the tab restored at the conversation is driven, and no second tab opens',
  { skip: NOT_RUN, timeout: 240_000 }, async (t) => {
    assert.deepEqual(await restarts(t), [1, 2, 3].map(() => ({ status: 'ok', tabs: 1 })));
  });

test('an extension that never adopts a restored tab opens another one at every browser start',
  { skip: NOT_RUN, timeout: 240_000 }, async (t) => {
    const mutant = await extensionCopy(join((await scratch(t)).base, 'mutant'), async (folder) => {
      const file = join(folder, 'dispatcher.js');
      const source = await readFile(file, 'utf8');
      await writeFile(file, source.replace('await adoptTab(context, locator) ??', ''));
    });
    const rounds = await restarts(t, mutant);
    assert.ok(rounds.at(-1).tabs > 1, JSON.stringify(rounds));
  });
