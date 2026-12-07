import { TAB_LIFECYCLE } from './owned-tabs.js';
import { emulateFocus, endFocusEmulation, openPlacedTab, placeTab, pressReportExportControl } from './background-tab.js';
import {
  conversationKey, isAt, rejectUnknownFields, requireRecord, validateBinding, validateOriginBinding, validateRequestId,
} from './protocol.js';
import {
  BRIDGE_OPERATIONS, HOST_RESPONSE_TIMEOUT_MS, OutcomeError, SESSION_BUSY, SESSION_TAB_LOST,
  TURN_SEND_ROLES, failedClosed, outcomeDetail, validateOperationPayload, validOfferedModelName,
} from './protocol-contract.js';
import { contractAt } from './provider-contracts.js';
import { resolveSurfaceProfile } from './surface-contract.js';
import { CONTENT_MESSAGE_TYPE } from './content-operations.js';
import { CONTENT_OPERATIONS, assertContentOperationResponse } from './content-response.js';

const READY_POLL_MS = 250;
const READY_TIMEOUT_MS = 20_000;
const DOWNLOAD_POLL_MS = 250;
// A content operation stops waiting this long before the host would, so its named failure reaches the host.
const CONTENT_DEADLINE_MARGIN_MS = 3_000;

/**
 * The one check of a request the native host relays, before any tab is touched: its exact shape, a target in this
 * browser profile, at a provider origin this build has a contract for, in a mode that contract declares, with the model
 * names its account's latest check read from the provider's model menu, each a name such a menu offers. The profile
 * the request then runs with is its contract's, which tests check. An identify names only the origin it reads.
 */
export function validateBrowserRequest(input, browserProfileId) {
  rejectUnknownFields(requireRecord(input, 'browser request'), REQUEST_FIELDS, 'browser request');
  const requestId = validateRequestId(input.requestId);
  if (!BRIDGE_OPERATIONS.includes(input.operation)) throw new Error('browser operation is not allowlisted');
  const identifying = input.operation === 'identify';
  const binding = identifying ? validateOriginBinding(input.binding) : validateBinding(input.binding);
  const contract = contractAt(binding.providerOrigin);
  if (!contract) throw new Error('browser request origin is not a provider origin');
  const payload = validateOperationPayload(input.operation, input.payload);
  if (identifying) return { requestId, operation: input.operation, binding, payload };
  if (binding.browserProfileId !== browserProfileId) throw new Error('browser request names another browser profile');
  const { nativeModeId } = binding.surfaceKey;
  if (!Object.hasOwn(contract.modes, nativeModeId)) {
    throw new Error(`browser request mode ${nativeModeId} is not one its provider declares`);
  }
  const offeredModelNames = input.offeredModelNames ?? [];
  if (!Array.isArray(offeredModelNames) || !offeredModelNames.every(validOfferedModelName)) {
    throw new Error('browser request offeredModelNames is invalid');
  }
  return { requestId, operation: input.operation, binding, payload, offeredModelNames };
}

/**
 * The profile a checked request runs with: its provider's contract for its mode, in this browser profile, naming as
 * models the names the request carries from its account's latest check. An identify reads the account and the model
 * menu, which are the provider's, so any one of its modes reads them.
 */
export function requestProfile({ operation, binding, offeredModelNames }, browserProfileId) {
  const contract = contractAt(binding.providerOrigin);
  const nativeModeId = operation === 'identify' ? Object.keys(contract.modes)[0] : binding.surfaceKey.nativeModeId;
  return resolveSurfaceProfile(contract, { browserProfileId, nativeModeId, offeredModelNames });
}

const REQUEST_FIELDS = new Set(['requestId', 'operation', 'binding', 'payload', 'offeredModelNames']);

/**
 * The worker's answer to one checked request (see dispatchBrowserOperation): the operation's own answer, or, where it
 * failed or its page gave none by the operation's deadline, the worker's (see workerFailure), naming whether it sent
 * its submit's Send press. Its one silence timer is armed as the request arrives, before any tab is placed or given
 * focus emulation, so a step of the worker's that never ends is answered too. The operation's record in `sendWindows`
 * (see createSendWindows) closes as it answers, so no Send of this submit is pressed after.
 */
export async function answerBrowserOperation(chromeApi, request, profile, ownedTabs, options = {}) {
  const timing = operationTiming(options);
  const send = options.sendWindows?.begin();
  const answered = dispatchBrowserOperation(chromeApi, request, profile, ownedTabs, { ...options, timing, send });
  answered.catch(() => {});
  try {
    return await Promise.race([answered, silence(timing)]);
  } catch (error) {
    const why = error instanceof PageSilence ? new Error(`${error.message} (worker: ${waited(timing, request)})`) : error;
    return workerFailure(request, why, send?.pressed);
  } finally {
    // Answered: from now on its page is sent nothing (see unanswered), and no Send of its submit is pressed.
    timing.answered = true;
    send?.close();
  }
}

/**
 * What a silent page's answer says the worker waited: how long ago the request arrived and its page was last sent an
 * operation (or that it was sent none), and a submit's text length.
 */
