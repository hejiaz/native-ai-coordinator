// A turn on a provider's page, as its steps: the page side of finding or opening the session's tab (page-open.js),
// writing the text and pressing Send (turn-send.js), and seeing the turn's own message, its reply settle, and the
// reply's text (turn-observe.js). Here each operation runs its steps after the one page check they share.
import {
  ANOTHER_ACCOUNT, HOST_RESPONSE_TIMEOUT_MS, NO_ACCOUNT, OutcomeError, SEND_DEADLINE_MS, SESSION_BUSY, StageError, TURN_FAILED,
  TURN_NOT_COMPLETED, TURN_NOT_SENT, TURN_SEND_ROLES, USAGE_LIMIT_REACHED, asDetail, outcomeDetail, stageOfError,
} from './protocol-contract.js';
import { CONTENT_OPERATIONS } from './content-response.js';
import { conversationKey } from './protocol.js';
import {
  UnsupportedOperationError, canonicalValue, currentTime, enabledControl, listedChats, markerMatches, messageView, pollUntil,
  readCanonicalSettingIfPresent, readIdentity, renderedReplies, showsControl, showsPlaceholder, timeLeft, uniqueControl,
} from './page-reading.js';
import {
  SETTING_NAMES, pickedPerMessage, readMarkedSettings, readOperationAccount, revealAccount, selectSettingsStaged,
  untilShown,
} from './page-open.js';
import { pressNow, pressTarget, readyToPress } from './page-press.js';
import { attachFiles, composerHolds, emptyComposer, sendControl, takeBack, writeUntilHeld } from './turn-send.js';
import {
  collectedText, composerShows, documentName, holdsUntaken, pageAnchor, readTurn, replyDocuments, showsTurn, turnOf, untilSeenWhileShown, userTurns,
} from './turn-observe.js';

export { TURN_NOT_COMPLETED, TURN_NOT_SENT };
export { StageError } from './protocol-contract.js';
export { readModelMenu, revealPageAccount } from './page-open.js';

export const CONTENT_MESSAGE_TYPE = 'native-ai.content.operation';

/** A page's ask that the worker send its own tab one trusted input: a press or hover at a point, or a listed key. */
export const PAGE_PRESS_MESSAGE = 'native-ai.page-press';
/**
 * A content script asks the worker to time each wait: Chrome holds a page's chained timers for up to a minute once a
 * tab has been hidden for five minutes, which would overrun the host's wait inside a single poll.
 */
export const PAGE_WAIT_MESSAGE = 'native-ai.page-wait';
export const PAGE_WAIT_MAX_MS = 1_000;

// Operations that check a setting a menu names only by its checked entry, read just before (see readMarkedSettings).
const MARKED_READS = new Set(['identify', 'create_or_attach', 'reopen', 'prepare', 'submit']);
// Those of them that select settings first: a create, and a bound chat about to be reopened or used.
const SELECTING_OPERATIONS = new Set(['create_or_attach', 'reopen', 'prepare']);
/** The page operations whose bridge operations do `role` to a turn's send (see TURN_SEND_ROLES). */
const pageOperations = (role) => new Set(Object.entries(CONTENT_OPERATIONS)
  .filter(([operation]) => TURN_SEND_ROLES[operation] === role).map(([, content]) => content));
// The operations before a turn's submit, which never press Send: a failed one sent nothing.
const UNSENDING_OPERATIONS = pageOperations(undefined);
// The operations that read a sent turn.
const READINGS = pageOperations('reads');

/**
 * Runs an operation in a tab the extension owns. First the page side of opening the tab: the page is shown in time,
 * a menu-only account is revealed, and on the exact page a create's composer is emptied, the settings are chosen and
 * the checked menu entries read. Nothing is pressed before that page check but the account button of a menu-only
 * account, and a popup is read only once a press finds its control covered (see page-press.js).
 * A submit writes its text before the operation's own checks press Send, and lasts until a shown page shows the
 * turn. Every wait ends by the deadline its dispatcher set, if any. The request and the profile come from this
 * extension's worker, which checked both; the page checks only what it shows.
 */
