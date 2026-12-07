// Read-only page reading and timing shared by the steps of a turn: nothing here presses, types, or remembers anything,
// and every read fails closed on a page that shows a single-valued thing more than once. The page's content is read
// only where the page renders it: every reader of a control, a setting, a menu entry, a message or a marker queries the
// page through renderedMatches.
import { isProviderNamedField } from './protocol-contract.js';

/**
 * What a page draws over its content for a while: a dialog, an alert, a popover or a tooltip. A region or a status line
 * is the page's own (a panel, a toast), unless page-press.js finds it a banner the page keeps over its content. The one
 * list of popups: page-press.js closes or refuses what it finds of it at a press's point, and rendered() draws what a
 * page hides beside it.
 */
export function popupSelector() {
  return '[role="dialog"], [role="alertdialog"], [role="alert"], [role="tooltip"], [aria-modal="true"], dialog, ' +
    '[popover]';
}

/**
 * Whether the page renders an element. A page can keep elements in its DOM that it does not render: after a first
 * turn, chatgpt.com keeps its new-chat page there, not rendered, with a Stop, a composer, a model button and a copy of
 * the turn's user message of its own. No page seen keeps a copy of a reply there; replies are read by the same rule.
 * A page with no layout (no checkVisibility) renders every element. What a page hides from assistive technology
 * (aria-hidden) it does not show either: chatgpt.com's model menu keeps its model radios under aria-hidden until its
 * "Select model" view shows them (2026-11-23). A page that opens a menu or a popup may hide every other part of
 * itself that way while it is open, and still draw it: grok.com's Radix model menu does (captured open on 2026-10-14
 * and 2026-10-20), and a Radix page's modal dialog hides the rest alike. A part hidden beside such a layer (its parent
 * holds the layer, rendered and hidden by nothing, so outside it: not a closed menu the page keeps in place) is
 * rendered, so a press on it finds the popup drawn over it and closes or refuses it (see page-press.js). The capture
 * tool runs this declaration alone in a page, so it names nothing of this module but popupSelector.
 */
export function rendered(element) {
  if (element.checkVisibility?.() === false) return false;
  const hiddenSelector = '[aria-hidden="true"]';
  const layers = `[role="menu"], ${popupSelector()}`;
  const besideLayer = (hidden) => [...hidden.parentElement?.querySelectorAll?.(layers) ?? []].some((layer) =>
    layer.checkVisibility?.() !== false && !layer.closest?.(hiddenSelector));
  for (let hidden = element.closest?.(hiddenSelector); hidden;
    hidden = hidden.parentElement?.closest?.(hiddenSelector)) {
    if (!besideLayer(hidden)) return false;
  }
  return true;
}

/**
 * The elements the page renders that a selector matches, in page order: the one page query of every content reader.
 * Only the account reads (see readAccountIdentity) and pageOrder query the page's whole DOM.
 */
export function renderedMatches(environment, selector) {
  return environment.queryAll(selector).filter(rendered);
}

/**
 * A page may name a new conversation by an id of its own until the provider assigns its final one: an id that starts
 * with the contract's `placeholderPrefix`, or one of any form but the final id's (`idPattern`).
 */
export function showsPlaceholder(descriptor, location) {
  const { source, prefix, placeholderPrefix, idPattern } = descriptor;
  if (source !== 'location_path' || !location.pathname.startsWith(prefix)) return false;
  const id = location.pathname.slice(prefix.length).split('/')[0];
  return (placeholderPrefix !== undefined && id.startsWith(placeholderPrefix)) ||
    (idPattern !== undefined && !new RegExp(idPattern).test(id));
}

export function readIdentity(descriptor, environment, name) {
  if (descriptor.source === 'location_path') {
    const pathname = new URL(environment.href).pathname;
    if (!pathname.startsWith(descriptor.prefix)) throw new Error('observed location is outside the trusted path');
    const value = pathname.slice(descriptor.prefix.length).replace(/\/+$/, '');
    if (!value || value.includes('/')) throw new Error('observed location has no exact conversation identity');
    return requiredId(value, name);
  }
  const element = unique(renderedMatches(environment, descriptor.selector), `${name} marker`);
  return requiredId(element.getAttribute(descriptor.attribute), name);
}

/**
 * The id a setting shows, or undefined where the page shows no marker for it. A mode read from its markers is the one
 * whose marker shows, or else its absent value; one with no absent value shows no mode while none of its markers does.
 */
