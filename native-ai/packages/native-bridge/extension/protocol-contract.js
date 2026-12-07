export const BRIDGE_OPERATIONS = Object.freeze([
  'identify',
  'discover',
  'open_session',
  'prepare_turn',
  'send_turn',
  'observe',
  'collect',
  'reopen',
  'release_hold',
  'close_session',
]);

export const BRIDGE_PAYLOAD_FIELDS = Object.freeze({
  identify: Object.freeze([]),
  discover: Object.freeze([]),
  open_session: Object.freeze(['mode']),
  prepare_turn: Object.freeze(['attemptId']),
  send_turn: Object.freeze(['attemptId', 'text', 'nativeAttemptAnchor', 'attachments']),
  observe: Object.freeze(['attemptId', 'nativeAttemptAnchor', 'textStart', 'startedAtMs', 'reload', 'acknowledged']),
  collect: Object.freeze(['attemptId', 'nativeAttemptAnchor', 'textStart', 'startedAtMs', 'responseId']),
  reopen: Object.freeze([]),
  release_hold: Object.freeze([]),
  close_session: Object.freeze([]),
});

/**
 * The outcome of an operation on a session whose tab is gone before its first turn recorded a conversation: nothing
 * can reach that turn again, so the app ends it rather than waiting for a page that cannot come back to it. An answer
 * that is not ok carries its outcome at the start of its detail, and the app reads it by that start alone: why, or a
 * menu step's note, may follow it. No outcome begins another, or the detail of an answer that proved none.
 */
export const SESSION_TAB_LOST = 'session tab is gone and its conversation was never recorded';

/**
 * The outcome of a submit that pressed nothing: a check before Send failed (a busy page answers SESSION_BUSY), the
 * page found no single Send control, or the composer did not hold the turn text. The turn provably never reached the
 * product, so the app fails it and frees its session.
 */
export const TURN_NOT_SENT = 'the turn was not sent';

/**
 * The outcome of a prepare or a submit whose page shows its session busy with a reply: nothing was pressed (a submit's
 * written text is taken back) and no turn began, so the app does not pause its task: a prepare's turn is tried again
 * by the busy rule, and a submit's turn ends unsent for its planner. It is also the outcome of any operation whose
 * deadline passed before its next turn to show a page began, as when other operations' pages are shown until then:
 * nothing is shown, opened or delivered from then on, and no turn was sent, as sending is an operation's last step, so
 * the app reads it, as it reads a busy page, as an operation that made nothing.
 */
export const SESSION_BUSY = 'the native session is busy';

/**
 * The outcome of a collect whose page does not read the turn as completed, by the same reading an observation
 * makes. Nothing was collected; the app observes the turn again, never resends it.
 */
export const TURN_NOT_COMPLETED = 'the turn has not completed on the page';

/**
 * The outcome of an observation or collect whose page shows the turn's reply ended without an answer: the
 * provider drew its failure inside the reply (see the contract's `failed`) and no busy control, or a mode that confirms
 * a plan ended without its run. What follows names the reading that failed it and what the page showed. The turn was
 * sent and will not complete, so the app ends it failed, never resends it, and frees its session.
 */
export const TURN_FAILED = 'the provider ended the reply without an answer';

/**
 * The outcome of an observation or collect whose page shows the turn's reply ended on the account's usage limit: the
 * provider drew its usage-limit notice inside the reply (see the contract's `limited`) and no busy control. It is a
 * turn that failed on its page, as TURN_FAILED is, and says so apart: the account has no usage left for now.
 */
export const USAGE_LIMIT_REACHED = 'the provider reports the account\'s usage limit reached';

/**
 * The outcome of an operation whose page shows another account than its binding's: nothing on it was pressed or
 * written, and the app makes that its account's latest observation, so planning stops offering the account until a
 * check.
 */
export const ANOTHER_ACCOUNT = 'the page shows another account';

/**
 * The outcome of an answer whose page showed no one account: the page is unread, which says nothing about the
 * account. An operation that answers it pressed and wrote nothing, and the app fails it as one that made nothing; an
 * identify answers it once its time is spent, and the app records the account unreachable. Only an identify's page
 * that shows it is signed out answers a signed-out account (see readAccountAnswer).
 */
export const NO_ACCOUNT = 'the page shows no account';

/** An outcome above that the extension proved, carried as its detail, which is relayed to the app as it is. */
export class OutcomeError extends Error {}