export async function runContentOperation(request, profile, page, deadlineMs) {
  const environment = messageView(page, deadlineMs);
  const { operation } = request;
  const exact = () => {
    try {
      return Boolean(exactPage(request, profile, environment));
    } catch {
      return false; // Nothing is pressed on a page that is not the exact one, and the operation says why.
    }
  };
  try {
    await untilShown(environment);
  } catch (error) {
    // A submit refused here wrote and pressed nothing, so its turn was not sent. A read of a turn on an unreadable page
    // cannot establish whether the turn already exists, so its delivery stays unknown.
    return failedOperation(request, operation === 'submit'
      ? new UnsentOutcome(outcomeDetail(TURN_NOT_SENT, error), { cause: error }) : error);
  }
  await revealAccount(operation, profile, environment);
  const wanted = wantedSettings(request);
  // One page check covers the steps that press the page: choosing and reading settings leaves its origin, account and
  // conversation as they are, and a submit writes only after its own settings were read.
  const onExactPage = MARKED_READS.has(operation) && exact();
  // A create's new chat starts empty, before a setting is picked into its composer; an attach's chat is left as it is.
  if (onExactPage && creates(request)) {
    try {
      await emptyComposer(profile, environment);
    } catch (error) { return failedOperation(request, error); }
  }
  const menuStep = onExactPage && SELECTING_OPERATIONS.has(operation)
    ? await selectSettingsStaged(profile, environment, wanted, choosesSettings(request), operation === 'prepare')
    : undefined;
  const marked = onExactPage ? await readMarkedSettings(profile, environment, wanted) : {};
  // Whether the page shows the turn's files attached: true once it does, or why not; Send is pressed only on true.
  let attached = request.payload?.attachments ? new Error('its files were not attached') : true;
  if (operation === 'submit' && onExactPage) {
    try {
      assertComposable(request, profile, environment, marked);
      if (request.payload.attachments) {
        try {
          await attachFiles(profile, environment, request.payload.attachments, request.requestId);
          attached = true;
        } catch (error) {
          attached = error;
          throw error;
        }
      }
      await writeUntilHeld(profile, environment, request.payload.text);
      // Send is pressed in the operation's own check, which cannot wait, so a popup over it is closed now, on the
      // exact page (see readyToPress).
      const send = sendControl(profile, environment, request.payload.text, uploading(request));
      if (send) await readyToPress(send, environment, 'send control');
    } catch {
      // The submit reports the check that fails.
    }
  }
  // A conversation loaded again may draw its newest messages a moment after its account, so a read of it waits a few
  // seconds for the turn's own message before the page, as it is then, may prove the turn unsent (see turnOf).
  if (operation === 'observe' && request.payload.reload) {
    try {
      await untilSeenWhileShown(profile, environment, turnOf(request.payload, environment));
    } catch {
      // The reading itself says why the turn cannot be read.
    }
  }
  // The operation's own page check reads the page as those steps left it, which its answer names.
  const { answer: result, reply, document } = checkedOperation(request, profile, environment, marked, attached);
  // A check that fails after a menu step stopped names that step, and stops where the step did (a sign-in drawn over
  // the menu, a model no longer offered), not where the check found the setting unverified: the step's stage stands in
  // only for the check's default (`locate`), never for a stage the check named (another account stays page_mismatch).
  if (result.status !== 'ok') {
    const stopped = menuStep?.stage && result.stage === 'locate';
    return menuStep ? {
      ...result, ...(stopped ? { stage: menuStep.stage } : {}),
      // A model no longer offered names what its menu offered instead, where it stops the operation.
      ...(stopped && menuStep.offeredModels ? { offeredModels: menuStep.offeredModels } : {}),
      detail: asDetail(`${result.detail} (menu step: ${menuStep.failure})`),
    } : result;
  }
  // A collect its worker sends to export the report names the export control's point in the report it just read.
  if (operation === 'collect' && request.payload.reportExportPhase) {
    try {
      result.value.reportExportTarget = await environment.frameExportTarget(reply, profile.controls.report.export,
        request.payload.reportExportPhase, deadlineMs, request.payload.reportExportExpectedPoint);
    } catch (error) { return failedOperation(request, error); }
  }
  // A reply that wrote its deliverable as a document has its last document downloaded by the document's own control,
  // and answers the name its card shows; the worker finds that file once the browser has it (exportedFile, dispatcher.js).
  if (document) {
    try {
      if (document.name === undefined) throw new Error("the reply's document card shows no file name");
      await pressTarget(document.control, environment, 'reply document download');
    } catch (error) { return failedOperation(request, error); }
    result.value.downloadsDocument = document.name;
  }
  if (operation === 'submit') {
    const { payload } = request;
    const sent = { ...payload, textStart: payload.text, startedAtMs: currentTime(environment) };
    // A page that showed the turn's own message took it, which the answer says.
    if (await untilTaken(request, profile, environment, turnOf(sent, environment))) result.value.seen = true;
  }
  // A turn still sending (only on the page that sent it, before the send deadline, see readTurn) whose composer shows
  // its text was not sent: its Send is pressed again, until RETAKE_MS before the send deadline, so a press is given as
  // long to be taken as presses are apart before an observation may read the turn unsent and take its text back.
  if (operation === 'observe' && result.value.state === 'sending' &&
      currentTime(environment) - request.payload.startedAtMs < SEND_DEADLINE_MS - RETAKE_MS &&
      holdsUntaken(profile, environment, turnOf(request.payload, environment))) {
    pressAgain(request, profile, environment, () => uniqueControl(profile, environment, 'submit'));
  }
  if (operation === 'observe' && result.value.state === 'completed') {
    return drawnWhole(request, profile, environment, result);
  }
  return result;
}

