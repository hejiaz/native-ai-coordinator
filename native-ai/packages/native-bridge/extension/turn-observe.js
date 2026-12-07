// Reading a sent turn on the page: the turn's own message, placed after the unit its prepare saw newest by the
// provider's own key, then its reply until the page marks it finished, then the reply's text. Nothing here writes or sends; the presses
// are the mode confirmation a sent turn asked for and the open control of its finished run's report. The turn is what
// the app's turn record holds of it (see turnOf); the page keeps no turn of its own.
import {
  accessibleName, currentTime, enabledControl, markerMatches, normalizedName, pageOrder, pollUntil, renderedMatches,
  rendered, renderedReplies, replyParts, replyText, requiredId, runReportSelector, showsControl, unique,
} from './page-reading.js';
import './reply-markdown.js';
import { pressNow } from './page-press.js';
import { compact, composerText } from './turn-send.js';
import { SEND_DEADLINE_MS } from './protocol-contract.js';

// How long a mode that confirms a plan may take to show it after its turn starts, whether or not its busy control shows.
// At the limit the page that sent the turn asks once to be loaded again, and a page loaded since that still shows no
// plan fails the turn (see planStage).
export const PLAN_STAGE_MS = 5 * 60_000;
// How long a submit waits for the page to show its turn sent: the time these checks take (about 10 s, see pollUntil).
const SEEN_POLLS = 40;
const SEEN_POLL_MS = 250;
// A page renders a sent message as it reads it, so markdown loses its marks, an ordered list's numbers become list
// markers that are no text, and a long message may show only its start. The text is compared by its letters, and by
// its start.
const TURN_KEY_LENGTH = 200;
// Where a turn begins: after the unit its provider keyed this way, or, on an empty chat, at none.
const ANCHOR = 'turn-anchor:';
const EMPTY_CHAT = 'none';

/** The page's user messages, oldest first; a page shows each turn its account-holder sent as one, where it renders it. */
export function userTurns(profile, environment) {
  return renderedMatches(environment, profile.controls.userTurn);
}

/** The provider's key of the unit `element` is drawn in (its contract's turnUnit), or undefined where it has none. */
function unitKey(profile, element) {
  const { selector, key } = profile.controls.turnUnit;
  return element.closest(selector)?.getAttribute(key) || undefined;
}

/**
 * Where a turn begins on the page, as its prepare saw it: the provider's key of the unit holding the newest message,
 * user message or reply, or none on an empty chat. A page whose newest message is not keyed yet cannot place a turn
 * after it, so prepare refuses. The turn record keeps it, and a reloaded page, or another tab of the same
 * conversation, places the turn by it alone.
 */
export function pageAnchor(profile, environment) {
  const messages = [...userTurns(profile, environment), ...renderedReplies(profile, environment)];
  const newest = pageOrder(environment).last(messages);
  if (newest === undefined) return requiredId(`${ANCHOR}${EMPTY_CHAT}`, 'native attempt anchor');
  const key = unitKey(profile, newest);
  if (key === undefined) throw new Error('the newest message on the page carries no provider key');
  return requiredId(`${ANCHOR}${key}`, 'native attempt anchor');
}

/**
 * A turn as the app's turn record holds it: the key of the unit it began after (`anchorKey`, none on an empty chat),
 * how its text begins, and when it started. Only a page that loaded before the turn started can have sent it, so only
 * such a page may claim the turn unsent by what it still holds; a reloaded page never does, but the conversation loaded
 * again for this read (`reload`, see driveTab) draws the transcript the provider keeps (`transcript`), which may.
 */
export function turnOf({ attemptId, nativeAttemptAnchor, textStart, startedAtMs, reload, acknowledged }, environment) {
  const anchor = requiredId(nativeAttemptAnchor, 'native attempt anchor');
  if (!anchor.startsWith(ANCHOR) || anchor === ANCHOR) throw new Error('native attempt anchor is invalid');
  const key = anchor.slice(ANCHOR.length);
  const sentHere = environment.loadedAtMs <= startedAtMs;
  return {
    attemptId, anchorKey: key === EMPTY_CHAT ? undefined : key, textStart, startedAtMs, sentHere,
    transcript: reload === true && !sentHere, acknowledged: acknowledged === true,
  };
}

/**
 * The unit a turn began after, as the page shows it now: `{ placed: true, unit }` (no unit for a turn begun on an
 * empty chat), or `{ placed: false }` where the page renders no unit with the anchor's key, or more than one, and so
 * cannot place the turn.
 */
function anchorOf(profile, environment, turn) {
  if (turn.anchorKey === undefined) return { placed: true, unit: undefined };
  const { selector, key } = profile.controls.turnUnit;
  const units = renderedMatches(environment, selector).filter((unit) => unit.getAttribute(key) === turn.anchorKey);
  return units.length === 1 ? { placed: true, unit: units[0] } : { placed: false };
}

/**
 * The turn's own message: the first user message after its anchor unit, in page order, whose letters hold
 * the turn's text by its start. Undefined where the page shows none, or cannot place the turn (`placed` false).
 */