function waited(timing, request) {
  const ago = (atMs) => `${((timing.now() - atMs) / 1_000).toFixed(1)} s ago`;
  const text = request.operation === 'send_turn' ? `; the turn's text is ${request.payload.text.length} characters` : '';
  const sent = timing.deliveredAtMs === undefined ? 'its page was sent no operation'
    : `its page was last sent an operation ${ago(timing.deliveredAtMs)}`;
  return `the request arrived ${ago(timing.startedAtMs)}; ${sent}${text}`;
}

/**
 * The worker's own answer to `request` that `error` ended (see failedClosed); `sendMayHaveGone`: the worker recorded
 * its submit's Send press (see createSendWindows).
 */
export function workerFailure(request, error, sendMayHaveGone = false) {
  return failedClosed(request, error instanceof OutcomeError ? error.message
    : outcomeDetail('browser operation failed closed', error), sendMayHaveGone);
}

/**
 * Run one checked operation (see validateBrowserRequest) with its profile. A session's tab is the one this extension
 * opened that shows its conversation, found again or opened by any operation that names the conversation; until the
 * provider mints that conversation, a pending new chat is the tab its session's claim holds. A create takes a spare at
 * the provider's new-chat page or opens a tab there, in the window of this extension's own tabs. Session-less discovery
 * borrows a spare for one read, and an identify opens a tab for its read alone. Only tabs this extension opened are
 * driven, each behind the page of the window of this extension's tabs, with focus emulation (see inTab).
 */
export async function dispatchBrowserOperation(chromeApi, request, profile, ownedTabs, options = {}) {
  const context = {
    chromeApi,
    ownedTabs,
    // Tabs this operation opened or reloaded; each is driven only once its page has rendered (see untilRendered).
    loaded: new Set(),
    profile,
    tabUsage: options.tabUsage,
    timing: options.timing ?? operationTiming(options),
    // This operation's record of its submit's Send press, if it answers through answerBrowserOperation.
    send: options.send,
  };
  const { operation, binding } = request;
  if (operation === 'identify') return identifyAccount(context, request);
  const claim = binding.sessionClaim;
  if (claim === undefined) {
    // A read is settled once the page answers it, so an account the page draws late is read once drawn.
    if (operation === 'discover') return readSpare(context, request);
    throw new Error('operation requires its session claim');
  }
  if (operation === 'close_session') return tabLifecycle(context, () => closeSession(context, request));
  if (operation === 'release_hold') return tabLifecycle(context, () => releaseHold(context, request));
  const locator = binding.conversationLocator;
  const creating = operation === 'open_session' && request.payload.mode === 'create';
  if (creating && locator) throw new Error('create must not name an existing conversation');
  if (locator) return operateInConversation(context, request, locator);
  const pending = await acquireTab(context, () => ownedTabs.claimedTab(claim));
  if (pending !== undefined) return operateInTab(context, request, pending);
  // A pending chat has no conversation to reopen, so nothing can reach its turn again: it is lost.
  if (!creating) throw new OutcomeError(SESSION_TAB_LOST);
  const spare = await acquireTab(context, () =>
    ownedTabs.claimSpare(claim, (candidate) => isIdleNewChat(context, candidate)));
  const tabId = spare ?? await openOwnedTab(context, profile.newChatUrl, { claim });
  // A spare's page is read as a tab opened for the create is, once it shows its account (see untilRendered).
  if (spare !== undefined) context.loaded.add(tabId);
  const result = await operateInTab(context, request, tabId).catch((error) => ({ error }));
  // A refused create submitted nothing, so the tab it took is closed (see giveBack). One its page accepted opened the session's pending chat, which has no conversation to load again until
  // its first turn mints one: its loaded page is its only copy, kept loaded, as every session's tab its operation
  // drives, until the app lets the session go (see driveTab).
  if (result.error || result.status !== 'ok') await giveBack(context, tabId, claim);
  if (result.error) throw result.error;
  return result;
}

/**
 * The one budget an operation's loading and content delivery share, so it ends before the host stops waiting for it:
 * polls of the page, and a wall-clock deadline set as the request arrives, since the host's wait starts when it
 * forwards the request, and polls alone count neither the time each step takes nor the wait for its turn to drive a
 * page (see shownTurn). `options` may give the clock, the sleeps and the load budget.
 */
export function operationTiming(options = {}) {
  const now = options.now ?? Date.now;
  return {
    sleep: options.sleep ?? sleep,
    answerTimer: options.answerTimer ?? sleep,
    now,
    polls: Math.ceil((options.readyTimeoutMs ?? READY_TIMEOUT_MS) / READY_POLL_MS),
    startedAtMs: now(),
    deadlineMs: now() + HOST_RESPONSE_TIMEOUT_MS - CONTENT_DEADLINE_MARGIN_MS,
  };
}

/**
 * One find-or-open per conversation, so concurrent operations never open it twice. A pending chat whose conversation
 * is now named needs its claim no more: its tab is found by the conversation it shows.
 */
