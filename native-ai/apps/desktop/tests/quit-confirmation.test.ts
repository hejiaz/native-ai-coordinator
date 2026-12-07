import assert from 'node:assert/strict';
import test from 'node:test';

import { quitConfirmationWords } from '../main/lifecycle/quit-words.ts';

test('the quit dialog says what stops and what keeps running in plain words, each count with its noun', () => {
  const some = quitConfirmationWords({ localJobIds: ['job:1'], unobservedSessionIds: ['session:a', 'session:b'] });
  assert.equal(some.message, 'Quit Native AI Coordinator?');
  assert.equal(some.detail, '1 local command will stop.\n'
    + '2 chats may keep running in their apps while this app is closed.');
  const one = quitConfirmationWords({ localJobIds: ['job:1', 'job:2'], unobservedSessionIds: ['session:a'] });
  assert.equal(one.detail, '2 local commands will stop.\n1 chat may keep running in its app while this app is closed.');
  const none = quitConfirmationWords({ localJobIds: [], unobservedSessionIds: [] });
  assert.equal(none.detail, 'No local command is running, and nothing keeps running while this app is closed.');
  for (const { detail } of [some, one, none]) assert.doesNotMatch(detail, /\(s\)|native session|unobserved/);
});

test('when the coordinator does not answer, the quit dialog says it cannot tell and quits without waiting', () => {
  assert.equal(quitConfirmationWords(undefined).detail, 'The coordinator did not answer, so the app cannot tell '
    + 'what keeps running. Quitting stops the coordinator without waiting for it.');
});