export function readCanonicalSettingIfPresent(descriptor, environment) {
  if (descriptor.source === 'presence_map') {
    const active = Object.entries(descriptor.markers)
      .filter(([, marker]) => markerMatches(marker, environment).length > 0)
      .map(([value]) => value);
    if (active.length > 1) throw new Error('setting marker is ambiguous');
    return active[0] ?? descriptor.absentValue;
  }
  const matches = renderedMatches(environment, descriptor.selector);
  if (matches.length > 1) throw new Error('setting marker is ambiguous');
  if (descriptor.source === 'presence') return matches.length === 1 ? descriptor.presentValue : descriptor.absentValue;
  if (matches.length === 0) return undefined;
  return canonicalValue(descriptor, descriptor.source === 'text'
    ? shownText(descriptor, matches[0])
    : requiredId(matches[0].getAttribute(descriptor.attribute), 'observed setting'));
}

/** A named marker counts only the matches with exactly its name: an unlabelled toggle is known by its text. */
export function markerMatches(marker, environment) {
  if (typeof marker === 'string') return renderedMatches(environment, marker);
  const matches = renderedMatches(environment, marker.selector);
  if (!marker.accessibleName) return matches;
  const wanted = normalizedName(marker.accessibleName);
  return matches.filter((candidate) => normalizedName(accessibleName(candidate)) === wanted);
}

/**
 * The id a setting shows. A model is named only by the names its account's model menu offered: a button can show
 * something other than a model (an effort, say), so a name the menu never offered is unobserved (null), not guessed.
 */
export function canonicalValue(descriptor, observed) {
  if (observed === null) return observed;
  if (!descriptor.values) return descriptor.list ? null : observed;
  return Object.hasOwn(descriptor.values, observed) ? descriptor.values[observed] : null;
}

/**
 * A text setting's name, or the one group its pattern captures; a name outside the pattern is unobserved (null). A
 * control that shows its value first and more after it (`firstText`: a model before its effort) is read by its first
 * text, at any depth, whatever its label.
 */
export function shownText(descriptor, element) {
  const name = descriptor.firstText ? firstText(element) ?? '' : accessibleName(element);
  return descriptor.pattern ? capturedGroup(descriptor.pattern, name) : name;
}

/** The text a validated pattern's one capture group matches in `value`, or null when the pattern does not match. */
export function capturedGroup(pattern, value) {
  const match = new RegExp(pattern).exec(value);
  return match && typeof match[1] === 'string' ? match[1] : null;
}

/**
 * The one control a target names, among those the page renders: by its selector alone, or the one candidate whose
 * accessible name is the name wanted, whole (case and spacing aside). A longer name is another control ("GPT-5.5" is
 * not "GPT-5.5 Pro"), and two of one name are ambiguous: either failure lists the names the page offered there.
 */
export function resolveTarget(target, environment, label) {
  if (typeof target === 'string') return unique(renderedMatches(environment, target), label);
  const candidates = renderedMatches(environment, target.selector);
  if (!target.accessibleName) return unique(candidates, label);
  const matched = namedMatches(target, candidates);
  if (matched.length === 1) return matched[0];
  const offered = candidates.slice(0, 10).map((candidate) => `"${targetNamings(target)[0](candidate)}"`).join(', ');
  throw new Error(`${label} must resolve to one element (page shows ${matched.length}${
    offered ? `; candidates: ${offered}` : ''})`);
}

/** The candidates named exactly as a named target wants (see resolveTarget): by its first naming that matches any. */
export function namedMatches(target, candidates) {
  const wanted = normalizedName(target.accessibleName);
  for (const name of targetNamings(target)) {
    const matched = candidates.filter((candidate) => normalizedName(name(candidate)) === wanted);
    if (matched.length > 0) return matched;
  }
  return [];
}

/**
 * How a named target's candidates are named. An entry whose menu says where its name is answers to that name alone:
 * "K3" is not "K3.1 Pro".
 */
function targetNamings(target) {
  return target.name ? [(candidate) => entryName(candidate, target.name)] : [accessibleName, primaryName];
}

/**
 * A control's accessible name, computed as a browser computes it for a control: the elements it is labelled by, its
 * own label, the <label> that names or holds it, then its text (an image in it by its alt, nothing hidden from
 * assistive technology), and last its title.
 */
export function accessibleName(element) {
  const labelledBy = element.getAttribute?.('aria-labelledby');
  if (labelledBy) {
    const document = element.ownerDocument;
    const named = collapsed(labelledBy.split(/\s+/).map((id) => document?.getElementById?.(id))
      .filter(Boolean).map((label) => subtreeText(label, element)).join(' '));
    if (named) return named;
  }
  const label = collapsed(element.getAttribute?.('aria-label') ?? '');
  if (label) return label;
  const labelled = collapsed(labelsOf(element).map((holder) => subtreeText(holder, element)).join(' '));
  if (labelled) return labelled;
  const text = collapsed(element.getAttribute?.('alt') ?? subtreeText(element, element));
  return text || collapsed(element.getAttribute?.('title') ?? '');
}