function operateInConversation(context, request, locator) {
  return context.ownedTabs.exclusive(conversationKey(locator), async () => {
    const tabId = await acquireConversationTab(context, locator);
    await context.ownedTabs.releaseClaim(request.binding.sessionClaim);
    return operateInTab(context, request, tabId);
  });
}

/**
 * The conversation's tab: the one this extension owns there (resolved in acquireTab), else a restored tab adopted, else
 * one opened. A discarded renderer cannot serve its conversation (an inactive tab Chrome loads again in place lays out
 * at 0x0), so this is where one is replaced, by a tab opened at its native conversation; nothing loads it again in
 * place. It stays the session's tab until the replacement is recorded, so a replacement that fails to open leaves it
 * for the next operation to replace, never a tab someone else has at that address (adoption is for a restored tab);
 * once the replacement is recorded, the replaced tab is the session's no more, and is closed. The replacement is held
 * as the session's operation drives it, as every session's tab is (see driveTab).
 */
async function acquireConversationTab(context, locator) {
  const tabId = await acquireTab(context, () => conversationTab(context, locator));
  if (tabId === undefined) return await adoptTab(context, locator) ?? openOwnedTab(context, locator);
  const tab = await readTab(context, tabId);
  if (!isAt(tab, locator) || !tab.discarded) return tabId;
  const replacement = await openTab(context, locator, {});
  await context.ownedTabs.forget(tabId);
  await context.chromeApi.tabs.remove(tabId).catch(() => {});
  await waitLoaded(context, replacement);
  return replacement;
}

/** The tab this extension opened that shows `locator`'s conversation, if one does. */
async function conversationTab(context, locator) {
  for (const tabId of await context.ownedTabs.tabIds()) {
    if (isAt(await readTab(context, tabId), locator)) return tabId;
  }
  return undefined;
}

/**
 * A tab at the conversation's exact URL that this extension does not own, as a browser start restores one under a new
 * id, is adopted rather than a second one opened; only that exact URL is ever taken, and never a discarded tab, whose
 * renderer cannot serve the conversation (see acquireConversationTab). A restored tab may not have loaded yet, so it is
 * loaded, and driven once its page has rendered.
 */
async function adoptTab(context, locator) {
  const { chromeApi, ownedTabs } = context;
  const tab = (await chromeApi.tabs.query({ url: `${new URL(locator).origin}/*` }))
    .find(({ url, discarded }) => url === locator && !discarded);
  if (!Number.isSafeInteger(tab?.id)) return undefined;
  await take(context, tab.id);
  await ownedTabs.record(tab.id);
  if (tab.status === 'unloaded') await chromeApi.tabs.reload(tab.id);
  await waitLoaded(context, tab.id);
  return tab.id;
}

/** A session's tab: the tab of its conversation, or before that is minted, the tab its claim holds. */
function sessionTab(context, { conversationLocator, sessionClaim }) {
  return conversationLocator === undefined
    ? context.ownedTabs.claimedTab(sessionClaim) : conversationTab(context, conversationLocator);
}

/**
 * Discovery reads a spare new-chat page it borrows, so no create can take it mid-read. Overlapping reads each borrow
 * or open a tab rather than wait; the one that finishes while another spare is idle closes its own. A provider page
 * renders its account and settings some time after it loads, so a read the page has not yet answered is tried again
 * within the operation's load budget, the page keeping its focus emulation until the last read ends.
 */
async function readSpare(context, request) {
  const { ownedTabs } = context;
  const tabId = await acquireTab(context, () =>
    ownedTabs.borrowSpare((candidate) => isIdleNewChat(context, candidate))) ??
    await openOwnedTab(context, context.profile.newChatUrl, { borrowed: true });
  // Its own reads are retried until settled, so the tab needs no separate wait for its page to render.
  context.loaded.delete(tabId);
  try {
    for (;;) {
      const response = await inTab(context, tabId, () => driveTab(context, request, tabId));
      if (response.status !== 'unknown' || !await spendPoll(context.timing)) return response;
    }
  } finally {
    // Ended while the tab is still borrowed, so an operation that takes the spare next never finds it ending.
    await endUnheldEmulation(context, tabId);
    if (await ownedTabs.returnSpare(tabId, (candidate) => isIdleNewChat(context, candidate)) === 'retired') {
      await context.chromeApi.tabs.remove(tabId).catch(() => {});
    }
  }
}

/**
 * The app lets the session's tab go: it no longer holds the session (its task ended, or a reattach or reopen took a
 * tab of a session it no longer held), so the tab is let go (see letGo) and may be discarded once idle. It touches no
 * page; whether a tab is kept loaded is the browser's own record of the tab.
 */
async function releaseHold(context, { requestId, binding }) {
  const tabId = await sessionTab(context, binding);
  let released = false;
  try {
    released = tabId !== undefined && await letGo(context, tabId);
  } catch (error) {
    // A tab closed since it was read holds nothing; any other failure leaves it held, so the release is refused and
    // asked again.
    if (await readTab(context, tabId)) throw error;
  }
  return { requestId, status: 'ok', value: { released } };
}

/**
 * A held tab stops being kept loaded and ends its focus emulation; reports whether it was held. The app's release lets
 * a session's tab go so.
 */
