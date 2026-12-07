import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkBridgeResult } from '../extension/bridge-results.js';
import { BRIDGE_OPERATIONS } from '../extension/protocol-contract.js';

const settings = { observedNativeModeId: 'chat', observedModelId: null, observedEffortId: null };
const identity = {
  providerOrigin: 'https://claude.ai', accountId: 'Owner Name', conversationId: 'c-1',
  conversationLocator: 'https://claude.ai/chat/c-1', ...settings,
};
const answeredBy = { browserProfileId: 'browser-profile:1', providerOrigin: 'https://claude.ai' };
const VALID = {
  identify: [
    { ...answeredBy, accountId: 'Owner Name', models: { chat: ['Opus 5.5'], research: { unread: 'lists no model' } } },
    { ...answeredBy, accountId: 'Owner Name', models: {} },
    { ...answeredBy, accountId: null, reason: 'the page shows no account' },
    // An account identity is read however long the provider makes it.
    { ...answeredBy, accountId: `Owner ${'N'.repeat(1_000)}`, models: {} },
    // A menu's models are read however many it offers and however long a name.
    { ...answeredBy, accountId: 'Owner Name',
      models: { chat: [...Array.from({ length: 30 }, (_, index) => `Model ${index}`), 'x'.repeat(200)] } },
  ],
  discover: [
    { profileId: 'native-ai/anthropic/browser-extension@1', ...identity },
    { profileId: 'native-ai/anthropic/browser-extension@1', ...identity, conversationId: null,
      conversationLocator: null },
    // A conversation URL and an account identity as long as the provider makes them.
    { profileId: 'native-ai/anthropic/browser-extension@1', ...identity, accountId: 'O'.repeat(1_000),
      conversationLocator: `https://claude.ai/chat/${'c'.repeat(5_000)}` },
  ],
  open_session: [{ conversationId: null, ...settings }],
  prepare_turn: [
    { attemptId: 'a-1', nativeAttemptAnchor: 'turn-anchor:none' },
    // A unit key read from the page is as long as the provider makes it.
    { attemptId: 'a-1', nativeAttemptAnchor: `turn-anchor:${'k'.repeat(600)}` },
  ],
  send_turn: [{ attemptId: 'a-1' }, { attemptId: 'a-1', seen: true }],
  observe: [
    { attemptId: 'a-1', state: 'running', detail: 'thinking' },
    { attemptId: 'a-1', state: 'running', stage: 'plan_overdue' },
    { attemptId: 'a-1', state: 'completed', responseId: 'r-1' },
    { attemptId: 'a-1', state: 'completed', responseId: 'r'.repeat(600) },
    { attemptId: 'a-1', state: 'unknown', detail: 'the page shows a reply but not this turn\'s message', seen: true },
  ],
  collect: [
    { attemptId: 'a-1', responseId: 'r-1', text: 'The answer.' },
    { attemptId: 'a-1', responseId: 'r-1', text: 'Part of the answer.', incomplete: true },
    // A reply the page attributed to the turn is the reply whatever it holds: empty, blank, or longer than any turn's
    // own text.
    { attemptId: 'a-1', responseId: 'r-1', text: '' },
    { attemptId: 'a-1', responseId: 'r-1', text: ' \n ' },
    { attemptId: 'a-1', responseId: 'r-1', text: 'x'.repeat(2 * 1024 * 1024) },
    // A document the reply wrote, downloaded as the product names it, of whatever type.
    { attemptId: 'a-1', responseId: 'r-1', text: 'The note.', exportedFile: '/Users/owner/Downloads/plan (1).md' },
  ],
  reopen: [{ conversationId: 'c-1', ...settings }],
  release_hold: [{ released: false }],
  close_session: [{ closed: true }],
};

test('every bridge operation answers a value its one result rule accepts', () => {
  assert.deepEqual(Object.keys(VALID).sort(), [...BRIDGE_OPERATIONS].sort());
  for (const [operation, values] of Object.entries(VALID)) {
    for (const value of values) assert.deepEqual(checkBridgeResult(operation, value), value, operation);
  }
});