/**
 * Where a step on a page stopped, the one list of them: its control was not found (`locate`) or could take no press
 * (`actionable`); something was drawn over it, a sign-in, authorization or payment dialog (`obstructed:auth`) or
 * anything else (`obstructed:unknown`); its press changed nothing (`press_no_effect`); the page was not the exact one
 * (`page_mismatch`) or showed no account (`auth`); or the page no longer offers the model wanted (`model_gone`), whose
 * failure lists what its menu offered instead (`offeredModels`, see isOfferedModelsByMode). A request no page step
 * answered at all, which the worker, the native host or the app's client answered for (see failedClosed), stopped at
 * `no_page_answer`.
 */
export const FAILURE_STAGES = Object.freeze([
  'locate', 'actionable', 'obstructed:auth', 'obstructed:unknown', 'press_no_effect', 'page_mismatch', 'auth',
  'model_gone', 'no_page_answer',
]);

export function isFailureStage(value) {
  return FAILURE_STAGES.includes(value);
}

/** A step's failure, carrying the stage it stopped at (one of FAILURE_STAGES) beside why. */
export class StageError extends Error {
  constructor(stage, message, options) {
    if (!isFailureStage(stage)) throw new Error(`${stage} is not a failure stage`);
    super(message, options);
    this.stage = stage;
  }
}

/** The stage an error carries, its own or its cause's (see StageError), or undefined where it carries none. */
export function stageOfError(error) {
  return [error?.stage, error?.cause?.stage].find(isFailureStage);
}

/**
 * Whether a failed operation sent anything, beside its stage on every failed answer: `false` where it provably sent
 * nothing (an operation before a turn's submit, or a submit that pressed no Send), `true` where a reading of the turn
 * found the turn's own message on the page before it failed, `'unknown'` otherwise (a reading of a sent turn, or a
 * submit whose page shows the turn). Only a turn proved unsent may be tried again.
 */
export function isFailureSent(value) {
  return value === false || value === true || value === 'unknown';
}

/** Opaque bridge identifiers and fields of at most `max` characters: the one alphabet, host and extension alike. */
const fieldPattern = (max) => new RegExp(`^[A-Za-z0-9._:@/-]${max === Infinity ? '+' : `{1,${max}}`}$`);
export const FIELD_PATTERN = fieldPattern(256);
/**
 * An id a provider names, in that alphabet, is as long as the provider makes it: a model or effort (offeredModelId), and
 * a key the page reads (a unit's key, a reply's id).
 */
const PROVIDER_NAMED_PATTERN = fieldPattern(Infinity);
export const MAX_TEXT_LENGTH = 256 * 1024;
/** How much of a turn's submitted text its readings carry to recognize the turn's own message on the page. */
export const MAX_TEXT_START_LENGTH = 4 * 1024;
/** How long a reason may be: the detail of an answer that is not ok, or why an account or a menu was not read. */
export const MAX_DETAIL_LENGTH = 2048;

// The field rules every hop applies, from page to app: the extension throws where one fails, and the app wraps each
// in its own schema. These are the only copies of them, and asDetail is the one way a reason is made to fit its rule.
const CONTROL = /[\u0000-\u001f\u007f]/;
const absoluteUrl = (value) => URL.canParse(value) ? new URL(value) : undefined;

/** An opaque bridge id or field. */
export function isBridgeField(value) {
  return typeof value === 'string' && FIELD_PATTERN.test(value);
}

/** An id a provider names: a bridge field of whatever length the provider that names it gives it. */
export function isProviderNamedField(value) {
  return typeof value === 'string' && PROVIDER_NAMED_PATTERN.test(value);
}

/** One clean line of page text, such as a provider's account identity, trimmed and as long as the provider makes it. */
export function isIdentityText(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && !CONTROL.test(value);
}

/** A URL as the bridge carries it: one clean line, as long as the provider makes it. */
export function isUrlText(value) {
  return isIdentityText(value);
}

/** An exact HTTPS origin: the scheme, host and port, and nothing after them. */
export function isExactHttpsOrigin(value) {
  const origin = isUrlText(value) ? absoluteUrl(value) : undefined;
  return origin?.protocol === 'https:' && origin.origin === value && origin.pathname === '/';
}

/** A conversation: an exact path on its provider's origin, never the origin's root, a query or a fragment. */
export function isConversationOn(value, providerOrigin) {
  const conversation = isUrlText(value) ? absoluteUrl(value) : undefined;
  return conversation?.origin === providerOrigin && conversation.pathname !== '/' && !conversation.search &&
    !conversation.hash;
}

/** Text a request or an answer carries: non-empty, and at most `max` characters. */
export function isPageText(value, max = MAX_TEXT_LENGTH) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/** A reason: page text of at most MAX_DETAIL_LENGTH characters. */
export function isDetail(value) {
  return isPageText(value, MAX_DETAIL_LENGTH);
}