async function letGo(context, tabId) {
  if ((await readTab(context, tabId))?.autoDiscardable !== false) return false;
  await endFocusEmulation(context.chromeApi, tabId);
  await keepAlive(context, tabId, false);
  return true;
}

/**
 * A refused create gives up the tab it took, which its session's claim held: the claim is released and the tab closed,
 * held by nothing, so the create's retry reads a page loaded afresh, never the page it was refused on. A fault in the
 * release fails the create.
 */
async function giveBack(context, tabId, claim) {
  await context.ownedTabs.releaseClaim(claim);
  if (await context.ownedTabs.forget(tabId)) await context.chromeApi.tabs.remove(tabId).catch(() => {});
}

async function closeSession(context, { requestId, binding }) {
  const tabId = await sessionTab(context, binding);
  await context.ownedTabs.releaseClaim(binding.sessionClaim);
  if (tabId === undefined || !await context.ownedTabs.forget(tabId)) {
    return { requestId, status: 'ok', value: { closed: false } };
  }
  await context.chromeApi.tabs.remove(tabId).catch(() => {});
  return { requestId, status: 'ok', value: { closed: true }, session: { browserTargetId: `tab:${tabId}` } };
}

async function isIdleNewChat(context, tabId) {
  const tab = await readTab(context, tabId);
  return tab?.discarded !== true && isAt(tab, context.profile.newChatUrl);
}

/**
 * An identify reads which account is signed in at the provider's origin, and the models its model menu offers, in a
 * tab it opens at the new-chat page for this read alone: owned while it reads, so no create takes it, and driven as
 * every tab is (see inTab). A page draws its account some time after it loads, so a read the page has not answered is
 * tried again within the operation's one budget. A page that shows it is signed out answers a null account and why
 * (see readAccountAnswer); one that shows no account by the end of the budget is unread, and answers unknown, naming
 * why, never a null account. The tab is closed on every path, taking its focus emulation with it.
 */
async function identifyAccount(context, { requestId, binding }) {
  const { chromeApi, ownedTabs, profile } = context;
  const answer = (value) => ({
    requestId, status: 'ok',
    value: { browserProfileId: profile.browserProfileId, providerOrigin: binding.providerOrigin, ...value },
  });
  const read = { requestId, operation: CONTENT_OPERATIONS.identify, binding, payload: {} };
  const tabId = await openTab(context, profile.newChatUrl, { borrowed: true });
  try {
    await waitLoaded(context, tabId);
    for (;;) {
      const response = await inTab(context, tabId, () => deliver(context, tabId, read));
      if (response.status === 'ok') return answer(response.value);
      if (!await spendPoll(context.timing)) return failedAnswer(requestId, response);
    }
  } finally {
    await ownedTabs.forget(tabId);
    await chromeApi.tabs.remove(tabId).catch(() => {});
  }
}

/**
 * A page's failed answer as the worker relays it: its outcome and why, and, where the page step named them, where it
 * stopped, whether it sent anything and what a model menu offered instead (see checkBridgeFailure), which the app
 * reads; nothing else of the page's.
 */
function failedAnswer(requestId, { status, detail, stage, sent, offeredModels }) {
  return {
    requestId, status, detail, ...(stage !== undefined ? { stage } : {}), ...(sent !== undefined ? { sent } : {}),
    ...(offeredModels !== undefined ? { offeredModels } : {}),
  };
}

/**
 * Runs one operation in a session's tab (see inTab), ending its focus emulation as it ends (see endUnheldEmulation),
 * within its turn, so the next operation on the tab never finds it ending.
 */
function operateInTab(context, request, tabId) {
  return inTab(context, tabId, async () => {
    try {
      return await driveTab(context, request, tabId);
    } finally {
      await endUnheldEmulation(context, tabId);
    }
  });
}

/**
 * Runs `drive` on a tab placed in the window of this extension's tabs, whose page is given focus emulation before it is
 * sent anything (see deliver): provider pages act, send and draw only while Chrome reads them visible, and the tab sits
 * behind its window's own page (see background-tab.js). The emulation lasts until the operation ends, so a page read
 * again keeps drawing between its reads.
 */
function inTab(context, tabId, drive) {
  const { chromeApi, ownedTabs } = context;
  return shownTurn(context, async () => {
    await placeTab(chromeApi, tabId, await ownedTabs.tabIds());
    return drive();
  });
}

/**
 * As an operation ends, a tab the browser is not keeping loaded for a session (see keepAlive) ends its focus
 * emulation; a held one keeps it, so its page draws while its reply is generated, until the app lets the session go
 * (releaseHold). A closed tab took its emulation with it.
 */
async function endUnheldEmulation(context, tabId) {
  const tab = await readTab(context, tabId);
  if (tab && tab.autoDiscardable !== false) await endFocusEmulation(context.chromeApi, tabId);
}

/**
 * One page is driven at a time, whichever provider's, so what places a tab in the one window takes turns: each
 * operation, and each opening of a tab there, which the next opening then finds owned as it chooses its window. An
 * operation's deadline runs while it waits for its turn (see operationTiming), so a turn that begins at or past it
 * places, opens and sends nothing, and answers busy with what it checked: that the deadline came first.
 */