/** How long an observation that reads a reply finished waits before reading it again (see drawnWhole). */
const DRAWN_WAIT_MS = 1_000;

/**
 * A reply its marker shows finished is completed only once the page has drawn all of it: Grok drew its footer before
 * its last words (seen 2026-12-03, twice), and the collect that follows a completed observation reads the reply once,
 * never waiting. So the observation reads the reply's text again after one page wait, and a reply whose text changed
 * is still running; a later observation reads it again. The marker stays the native evidence that it finished.
 */
async function drawnWhole(request, profile, environment, result) {
  const shown = () => {
    try {
      const reading = readTurn(profile, environment, turnOf(request.payload, environment), false);
      return reading.state === 'completed' ? reading.response.text : undefined;
    } catch {
      return undefined;
    }
  };
  const before = shown();
  const waitMs = Math.min(DRAWN_WAIT_MS, timeLeft(environment));
  if (before === undefined || waitMs <= 0) return result;
  await environment.wait(waitMs);
  const after = shown();
  if (after === undefined || after === before) return result;
  const { responseId: _responseId, ...value } = result.value;
  return ok({ ...value, state: 'running',
    detail: `sent; a reply of ${after.length} characters still drawn after its finished marker` });
}

/** A submit whose files the page shows attached waits for a Send the page keeps disabled while they upload. */
const uploading = ({ payload }) => ({ orDisabled: payload.attachments !== undefined });

// A submit waits this long for the page to show a turn whose text it took, as before; a Send the page refused, keeping
// the text, is pressed again once RETAKE_MS after the last press, until the submit's deadline, and then by the turn's
// observations until the send deadline.
const TAKEN_MS = 10_000;
const RETAKE_MS = 15_000;
const TAKEN_POLL_MS = 250;

/**
 * Lasts until the page shows the submitted turn as sent, and answers whether it did (see showsTurn). Whether the page
 * took the Send is its own answer to it: a taken submit empties the composer, and a refused one keeps the text (a page
 * still uploading a dropped file refuses so, chat.z.ai on 2026-12-01, or keeps Send disabled, chatgpt.com on
 * 2026-11-29), however the page draws why. So while the composer still holds the turn's text, Send is pressed again
 * (see pressAgain); the composer keeping the text means none was sent, so none is sent twice. A page that took the text
 * is waited on TAKEN_MS for its message; one that keeps refusing, until the submit's deadline (set a little before the
 * host stops waiting on the submit), after which the turn's observations press it (see runContentOperation).
 */
