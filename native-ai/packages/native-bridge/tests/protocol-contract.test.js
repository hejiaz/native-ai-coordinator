import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BRIDGE_OPERATIONS, failedClosed, isBridgeField, isConversationOn, isDetail, isExactHttpsOrigin, isIdentityText,
  isProviderNamedField, isPageText, isUrlText, validateOperationPayload,
} from '../extension/protocol-contract.js';

test('every hop applies one set of field rules: ids, one-line text, URLs, origins, conversations, page text', () => {
  const holds = (rule, accepted, refused) => {
    for (const value of accepted) assert.equal(rule(value), true, `${rule.name} accepts ${JSON.stringify(value)}`);
    for (const value of refused) assert.equal(rule(value), false, `${rule.name} refuses ${JSON.stringify(value)}`);
  };
  holds(isBridgeField, ['a', 'tab:7', 'session:0123abcd', 'x'.repeat(256), 'a.b_c:d@e/f-g'],
    ['', 'has space', 'x'.repeat(257), 'ünicode', 7, null, undefined]);
  // A model or effort id a provider names is in the same alphabet, of whatever length the provider gives it.
  holds(isProviderNamedField, ['gpt-5-6-sol', 'x'.repeat(600)], ['', 'has space', 'ünicode', 7, null, undefined]);
  // An account identity and a conversation URL the page shows are one clean line, as long as the provider makes them.
  holds(isIdentityText, ['Owner Name', 'Google Account: User (person@example.com)', 'x'.repeat(5_000)],
    ['', ' padded', 'padded ', 'two\nlines', 'bell\u0007', 7, null]);
  holds(isUrlText, ['https://claude.ai/chat/1', `https://claude.ai/chat/${'x'.repeat(5_000)}`],
    ['', ' https://claude.ai', 'https://claude.ai/chat/1\n', 7]);
  holds(isExactHttpsOrigin, ['https://claude.ai', 'https://localhost:8443'],
    ['http://claude.ai', 'https://claude.ai/', 'https://claude.ai/new', 'https://claude.ai?x', 'claude.ai', '']);
  const on = (value) => isConversationOn(value, 'https://claude.ai');
  holds(on, ['https://claude.ai/chat/1', 'https://claude.ai/chat/1/'],
    ['https://claude.ai/', 'https://claude.ai', 'https://claude.ai/chat/1?x=1', 'https://claude.ai/chat/1#reply',
      'https://example.com/chat/1', 'not a url', 7]);
  holds(isPageText, ['x', 'x'.repeat(256 * 1024)], ['', 'x'.repeat(256 * 1024 + 1), 7]);
  holds(isDetail, ['why', 'x'.repeat(2048)], ['', 'x'.repeat(2049)]);
});

const attempt = { attemptId: 'attempt-1' };
// What a turn's reading carries from the app's turn record: where it began, how it begins, and when it was sent.
const turn = {
  ...attempt, nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Summarize the notes.', startedAtMs: 1_000,
};
const VALID_PAYLOADS = {
  identify: [{}, {}],
  discover: [{}, {}],
  open_session: [{ mode: 'create' }, { mode: 'create' }],
  prepare_turn: [attempt, attempt],
  send_turn: [
    { ...attempt, text: 'Run once.', nativeAttemptAnchor: 'turn-anchor:none' },
    { ...attempt, text: 'Run once.', nativeAttemptAnchor: 'turn-anchor:none' },
  ],
  observe: [turn, turn],
  collect: [{ ...turn, responseId: 'response-1' }, { ...turn, responseId: 'response-1' }],
  reopen: [{}, {}],
  release_hold: [{}, {}],
  close_session: [{}, {}],
};

test('every bridge operation payload validates to exactly its allowlisted fields', () => {
  assert.deepEqual(Object.keys(VALID_PAYLOADS), [...BRIDGE_OPERATIONS]);
  for (const [operation, [input, expected]] of Object.entries(VALID_PAYLOADS)) {
    assert.deepEqual(validateOperationPayload(operation, input), expected, operation);
  }
  assert.deepEqual(validateOperationPayload('collect', turn), turn, 'responseId is optional');
  // A turn's anchor and its reply's id are the page's own keys, as long as the provider makes them.
  const keyed = { ...turn, nativeAttemptAnchor: `turn-anchor:${'k'.repeat(600)}`, responseId: 'r'.repeat(600) };
  assert.deepEqual(validateOperationPayload('collect', keyed), keyed);
  assert.throws(() => validateOperationPayload('collect', { ...keyed, responseId: 'has space' }), /field responseId/);
  // A read of a turn whose delivery stayed unknown loads its conversation again first.
  assert.deepEqual(validateOperationPayload('observe', { ...turn, reload: true }), { ...turn, reload: true });
  // A read of a turn its record holds acknowledged says so: the page took it.
  assert.deepEqual(validateOperationPayload('observe', { ...turn, acknowledged: true }), { ...turn, acknowledged: true });
});