function shownTurn(context, turn) {
  return context.ownedTabs.exclusive('shown', () => {
    if (context.timing.now() >= context.timing.deadlineMs) {
      throw new OutcomeError(`${SESSION_BUSY}: the operation's deadline passed before its turn to show a page began`);
    }
    return turn();
  });
}

/**
 * Runs `turn` in the owned-tab store's lifecycle exclusion, which the idle check holds through each tab's replacement.
 * Each holder makes a few tab and storage calls, so no waiter reaches its deadline there, and nothing here checks it:
 * an operation's deadline is checked where its turn to show a page begins (see shownTurn). What comes before that turn
 * runs even past the deadline: an adoption records its restored tab and loads one not yet loaded (see adoptTab), and a
 * close or a release, which shows no page, closes or releases. Each leaves what the operation asked again would leave.
 */
function tabLifecycle(context, turn) {
  return context.ownedTabs.exclusive(TAB_LIFECYCLE, turn);
}

/**
 * Resolve the current id of a tab this extension owns and record its use in the same exclusion the idle check holds
 * through replacement. If the alarm wins, resolution sees its new id; if acquisition wins, the alarm sees recent use. A
 * note alone, after resolution, cannot protect an id the alarm has already decided to replace. Only resolution is held
 * here: a tab an operation opens or adopts has no id the alarm could replace until it is owned, and it is noted before
 * that (see take), so its turn to be shown and its page load hold up no other operation, close or idle check.
 */
function acquireTab(context, resolve) {
  return tabLifecycle(context, async () => {
    const tabId = await resolve();
    if (tabId !== undefined) await take(context, tabId);
    return tabId;
  });
}

/**
 * An operation takes a tab as it finds, claims, borrows, opens or adopts it, and uses it until the operation ends (its
 * page driven, driveTab notes it again), so the tab is noted as in use from then on: an owned tab as it is resolved
 * (see acquireTab), and a tab it opens or adopts just before it is owned, before its page loads. The idle check reads
 * an owned tab with no recent use as idle (see idle-tabs.js); were it to discard a tab an operation holds, Chrome would
 * replace the tab under a new id, and the operation, still naming the old one, would fail.
 */
function take(context, tabId) {
  return context.tabUsage?.note(tabId);
}

/**
 * Drives one operation in its tab after the one check that the tab is the request's. A turn's operations carry what
 * the app's turn record holds of the turn, so a page that reloaded, or a tab reopened at the conversation, reads the
 * turn the same way, and nothing is ever submitted twice.
 */