/**
 * `reason` as a detail (isDetail), cut to MAX_DETAIL_LENGTH where it runs past it. A reason is made a detail here,
 * once, where the extension makes it, and every hop after relays it as it is: none filters its characters or bounds it
 * again. What a failure may show the account-holder is decided where the app shows it.
 */
export function asDetail(reason) {
  return reason.slice(0, MAX_DETAIL_LENGTH);
}

/**
 * The detail of an answer that is not ok: `outcome`, a colon, and why, as `why` says it (an error's message, or `why`
 * itself as text), made a detail by asDetail. It always begins with its outcome, which the app reads it by.
 */
export function outcomeDetail(outcome, why) {
  return asDetail(`${outcome}: ${why instanceof Error ? why.message : String(why)}`);
}

/** The most files one send attaches. */
export const MAX_TURN_ATTACHMENTS = 32;

/**
 * A send's attached files: 1 to MAX_TURN_ATTACHMENTS, each exactly {name, path}, its name a file name the page shows
 * it by (no path separator or control character), no two alike, and its path the absolute path of the file the app
 * wrote for it, ending in that name: Chrome drops a file only from disk, named as its path ends (see pageInput).
 */
function turnAttachments(raw, fail) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TURN_ATTACHMENTS) {
    return fail('binding or request field attachments is invalid');
  }
  const names = new Set();
  return raw.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return fail('binding or request field attachments is invalid');
    }
    const unexpected = Object.keys(entry).find((key) => key !== 'name' && key !== 'path');
    if (unexpected !== undefined) return fail(`attachment field ${unexpected} is not recognized`);
    const { name, path } = entry;
    // eslint-disable-next-line no-control-regex
    if (typeof name !== 'string' || name.length === 0 || name.length > 255 || /[/\\\u0000-\u001f\u007f]/.test(name)) {
      return fail('attachment name is invalid');
    }
    if (names.has(name)) return fail(`attachment name ${name} is repeated`);
    names.add(name);
    // eslint-disable-next-line no-control-regex
    if (typeof path !== 'string' || !path.startsWith('/') || /[\u0000-\u001f\u007f]/.test(path) ||
        !path.endsWith(`/${name}`)) {
      return fail(`attachment ${name} path is not an absolute path ending in its name`);
    }
    return { name, path };
  });
}

/** Refuses, by an Error naming why, attached files a send cannot carry; the app checks a turn's files by it too. */
export function validateTurnAttachments(raw) {
  return turnAttachments(raw, (message) => { throw new Error(message); });
}

/** The one payload validator, which the extension's service worker runs before acting on an operation. */
export function validateOperationPayload(operation, raw) {
  const label = `${operation} payload`;
  const fail = (message) => { throw new Error(message); };
  if (!Object.hasOwn(BRIDGE_PAYLOAD_FIELDS, operation)) return fail('operation is not allowlisted');
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fail(`${label} must be an object`);
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) return fail(`${label} must be a plain object`);
  const unexpected = Object.keys(raw).find((key) => !BRIDGE_PAYLOAD_FIELDS[operation].includes(key));
  if (unexpected !== undefined) return fail(`${label}.${unexpected} is not recognized`);
  const field = (value, name, holds = isBridgeField) => holds(value) ? value
    : fail(`binding or request field ${name} is invalid`);
  const text = (value, name, max) => isPageText(value, max) ? value
    : fail(`binding or request field ${name} is invalid`);

  if (['identify', 'discover', 'reopen', 'release_hold', 'close_session'].includes(operation)) return {};
  // The settings an open chooses are its binding's (surfaceKey), named once.
  if (operation === 'open_session') {
    return raw.mode === 'attach' || raw.mode === 'create' ? { mode: raw.mode } : fail('session mode is invalid');
  }
  const validated = { attemptId: field(raw.attemptId, 'attemptId') };
  if (operation === 'prepare_turn') return validated;
  // A turn's anchor and its reply's id hold keys the page read (see requiredId).
  const anchored = {
    ...validated, nativeAttemptAnchor: field(raw.nativeAttemptAnchor, 'nativeAttemptAnchor', isProviderNamedField),
  };
  if (operation === 'send_turn') {
    const sent = { ...anchored, text: text(raw.text, 'text') };
    return raw.attachments === undefined ? sent : { ...sent, attachments: turnAttachments(raw.attachments, fail) };
  }
  // A turn is read by what the app's turn record holds of it: its anchor, how its text begins, and when it was sent.
  const reading = {
    ...anchored,
    textStart: text(raw.textStart, 'textStart', MAX_TEXT_START_LENGTH),
    startedAtMs: Number.isSafeInteger(raw.startedAtMs) && raw.startedAtMs >= 0
      ? raw.startedAtMs : fail('binding or request field startedAtMs is invalid'),
  };
  if (operation === 'observe') {
    // A read of a turn whose delivery stayed unknown reads its conversation loaded again (`reload`), see driveTab; one
    // of a turn its record holds acknowledged says so (`acknowledged`), see unacknowledgedTurn.
    const flag = (name) => raw[name] === undefined ? {} : raw[name] === true ? { [name]: true }
      : fail(`binding or request field ${name} is invalid`);
    return { ...reading, ...flag('reload'), ...flag('acknowledged') };
  }
  return operation === 'collect' && raw.responseId !== undefined
    ? { ...reading, responseId: field(raw.responseId, 'responseId', isProviderNamedField) } : reading;
}

