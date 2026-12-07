import assert from 'node:assert/strict';
import test from 'node:test';
import { TURN_FAILED } from '@native-ai/native-bridge/protocol-contract';
import { expectBridgeOk } from '../src/providers/browser/native-bridge-values.ts';
import { AdapterOperationError, NativeTurnFailedError, NativeUsageLimitError } from '../src/sdk/adapter.ts';

// A page that shows a turn's reply ended without an answer (chat.z.ai's error box, with no busy control) proves the turn
// was sent and will not complete: its reading throws the named failure, never a running turn waited on to the limit.
test('an observe or collect whose page shows the reply ended without an answer throws the named turn failure, which ' +
  'made something on the page, saying what the page showed', () => {
  assert.equal(TURN_FAILED, 'the provider ended the reply without an answer');
  const detail = `${TURN_FAILED}: no plan drawn by the plan limit, 300 s after the turn started (this page loaded ` +
    'after the turn started); page visible';
  for (const operation of ['observe', 'collect']) {
    const error = (() => {
      try {
        expectBridgeOk({ status: 'unknown', detail }, operation, 'https://gemini.google.com');
      } catch (thrown) {
        return thrown;
      }
      return assert.fail(`${operation} answered`);
    })();
    assert.ok(error instanceof NativeTurnFailedError, operation);
    assert.ok(error instanceof AdapterOperationError, operation);
    assert.deepEqual([error.message, error.madeNothing], [`${operation} unknown: ${detail}`, false], operation);
  }
});

// Grok's usage-limit notice (seen 2026-12-04) ends a turn as the provider's limit: a turn failed on its page, named so.
test('an observe or collect whose page shows the provider\'s usage-limit notice throws the named turn failure', () => {
  const detail = 'the provider reports the account\'s usage limit reached: the reply shows the provider\'s ' +
    'usage-limit notice and says "Free tier limit reached"';
  for (const operation of ['observe', 'collect']) {
    let error: unknown;
    try { expectBridgeOk({ status: 'unknown', detail }, operation, 'https://grok.com'); } catch (thrown) { error = thrown; }
    assert.ok(error instanceof NativeUsageLimitError, `${operation}: a usage limit is named apart`);
    assert.ok(error instanceof NativeTurnFailedError, operation);
    assert.deepEqual([(error as NativeTurnFailedError).message, (error as NativeTurnFailedError).madeNothing],
      [`${operation} unknown: ${detail}`, false], operation);
  }
});