async function untilTaken(request, profile, environment, turn) {
  const { text } = request.payload;
  const startedAt = currentTime(environment);
  let seen = false;
  const settled = () => {
    if (showsTurn(profile, environment, turn)) return (seen = true);
    if (!composerHolds(profile, environment, text)) return currentTime(environment) - startedAt >= TAKEN_MS;
    return pressAgain(request, profile, environment,
      () => sendControl(profile, environment, text, uploading(request)));
  };
  try {
    await pollUntil(environment, HOST_RESPONSE_TIMEOUT_MS / TAKEN_POLL_MS + 1, TAKEN_POLL_MS, settled);
  } catch {
    // The submit already pressed Send; an observation reads the turn.
  }
  return seen;
}

// When this page last pressed each turn's Send (by attempt id), so presses of one turn, a submit's and then its
// observations', come RETAKE_MS apart. A page loaded again presses no turn sent before it (see turnOf), so it keeps none.
const sendPresses = new WeakMap();
// Which chats this page listed when each turn was submitted (by attempt id), so a reading of a turn the page
// took back names the one chat listed since (see takenInto). A page loaded again keeps none.
const listedAtSubmit = new WeakMap();

/** What this page keeps in `store` by attempt id; a page loaded again is a new page, and keeps nothing. */
function perPage(store, environment) {
  const page = environment.page ?? environment;
  if (!store.has(page)) store.set(page, new Map());
  return store.get(page);
}

function pressesOf(environment) {
  return perPage(sendPresses, environment);
}

/**
 * The chat a pending chat's page took a turn back into, by the path of its page: the one chat the page lists that it did
 * not list when the turn was submitted. Gemini took a pending chat's turn back from its page once it showed it, and had
 * answered it in a chat of its own, listed first in its recent chats (seen 2026-12-04). None where the page lists no
 * chat or more than one since, or kept no list from the submit (a page loaded again), and none for a bound chat's. A
 * pending chat's reading also says what its page listed (`listing`), so a reading that names none tells why.
 */
function takenInto({ payload }, profile, environment, identity) {
  if (identity.conversationLocator !== null) return {};
  const before = perPage(listedAtSubmit, environment).get(payload.attemptId);
  if (!before) return { listing: '; the page kept no chat list from the submit' };
  const now = listedChats(profile, environment);
  const since = now.filter((path) => !before.has(path));
  const chats = (count) => `${count} chat${count === 1 ? '' : 's'}`;
  return { ...since.length === 1 ? { path: since[0] } : {},
    listing: `; the page listed ${chats(before.size)} at the submit and ${now.length} now, ${since.length} new` };
}

/** Presses a turn's Send now, naming the request it belongs to (see pressNow), and keeps when. */
function pressSend(request, environment, send) {
  pressNow(send, environment, 'send control', { send: request.requestId });
  pressesOf(environment).set(request.payload.attemptId, currentTime(environment));
}

/**
 * Presses again the Send of a turn whose composer still holds its text, which the caller checked: once RETAKE_MS has
 * passed since its last press (at once if none went), with no busy control or page-wide limit notice shown, and Send
 * (`control()`) enabled. Answers whether the page shows its page-wide limit notice, which ends a submit's wait.
 */
function pressAgain(request, profile, environment, control) {
  const last = pressesOf(environment).get(request.payload.attemptId) ?? -Infinity;
  if (currentTime(environment) - last < RETAKE_MS || showsControl(profile, environment, 'busy')) return false;
  const limited = profile.controls.limited;
  if (limited && markerMatches(limited, environment).length > 0) return true;
  try {
    const send = control();
    if (send && enabledControl(send)) pressSend(request, environment, send);
  } catch {
    // Send covered, or the page not shown: it is read again.
  }
  return false;
}