function ownMessage(profile, environment, turn, order) {
  const anchor = anchorOf(profile, environment, turn);
  if (!anchor.placed) return { anchor };
  const own = userTurns(profile, environment).find((message) => order.follows(message, anchor.unit) &&
    holdsTurn(String(message.textContent ?? ''), turn));
  return { anchor, own };
}

/**
 * What lies within a turn: after its own message and before the next user message the page renders. A mode's
 * confirmation posts its own user message after the turn's, so that message ends the turn's replies as any other does.
 */
function withinTurn(profile, environment, own, order) {
  const next = userTurns(profile, environment).find((message) => message !== own && order.follows(message, own));
  return (element) => order.follows(element, own) && (next === undefined || order.follows(next, element));
}

/**
 * A shown page sends a pressed turn some moments after the press. Its submit, and so the tab's turn to be shown, lasts
 * until the page shows the turn as sent, or a few seconds; an observation reads the outcome either way. Answers whether
 * the page showed it (see showsTurn).
 */
export async function untilSeenWhileShown(profile, environment, turn) {
  try {
    return await pollUntil(environment, SEEN_POLLS, SEEN_POLL_MS, () => showsTurn(profile, environment, turn));
  } catch {
    // The submit already answered; an observation reads the turn.
    return false;
  }
}

/** Whether the page took this turn: it shows the turn's own message after its anchor (see ownMessage). */
export function showsTurn(profile, environment, turn) {
  return ownMessage(profile, environment, turn, pageOrder(environment)).own !== undefined;
}

/**
 * What the page shows of one turn: the one reading observe reports and collect requires to be completed. Each state
 * names its evidence, read from the page as it is now. A turn is sent only once the page shows its own message (see
 * ownMessage); before that, see unacknowledgedTurn. Once sent, its reply is what the page draws in one unit before the
 * next user message (see responseForTurn): a busy control showing is running, the reply showing its contract's
 * failed-reply marker is failed, showing text and its own terminal marker is completed, and a page that shows neither
 * is running. A mode that confirms a plan reads the plan among the turn's own replies: awaiting its press it is running
 * (only an observation presses it, see awaitingPress), and pressed, the run is read by its own objects (see readRun).
 * Its turn whose reply finishes with no plan ended without its run and fails, and one whose page shows no plan by the
 * plan limit fails, or asks for the page that sent it to be loaded again (see planStage). A failed reading names the
 * reading that failed it and what the page showed (`detail`), which only the page can tell apart, and so does a running
 * one: the busy control it shows, or the reply it shows without its finished marker. A completed reply
 * the page offers to continue is `incomplete`.
 */
export function readTurn(profile, environment, turn, confirm) {
  const order = pageOrder(environment);
  const busy = showsControl(profile, environment, 'busy');
  const { anchor, own } = ownMessage(profile, environment, turn, order);
  const limited = pageLimit(profile, environment, turn, busy, anchor, order);
  if (limited) return limited;
  if (!own) return unacknowledgedTurn(profile, environment, turn, busy, anchor, order);
  const within = withinTurn(profile, environment, own, order);
  const response = responseForTurn(profile, environment, within, busy);
  const failed = (why) => ({ state: 'failed', response, detail: failedDetail(environment, turn, why) });
  const ended = !busy && response ? endedWithoutAnswer(profile, environment, response) : undefined;
  if (ended) {
    // What the reply shows tells a refusal from an error (chat.z.ai's stock refusal, seen 2026-12-04). Its element is
    // read, not its text parts: GLM draws the line and the box beside the parts its contract reads.
    // A usage-limit notice draws its title, its description and its buttons as blocks of their own, read apart.
    const text = ended === 'limited' ? blockText : (part) => part.textContent ?? '';
    const said = partsOf(response).map(text).join(' ')
      .replace(/\s+/g, ' ').trim().slice(0, SHOWN_TEXT_LENGTH).trim();
    const marker = ended === 'limited' ? 'usage-limit notice' : 'failure marker';
    return { ...failed(`the reply shows the provider's ${marker} and says ${JSON.stringify(said)}`),
      ...ended === 'limited' ? { usageLimit: true } : {} };
  }
  if (profile.controls.report) return busy ? { state: 'running', response }
    : readReport(profile, environment, turn, within, response, confirm);
  const confirms = profile.controls.confirmAfterSubmit !== undefined;
  const plan = confirms ? planOf(profile, environment, within) : undefined;
  if (plan?.pressed) return readRun(profile, environment, turn, own, order, busy, confirm, plan);
  if (plan) return awaitingPress(environment, plan, response, confirm);
  const planned = confirms ? planStage(environment, turn, response) : undefined;
  if (planned?.failed) return failed(planned.failed);
  const stage = planned?.stage ? { stage: planned.stage } : {};
  if (busy) return { state: 'running', response, detail: busyDetail(profile, environment, turn), ...stage };
  // A reply element that shows no text yet is no reply: the turn waits for it as for a reply not yet shown.
  if (!response?.text.trim()) {
    return { state: 'running', response,
      detail: turnDetail(environment, turn,
        `sent; no reply or busy control seen${drawnAfter(profile, environment, within)}`),
      ...stage };
  }
  if (!responseIsTerminal(profile, environment, response, order)) {
    return { state: 'running', response, detail: turnDetail(environment, turn,
      `sent; a reply of ${response.text.length} characters shown without its finished marker`) };
  }
  // A mode that confirms a plan whose reply finished without one ended without its run (a refusal, or an
  // error drawn as a reply).
  if (confirms) return failed('the reply finished with no plan');
  const document = readDocument(profile, environment, turn, response, confirm);
  if (document) return document;
  // A reply whose response offers to continue it (the contract's `incomplete` marker) is completed and may be cut off.
  const incomplete = responseMarkers(profile, environment, response, profile.controls.response.incomplete).length > 0;
  return { state: 'completed', response, ...(incomplete ? { incomplete: true } : {}) };
}