/**
 * How long a page may take to show a submitted turn as the user's message before the turn counts as not sent. A shown
 * page shows a turn it sent within moments (its submit waits a few seconds for that); the limit is minutes because a
 * turn read as not sent may be sent again, so a page slow to take a turn's text must not read as one that never will.
 * A conversation loaded again proves a turn unsent only from then on, and the app reads one no sooner.
 */
export const SEND_DEADLINE_MS = 3 * 60_000;

/** The host answers `unknown` once a browser operation outlasts this, so the extension must finish sooner. */
export const HOST_RESPONSE_TIMEOUT_MS = 30_000;

/**
 * A model name read from a provider's own model menu: non-empty, single-spaced page text on one line, of whatever
 * length the page gives it.
 */
export function validOfferedModelName(name) {
  return typeof name === 'string' && name.length > 0 && name === name.replace(/\s+/g, ' ').trim() &&
    !/[\u0000-\u001f\u007f]/.test(name);
}

/**
 * The names one model menu offered: each a distinct, one-line name, as an identify answers them for a mode, however
 * many the menu lists.
 */
export function isOfferedModelNames(names) {
  return Array.isArray(names) && names.length > 0 && names.every(validOfferedModelName) &&
    new Set(names).size === names.length;
}

/**
 * A `model_gone` failure's `offeredModels`, the one field beside its stage that names what the opened menu listed
 * instead: those names (isOfferedModelNames) by each mode they are offered in, the modes a check reading that menu
 * answers them for, which the app keeps as those modes' models.
 */
export function isOfferedModelsByMode(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const modes = Object.entries(value);
  return modes.length > 0 && modes.every(([mode, names]) => isBridgeField(mode) && isOfferedModelNames(names));
}

/**
 * The model ids a menu's offered names are routed under: "GPT-5.6 Sol" is gpt-5-6-sol. A name with no
 * letters or digits, or two names that would share an id, name no model; neither is guessed between.
 */
export function offeredModelIds(names) {
  const byId = new Map();
  const shared = new Set();
  for (const name of names) {
    const id = offeredModelId(name);
    if (!id) continue;
    if (byId.has(id)) shared.add(id);
    byId.set(id, name);
  }
  for (const id of shared) byId.delete(id);
  return byId;
}

/** The id a model name is offered and observed at: its letters and digits, lowercased, joined by '-'; '' for none. */
export function offeredModelId(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * What each bridge operation that touches a turn's send does to it: the submit (`sends`) may press its Send, and a
 * reading of a sent turn (`reads`) cannot say whether it went (an observation may itself press Send again, for a turn
 * its page still holds unsent). Every operation not named here sends nothing, whatever became of it.
 */
export const TURN_SEND_ROLES = Object.freeze({ send_turn: 'sends', observe: 'reads', collect: 'reads' });

/**
 * The answer to `request` that no page step made: the worker's own (a request it refused, a step of its own that
 * failed, a page that gave no answer by its deadline), the host's (a request it never relayed to the browser, or one it
 * relayed and then lost), or the app's client's (a request the host gave no answer for), saying why (`detail`). It
 * stops at `no_page_answer`, never at a page step's stage. Whether anything was sent is still known (see isFailureSent):
 * a read of a turn (observe, collect) cannot say, a submit may have sent its turn only where its Send press may have
 * gone (`sendMayHaveGone`), and no other operation sends one, whatever became of it. Each caller says whether the Send
 * press may have gone as far as it can see: the worker, which dispatches it, once it recorded it; the host and the
 * client, which cannot see it, once the request may have reached the worker (relayed by the host, or written to it).
 */
export function failedClosed(request, detail, sendMayHaveGone = false) {
  const role = TURN_SEND_ROLES[request?.operation];
  const reads = role === 'reads';
  const pressedSend = sendMayHaveGone && role === 'sends';
  return {
    requestId: isBridgeField(request?.requestId) ? request.requestId : 'unknown',
    status: 'unknown', detail: asDetail(detail), stage: 'no_page_answer',
    sent: reads || pressedSend ? 'unknown' : false,
  };
}