/**
 * One operation's checks and its step on the page as it is now; `marked` is what readMarkedSettings read for it, and
 * `attached` whether a submit's files show attached (true) or why not; a submit with files is sent only on true.
 */
export function executeContentOperation(request, profile, environment, marked = {}, attached = undefined) {
  return checkedOperation(request, profile, environment, marked, attached).answer;
}

function lastDocument(profile, response) {
  const control = replyDocuments(profile, response).at(-1);
  return control && { control, name: documentName(control, response) };
}

/**
 * An operation's answer (see executeContentOperation), and the element of the reply a collect read and the last
 * document that reply wrote (its download control and the name its card shows), for the page.
 */
function checkedOperation(request, profile, environment, marked, attached) {
  let identity;
  try {
    identity = { ...exactPage(request, profile, environment), ...observeSettings(profile, environment) };
    const { reply, document, ...result } = executeVerified(request, profile, environment, identity, marked, attached);
    // An identify's answer is the page's identity, so it carries the page once, as its value.
    const named = request.operation === 'identify' ? {} : { identity };
    return { answer: { requestId: request.requestId, operation: request.operation, ...named, ...result }, reply,
      document };
  } catch (raised) {
    const error = request.operation === 'submit' ? notSent(request, profile, environment, identity, raised) : raised;
    // A submit whose page check read the account wrong (no identity, so before its text was written) sent nothing;
    // every other submit failure is settled by notSent, which keeps one whose page shows the turn as it is.
    const accountFirst = request.operation === 'submit' && !identity && error instanceof AccountOutcome;
    // A reading of a turn on the exact page that shows the turn's own message failed after the turn was sent.
    const shown = Boolean(identity) && READINGS.has(request.operation) && showsOwnTurn(request, profile, environment);
    return { answer: failedOperation(request, error, identity, accountFirst, shown) };
  }
}

/** Whether the page shows the turn a reading names by its own message (see showsTurn); a page it cannot read does not. */
function showsOwnTurn({ payload }, profile, environment) {
  try {
    return showsTurn(profile, environment, turnOf(payload, environment));
  } catch {
    return false;
  }
}

/**
 * A failed operation's answer: why, where it stopped (the stage its error carries; a page check's step otherwise reads
 * as `locate`), and whether it sent anything: nothing before a submit, nor a submit whose page check found the account
 * wrong before its text was written (`checkedFirst`, see checkedOperation), nor a turn proved unsent (UnsentOutcome: a submit that
 * pressed no Send, see notSent, or a turn the page shows unsent, see readTurnOf); a reading whose page showed the
 * turn's own message (`shown`, see checkedOperation) sent it; any other failure may follow a sent turn.
 */
function failedOperation(request, error, identity, checkedFirst = false, shown = false) {
  const unsupported = error instanceof UnsupportedOperationError;
  const unsent = UNSENDING_OPERATIONS.has(request.operation) || error instanceof UnsentOutcome || checkedFirst;
  return {
    requestId: request.requestId,
    operation: request.operation,
    status: unsupported ? 'unsupported' : 'unknown',
    detail: unsupported || error instanceof OutcomeError ? error.message
      : outcomeDetail('browser operation could not be verified', error),
    stage: stageOfError(error) ?? 'locate',
    sent: shown ? true : unsent ? false : 'unknown',
    ...(identity ? { identity } : {}),
  };
}