/**
 * A finished reply may reference its answer in a document beside the transcript. Its own open control names that
 * panel exactly; no other reply's reference or unrelated open panel can supply it. A referenced document not yet
 * drawn or showing no text stays running under the caller's existing deadline, never falling back to the summary.
 */
function readDocument(profile, environment, turn, response, confirm) {
  const document = profile.controls.response.document;
  if (!document) return undefined;
  const parts = partsOf(response);
  const references = renderedMatches(environment, document.open)
    .filter((element) => parts.some((part) => part.contains(element)));
  if (references.length > 1) throw new Error('the reply document reference is ambiguous');
  if (references.length === 0) return undefined;
  const holder = parts.find((part) => part.contains(references[0]));
  const name = accessibleName(references[0]);
  const title = name.startsWith(document.openNamePrefix) ? name.slice(document.openNamePrefix.length) : '';
  const panels = title ? renderedMatches(environment, document.panel)
    .filter((panel) => accessibleName(panel) === `${document.panelNamePrefix}${title}`) : [];
  if (panels.length > 1) throw new Error('the reply document panel is ambiguous');
  const text = panels.length === 1 ? replyText(profile, panels[0]) : '';
  if (!text.trim()) {
    if (title && panels.length === 0) awaitingOpen(profile, environment, turn, holder, confirm, document.open);
    return { state: 'running', response, detail: turnDetail(environment, turn,
      panels.length === 0 ? 'sent; referenced document panel not drawn' : 'sent; referenced document blank') };
  }
  return { state: 'completed', response: { responseId: response.responseId, element: panels[0], text } };
}

/**
 * A turn whose answer is a report drawn in a frame of another origin (the contract's `report`): the one report frame
 * within the turn, read through the frame script (see frameReport). The turn's own reply only starts the run; the turn
 * is running until the frame's first line reads the report done and the report shows text, and is then completed with
 * the report as its answer, known by that reply. A turn showing more than one report frame is unreadable.
 */
