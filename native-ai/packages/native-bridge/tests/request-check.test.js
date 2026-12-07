import assert from 'node:assert/strict';
import { test } from 'node:test';

import { validateBrowserRequest } from '../extension/dispatcher.js';
import { validateBinding as validateBrowserBinding } from '../extension/protocol.js';

// A binding names the target's mode, model and effort, the settings the extension reads, and nothing else of the key.
const grant = {
  surfaceKey: { nativeModeId: 'chat', modelId: 'provider_default', effortId: 'provider_default' },
  providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1', accountId: 'account-1',
};
const binding = { ...grant, conversationLocator: 'https://chatgpt.com/c/conversation-1', sessionClaim: 'session:0123abcd' };

test('the extension checks the exact target in every binding it receives', () => {
  // An account identity and a conversation URL are as long as the provider makes them.
  for (const target of [grant, { ...grant, accountId: 'Google Account: User (person@example.com)' },
    { ...grant, accountId: `Owner ${'N'.repeat(1_000)}` },
    { ...grant, conversationLocator: `https://chatgpt.com/c/${'c'.repeat(5_000)}` }]) {
    assert.deepEqual(validateBrowserBinding(target), target);
  }
  for (const session of [{}, { sessionClaim: 'session:0123abcd' }, { conversationLocator: binding.conversationLocator }]) {
    assert.deepEqual(validateBrowserBinding({ ...grant, ...session }), { ...grant, ...session });
  }
  // The app's grant carries its target's whole key; the extension reads, and passes on, the three settings alone.
  const key = { ...grant.surfaceKey, providerId: 'openai', accountBindingId: 'account-binding-1' };
  assert.deepEqual(validateBrowserBinding({ ...grant, surfaceKey: key }), grant);
  for (const target of [
    { ...grant, providerOrigin: 'https://chatgpt.com/path' },
    { ...grant, providerOrigin: 'http://chatgpt.com' },
    { ...grant, accountId: '' },
    { ...grant, accountId: ' padded' },
    { ...grant, browserProfileId: 'profile 1' },
    { ...grant, surfaceKey: { ...grant.surfaceKey, modelId: 'model id' } },
  ]) {
    assert.throws(() => validateBrowserBinding(target));
  }
  for (const mutation of [
    { ...binding, unexpected: true },
    { ...binding, browserTargetId: 'tab:8' },
    { ...binding, sessionClaim: 'claim with spaces' },
    { ...binding, conversationLocator: 'https://chatgpt.com/c/conversation-1?model=x' },
    { ...binding, conversationLocator: 'https://evil.example/c/conversation-1' },
    { ...binding, conversationLocator: 'https://chatgpt.com/' },
  ]) {
    assert.throws(() => validateBrowserBinding(mutation));
  }
});

test('the extension\'s one request check accepts exactly the requests the bridge protocol describes', () => {
  const session = { ...grant, sessionClaim: 'session:0123abcd', conversationLocator: binding.conversationLocator };
  const reading = {
    attemptId: 'attempt-1', nativeAttemptAnchor: 'turn-anchor:none', textStart: 'Go.', startedAtMs: 1,
  };
  const identify = {
    requestId: 'request-1', operation: 'identify', binding: { providerOrigin: grant.providerOrigin }, payload: {},
  };
  const open = {
    requestId: 'request-1', operation: 'open_session', binding: { ...grant, sessionClaim: 'session:0123abcd' },
    // A create names its settings once, in the binding it carries, so its payload is its mode.
    payload: { mode: 'create' },
  };
  const send = {
    requestId: 'request-1', operation: 'send_turn', binding: session,
    payload: { attemptId: 'attempt-1', text: 'Go.', nativeAttemptAnchor: reading.nativeAttemptAnchor },
  };
  const observe = {
    requestId: 'request-1', operation: 'observe', binding: session, payload: reading,
    offeredModelNames: ['Latest', 'GPT-5.6 Sol'],
  };
  const requests = [
    identify, open, send, observe,
    // The models a page offers are carried however many there are and however long a name.
    { ...observe, offeredModelNames: Array.from({ length: 40 }, (_, index) => `Model ${index}`) },
    { ...observe, offeredModelNames: ['x'.repeat(200)] },
    ...['discover', 'reopen', 'release_hold', 'close_session'].map((operation) =>
      ({ requestId: 'request-1', operation, binding: session, payload: {} })),
    { requestId: 'request-1', operation: 'prepare_turn', binding: session, payload: { attemptId: 'attempt-1' } },
    { requestId: 'request-1', operation: 'collect', binding: session, payload: { ...reading, responseId: 'reply-1' } },
  ];
  const refused = [
    { ...observe, nonce: 'n' },
    { ...observe, requestId: 'has spaces' },
    { ...observe, operation: 'eval_script' },
    { ...observe, payload: { ...reading, selector: '#send' } },
    { ...observe, payload: { ...reading, textStart: '' } },
    { ...observe, payload: { ...reading, textStart: 'x'.repeat(4097) } },
    { ...observe, payload: { ...reading, startedAtMs: -1 } },
    { ...observe, payload: { ...reading, startedAtMs: 1.5 } },
    { ...observe, binding: { ...session, conversationLocator: 'https://evil.example/c/conversation-1' } },
    { ...observe, offeredModelNames: 'Latest' },
    { ...observe, offeredModelNames: [7] },
    { ...observe, offeredModelNames: ['Two\nlines'] },
    { ...observe, offeredModelNames: [' Latest'] },
    { ...identify, binding: grant },
    { ...open, payload: { ...open.payload, mode: 'fork' } },
    { ...open, payload: { ...open.payload, nativeModeId: 'chat' } },
    { ...send, payload: { ...send.payload, text: '' } },
  ];
  const accepted = (request) => {
    try {
      validateBrowserRequest(request, grant.browserProfileId);
      return true;
    } catch {
      return false;
    }
  };
  for (const request of requests) {
    assert.equal(accepted(request), true, JSON.stringify(request));
  }
  for (const request of refused) {
    assert.equal(accepted(request), false, JSON.stringify(request));
  }
});
