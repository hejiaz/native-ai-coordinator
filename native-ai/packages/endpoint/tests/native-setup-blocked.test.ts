import assert from 'node:assert/strict';
import test from 'node:test';
import { ANOTHER_ACCOUNT, NO_ACCOUNT, TURN_NOT_SENT } from '@native-ai/native-bridge/protocol-contract';
import { expectBridgeOk } from '../src/providers/browser/native-bridge-values.ts';
import { browserAccountBindings } from '../src/providers/targets.ts';
import {
  AdapterOperationError, NativeAccountUnusableError, NativeSetupBlockedError, NativeTurnNotSentError,
} from '../src/sdk/adapter.ts';

// A browser failure says where it stopped and whether anything was sent, in one checked field the app reads, never the
// detail's words (owner, 2026-11-23). A setup the page names as gone, or covered by a sign-in, authorization or payment
// dialog, made nothing and no other try changes it: its step is blocked, named by that stage so its planner reads why,
// and routed without a retry. Any other setup failure keeps the error its outcome proves, and one with no such outcome
// that proved nothing sent made nothing, so its setup is tried again (owner, 2026-11-23); a popup of any other kind left
// over the page is such a failure, waited out by a later try (owner, 2026-11-24).

const ORIGIN = 'https://chatgpt.com';

function thrownBy(answer: Parameters<typeof expectBridgeOk>[0], operation: string): unknown {
  try {
    expectBridgeOk(answer, operation, ORIGIN);
  } catch (error) {
    return error;
  }
  return assert.fail(`${operation} answered`);
}

test('a setup the page names gone or behind a sign-in blocks its step, made nothing, naming its stage', () => {
  const detail = 'browser operation could not be verified: model selection could not be verified (menu step: model ' +
    '"GPT-5.5" is no longer offered: its menu lists "Latest", "GPT-5.5 Pro")';
  for (const stage of ['model_gone', 'obstructed:auth'] as const) {
    for (const operation of ['open_session', 'prepare_turn', 'reopen']) {
      const error = thrownBy({ status: 'unknown', detail, stage, sent: false }, operation);
      assert.ok(error instanceof NativeSetupBlockedError, `${operation} at ${stage}`);
      assert.ok(error instanceof AdapterOperationError);
      assert.deepEqual([error.madeNothing, error.classification], [true, 'capability_changed'], stage);
      assert.ok(error.message.includes(stage), `the step's blocked reason names ${stage}: ${error.message}`);
      assert.ok(error.message.includes(detail), error.message);
    }
  }
});

// A pinned model the page no longer offers names what its menu listed in the bridge's checked field, by each mode the
// names are offered in (owner, 2026-11-24). The error carries them as those modes' observed models, in the form identify
// gives an observation, so the ids planning routes them under come from the one rule (offeredModelIds), never from the
// detail's words.
test('a model no longer offered carries what its menu listed as its modes\' observed models, as identify gives them',
  () => {
  const detail = 'browser operation could not be verified: model selection could not be verified (menu step: model ' +
    '"GPT-5.5" is no longer offered: its menu lists "GPT-5.6 Sol", "GPT-5.6 Pro")';
  const names = ['GPT-5.6 Sol', 'GPT-5.6 Pro'];
  const offeredModels = { chat: names, deep_research: names };
  const error = thrownBy({ status: 'unknown', detail, stage: 'model_gone', sent: false, offeredModels } as
    Parameters<typeof expectBridgeOk>[0], 'prepare_turn') as NativeSetupBlockedError & { offeredModels?: unknown };
  assert.ok(error instanceof NativeSetupBlockedError);
  const records = [{ model: 'GPT-5.6 Sol' }, { model: 'GPT-5.6 Pro' }];
  assert.deepEqual(error.offeredModels, { chat: records, deep_research: records });
  const observed = error.offeredModels as Record<string, { model: string }[]>;
  const account = { browserProfileId: 'profile-1', providerOrigin: ORIGIN, accountId: 'a@b.c',
    offeredModels: Object.fromEntries(Object.entries(observed).map(([mode, models]) =>
      [mode, models.map(({ model }) => model)])) };
  for (const mode of ['chat', 'deep_research']) {
    const routed = new Set(browserAccountBindings('openai', account)
      .filter(({ nativeModeId }) => nativeModeId === mode).map(({ modelId }) => modelId));
    assert.deepEqual([...routed].sort(), [undefined, 'gpt-5-6-pro', 'gpt-5-6-sol'].sort(), mode);
  }

  // A detail's words are never read for models: a failure that lists none in its field carries none.
  const unlisted = thrownBy({ status: 'unknown', detail, stage: 'model_gone', sent: false }, 'open_session') as
    NativeSetupBlockedError & { offeredModels?: unknown };
  assert.equal(unlisted.offeredModels, undefined);
  const covered = thrownBy({ status: 'unknown', detail, stage: 'obstructed:auth', sent: false }, 'open_session') as
    NativeSetupBlockedError & { offeredModels?: unknown };
  assert.equal(covered.offeredModels, undefined);
});