test('a malformed operation payload is rejected before any browser action', () => {
  const rejected = [
    ['send_turn', { ...attempt, text: 'missing anchor' }, /nativeAttemptAnchor/],
    ['send_turn', { ...attempt, text: 'Run.', nativeAttemptAnchor: 'anchor', extra: true }, /payload\.extra is not recognized/],
    ['send_turn', { ...attempt, text: '', nativeAttemptAnchor: 'anchor' }, /field text is invalid/],
    ['send_turn', { ...attempt, text: 'x'.repeat(256 * 1024 + 1), nativeAttemptAnchor: 'anchor' }, /field text is invalid/],
    ['prepare_turn', { attemptId: 'attempt 1' }, /field attemptId is invalid/],
    ['prepare_turn', {}, /field attemptId is invalid/],
    ['observe', null, /must be an object/],
    ['observe', attempt, /field nativeAttemptAnchor is invalid/],
    ['observe', { ...turn, textStart: '' }, /field textStart is invalid/],
    ['observe', { ...turn, startedAtMs: -1 }, /field startedAtMs is invalid/],
    ['collect', { ...turn, startedAtMs: 1.5 }, /field startedAtMs is invalid/],
    ['observe', { ...turn, textStart: 'x'.repeat(4097) }, /field textStart is invalid/],
    ['observe', { ...turn, reload: false }, /field reload is invalid/],
    ['observe', { ...turn, reload: 'yes' }, /field reload is invalid/],
    ['collect', { ...turn, reload: true }, /payload\.reload is not recognized/],
    ['observe', { ...turn, acknowledged: false }, /field acknowledged is invalid/],
    ['collect', { ...turn, acknowledged: true }, /payload\.acknowledged is not recognized/],
    ['observe', [turn], /must be an object/],
    ['observe', Object.assign(Object.create({ inherited: true }), turn), /must be a plain object/],
    ['open_session', { mode: 'resume' }, /session mode is invalid/],
    ['open_session', { mode: 'create', nativeModeId: 'chat' }, /payload\.nativeModeId is not recognized/],
    ['toString', {}, /not allowlisted/],
    ['__proto__', {}, /not allowlisted/],
  ];
  for (const [operation, input, message] of rejected) {
    assert.throws(() => validateOperationPayload(operation, input), message, operation);
  }
});

// A send's attached files are bounded and named as the page shows them, before any browser action.
test('a send carries its attached files, each a file name, and a malformed one is refused before any browser action',
  () => {
    const send = { ...attempt, text: 'Read the attached file.', nativeAttemptAnchor: 'anchor' };
    const at = (name) => ({ name, path: `/w/attached-1/${name}` });
    const files = [at('notes.md'), at('steps__1__reply.md')];
    assert.deepEqual(validateOperationPayload('send_turn', { ...send, attachments: files }), { ...send, attachments: files });
    const refused = [
      [[], /field attachments is invalid/],
      ['notes.md', /field attachments is invalid/],
      [[{ name: 'steps/reply.md', path: '/w/steps/reply.md' }], /attachment name/],
      [[{ name: '', path: '/w/' }], /attachment name/],
      [[{ name: 'a\nb.md', path: '/w/a\nb.md' }], /attachment name/],
      [[at('a.md'), at('a.md')], /attachment name a\.md is repeated/],
      [[{ name: 'a.md', path: 1 }], /attachment a\.md path/],
      [Array.from({ length: 33 }, (_, index) => at(`${index}.md`)), /field attachments is invalid/],
    ];
    for (const [attachments, message] of refused) {
      assert.throws(() => validateOperationPayload('send_turn', { ...send, attachments }), message);
    }
  });

// Chrome drops a file from disk alone, named as its path ends (owner, 2026-11-29: Chrome's own drag carries a submit's files), so a
// send carries each attached file as its name and the absolute path the app wrote it to, never its text.
test('a send carries its attached files by name and absolute path, the path ending in the name', () => {
  const send = { ...attempt, text: 'Read the attached file.', nativeAttemptAnchor: 'anchor' };
  const files = [{ name: 'notes.md', path: '/w/.native-ai/tasks/t/attached-1/notes.md' }];
  assert.deepEqual(validateOperationPayload('send_turn', { ...send, attachments: files }), { ...send, attachments: files });
  for (const [attachments, message] of [
    [[{ name: 'notes.md', text: '# Notes' }], /attachment field text is not recognized/],
    [[{ name: 'notes.md', path: 'attached-1/notes.md' }], /attachment notes\.md path/],
    [[{ name: 'notes.md', path: '/w/attached-1/other.md' }], /attachment notes\.md path/],
    [[{ name: 'notes.md', path: '/w/attached-1/notes.md\n' }], /attachment notes\.md path/],
    [[{ name: 'notes.md' }], /attachment notes\.md path/],
  ]) {
    assert.throws(() => validateOperationPayload('send_turn', { ...send, attachments }), message);
  }
});

// What an answer no page step made says of a turn's send, by operation: only a reading of a sent turn cannot say, and
// a submit may have sent its turn only where its Send press may have gone; no other operation sends one.
test('an answer no page step made says, for each bridge operation, whether its turn may have been sent', () => {
  const SENT = {
    identify: [false, false],
    discover: [false, false],
    open_session: [false, false],
    prepare_turn: [false, false],
    send_turn: [false, 'unknown'],
    observe: ['unknown', 'unknown'],
    collect: ['unknown', 'unknown'],
    reopen: [false, false],
    release_hold: [false, false],
    close_session: [false, false],
  };
  assert.deepEqual(Object.keys(SENT), [...BRIDGE_OPERATIONS]);
  for (const [operation, [unpressed, pressed]] of Object.entries(SENT)) {
    const request = { requestId: 'request-1', operation };
    assert.deepEqual(failedClosed(request, 'no answer'),
      { requestId: 'request-1', status: 'unknown', detail: 'no answer', stage: 'no_page_answer', sent: unpressed },
      `${operation}, its Send press not gone`);
    assert.equal(failedClosed(request, 'no answer', true).sent, pressed, `${operation}, its Send press may have gone`);
  }
});