function executeVerified(request, profile, environment, identity, marked, attached) {
  const { binding, payload } = request;
  const wanted = wantedSettings(request);
  switch (request.operation) {
    case 'identify':
      return ok({
        profileId: profile.id, ...identity, ...observeSettings(profile, environment, wanted, marked),
      });
    case 'create_or_attach':
      // A create starts on the provider's new-chat page; the provider mints the conversation on first submit.
      if (creates(request) ? identity.conversationId !== null : !binding.conversationLocator) {
        throw new Error('session mode does not match the observed page');
      }
      return ok({
        conversationId: identity.conversationId,
        ...checkSettings(profile, environment, wanted, marked, creates(request)),
      });
    case 'reopen':
      if (!binding.conversationLocator) throw new Error('reopen requires an exact conversation');
      return ok({
        conversationId: identity.conversationId, ...checkSettings(profile, environment, wanted, marked, false),
      });
    case 'prepare':
      checkSettings(profile, environment, wanted, marked, choosesSettings(request), true);
      assertIdle(profile, environment);
      // Where the turn begins on the page: the app keeps it with the turn, and every reading of the turn carries it.
      return ok({ attemptId: payload.attemptId, nativeAttemptAnchor: pageAnchor(profile, environment) });
    case 'submit':
      // Checked again after the write: a write waits until the composer holds the text, and in that time a reply can
      // arrive or the page can turn busy. Send is pressed last, so a failure before it sent nothing (see notSent).
      assertComposable(request, profile, environment, marked);
      if (payload.attachments && attached !== true) throw attached ?? new Error('its files were not attached');
      {
        // A Send its page keeps disabled while the turn's files upload is pressed once enabled (see untilTaken).
        const send = sendControl(profile, environment, payload.text, uploading(request));
        perPage(listedAtSubmit, environment).set(payload.attemptId, new Set(listedChats(profile, environment)));
        if (send) pressSend(request, environment, send);
      }
      return ok({ attemptId: payload.attemptId });
    case 'observe': {
      const { state, detail, stage, response, seen, takenBack } = readTurnOf(request, profile, environment, true);
      const taken = takenBack ? takenInto(request, profile, environment, identity) : {};
      return ok({
        attemptId: payload.attemptId, state, ...(detail ? { detail: detail + (taken.listing ?? '') } : {}),
        ...(stage ? { stage } : {}),
        ...(response ? { responseId: response.responseId } : {}), ...(seen ? { seen } : {}),
        ...(taken.path ? { conversationPath: taken.path } : {}),
      });
    }
    case 'collect': {
      const { state, response, incomplete } = readTurnOf(request, profile, environment, false);
      if (state !== 'completed') throw new OutcomeError(outcomeDetail(TURN_NOT_COMPLETED, `it reads as ${state}`));
      if (payload.responseId !== undefined && payload.responseId !== response.responseId) {
        throw new Error('response identity does not match');
      }
      const text = collectedText(profile, response);
      return { ...ok({ attemptId: payload.attemptId, responseId: response.responseId, text,
        ...(incomplete ? { incomplete } : {}) }), reply: response.element, document: lastDocument(profile, response) };
    }
  }
}

/**
 * The page check before anything on the page is pressed or written: origin, account, and conversation. The new-chat
 * page is a pending session with no conversation yet. Without a bound conversation, a minted one is accepted only by a
 * reading of the session's first turn that finds the page is that turn's own chat (see mintedBy), so a session never
 * adopts some other chat's URL.
 */
function exactPage({ binding, operation, payload }, profile, environment) {
  const actual = new URL(environment.href);
  if (actual.origin !== binding.providerOrigin) throw new StageError('page_mismatch', 'provider origin does not match');
  // An account the page check cannot read leaves the page unread, as an identify of it reads it.
  let accountId;
  try {
    accountId = readOperationAccount(profile.identity.account, environment);
  } catch (error) {
    throw new AccountOutcome(outcomeDetail(NO_ACCOUNT, error), 'auth');
  }
  if (accountId !== binding.accountId) throw new AccountOutcome(ANOTHER_ACCOUNT, 'page_mismatch');
  const pending = conversationKey(actual.href) === conversationKey(profile.newChatUrl) ||
    showsPlaceholder(profile.identity.conversation, actual);
  const conversationId = pending ? null
    : readIdentity(profile.identity.conversation, environment, 'observed conversation id');
  const conversationLocator = pending ? null : conversationKey(actual.href);
  if (binding.conversationLocator && conversationLocator !== conversationKey(binding.conversationLocator)) {
    throw new StageError('page_mismatch', 'observed conversation does not match');
  }
  if (!binding.conversationLocator && conversationLocator !== null &&
      !(READINGS.has(operation) && mintedBy(payload, profile, environment))) {
    throw new StageError('page_mismatch', 'observed conversation was not minted by this session');
  }
  return { providerOrigin: actual.origin, accountId, conversationId, conversationLocator };
}

