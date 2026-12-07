import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startBridge } from './harness/bridge.js';
import { NOT_RUN } from './harness/chrome.js';
import { OWNER, OWNER_EMAIL, pageOf } from './pages/providers.js';
import { identifyAt, mutant, openChat, pageLog, providerAt, surfaceClient } from './pages/turns.js';

/** chatgpt.com's model menu: it opens only on a primary press, lists its entries late, and marks the chosen one. */
const MODEL_MENU = {
  model: {
    checked: 'Latest',
    entries: [
      { name: 'Latest' }, { name: 'GPT-5.6 Sol', description: 'Our smartest model' },
      { name: 'GPT-5.5', description: 'Leaving on October 30' },
    ],
  },
};

/** A ChatGPT page that drops every press for its first two seconds, as a page still starting does. */
const startingChatgpt = (options) => pageOf('openai', {
  ...options, behaviour: { ignorePressesMs: 2_000, menuDelayMs: 150, menus: MODEL_MENU },
});

async function createOnModel(t, extension) {
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host }) => (providerAt(host) === 'openai' ? startingChatgpt() : undefined),
  });
  const client = surfaceClient(bridge, 'openai', {
    nativeModeId: 'chat', modelId: 'gpt-5-5', offered: ['Latest', 'GPT-5.6 Sol', 'GPT-5.5'],
  });
  const created = await openChat(client).catch((error) => ({ error }));
  return { created, log: await pageLog(bridge, 'https://chatgpt.com') };
}

test('a model chosen from a menu that opens only on a primary press, while its page drops early presses, is verified',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { created, log } = await createOnModel(t);
    assert.equal(created.error, undefined, String(created.error));
    assert.ok(log.ignoredPresses >= 1, 'presses were dropped while the page started');
    assert.ok(log.presses >= 2, 'the menu was opened to choose the model, then to read the chosen entry');
    assert.equal(log.keys.filter((key) => key !== 'Escape').length, 0, 'no key but Escape reached the page');
    assert.equal(log.untrusted, 0, 'each press was trusted input, which a page that ignores script events takes');
  });

test('an account shown only in a menu the starting page ignores at first is read once a later press opens it',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const bridge = await startBridge(t, {
      pageFor: ({ host }) => (providerAt(host) === 'openai' ? startingChatgpt({ menuAccount: true }) : undefined),
    });
    const identified = await identifyAt(bridge, 'https://chatgpt.com');
    assert.equal(identified.status, 'ok', JSON.stringify(identified));
    assert.equal(identified.value.accountId, OWNER);
    assert.deepEqual(identified.value.models, { chat: ['Latest', 'GPT-5.6 Sol', 'GPT-5.5'] });
  });

test('a Gemini picker drawn after the menu read gave up leaves the identified account that mode\'s models unread',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    // gemini.google.com drew its mode picker about 4.5 s after a new chat loaded; this page draws it later still.
    const bridge = await startBridge(t, {
      pageFor: ({ host }) => (providerAt(host) === 'google' ? pageOf('google', { behaviour: {
        pickerDelayMs: 8_000,
        menus: { model: { entries: [{ name: '3.5 Flash', role: 'menuitem', attributes: { 'data-mode-id': 'a1' } }] } },
      } }) : undefined),
    });
    const identified = await identifyAt(bridge, 'https://gemini.google.com');
    assert.equal(identified.status, 'ok', JSON.stringify(identified));
    assert.equal(identified.value.accountId, OWNER_EMAIL);
    // Gemini's model is chosen before its mode, so one unread menu leaves every mode it chooses unread.
    const unread = { unread: 'model menu was not read: model prepare control must resolve to one element (page shows 0)' };
    assert.deepEqual(identified.value.models, { chat: unread, deep_research: unread });
  });

/** A DeepSeek create in Search mode, whose toggle re-renders 1.5 s after its press, through `extension`. */
async function createInSearch(t, extension) {
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host }) => (providerAt(host) === 'deepseek'
      ? pageOf('deepseek', { behaviour: { toggleDelayMs: 1_500 } }) : undefined),
  });
  const client = surfaceClient(bridge, 'deepseek', { nativeModeId: 'search' });
  const created = await openChat(client).catch((error) => ({ error }));
  const log = await pageLog(bridge, 'https://chat.deepseek.com');
  // A page that never ran its script keeps no log; the create's error says why it never did.
  assert.ok(log, `the DeepSeek page never ran its script: ${String(created.error)}`);
  return { created, log };
}

test('a DeepSeek toggle that re-renders late is pressed once and verified once it shows',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { created, log } = await createInSearch(t);
    assert.equal(created.error, undefined, String(created.error));
    assert.equal(log.toggles, 1);
  });

test('a toggle pressed on every poll while it re-renders is pressed again, which can switch it back',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const pressAgain = await mutant(t, 'page-open.js',
      'await pollUntil(environment, MENU_PRESSES.polls, MENU_PRESSES.pollMs, chosen);',
      'await pollUntil(environment, MENU_PRESSES.polls, MENU_PRESSES.pollMs, ' +
        '() => chosen() || (activate(action, environment, `${name} option`), false));');
    const { log } = await createInSearch(t, pressAgain);
    // Whether the extra presses leave it switched back depends on when each re-render lands; they are always there.
    assert.ok(log.toggles > 1, `${log.toggles} presses`);
  });
