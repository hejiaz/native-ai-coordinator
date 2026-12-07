// The fields of a bridge answer the app reads: one table, which the app applies as the bridge answers. Each read field
// meets its rule from the protocol contract; an answer's other fields, and the value of an operation the app does not
// read, go unchecked.
import {
  isBridgeField, isConversationOn, isDetail, isExactHttpsOrigin, isFailureSent, isFailureStage, isIdentityText,
  isProviderNamedField, isOfferedModelNames, isOfferedModelsByMode, isPageText,
} from './protocol-contract.js';
import { requireRecord } from './protocol.js';

const optional = (rule) => (value) => value === undefined || rule(value);
const nullable = (rule) => (value) => value === null || rule(value);
const is = (...allowed) => (value) => allowed.includes(value);
const isText = (value) => typeof value === 'string';
const isExportedFile = (value) => isPageText(value, 4_096) && value.startsWith('/') && !value.includes('\0');
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The models an account read found, by the mode the page showed: the names its model menu offered, or why that menu
 * was not read (`unread`), so a reader keeps what it knew of that mode. A mode the page did not show is absent.
 */
const isModelsByMode = (value) => isRecord(value) && Object.entries(value).every(([nativeModeId, offered]) =>
  isBridgeField(nativeModeId) && (isOfferedModelNames(offered) ||
    (isRecord(offered) && Object.keys(offered).join() === 'unread' && isDetail(offered.unread))));

const SETTINGS = {
  observedNativeModeId: nullable(isBridgeField), observedModelId: nullable(isProviderNamedField),
  observedEffortId: nullable(isProviderNamedField),
};
/**
 * What an account read answers: the account the page shows, with the models its menu offered, or none where the page
 * shows it is signed out, and why. A page it could not read gives no value: its answer is unknown.
 */
const accountRead = (value) => value.accountId === null
  ? { accountId: is(null), reason: isDetail }
  : { accountId: isIdentityText, models: isModelsByMode };

const READS = {
  // The account a profile's page shows, or none, where the page shows it is signed out.
  identify: (value) => ({ browserProfileId: isBridgeField, ...accountRead(value) }),
  // A page as a page check read it: a new-chat page names no conversation, and a conversation is on its page's origin.
  discover: (value) => ({
    providerOrigin: isExactHttpsOrigin, accountId: isIdentityText, ...SETTINGS,
    conversationLocator: nullable((locator) => isConversationOn(locator, value.providerOrigin)),
  }),
  prepare_turn: { nativeAttemptAnchor: isProviderNamedField },
  // A submit whose page showed the turn's own message before it answered (see untilSeenWhileShown).
  send_turn: { seen: optional(is(true)) },
  observe: {
    state: is('sending', 'running', 'completed', 'unknown'), responseId: optional(isProviderNamedField),
    detail: optional(isPageText),
    // A turn whose message the page does not show as the contract reads it, but whose page shows it taken.
    seen: optional(is(true)),
  },
  // The reply the page attributed to the turn is its text, whatever it holds: empty, or of any length. A report the page
  // exported is the file the browser downloaded for it: an absolute path to a PDF. A reply the page offers to continue
  // is incomplete.
  collect: { text: isText, exportedFile: optional(isExportedFile), incomplete: optional(is(true)) },
};

/** `value`, the result of `operation`, as the app reads it; otherwise an error naming the field that is wrong. */
export function checkBridgeResult(operation, value, label = `${operation} result`) {
  const read = READS[operation];
  if (read === undefined) return value;
  requireRecord(value, label);
  const fields = typeof read === 'function' ? read(value) : read;
  for (const [field, rule] of Object.entries(fields)) {
    if (!rule(value[field])) throw new Error(`${label}.${field} is invalid`);
  }
  return value;
}

/**
 * Where a failed answer stopped and whether it sent anything (see FAILURE_STAGES and isFailureSent), the one field the
 * app reads a failure by, never its detail's words: `{ stage, sent }`, with what a `model_gone` menu offered instead
 * (`offeredModels`) where it names that, or undefined for an answer that carries neither (an answer no page step
 * made). One that carries a value a rule refuses is an error naming that field.
 */
export function checkBridgeFailure(answer) {
  requireRecord(answer, 'bridge failure');
  if (answer.stage === undefined && answer.sent === undefined) return undefined;
  if (!isFailureStage(answer.stage)) throw new Error('bridge failure stage is invalid');
  if (!isFailureSent(answer.sent)) throw new Error('bridge failure sent is invalid');
  const { offeredModels } = answer;
  if (offeredModels === undefined) return { stage: answer.stage, sent: answer.sent };
  if (answer.stage !== 'model_gone' || !isOfferedModelsByMode(offeredModels)) {
    throw new Error('bridge failure offeredModels is invalid');
  }
  return { stage: answer.stage, sent: answer.sent, offeredModels };
}
