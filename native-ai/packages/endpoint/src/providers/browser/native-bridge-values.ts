import { providerNamedField, type BridgeHandlerResult } from '@native-ai/native-bridge';
import {
  checkBridgeFailure, checkBridgeResult, type BridgeResults, type ModelsByMode,
} from '@native-ai/native-bridge/bridge-results';
import {
  ANOTHER_ACCOUNT, SESSION_BUSY, SESSION_TAB_LOST, TURN_FAILED, TURN_NOT_COMPLETED, TURN_NOT_SENT, USAGE_LIMIT_REACHED,
} from '@native-ai/native-bridge/protocol-contract';
import { parse, sha256, type AccountObservationRecord } from '@native-ai/shared';
import {
  AdapterOperationError, NativeAccountUnusableError, NativeSessionBusyError, NativeSessionLostError,
  NativeSetupBlockedError, NativeTurnFailedError, NativeTurnNotCompletedError, NativeTurnNotSentError, NativeUsageLimitError,
  adapterChecked,
  type AccountAnswer,
} from '../../sdk/adapter.ts';

/**
 * The value `operation` answered, by the bridge's one result table, read here once; an adapter error names what is wrong
 * under `label`. The page check already bound each value to the request's account, conversation and settings.
 */
export function bridgeResult<O extends keyof BridgeResults>(
  operation: O, value: unknown, label: string,
): BridgeResults[O] {
  return adapterChecked(() => checkBridgeResult(operation, value, label));
}

const OUTCOMES = [
  ANOTHER_ACCOUNT, SESSION_BUSY, SESSION_TAB_LOST, TURN_FAILED, TURN_NOT_COMPLETED, TURN_NOT_SENT, USAGE_LIMIT_REACHED,
];

/**
 * An answered operation, or the named error its outcome proves (see protocol-contract.js): whether it made nothing on
 * the page, and what kind of failure it was. A setup that sent nothing and stopped where its page names the setup gone
 * or covered by a sign-in, authorization or payment dialog (`model_gone`, `obstructed:auth`, read from the answer's one
 * checked failure field, see checkBridgeFailure) blocks its step, naming the stage; a model gone carries what its menu
 * offered instead, from that field too. Otherwise a detail is read by the outcome it begins with; why, and a menu
 * step's note, follow it unread. Any other failure that proved nothing sent, by that same field, made nothing, naming
 * where it stopped, so its setup is tried again (a popup of any other kind left over the page, `obstructed:unknown`,
 * among them); one that may follow a sent turn, or names no field, made something unknown. A page whose account the
 * check could not read (NO_ACCOUNT) is unread, never signed out (only an identify answers that), and has no outcome of
 * its own here: that field says whether it made nothing, as for any other failure.
 */
export function expectBridgeOk(
  result: BridgeHandlerResult,
  operation: string,
  providerOrigin: string,
): Extract<BridgeHandlerResult, { status: 'ok' }> {
  if (result.status === 'ok') return result;
  const { status, detail } = result;
  const stopped = adapterChecked(() => checkBridgeFailure(result));
  // Where a failure that proved nothing sent stopped.
  const unsentAt = stopped?.sent === false ? stopped.stage : undefined;
  const stoppedAt = `${operation} ${status}, stopped at ${unsentAt}: ${detail}`;
  if (unsentAt === 'model_gone' || unsentAt === 'obstructed:auth') {
    throw new NativeSetupBlockedError(stoppedAt, stopped?.offeredModels && observedModels(stopped.offeredModels));
  }
  const outcome = OUTCOMES.find((known) => detail.startsWith(known));
  if (status === 'unknown' && outcome === ANOTHER_ACCOUNT) {
    throw new NativeAccountUnusableError(signedOutAt(providerOrigin, 'another'), 'account_changed');
  }
  const failure = `${operation} ${status}: ${detail}`;
  if (status === 'unsupported') throw new AdapterOperationError(failure, { classification: 'capability_changed' });
  if (outcome === SESSION_TAB_LOST) throw new NativeSessionLostError(failure);
  if (outcome === SESSION_BUSY) throw new NativeSessionBusyError(failure);
  if (outcome === TURN_NOT_SENT) throw new NativeTurnNotSentError(failure);
  if (outcome === TURN_NOT_COMPLETED) throw new NativeTurnNotCompletedError(failure);
  if (outcome === TURN_FAILED) throw new NativeTurnFailedError(failure);
  if (outcome === USAGE_LIMIT_REACHED) throw new NativeUsageLimitError(failure);
  if (unsentAt) throw new AdapterOperationError(stoppedAt, { madeNothing: true });
  throw new AdapterOperationError(failure);
}

/**
 * The models a menu's names give each mode in an account observation, as an identify answers them and as a model_gone
 * failure lists them: each name a model, or why the menu was not read. The ids they are routed under come from
 * offeredModelIds, where targets are derived.
 */
export function observedModels(byMode: ModelsByMode): AccountObservationRecord['models'] {
  return Object.fromEntries(Object.entries(byMode).map(([mode, offered]) =>
    [mode, Array.isArray(offered) ? offered.map((model) => ({ model })) : offered]));
}

/**
 * A browser account's answer when its provider's page at `providerOrigin` shows another account, or, for the identify
 * alone, that it is signed out (none), saying what the page showed, as the identify's reason gave it. A page that did
 * not draw its account is unread, never none.
 */
export function signedOutAt(providerOrigin: string, shown: { none: string } | 'another'): AccountAnswer {
  const host = new URL(providerOrigin).host;
  return {
    state: 'signed_out',
    reason: shown === 'another' ? `Another account is signed in at ${host}.`
      : `No account is signed in at ${host} (${shown.none}).`,
  };
}

/** An id the page read, such as a turn's anchor: the field alphabet, as long as the provider makes it. */
export function requiredBridgeId(value: unknown, name: string): string {
  return adapterChecked(() => parse(providerNamedField(), value, name));
}

/** A stable, opaque claim per coordinator session, so a restarted coordinator reaches the same tab. */
export function sessionClaimFor(sessionId: string): string {
  return `session:${sha256(`coordinator-session\n${sessionId}`).slice(0, 32)}`;
}