/**
 * Whether the conversation the page shows is the one a session's first turn minted: the turn began on an empty new
 * chat, the page shows at most that turn and its reply (and, in a mode that confirms its run, the confirmation's
 * message and the run's reply), and either this page sent it or it shows the turn's message.
 */
function mintedBy(payload, profile, environment) {
  const turn = turnOf(payload, environment);
  const exchanges = profile.controls.confirmAfterSubmit ? 2 : 1;
  return turn.anchorKey === undefined && userTurns(profile, environment).length <= exchanges &&
    renderedReplies(profile, environment).length <= exchanges && (turn.sentHere || showsTurn(profile, environment, turn));
}

/** Whether an operation creates its chat, on the new-chat page; an attach opens its bound chat, as a reopen does. */
function creates({ operation, payload }) {
  return operation === 'create_or_attach' && payload.mode === 'create';
}

/**
 * Whether an operation chooses every setting its binding names: a create, and the first turn's prepare on the pending
 * new chat its create opened. That chat has no conversation to keep a setting yet: its composer holds them until the
 * turn mints one, and a provider can move an open new chat to the mode the account chose last in another tab.
 */
function choosesSettings(request) {
  return creates(request) || (request.operation === 'prepare' && !request.binding.conversationLocator);
}

/** The mode, model, and effort an operation names, by setting: its binding's key, which a create chooses. */
function wantedSettings({ binding }) {
  const { nativeModeId, modelId, effortId } = binding.surfaceKey;
  return { nativeMode: nativeModeId, model: modelId, effort: effortId };
}

/**
 * The settings the page shows. The mode is part of the exact target; a page that shows no mode control (a conversation
 * page, on some providers) reads it as unobserved (null). A model or effort some pages show only inside a closed menu
 * reads as unobserved (null), which never satisfies a session that names one; one `wanted` names, and that the page
 * names only as its menu's checked entry, is the entry readMarkedSettings read. Without `wanted`, as in the identity
 * every operation reports as evidence, a model or effort the page shows ambiguously also reads as unobserved: a turn
 * already running is observed whatever its page shows now, while an operation that relies on a setting reads it again
 * and fails closed.
 */
function observeSettings(profile, environment, wanted, marked) {
  const read = (name) => {
    const descriptor = profile.selection[name];
    if (!descriptor) return null;
    if (!wanted) {
      try {
        return readCanonicalSettingIfPresent(descriptor, environment) ?? null;
      } catch {
        return null;
      }
    }
    const shown = readCanonicalSettingIfPresent(descriptor, environment) ?? null;
    if (shown !== null || wanted[name] === 'provider_default' || marked[name] === undefined) return shown;
    if (marked[name].length > 1) throw new Error('setting menu marks more than one entry');
    return marked[name].length === 1 ? canonicalValue(descriptor, marked[name][0]) : null;
  };
  return {
    observedNativeModeId: readCanonicalSettingIfPresent(profile.selection.nativeMode, environment) ?? null,
    observedModelId: read('model'),
    observedEffortId: read('effort'),
  };
}

/**
 * The settings a create chose, or a bound session's page still shows, each as it names them. A page that does not show
 * its mode cannot contradict the mode its bound chat was made in, but a new chat must show the mode it chose, and a
 * turn (`turn`) must show a setting the page picks for one message only, which its prepare picked again; outside a
 * turn a bound chat is never held to such a setting.
 */