function readReport(profile, environment, turn, within, response, confirm) {
  const { report } = profile.controls;
  const frames = renderedMatches(environment, report.frame).filter(within);
  if (frames.length > 1) throw new Error('more than one report follows the turn message');
  // The native app surface already exists while its frame is not mounted. Attend that actual owning surface,
  // never its activity disclosure. Viewport attention is not readiness; the frame's status/body still own it, so
  // attending the turn's first surface, whatever else the turn draws, decides nothing.
  if (frames.length === 0 && response && confirm && report.surface) {
    renderedMatches(environment, report.surface).find(within)?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  const drawn = frames.length === 1 && response ? environment.frameReport(frames[0], report) : undefined;
  if (!drawn?.status.startsWith(report.done) || !drawn.text.trim()) {
    const seen = frames.length === 0 ? 'no report frame' : drawn ? 'a report not done' : 'a report frame not read yet';
    return { state: 'running', response, detail: turnDetail(environment, turn, `sent; ${seen}`) };
  }
  return { state: 'completed', response: { responseId: response.responseId, element: frames[0], text: drawn.text } };
}

/** An element's text, each element holding no other read apart from the next. */
const blockText = (element) => element.children?.length > 0
  ? [...element.children].map(blockText).filter(Boolean).join(' ') : String(element.textContent ?? '').trim();

/**
 * How a reply shows the provider ended it without an answer: its contract's usage-limit notice (`limited`), its
 * failed-reply marker (`failed`), or neither (undefined).
 */
function endedWithoutAnswer(profile, environment, response) {
  const shows = (descriptor) => responseMarkers(profile, environment, response, descriptor)
    .some((marker) => partsOf(response).some((part) => part.contains(marker)));
  const { limited, failed } = profile.controls.response;
  return shows(limited) ? 'limited' : shows(failed) ? 'failed' : undefined;
}

/**
 * Completion and failure read the same nearest keyed message owner, even when a response encloses another unit. A reply
 * drawn in parts draws them all in one unit (see responseForTurn).
 */
function responseMarkers(profile, environment, response, descriptor) {
  const unitSelector = profile.controls.turnUnit.selector;
  const unit = response.element.closest(unitSelector);
  return !descriptor || !unit ? [] : markerMatches(descriptor, environment)
    .filter((marker) => marker.closest(unitSelector) === unit);
}

/**
 * The turn's reply: the replies within it (see withinTurn), or undefined before one shows. A page still writing the
 * answer (`busy`) may show the turn's replies apart for a while (ChatGPT drew two while searching), so it has none
 * yet. Replies the page draws in one unit are one answer in parts, read in page order (ChatGPT keeps both once done),
 * known by that unit's key, as a page loaded again draws it; a reply drawn inside another is part of it. A turn the
 * page is done with that shows replies in more than one unit is unreadable, and its failure describes each reply
 * (whereReplies).
 */
function responseForTurn(profile, environment, within, busy) {
  const mine = renderedReplies(profile, environment).filter(within);
  if (mine.length > 1 && busy) return undefined;
  const parts = mine.filter((reply) => !mine.some((other) => other !== reply && other.contains(reply)));
  if (parts.length === 0) return undefined;
  if (new Set(parts.map((part) => unitKey(profile, part))).size > 1) {
    throw new Error(`more than one reply follows the turn message (${whereReplies(profile, environment, mine)})`);
  }
  const first = replyOf(profile, parts[0]);
  if (first === undefined || parts.length === 1) return first;
  return { ...first, parts, text: parts.map((part) => replyText(profile, part)).join('\n') };
}

/** The reply elements an answer is drawn in, in page order: its `parts`, or its one element. */
/**
 * The download controls of the documents a reply wrote (the contract's response `download`), in page order: none where
 * the contract names none.
 */
export function replyDocuments(profile, response) {
  const { download } = profile.controls.response;
  return download === undefined ? [] : partsOf(response).flatMap((part) => [...part.querySelectorAll(download)]);
}

/**
 * The file name a document's card shows beside its download control: the `title` of the nearest card part holding one,
 * within the reply (seen 2026-12-02, Work: the card's `span[title]` is the name its download saves under). None is
 * undefined.
 */
export function documentName(control, response) {
  const parts = partsOf(response);
  for (let node = control.parentElement; node; node = node.parentElement) {
    const titled = node.querySelector('[title]');
    if (titled) return titled.getAttribute('title') || undefined;
    if (parts.includes(node)) return undefined;
  }
  return undefined;
}

function partsOf(response) {
  return response.parts ?? [response.element];
}

/**
 * Each of a turn's replies as its page shows it, so a turn read as having more than one tells apart what the page drew:
 * two units, one reply inside another, or a run's report drawn as a reply of its own. Shapes only, never reply text.
 */
function whereReplies(profile, environment, replies) {
  const frames = profile.controls.report ? renderedMatches(environment, profile.controls.report.frame) : [];
  return replies.map((reply, index) => [
    `reply ${index + 1}: unit ${unitKey(profile, reply) ?? 'none'}`,
    `${(reply.textContent ?? '').trim().length} chars`,
    `${frames.filter((frame) => reply.contains(frame)).length} report frame(s)`,
    ...replies.some((other) => other !== reply && other.contains(reply)) ? ['inside another reply'] : [],
  ].join(', ')).join('; ');
}

/**
 * A reply as an answer: its element, its text, and its id, the provider's key of the unit it is drawn in (its
 * contract's turnUnit), which a page loaded again draws it under too. Before that native key appears, it is not yet
 * an identifiable reply and the turn stays running under its existing bound.
 */
function replyOf(profile, element) {
  const key = unitKey(profile, element);
  if (key === undefined) return undefined;
  return { element, text: replyText(profile, element), responseId: requiredId(key, 'response id') };
}

/**
 * A completed reply's text: each of its parts as the Markdown its page drew (reply-markdown.js), what the contract's
 * `leftOut` names (a code block's header, a chip) no part of it, each part a paragraph of its own. A run's report that cites its sources
 * keeps each footnote as its number where the page draws it, and ends with the sources those numbers count (see
 * citedSources). A reply whose code editor leaves part of it out is refused.
 */
export function collectedText(profile, response) {
  if (profile.controls.report) return response.text;
  const parts = partsOf(response).flatMap((element) => replyParts(profile, element));
  if (parts.some((part) => part.querySelector?.(EDITOR_GAP))) throw new Error('the page shows the reply only in part');
  const { run } = profile.controls;
  const { leftOut } = profile.controls.response;
  const rules = { leftOut: leftOut === undefined ? [] : [leftOut],
    ...run?.citations ? { footnote: { marker: run.citations.marker, number: run.citations.number } } : {} };
  const text = parts.map((part) => globalThis.nativeAiReplyMarkdown(part, rules)).join('\n\n');
  return run?.citations ? `${text}${citedSources(response.element, run)}` : text;
}

/**
 * The sources a run's report cites, as its panel lists them (the contract's `citations.source`, each an entry of the
 * list), each on a line of its own after the report: the number its footnotes show, counted from 1 over every entry,
 * its title where the page shows one (a page may list a source by its site's name alone), and its link. An entry with
 * no link, as a file sent with the run, keeps its number and is named by its title, or else by the text it shows.
 */
function citedSources(report, run) {
  const { source, title } = run.citations;
  const shown = (element) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const lines = [...report.closest(run.panel).querySelectorAll(source)].map((entry, index) => {
    const link = entry.matches('a[href]') ? entry : entry.querySelector('a[href]');
    const name = shown(entry.querySelector(title)) || (link ? '' : shown(entry));
    return `[${index + 1}] ${[name, link?.getAttribute('href')].filter(Boolean).join(' ')}`;
  });
  return lines.length === 0 ? '' : `\n\n${lines.join('\n')}`;
}

// CodeMirror renders only a window of a long line, or of a long document, and stands a widget between two widget
// buffers for the rest it leaves out of the page.
const EDITOR_GAP = '.cm-editor img.cm-widgetBuffer + [contenteditable="false"]';

/**
 * Whether the composer still shows the turn's text, by its start: with the turn not seen as sent past the send
 * deadline, the turn was not sent. A composer that cannot be read proves nothing either way.
 */
export function composerShows(profile, environment, turn) {
  try {
    const shown = composerText(profile, environment);
    return typeof shown === 'string' && holdsTurn(shown, turn);
  } catch {
    return false;
  }
}

/** Whether shown text holds the turn's text by its start: its letters, or for a text without letters its characters. */
function holdsTurn(shown, turn) {
  const key = letters(turn.textStart).slice(0, TURN_KEY_LENGTH);
  return key === '' ? compact(shown).includes(compact(turn.textStart).slice(0, TURN_KEY_LENGTH)) : letters(shown).includes(key);
}

function letters(text) {
  return text.normalize('NFKC').replace(/[^\p{L}]/gu, '');
}

/**
 * A turn the page has not shown as sent. A page that cannot place the turn (its anchor unit not shown, or shown twice)
 * never proves it either way, so it is unknown. A busy control, a reply or a keyed turn unit after the anchor without
 * the message contradicts the page check, so it is unknown; a reply or a keyed unit after the anchor shows the turn
 * taken, its message drawn in a way the contract does not read, so the reading says the page showed it (`seen`).
 * Otherwise a turn this page sent is sending until the send deadline, and then `not_sent` only while the composer still
 * holds its untaken text (see holdsUntaken): a page that took the text may have sent it, and a message it has not drawn
 * proves no failure, so that turn is unknown and keeps its session; one the app's record holds shown was taken back
 * (`takenBack`), which a provider may have answered in a chat of its own (see takenInto). A page that loaded after the
 * turn started claims it unsent only as the
 * conversation loaded again for this read (`transcript`, see turnOf), from the send deadline on: the provider's
 * transcript drawn past the turn's anchor unit shows nothing after it, with no busy control, so the provider never took
 * the turn. A turn begun on an
 * empty chat has no unit to show the transcript drawn that far, so it stays unknown.
 */
function unacknowledgedTurn(profile, environment, turn, busy, anchor, order) {
  const unknown = (lead) => ({ state: 'unknown', detail: turnDetail(environment, turn, lead) + undrawn(profile,
    environment, turn) + pageNotices(profile, environment) });
  if (!anchor.placed) return unknown('the page does not show the unit this turn began after');
  const { replied, unitAfter } = shownAfter(profile, environment, anchor, order);
  const seen = replied || unitAfter ? { seen: true } : {};
  const unseen = turnDetail(environment, turn, "this turn's message not seen") + pageNotices(profile, environment);
  if (turn.sentHere && currentTime(environment) - turn.startedAtMs < SEND_DEADLINE_MS) {
    return { state: 'sending', detail: unseen, ...seen };
  }
  const shown = busy ? 'a busy control' : replied ? 'a reply' : unitAfter ? 'a turn unit' : undefined;
  if (shown) return { ...unknown(`the page shows ${shown} but not this turn's message`), ...seen };
  // Before the send deadline a provider may still be taking the turn, drawing or keeping it later.
  if (turn.transcript && anchor.unit && currentTime(environment) - turn.startedAtMs >= SEND_DEADLINE_MS) {
    const lead = "the conversation loaded again shows neither this turn's message nor a reply";
    return { state: 'not_sent', detail: turnDetail(environment, turn, lead) + pageNotices(profile, environment) };
  }
  if (!turn.sentHere) return { state: 'unknown', detail: unseen };
  if (holdsUntaken(profile, environment, turn)) return { state: 'not_sent', detail: unseen };
  if (!turn.acknowledged) return unknown("the page took this turn's text but does not show its message");
  const taken = unknown("the page showed this turn's message, then took it back");
  return { ...taken, detail: taken.detail + takenFrom(profile, environment, turn), takenBack: true };
}

/** Whether the page shows a reply, or a keyed turn unit, after the turn's anchor unit. */
function shownAfter(profile, environment, anchor, order) {
  const replied = renderedReplies(profile, environment).some((reply) => order.follows(reply, anchor.unit));
  const { selector, key } = profile.controls.turnUnit;
  const unitAfter = renderedMatches(environment, selector)
    .some((unit) => unit.getAttribute(key) && unit !== anchor.unit && order.follows(unit, anchor.unit));
  return { replied, unitAfter };
}

/**
 * The account's limit, as a notice the provider draws over the page says it (its contract's `limited`): one reading on
 * every provider, read before anything the app's record or the page's messages say of the turn. The notice belongs to
 * this submission only while the page that sent it holds the turn's draft in its composer and shows no work in
 * progress, reply or keyed unit after the turn's anchor: a provider may draw a turn, then turn it away and put its
 * draft back (Kimi, seen 2026-12-05). It proves the account was turned away, so the account is held rather than asked
 * again at once; it proves no acceptance or quota percentage.
 */
function pageLimit(profile, environment, turn, busy, anchor, order) {
  const notice = profile.controls.limited && markerMatches(profile.controls.limited, environment)[0];
  if (!notice || !turn.sentHere || busy || !anchor.placed) return undefined;
  const { replied, unitAfter } = shownAfter(profile, environment, anchor, order);
  if (replied || unitAfter || !composerShows(profile, environment, turn)) return undefined;
  const said = String(accessibleName(notice)).replace(/\s+/g, ' ').trim().slice(0, SHOWN_TEXT_LENGTH).trim();
  const why = `the page shows the provider's usage-limit notice and says ${JSON.stringify(said)}`;
  return { state: 'failed', usageLimit: true, detail: failedDetail(environment, turn, why) };
}

/**
 * Where a turn taken back once shown left its page, telling apart a turn the provider moved into a chat of its own
 * (the tab back at its new chat), one it put back for another try (the composer holding its text, a file card failed)
 * and a tab on another chat: the page's path with each id left out, what the composer holds (or that none can be
 * read), and its failed file cards. Failure evidence only.
 */
function takenFrom(profile, environment, turn) {
  const path = new URL(environment.href).pathname.replace(/[^/]{12,}/g, '<id>');
  let composer;
  try {
    const shown = composerText(profile, environment);
    composer = typeof shown !== 'string' ? 'the page shows no composer'
      : `the composer ${holdsTurn(shown, turn) ? 'holds' : 'does not hold'} this turn's text`;
  } catch (error) {
    composer = `the composer cannot be read (${error instanceof Error ? error.message : String(error)})`;
  }
  const failed = profile.controls.attachmentFailed;
  const cards = failed ? environment.queryAll(failed).length : 0;
  return `; page at ${path}; ${composer}` +
    (failed ? `; ${cards} failed file card${cards === 1 ? '' : 's'}` : '');
}

/**
 * Whether the composer holds the text of a turn its page never took: it shows the turn's text, and the app's record
 * does not hold the turn acknowledged. A page that showed the turn's message took it, and may have sent it, whatever
 * its composer shows later: Gemini drew a turn, then put its text back in the composer, and had answered it (seen
 * 2026-12-04). Only an untaken turn is read unsent or pressed again.
 */
export function holdsUntaken(profile, environment, turn) {
  return !turn.acknowledged && composerShows(profile, environment, turn);
}

/**
 * What the page holds of the turn but does not draw, for a turn left unknown: its user messages that hold the turn's
 * text and why each is not drawn, and how many of its replies and turn units are drawn. Failure evidence only.
 */
function undrawn(profile, environment, turn) {
  const messages = environment.queryAll(profile.controls.userTurn);
  const own = messages.filter((message) => holdsTurn(String(message.textContent ?? ''), turn));
  const why = (element) => {
    if (element.checkVisibility?.() === false) return 'not visible';
    const hidden = element.closest?.('[aria-hidden="true"]');
    return hidden ? `under ${String(hidden.tagName ?? '').toLowerCase()}[aria-hidden]` : 'drawn';
  };
  const drawn = (selector) => {
    const all = environment.queryAll(selector);
    return `${all.filter(rendered).length} of ${all.length}`;
  };
  return `; the page holds ${own.length} of ${messages.length} user messages with this turn's text` +
    `${own.map((message) => `, ${why(message)}`).join('')}; ${drawn(profile.controls.response.selector)} replies and ` +
    `${drawn(profile.controls.turnUnit.selector)} turn units drawn`;
}

/** What an observation that names no reply says: what it saw, the time since the turn started, and the page. */
function turnDetail(environment, turn, lead) {
  const since = seconds(currentTime(environment) - turn.startedAtMs);
  const loaded = turn.sentHere ? '' : ' (this page loaded after the turn started)';
  return `${lead} ${since} s after the turn started${loaded}; page ${environment.visibilityState ?? 'unknown'}`;
}

// A page's live regions: what it announces to a screen reader (a notice, a toast, an error), on every provider.
const LIVE_REGIONS = '[aria-live]:not([aria-live="off"]), [role="alert"], [role="status"]';

/**
 * What the page announces in its live regions outside its messages, replies and composer, for a turn not seen sent: a
 * page that takes a turn back may say why only there. Each text once, at most SHOWN_TEXTS of them, each at most
 * SHOWN_TEXT_LENGTH long. Failure evidence only; nothing announced adds nothing.
 */
function pageNotices(profile, environment) {
  const { turnUnit, userTurn, response, composer } = profile.controls;
  const own = [turnUnit?.selector, userTurn, response?.selector, composer].filter(Boolean).join(', ');
  const texts = [];
  for (const region of environment.queryAll(LIVE_REGIONS)) {
    if (own && region.closest?.(own)) continue;
    const text = String(region.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, SHOWN_TEXT_LENGTH);
    if (text && !texts.some((known) => known.includes(text))) texts.push(text);
    if (texts.length === SHOWN_TEXTS) break;
  }
  return texts.length > 0 ? `; the page announces ${texts.map((text) => JSON.stringify(text)).join(', ')}` : '';
}

// At most this many short texts drawn after a turn's message are named, each at most SHOWN_TEXT_LENGTH long.
const SHOWN_TEXTS = 5;
const SHOWN_TEXT_LENGTH = 80;

/**
 * What the transcript draws after a turn's own message and before the next, where no reply is read: the texts (or
 * accessible names) of the drawn elements that hold no other, in the contract's message units, so an error the page draws in place of a reply, a reply in markup the contract
 * does not read, and nothing at all read apart. The composer and the rest of the page are not the transcript. Nothing
 * drawn adds nothing.
 */
function drawnAfter(profile, environment, within) {
  const unit = profile.controls.turnUnit.selector;
  const texts = new Set();
  for (const element of environment.queryAll('*')) {
    if (element.children?.length > 0 || !within(element) || !inUnitAfter(element.closest?.(unit), within) ||
        !rendered(element)) continue;
    const text = String(element.textContent ?? '').trim() || element.getAttribute?.('aria-label') ||
      element.getAttribute?.('title') || '';
    if (text !== '' && text.length <= SHOWN_TEXT_LENGTH) texts.add(text);
    if (texts.size === SHOWN_TEXTS) break;
  }
  return texts.size === 0 ? '' :
    `; after its message the page shows ${[...texts].map((text) => `"${text}"`).join(', ')}`;
}

/**
 * Whether `unit` is a message unit drawn after the turn's message: a unit selector broad enough to match the page's own
 * wrappers (chat.z.ai's: any element with an id that holds a reply) also matches what holds the message and the
 * composer, which comes before the message and so is not one.
 */
const inUnitAfter = (unit, within) => unit !== null && unit !== undefined && within(unit);

/** What a running reading held by the page's busy control says: the control, by the name the page gives it. */
function busyDetail(profile, environment, turn) {
  const control = renderedMatches(environment, profile.controls.busy)[0];
  const name = control ? accessibleName(control).slice(0, 80) : '';
  return turnDetail(environment, turn, `sent; busy control${name ? ` "${name}"` : ''} shown`);
}

/** What a failed reading says: the reading that failed the turn and what the page showed (`why`), as turnDetail. */
function failedDetail(environment, turn, why) {
  return turnDetail(environment, turn, `${why},`);
}

const seconds = (ms) => Math.floor(ms / 1_000);

// The mode confirmations this page pressed and when, and whose finished report it pressed open. A reload starts
// these page-local interactions over; the native page markers, never this memory, own turn completion.
const pageMemory = new WeakMap();

function memoryOf(environment) {
  const page = environment.page ?? environment;
  if (!pageMemory.has(page)) pageMemory.set(page, { pressed: new WeakMap(), opened: new Set() });
  return pageMemory.get(page);
}

/**
 * Only the native terminal marker of this reply finishes it, each of its parts. The marker belongs to the same nearest
 * keyed unit and contains or follows the reply, so an older reply's actions, a nested turn, or the user's actions
 * before the reply prove nothing.
 * A provider whose contract names no terminal marker stays running; silence never stands in for native evidence.
 */
function responseIsTerminal(profile, environment, response, order) {
  const markers = responseMarkers(profile, environment, response, profile.controls.response.finished);
  return partsOf(response).every((part) => markers.some((marker) =>
    part.contains(marker) || marker.contains(part) || order.follows(marker, part)));
}

/**
 * A tool mode such as Deep Research answers a submitted turn with a plan and starts its run only once a provider-owned
 * confirmation is activated. The plan is that confirmation among the turn's own replies (see withinTurn), so a plan an
 * earlier turn left on the page is never this turn's: enabled, it awaits its press; disabled, its run has started,
 * whoever pressed it, which any load of the page shows.
 */
function planOf(profile, environment, within) {
  for (const target of profile.controls.confirmAfterSubmit) {
    const wanted = normalizedName(target.accessibleName);
    const matches = renderedMatches(environment, target.selector).filter((element) => within(element) &&
      normalizedName(accessibleName(element)) === wanted);
    if (matches.length > 1) throw new Error('mode confirmation control is ambiguous');
    if (matches.length === 1) return { control: matches[0], pressed: !enabledControl(matches[0]) };
  }
  return undefined;
}

/**
 * A plan awaiting its press. The run it starts is what the account-holder's submitted turn asked for, so the first
 * observation that finds it once the turn's own reply shows, on any page load, presses it once, without a prompt; a
 * collect presses nothing. Until the run starts the turn is running. A plan that cannot take the press now (see
 * pressNow) fails this observation, saying why, and is pressed by a later one.
 */
function awaitingPress(environment, plan, response, confirm) {
  const memory = memoryOf(environment);
  if (confirm && response && !memory.pressed.has(plan.control)) {
    pressNow(plan.control, environment, 'mode confirmation control');
    memory.pressed.set(plan.control, currentTime(environment));
  }
  return { state: 'running', response };
}

/**
 * A confirmed run, read by its own objects (the contract's `run`): its status card, after the turn's own message, and
 * its report, read inside the panel drawn beside the chat. While a card shows and the report shows no text, the run is
 * going. A done card with no panel drawn (its panel closed, as on a page loaded again after the run ended) awaits the
 * press that opens it (see awaitingOpen); a panel drawn is open, whatever it holds, and is never pressed. A missing
 * or blank report stays running: the caller's deadline bounds the wait, and silence is no native failure marker.
 * Only a done card with its report showing text and Stop absent completes; the report is the answer, known by the
 * reply its card is drawn in. A chat showing
 * more than one card cannot say which run the report is, nor a page drawing more than one panel, or more than one
 * report in its panel, which is the run's: each is unreadable. A run awaiting its report says what the page shows (see
 * runSeen), whatever keeps it waiting.
 */
function readRun(profile, environment, turn, own, order, busy, confirm, plan) {
  const { run } = profile.controls;
  const cards = renderedMatches(environment, run.card);
  if (cards.length > 1) throw new Error('the chat shows more than one run');
  const card = cards.find((element) => order.follows(element, own));
  const panels = card ? renderedMatches(environment, run.panel) : [];
  if (panels.length > 1) throw new Error('the run report panel is ambiguous');
  const reports = panels.length === 1 ? renderedMatches(environment, runReportSelector(run)) : [];
  if (reports.length > 1) throw new Error('the run report is ambiguous');
  const text = reports.length === 1 ? replyText(profile, reports[0]) : '';
  const running = () => ({ state: 'running', detail: turnDetail(environment, turn,
    runSeen(profile, environment, turn, { own, order, plan, busy, card, panels, reports, text })) });
  if (busy || !card || !card.matches(run.done)) return running();
  if (!text.trim()) {
    if (panels.length === 0) awaitingOpen(profile, environment, turn, card, confirm);
    return running();
  }
  const holder = renderedReplies(profile, environment).find((reply) => reply.contains(card));
  if (!holder) throw new Error('the run card is in no reply');
  const answer = { ...replyOf(profile, holder), element: reports[0], text };
  return { state: 'completed', response: answer };
}

/**
 * What the page shows of a pressed plan's run awaiting its report: whether this page pressed the plan, and how long ago; a
 * message after the turn's (the echo a press posts); whether Stop shows; and the run's card, done or what it reads, with
 * its report panel and report, and whether this page pressed the card open. These are observations, not a terminal
 * verdict.
 */
function runSeen(profile, environment, turn, { own, order, plan, busy, card, panels, reports, text }) {
  const memory = memoryOf(environment);
  const pressedAt = memory.pressed.get(plan.control);
  const pressed = pressedAt === undefined ? 'not pressed on this page'
    : `pressed on this page ${seconds(currentTime(environment) - pressedAt)} s ago`;
  const echo = userTurns(profile, environment).some((message) => message !== own && order.follows(message, own))
    ? 'a message after the turn\'s' : 'no message after the turn\'s';
  const report = panels.length === 0 ? 'no report panel' : reports.length === 0 ? 'a report panel with no report'
    : text.trim() ? 'a report showing text' : 'a blank report';
  const opened = memory.opened.has(turn.attemptId) ? ', opened on this page' : '';
  const run = !card ? 'no run card' : `its run card ${card.matches(profile.controls.run.done) ? 'done'
    : `not done ("${accessibleName(card)}")`}, ${report}${opened}`;
  return `the plan reads started, ${pressed}; ${echo}; Stop ${busy ? 'showing' : 'gone'}; ${run}`;
}

/**
 * Whether a finished run whose report panel is not drawn still awaits the press on its card that opens it (the
 * contract's `run.open`, the one such control the card holds), as the account-holder opens a ready report. The report
 * is what the turn asked for, so the first observation that finds it so, on any page load, presses it once, without a
 * prompt; a collect presses nothing.
 * Until the press, and as it is made, the turn is running; once this page has pressed it, the run is read as any done
 * run, and never pressed again on this page. One that cannot take the press now fails this observation, as a plan does.
 */
function awaitingOpen(profile, environment, turn, card, confirm, selector = profile.controls.run.open) {
  const memory = memoryOf(environment);
  if (memory.opened.has(turn.attemptId)) return false;
  if (!confirm) return true;
  const open = unique(renderedMatches(environment, selector)
    .filter((element) => card.contains(element)), 'run open control');
  pressNow(open, environment, 'run open control');
  memory.opened.add(turn.attemptId);
  return true;
}

/**
 * What a sent turn of a mode that confirms a plan comes to while its reply shows no text, so no plan is drawn, whatever
 * its busy control (Gemini's Stop) shows, as a page that dropped Stop with no text does not show that no plan follows:
 * nothing within the plan limit; at the limit, `plan_overdue` on the page that sent the turn, which the worker loads
 * again once, and `failed` on any page loaded since. A failed turn fails as a reply the provider ended without an
 * answer, saying why (`{ failed }`); the stage is `{ stage }`.
 */
function planStage(environment, turn, response) {
  if (response?.text.trim() || currentTime(environment) < turn.startedAtMs + PLAN_STAGE_MS) return undefined;
  return turn.sentHere ? { stage: 'plan_overdue' } : { failed: 'no plan drawn by the plan limit' };
}