test('any other setup failure keeps the error its outcome proves, whatever stage it names', () => {
  const unsent = thrownBy({ status: 'unknown', detail: `${TURN_NOT_SENT}: send control is disabled`,
    stage: 'actionable', sent: false }, 'send_turn');
  assert.ok(unsent instanceof NativeTurnNotSentError && !(unsent instanceof NativeSetupBlockedError));

  const another = thrownBy({ status: 'unknown', detail: ANOTHER_ACCOUNT, stage: 'page_mismatch', sent: false },
    'prepare_turn');
  assert.ok(another instanceof NativeAccountUnusableError);

  const unread = thrownBy({ status: 'unknown', detail: `${NO_ACCOUNT}: account is not shown`, stage: 'auth',
    sent: false }, 'prepare_turn');
  assert.ok(unread instanceof AdapterOperationError && !(unread instanceof NativeSetupBlockedError));
  assert.equal(unread.madeNothing, true);

  // Whether an unread page made nothing is the checked field's to say, not the detail's outcome: a read of a turn whose
  // page shows no account cannot say whether its turn was sent, and is read as any other read that cannot say.
  for (const operation of ['observe', 'collect']) {
    const unreadTurn = thrownBy({ status: 'unknown', detail: `${NO_ACCOUNT}: account is not shown`, stage: 'auth',
      sent: 'unknown' }, operation);
    assert.ok(unreadTurn instanceof AdapterOperationError && unreadTurn.constructor === AdapterOperationError);
    assert.deepEqual([unreadTurn.madeNothing, unreadTurn.classification], [false, undefined], operation);
  }
});

test('a setup failure whose page proved nothing sent made nothing, by its checked field, naming its stage', () => {
  const detail = 'browser operation could not be verified: native mode selection could not be verified';
  // A request no page step answered (no_page_answer), whose worker, host or client said nothing was sent, too.
  for (const stage of [
    'locate', 'actionable', 'obstructed:unknown', 'press_no_effect', 'page_mismatch', 'no_page_answer',
  ] as const) {
    for (const operation of ['open_session', 'prepare_turn', 'send_turn']) {
      const error = thrownBy({ status: 'unknown', detail, stage, sent: false }, operation);
      assert.ok(error instanceof AdapterOperationError, `${operation} at ${stage}`);
      assert.ok(!(error instanceof NativeSetupBlockedError), stage);
      assert.deepEqual([error.madeNothing, error.classification], [true, undefined], stage);
      assert.ok(error.message.includes(stage), `the failure names ${stage}: ${error.message}`);
      assert.ok(error.message.includes(detail), error.message);
    }
  }
  // A failure that may follow a sent turn, or that names no field, keeps what it was.
  for (const answer of [{ stage: 'locate', sent: 'unknown' }, { stage: 'no_page_answer', sent: 'unknown' }, {}] as const) {
    const error = thrownBy({ status: 'unknown', detail, ...answer }, 'send_turn');
    assert.ok(error instanceof AdapterOperationError);
    assert.equal(error.madeNothing, false, JSON.stringify(answer));
  }
  const unsupported = thrownBy({ status: 'unsupported', detail: 'no such control', stage: 'locate', sent: false },
    'prepare_turn');
  assert.ok(unsupported instanceof AdapterOperationError);
  assert.equal(unsupported.classification, 'capability_changed');
});

test('a dialog over a page whose turn may be sent never reads as a setup that made nothing', () => {
  const error = thrownBy({ status: 'unknown', detail: 'browser operation could not be verified: mode confirmation ' +
    'control is covered by a sign-in dialog', stage: 'obstructed:auth', sent: 'unknown' }, 'observe');
  assert.ok(error instanceof AdapterOperationError);
  assert.ok(!(error instanceof NativeSetupBlockedError));
  assert.equal(error.madeNothing, false);
});