function checkSettings(profile, environment, wanted, marked, creating, turn = false) {
  const observed = observeSettings(profile, environment, wanted, marked);
  const shown = {
    nativeMode: observed.observedNativeModeId, model: observed.observedModelId, effort: observed.observedEffortId,
  };
  for (const name of SETTING_NAMES) {
    if (wanted[name] === 'provider_default' || shown[name] === wanted[name]) continue;
    const label = name === 'nativeMode' ? 'native mode' : name;
    if (pickedPerMessage(profile.selection[name], wanted[name])) {
      if (turn) throw new Error(`${label} selection could not be verified`);
      // A bound chat keeps no setting picked for one message, so outside a turn its page cannot contradict it.
      if (!creating) continue;
    }
    const unshownMode = name === 'nativeMode' && shown.nativeMode === null;
    if (unshownMode && !creating) continue;
    if (!creating) throw new Error(`${label} changed after exact-session binding`);
    if (!unshownMode && !profile.selection[name]?.options?.[wanted[name]]) {
      throw new UnsupportedOperationError(`${label} ${wanted[name]} is not supported by this surface profile`);
    }
    throw new Error(`${label} selection could not be verified`);
  }
  return observed;
}

function assertIdle(profile, environment) {
  if (showsControl(profile, environment, 'busy')) throw new BusyOutcome(SESSION_BUSY);
}

/** What assertIdle read: the page is busy with a reply, so nothing was pressed. */
class BusyOutcome extends OutcomeError {}

/**
 * What the page check read of its account: another account (stage `page_mismatch`), or none (`auth`). The app records
 * it as the account's answer.
 */
class AccountOutcome extends OutcomeError {
  constructor(message, stage) {
    super(message);
    this.stage = stage;
  }
}

/** A turn proved not sent: a submit that pressed no Send (notSent), or a turn the page shows unsent (readTurnOf). */
class UnsentOutcome extends OutcomeError {}

/**
 * A submit presses Send as its last step, so one that failed pressed nothing: on the exact page, the text its write
 * left is taken back out of the composer, and the turn was not sent; a busy page is reported busy, as at a prepare. An
 * account the page check read, an unsupported step, and a page that shows the turn's own message (which an earlier
 * submit sent) keep their own outcome.
 */
function notSent({ payload }, profile, environment, identity, error) {
  if (error instanceof AccountOutcome || error instanceof UnsupportedOperationError) return error;
  try {
    const turn = turnOf({ ...payload, textStart: payload.text, startedAtMs: currentTime(environment) }, environment);
    if (showsTurn(profile, environment, turn)) return error;
  } catch {
    return error;
  }
  if (identity) takeBack(profile, environment, () => composerHolds(profile, environment, payload.text));
  return new UnsentOutcome(error instanceof BusyOutcome ? error.message : outcomeDetail(TURN_NOT_SENT, error),
    { cause: error });
}

/**
 * The checks a submit passes before its text is written or sent: the page is still where its prepare anchored the turn,
 * idle, and showing the session's settings.
 */
function assertComposable(request, profile, environment, marked) {
  if (pageAnchor(profile, environment) !== request.payload.nativeAttemptAnchor) {
    throw new Error('submit does not match its prepared native attempt anchor');
  }
  assertIdle(profile, environment);
  checkSettings(profile, environment, wantedSettings(request), marked, false, true);
}

/**
 * The turn as the page shows it (see readTurn); one it proves not sent takes its text back out of the composer, and
 * one whose reply ended without an answer is that outcome, saying what the page showed.
 */
function readTurnOf({ payload }, profile, environment, confirm) {
  const turn = turnOf(payload, environment);
  const reading = readTurn(profile, environment, turn, confirm);
  if (reading.state === 'failed') {
    throw new OutcomeError(outcomeDetail(reading.usageLimit ? USAGE_LIMIT_REACHED : TURN_FAILED, reading.detail));
  }
  if (reading.state !== 'not_sent') return reading;
  takeBack(profile, environment, () => composerShows(profile, environment, turn));
  throw new UnsentOutcome(outcomeDetail(TURN_NOT_SENT, reading.detail));
}

function ok(value) {
  return { status: 'ok', value };
}