async function driveTab(context, request, tabId) {
  const browserTargetId = `tab:${tabId}`;
  const tab = await assertOwnedTarget(context, request.binding, tabId);
  // Acquisition replaces a conversation's discarded tab, so only a pending chat's reaches here discarded: its page was
  // its only copy, and nothing can open it again.
  if (tab.discarded) throw new OutcomeError(SESSION_TAB_LOST);
  // An operation of a session holds the session's tab (see keepAlive), whatever the operation and whatever its page
  // answers, until the app lets the session go. Whether the app holds a session is the app's to derive, which this
  // extension cannot know; the app lets go, once, any session it attaches or reopens that it no longer holds. A
  // session-less read's spare is no session's.
  if (request.binding.sessionClaim !== undefined && tab.autoDiscardable !== false) await keepAlive(context, tabId);
  const binding = { ...request.binding, browserTargetId };
  const deliverOperation = (operation, payload) =>
    deliver(context, tabId, { requestId: request.requestId, operation, binding, payload });
  const failure = (answer) => failedAnswer(request.requestId, answer);
  const operate = async (payload = request.payload) => {
    if (context.loaded.delete(tabId)) await untilRendered(context, deliverOperation);
    // A submit's Send may be pressed from the moment it is delivered until the worker answers (see createSendWindows),
    // and so may an observation's, of a turn its page still holds unsent (an upload that outlasted its submit).
    if (TURN_SEND_ROLES[request.operation] === 'sends') context.send?.open(tabId, request.requestId,
      request.payload.attachments?.map(({ path }) => path));
    else if (request.operation === 'observe') context.send?.open(tabId, request.requestId);
    return deliverOperation(CONTENT_OPERATIONS[request.operation], payload);
  };
  // A collect that exports its report presses the export once collected; the download starts after this.
  const exportsReport = request.operation === 'collect' && context.profile.controls.report?.export !== undefined;
  const startedAfter = new Date(context.timing.now()).toISOString();
  // A read of a turn whose delivery stayed unknown is of its conversation loaded again, where the page draws the
  // transcript the provider keeps (see unacknowledgedTurn). A tab this operation opened is loaded so already; a pending
  // chat's page is its only copy, and is never loaded again.
  if (request.operation === 'observe' && request.payload.reload && request.binding.conversationLocator &&
      !context.loaded.has(tabId)) {
    await reloadTab(context, tabId);
  }
  let response = await operate();
  if (asksPlanReload(response)) {
    await reloadTab(context, tabId);
    response = await operate();
  }
  // A pending chat's page that took its turn back may name the chat the provider took it into (see takenInto); the tab
  // moves there, and the turn is read from that chat as loaded again, whose page check binds the session to it.
  const chat = takenChat(context, response);
  if (chat) {
    await openInTab(context, tabId, chat);
    response = await operate({ ...request.payload, reload: true });
  }
  // The path is the page's to the worker, never the app's.
  if (response.status === 'ok') delete response.value?.conversationPath;
  await context.tabUsage?.note(tabId);
  if (response.status !== 'ok') {
    // A file dropped into the composer of a turn not sent stays there, and would go with the next turn, as may what
    // else the page drew of a turn it took back: a bound conversation's tab is loaded again, which drops it. A pending
    // chat's page is its only copy, which loading again would lose as the chat it was opened as, so it is closed, and
    // the chat is lost rather than sent the stale file; its retry opens a new chat. This holds for a send answered
    // unsent with files, and for any reading of a turn that proves it unsent, whose request names no files.
    const unsentSend = request.operation === 'send_turn' && request.payload.attachments?.length;
    const unsentRead = request.operation === 'observe';
    if ((unsentSend || unsentRead) && response.sent === false) {
      try {
        if (request.binding.conversationLocator) await reloadTab(context, tabId);
        else {
          await context.ownedTabs.forget(tabId);
          await context.chromeApi.tabs.remove(tabId);
        }
      } catch { /* The turn was still not sent, which its answer says. */ }
    }
    return failure(response);
  }
  if (exportsReport) {
    // The export reads and presses within the turn its collect was shown in, each step only before the operation's
    // deadline. One the deadline overtakes fails by name, saying how far the export got, as a PDF that never downloads
    // does (see exportedFile), never as busy: only a turn that has not begun is refused so (see shownTurn).
    const beforeDeadline = (step, run) => {
      if (context.timing.now() >= context.timing.deadlineMs) {
        throw new Error(`the operation's deadline passed before the report export's ${step}`);
      }
      return run();
    };
    for (const phase of ['menu', 'item']) {
      // A read whose page has not drawn the control answers no target (see frameExportTarget), and nothing is pressed.
      const notDrawn = (answer) => answer.status === 'ok' && answer.value.reportExportTarget === null;
      const missing = { status: 'unknown', detail: `report export ${phase} target is missing` };
      let prepared;
      // The menu may draw its item asynchronously, so an item not drawn yet is read again within the operation's budget.
      do {
        prepared = await beforeDeadline(`${phase} read`, () =>
          deliverOperation('collect', { ...request.payload, reportExportPhase: phase }));
      } while (phase === 'item' && notDrawn(prepared) && await spendPoll(context.timing));
      if (prepared.status !== 'ok') return failure(prepared);
      if (notDrawn(prepared)) return failure(missing);
      const verified = await beforeDeadline(`${phase} verification`, () =>
        deliverOperation('collect', { ...request.payload, reportExportPhase: phase,
          reportExportExpectedPoint: prepared.value.reportExportTarget }));
      if (verified.status !== 'ok') return failure(verified);
      if (notDrawn(verified)) return failure(missing);
      await beforeDeadline(`${phase} press`, () =>
        pressReportExportControl(context.chromeApi, tabId, verified.value.reportExportTarget));
      response = verified;
    }
    delete response.value.reportExportTarget;
  }
  // A collect whose page pressed its reply's document download names the file the browser downloaded for it.
  const documentName = request.operation === 'collect' && typeof response.value.downloadsDocument === 'string'
    ? response.value.downloadsDocument : undefined;
  delete response.value.downloadsDocument;
  // An identify carries its page in its value; every other answer names the page its check verified.
  const conversationLocator = response.identity?.conversationLocator;
  return {
    requestId: request.requestId,
    status: 'ok',
    value: exportsReport || documentName !== undefined
      ? { ...response.value, exportedFile: await exportedFile(context, startedAfter,
        exportsReport ? PDF : documentKind(documentName, context.profile.providerOrigin)) }
      : response.value,
    session: { browserTargetId, ...(conversationLocator ? { conversationLocator } : {}) },
  };
}

// What a collect downloads: a report's PDF its page exported, known by its type (the report frame sends no export
// acknowledgement), or the document a reply wrote, of any type.
const PDF = { name: "the report's PDF", downloads: 'PDF downloads', filenameRegex: '(?i)\\.pdf$',
  extra: (recent) => `; non-PDF filenames: ${recent.filter(({ filename }) => !/\.pdf$/i.test(filename)).length}`,
  ending: '; export-control acknowledgement: unavailable', more: 'more than one PDF downloaded as the report was exported' };

/**
 * A reply's document: the file its page saved from the provider's own page (a `blob:` of its origin) under the name the
 * card shows (seen 2026-12-02, Work), or that name with the ` (n)` the browser adds before its extension when the name is
 * taken. The owner's other downloads meanwhile are not it.
 */