/** The <label> elements naming a form control: one that says it is for the control's id, or one holding it. */
function labelsOf(element) {
  const tag = String(element.tagName ?? '').toLowerCase();
  if (!['input', 'select', 'textarea', 'button', 'meter', 'output', 'progress'].includes(tag)) return [];
  const id = element.getAttribute?.('id');
  const document = element.ownerDocument;
  const named = id && document?.querySelectorAll ? [...document.querySelectorAll('label')]
    .filter((label) => label.getAttribute('for') === id) : [];
  const holder = element.parentElement?.closest?.('label');
  return [...named, ...(holder && !named.includes(holder) ? [holder] : [])];
}

/**
 * The text a subtree shows assistive technology, in page order: its text, an image's alt, leaving out what is hidden
 * (aria-hidden, hidden), what is no text (script, style, template), and the control being named.
 */
function subtreeText(node, named) {
  let text = '';
  for (const child of node.childNodes ?? []) {
    if (child.nodeType === 3) text += String(child.textContent ?? '');
    else if (child.nodeType === 1 && child !== named && !hiddenFromNames(child)) {
      text += String(child.tagName).toLowerCase() === 'img' ? ` ${child.getAttribute('alt') ?? ''} `
        : subtreeText(child, named);
    }
  }
  return node.nodeType === undefined && node.textContent !== undefined && !node.childNodes
    ? String(node.textContent) : text;
}

function hiddenFromNames(element) {
  return element.getAttribute?.('aria-hidden') === 'true' || element.hasAttribute?.('hidden') ||
    ['script', 'style', 'template'].includes(String(element.tagName).toLowerCase());
}