// The app reads of each answer only what its readers read: what else a page answers, or leaves out, goes unchecked.
test('a result is read by the fields the app reads: one lacking the rest, or carrying more, is accepted as it came', () => {
  const extra = { extra: 1 };
  const READ = {
    identify: [
      { browserProfileId: 'browser-profile:1', accountId: 'Owner Name', models: {}, ...extra },
      { browserProfileId: 'browser-profile:1', accountId: null, reason: 'the page shows no account', models: {} },
    ],
    discover: [
      { providerOrigin: 'https://claude.ai', accountId: 'Owner Name', conversationLocator: 'https://claude.ai/chat/c-1',
        ...settings, tabId: 8 },
      { providerOrigin: 'https://claude.ai', accountId: 'Owner Name', conversationLocator: null, ...settings,
        conversationId: 'c-1' },
    ],
    open_session: [{}, extra],
    prepare_turn: [{ nativeAttemptAnchor: 'turn-anchor:none', ...extra }],
    send_turn: [{}, extra],
    observe: [
      { state: 'running', stage: 'drafting', ...extra },
      { state: 'completed', responseId: 'r-1' },
    ],
    collect: [{ text: 'The answer.' }, { text: 'The answer.', ...extra }],
    reopen: [{}, extra],
    release_hold: [{}, extra],
    close_session: [{}, extra],
  };
  assert.deepEqual(Object.keys(READ).sort(), [...BRIDGE_OPERATIONS].sort());
  for (const [operation, values] of Object.entries(READ)) {
    for (const value of values) {
      assert.deepEqual(checkBridgeResult(operation, value), value, `${operation} ${JSON.stringify(value)}`);
    }
  }
});

test('a result outside its rule is refused, naming the field it breaks', () => {
  const [account, , none] = VALID.identify;
  const [discovered] = VALID.discover;
  const models = /identify result\.models is invalid$/;
  for (const [operation, value, refusal] of [
    ['identify', { ...account, accountId: ' padded' }, /identify result\.accountId is invalid$/],
    ['identify', { ...account, models: { chat: [] } }, models],
    ['identify', { ...account, models: { chat: ['Latest', 'Latest'] } }, models],
    ['identify', { ...account, models: { chat: ['Two\nlines'] } }, models],
    ['identify', { ...account, models: { 'chat mode': ['Latest'] } }, models],
    ['identify', { ...account, models: { chat: { unread: '' } } }, models],
    ['identify', { ...account, models: { chat: { unread: 'why', names: [] } } }, models],
    ['identify', { ...none, reason: undefined }, /identify result\.reason is invalid$/],
    ['discover', { ...discovered, conversationLocator: 'https://example.com/chat/c-1' },
      /discover result\.conversationLocator is invalid$/],
    ['discover', { ...discovered, observedModelId: 'model id' }, /discover result\.observedModelId is invalid$/],
    ['prepare_turn', { attemptId: 'a-1' }, /prepare_turn result\.nativeAttemptAnchor is invalid$/],
    // A submit says only that its page showed the turn's own message; nothing else stands for that.
    ['send_turn', { attemptId: 'a-1', seen: false }, /send_turn result\.seen is invalid$/],
    ['send_turn', { attemptId: 'a-1', seen: 'yes' }, /send_turn result\.seen is invalid$/],
    ['observe', { attemptId: 'a-1', state: 'done' }, /observe result\.state is invalid$/],
    ['observe', { attemptId: 'a-1', state: 'unknown', seen: 'a reply' }, /observe result\.seen is invalid$/],
    ['collect', { ...VALID.collect[0], text: undefined }, /collect result\.text is invalid$/],
    ['collect', { ...VALID.collect[0], text: 7 }, /collect result\.text is invalid$/],
    ['collect', { ...VALID.collect[0], incomplete: 'The reply may be incomplete.' },
      /collect result\.incomplete is invalid$/],
    ['collect', null, /collect result must be an object$/],
  ]) {
    assert.throws(() => checkBridgeResult(operation, value), refusal, `${operation} ${JSON.stringify(value)}`);
  }
});