function documentKind(name, providerOrigin) {
  const dot = name.lastIndexOf('.');
  const [stem, type] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(^|[\\/])${escape(stem)}( \\(\\d+\\))?${escape(type)}$`);
  return { name: "the reply's document", downloads: 'downloads', extra: () => '', ending: '',
    more: "more than one file downloaded as the reply's document",
    own: ({ filename, url }) => named.test(filename) && typeof url === 'string' && url.startsWith(`blob:${providerOrigin}/`) };
}

/**
 * The file the browser downloaded for a collect (`kind`, see PDF and documentKind): the one such download that started after
 * the collect began, once complete, within the operation's deadline. The download is known by its file alone, as
 * ChatGPT names only its own origin as where it came from (seen 2026-10-28). One that fails or never starts, or two,
 * are none.
 */
async function exportedFile({ chromeApi, timing }, startedAfter, kind) {
  const { filenameRegex } = kind;
  for (;;) {
    const files = (await chromeApi.downloads.search({ startedAfter, ...filenameRegex ? { filenameRegex } : {} }))
      .filter(kind.own ?? (() => true));
    if (files.length > 1) throw new Error(kind.more);
    const [download] = files;
    if (download?.state === 'complete') return download.filename;
    if (timing.now() >= timing.deadlineMs) {
      // Only the failure reads beyond the kind's own downloads. No URL or filename leaves this diagnostic, and a failed
      // diagnostic read never replaces the original timeout.
      let recent;
      try { recent = await chromeApi.downloads.search({ startedAfter }); } catch { /* Diagnostic only. */ }
      const states = files.map(({ state, error }) => {
        const code = typeof error === 'string' && /^[A-Z_]{1,64}$/.test(error) ? ` (${error})` : '';
        return `${state}${code}`;
      }).join(', ') || 'none';
      const seen = recent ? `${recent.length}${kind.extra(recent)}` : 'unavailable';
      throw new Error(`${kind.name} did not download before the deadline (${kind.downloads}: ${states}; ` +
        `recent downloads: ${seen}${kind.ending})`);
    }
    await timing.sleep(DOWNLOAD_POLL_MS);
  }
}

/**
 * Whether a page's answer asks for its tab to be loaded again, once: the page that sent a turn of a mode that confirms
 * a plan shows no plan at the plan limit (see planStage).
 */
export function asksPlanReload(response) {
  return response?.status === 'ok' && response.value?.stage === 'plan_overdue';
}

/**
 * The page of the chat a pending chat's observation names its turn taken into (`conversationPath`, see takenInto), at
 * the provider's origin; none for any other answer, or a path off its origin.
 */
function takenChat(context, response) {
  const path = response.status === 'ok' ? response.value?.conversationPath : undefined;
  if (typeof path !== 'string') return undefined;
  const url = new URL(path, context.profile.providerOrigin);
  return url.origin === context.profile.providerOrigin ? url.href : undefined;
}

/**
 * Moves a tab this extension owns to `url`, and waits until it has loaded there: until then Chrome may still report the
 * page it left, loaded.
 */
async function openInTab(context, tabId, url) {
  await context.chromeApi.tabs.update(tabId, { url });
  for (;;) {
    const tab = await context.chromeApi.tabs.get(tabId);
    if (tab?.status === 'complete' && isAt(tab, url)) break;
    if (!await spendPoll(context.timing)) throw new Error('the tab did not load the chat its page named');
  }
  context.loaded.add(tabId);
}

/** Opens a tab this extension owns at `url`, recorded as `owner` says (see the owned-tab record), once it loads. */
async function openOwnedTab(context, url, owner = {}) {
  const tabId = await openTab(context, url, owner);
  try {
    await waitLoaded(context, tabId);
  } catch (error) {
    // The operation gives up on the tab, so it stays owned as a spare rather than held by a claim nobody drives.
    if (owner.claim !== undefined) await context.ownedTabs.releaseClaim(owner.claim);
    if (owner.borrowed) await context.ownedTabs.returnSpare(tabId, async () => false);
    throw error;
  }
  return tabId;
}

/** Opens a tab at `url` and records it as this extension's, as `owner` says; a tab the record refuses is closed. */
function openTab(context, url, owner) {
  const { chromeApi, ownedTabs } = context;
  return shownTurn(context, async () => {
    const tab = await openPlacedTab(chromeApi, url, await ownedTabs.tabIds());
    if (!Number.isSafeInteger(tab?.id)) throw new Error('browser did not report the opened tab');
    try {
      await take(context, tab.id);
      await ownedTabs.record(tab.id, owner);
    } catch (error) {
      await chromeApi.tabs.remove(tab.id).catch(() => {});
      throw error;
    }
    return tab.id;
  });
}

async function reloadTab(context, tabId) {
  await context.chromeApi.tabs.reload(tabId);
  await waitLoaded(context, tabId);
}

async function waitLoaded({ chromeApi, timing, loaded }, tabId) {
  while ((await chromeApi.tabs.get(tabId))?.status !== 'complete') {
    if (!await spendPoll(timing)) throw new Error('opened provider tab did not finish loading');
  }
  loaded.add(tabId);
}

/**
 * A provider page renders its account and controls some time after it loads (a reopened DeepSeek chat shows neither
 * at load complete). The page's identity is read, through `deliver(contentOperation, payload)`, until it answers or
 * the load budget of the operation's `timing` (see operationTiming) is spent; the operation itself is then sent once,
 * and reads the page as it is.
 */
export async function untilRendered({ timing }, deliver) {
  for (;;) {
    const read = await deliver('identify', {});
    if (read.status !== 'unknown' || !await spendPoll(timing)) return;
  }
}

/**
 * Whether the browser keeps a tab loaded is its own record of the tab. Each operation of a session that drives the
 * session's tab keeps it loaded (see driveTab), with the focus emulation an operation gives it (see endUnheldEmulation),
 * until it is let go (see letGo) by the app's release, or closed with a refused create (see giveBack). Only then can
 * it be discarded, by the browser or once idle (see idle-tabs.js); a later operation then reopens its conversation in a
 * new tab (see acquireConversationTab).
 */
async function keepAlive({ chromeApi }, tabId, keep = true) {
  await chromeApi.tabs.update(tabId, { autoDiscardable: !keep });
}

async function readTab({ chromeApi }, tabId) {
  try {
    return await chromeApi.tabs.get(tabId);
  } catch {
    return undefined;
  }
}

/**
 * The one check, per operation, that the tab is this extension's, at the request's provider origin, and at its
 * conversation when the request names one; it returns the tab as it is now.
 */
async function assertOwnedTarget({ chromeApi, ownedTabs }, binding, tabId) {
  if (!await ownedTabs.owns(tabId)) throw new Error('tab was not opened by this extension');
  const tab = await chromeApi.tabs.get(tabId);
  if (tab?.id !== tabId) throw new Error('resolved tab does not match the session tab');
  if (typeof tab.url !== 'string') throw new Error('resolved tab URL is unknown');
  let actual;
  try {
    actual = new URL(tab.url);
  } catch {
    throw new Error('resolved tab URL is invalid');
  }
  if (actual.origin !== binding.providerOrigin) throw new Error('resolved tab has the wrong provider origin');
  if (binding.conversationLocator && conversationKey(actual.href) !== conversationKey(binding.conversationLocator)) {
    throw new Error('resolved tab has the wrong conversation');
  }
  return tab;
}

/**
 * Sends one content operation to a tab's page with the operation's deadline, and answers what the page answered. The
 * page is given focus emulation first (see inTab), here rather than as the tab is placed: a discarded tab takes no
 * command until it loads again, and none is driven (see driveTab).
 */
async function deliver(context, tabId, contentRequest) {
  const { chromeApi, profile, timing: { deadlineMs } } = context;
  unanswered(context.timing);
  await emulateFocus(chromeApi, tabId);
  const message = { type: CONTENT_MESSAGE_TYPE, request: contentRequest, profile, deadlineMs };
  // When the page was last sent an operation, which a silent page's answer names (see waited).
  context.timing.deliveredAtMs = context.timing.now();
  return assertContentOperationResponse(await sendToContent(context, tabId, message));
}

/**
 * A freshly loaded page may not have registered its content listener yet; an undelivered message has no effect. A page
 * that takes the message but never answers fails by name half the margin past its deadline, before the host gives up.
 */
async function sendToContent({ chromeApi, timing }, tabId, message) {
  for (;;) {
    try {
      unanswered(timing);
      return await Promise.race([chromeApi.tabs.sendMessage(tabId, message, { frameId: 0 }), silence(timing)]);
    } catch (error) {
      const undelivered = /Receiving end does not exist|Could not establish connection/.test(String(error?.message));
      if (!undelivered || !await spendPoll(timing)) throw error;
    }
  }
}

/**
 * An operation's one silence: half the margin past its deadline, before the host gives up, it fails by name. Armed
 * once, the first time it is asked for (as the worker's answer begins, see answerBrowserOperation, else at the first
 * delivery), so every wait for the page ends at the same moment.
 */
function silence(timing) {
  if (!timing.silence) {
    timing.silence = Promise.resolve(timing.answerTimer(timing.deadlineMs + CONTENT_DEADLINE_MARGIN_MS / 2 -
      timing.now())).then(() => { throw new PageSilence('page did not answer before its deadline'); });
    timing.silence.catch(() => {});
  }
  return timing.silence;
}

/**
 * Refuses a step that would send the page anything once the worker answered the operation (see answerBrowserOperation):
 * the app has read that answer, and one that said nothing was sent must stay true.
 */
function unanswered(timing) {
  if (timing.answered) throw new Error('the operation was already answered, so its page is sent nothing more');
}

/** An operation's silence (see silence). */
class PageSilence extends Error {}

/**
 * Spends one poll of an operation's budget, waiting out its interval: whether the operation reads again. It is asked
 * after the wait, so a deadline that passes while the operation waits leaves the last read as its answer, rather than a
 * read that begins past it.
 */
async function spendPoll(timing) {
  timing.polls -= 1;
  if (timing.polls <= 0 || timing.now() >= timing.deadlineMs) return false;
  await timing.sleep(READY_POLL_MS);
  return timing.now() < timing.deadlineMs;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