function collapsed(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

/**
 * A menu entry's name: the text of the part `nameSelector` picks out where its menu says where the name is (a menu
 * whose every entry carries one label, or that shows a category before the model), else its own primary name.
 */
export function entryName(element, nameSelector) {
  if (!nameSelector) return primaryName(element);
  const part = element.querySelector?.(nameSelector);
  return part ? accessibleName(part) : '';
}

/** An entry's own name: its label, or its first text, without a description some menus show beneath the name. */
export function primaryName(element) {
  if (element.getAttribute?.('aria-label') || element.getAttribute?.('aria-labelledby')) return accessibleName(element);
  return firstText(element) ?? accessibleName(element);
}

/**
 * The first text an element shows assistive technology, at whatever depth the page draws it, leaving out what is hidden
 * from it (see hiddenFromNames); undefined where it shows none.
 */
export function firstText(node) {
  for (const child of node.childNodes ?? []) {
    const text = child.nodeType === 3 ? collapsed(child.textContent ?? '')
      : child.nodeType === 1 && !hiddenFromNames(child) ? firstText(child) : undefined;
    if (text) return text;
  }
  return undefined;
}

export function normalizedName(value) {
  return String(value).replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Whether a control takes a press. A page may mark a disabled control only by its class (DeepSeek's Send is a div with
 * ds-button--disabled until the composer holds text), and a press on it starts nothing.
 */
export function enabledControl(element) {
  return element !== undefined && element.disabled !== true && element.getAttribute?.('aria-disabled') !== 'true' &&
    !String(element.getAttribute?.('class') ?? '').split(/\s+/).some((name) => /(^|--)disabled$/.test(name));
}

export function uniqueControl(profile, environment, name) {
  const selector = profile.controls[name];
  if (!selector) throw new UnsupportedOperationError(`${name} is not supported by this surface profile`);
  return unique(renderedMatches(environment, selector), name);
}

export function optionalUniqueControl(profile, environment, name) {
  const selector = profile.controls[name];
  if (!selector) return undefined;
  const elements = renderedMatches(environment, selector);
  if (elements.length > 1) throw new Error(`${name} control is ambiguous`);
  return elements[0];
}

/**
 * Whether the page shows a presence-signal control (busy). A page renders it once; a copy in the DOM that the page does
 * not render (see rendered) shows nothing.
 */
export function showsControl(profile, environment, name) {
  const selector = profile.controls[name];
  if (selector === null || selector === undefined) return false;
  return renderedMatches(environment, selector).length > 0;
}

export function unique(elements, name) {
  if (!elements || elements.length !== 1) {
    throw new Error(`${name} must resolve to one element (page shows ${elements?.length ?? 0})`);
  }
  return elements[0];
}

/**
 * The chats the page lists as the account's recent ones (its contract's `recentChat`), each by the path of its page,
 * in the list's order; none where its contract declares no list. An entry whose key is not the listed form names none.
 * A list can be in the page while not shown (Gemini's, with its sidebar closed), so every entry is read.
 */
export function listedChats(profile, environment) {
  const list = profile.controls.recentChat;
  if (!list) return [];
  return environment.queryAll(list.selector).flatMap((entry) => {
    const key = entry.getAttribute(list.key) ?? '';
    const id = key.startsWith(list.idPrefix) ? key.slice(list.idPrefix.length) : '';
    return /^[A-Za-z0-9_-]{1,128}$/.test(id) ? [`${list.path}${id}`] : [];
  });
}

/** The replies the page renders, in page order: each element the contract's reply selector matches. */
export function renderedReplies(profile, environment) {
  return renderedMatches(environment, profile.controls.response.selector);
}

/**
 * Where each element stands in the page as it is now, walked once in document order. It is taken afresh for each
 * reading, so a message a page draws later is placed by the next one. linkedom answers compareDocumentPosition wrongly
 * across subtrees, so the order is never asked of it. It reads no content: it places the elements readers found, by
 * counting every element before and inside them, so it walks the whole DOM, rendered or not.
 */
export function pageOrder(environment) {
  const places = new Map(environment.queryAll('*').map((element, index) => [element, index]));
  const place = (element) => {
    const at = places.get(element);
    if (at === undefined) throw new Error('an element read is not on the page');
    return at;
  };
  return {
    /** Whether `later` comes after the whole of `earlier`, outside it; every element comes after none. */
    follows: (later, earlier) => earlier === undefined ||
      place(later) > place(earlier) + earlier.querySelectorAll('*').length,
    /** The one of `elements` that stands last in the page, or undefined of none. */
    last: (elements) => elements.reduce((latest, element) =>
      (latest === undefined || place(element) > place(latest) ? element : latest), undefined),
  };
}

/**
 * The parts of a reply that are its text (the response's `text`), in page order and each once: a part inside another
 * is read with it. A reply without declared parts is its own text.
 */
export function replyParts(profile, element) {
  const { text } = profile.controls.response;
  if (!text) return [element];
  const parts = [...element.querySelectorAll(text)];
  return parts.filter((part) => !parts.some((other) => other !== part && other.contains?.(part)));
}

export function replyText(profile, element) {
  return replyParts(profile, element).map((part) => String(part.textContent ?? '')).join('\n');
}

/**
 * A confirmed run's report as its contract names it: the report content (`run.report`) read inside the panel the run
 * draws it in beside the chat (`run.panel`). Every reader of a run's report reads it by this one selector.
 */
export function runReportSelector(run) {
  return `${run.panel} ${run.report}`;
}

/** An id the page names (a unit's key, a conversation's id, a setting's value), as long as the provider makes it. */
export function requiredId(value, name) {
  if (!isProviderNamedField(value)) throw new Error(`${name} is invalid`);
  return value;
}

/**
 * Actual document visibility belongs to the page. With focus emulation a page reads visible and draws whether its
 * window is covered or minimized or its display sleeps (seen on a Mac, 2026-11-02), so one that reads hidden is a page
 * Chrome is not drawing.
 */
export function assertPageShown(environment) {
  if (environment.visibilityState === 'hidden') {
    throw new Error('page is hidden: Chrome is not drawing it');
  }
}

// A clock that does not move still ends a wait: each wait checks at most this many times its nominal count.
export const CHECKS_PER_POLL = 8;

/**
 * Checks `done` (which may be async) until it holds, by the page's state and time: for `(polls - 1) * pollMs` of the
 * page's clock, the time `polls` checks `pollMs` apart take, and never past the operation's deadline; the first check
 * is made even at the deadline. A wait between checks may end early when the page changes (see the content script's
 * wait), so a state the page draws is read as it is drawn; a clock that does not move still ends after
 * `polls * CHECKS_PER_POLL` checks.
 */
export async function pollUntil(environment, polls, pollMs, done) {
  const startedAt = currentTime(environment);
  const patienceMs = (polls - 1) * pollMs;
  for (let check = 1; ; check += 1) {
    if (await done()) return true;
    const left = Math.min(patienceMs - (currentTime(environment) - startedAt), timeLeft(environment));
    if (check >= polls * CHECKS_PER_POLL || left <= 0) return false;
    await environment.wait(Math.min(pollMs, left));
  }
}

/**
 * One message's view of its page: the revealed account outlives each message, whose view adds only its deadline.
 */
export function messageView(page, deadlineMs) {
  return Object.create(page, {
    page: { value: page }, ...(Number.isFinite(deadlineMs) ? { deadlineMs: { value: deadlineMs } } : {}),
  });
}

// Every wait inside one operation ends by the deadline its dispatcher set, so the host hears a named failure first.
export function timeLeft(environment) {
  return Number.isFinite(environment.deadlineMs) ? environment.deadlineMs - currentTime(environment) : Infinity;
}

export function currentTime(environment) {
  const value = typeof environment.nowMs === 'function' ? environment.nowMs() : Date.now();
  if (!Number.isFinite(value) || value < 0) throw new Error('browser observation clock is invalid');
  return value;
}

export class UnsupportedOperationError extends Error {}
