// One press of a page's control, made as its account-holder makes it: the page finds the control, shows it can take a
// press (enabled, not inert, drawn, holding still between two frames) and draws it at a point of its own, and the
// worker sends that point trusted input (see pageInput in background-tab.js), which Chrome delivers to whatever the
// page draws there. The content script never dispatches an event itself. Every provider's control is pressed by this
// one path: a contract says what a control is, never how to press it.
import { StageError } from './protocol-contract.js';
import {
  CHECKS_PER_POLL, accessibleName, currentTime, enabledControl, normalizedName, pollUntil, popupSelector, rendered,
  resolveTarget, timeLeft,
} from './page-reading.js';

const POLL_MS = 250;
// A control still moving (an animation, a page laying itself out) is measured again, a frame apart, for this long.
const STABLE_PATIENCE_MS = 2_000;
const STABLE_POLL_MS = 100;
// How long a press's effect is waited for by default, inside the operation's deadline.
const EFFECT_PATIENCE_MS = 5_000;
// How long a popup is given to leave once its close control is pressed (or Escape sent), and how many times one press
// closes a popup (a close control, Escape or an icon-only button) before it gives up.
const GONE_PATIENCE_MS = 2_000;
// How long a control drawn only under the pointer is given to take it once hovered at its point.
const HOVER_PATIENCE_MS = 1_000;
const MAX_POPUPS = 3;
// Where a popup's own close control sits: its top-right corner, the right third of its width and the top third of its
// height, each at least this many pixels, so a short or narrow popup's corner still holds a control of usual size, and
// at most half the popup, so a small popup's corner is never most of it.
const CORNER_MIN_PX = 48;
// The points of a control tried after its centre, as fractions of its width and height, where what covers the centre is
// no popup (see aim): its middle edges, then its corners, each inset so a round control's point is still on it.
const OTHER_POINTS = [[0.5, 0.2], [0.5, 0.8], [0.2, 0.5], [0.8, 0.5], [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]];

// What a person presses: a hit on the pressable element holding the control pressed is a hit on the control.
export const PRESSABLE = 'button, a[href], [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], ' +
  '[role="menuitemradio"], [role="option"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"]';
// What a page draws over its content for a while (see popupSelector), and the regions and status lines that are popups
// only as banners the page keeps over its content (see bannerOf).
const POPUPS = popupSelector();
const BANNERS = '[role="region"], [role="status"]';
// What a banner never holds: an editor, or a conversation's turns.
const NO_BANNER_HOLDS = '[contenteditable=""], [contenteditable="true"], textarea, ' +
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), article, [role="article"], ' +
  '[role="log"], [role="feed"]';
// The names a popup's own close control goes by, compared whole (see normalizedName), each with whether it closes a
// modal dialog too: a modal is closed only by a close, never by a decline. A name that answers a popup (OK, Skip) is
// no close control.
const CLOSE_NAMES = new Map([['close', true], ['dismiss', true], ['×', true], ['✕', true], ['x', true],
  ['got it', false], ['not now', false], ['no thanks', false], ['maybe later', false]]);
// A popup asking to sign in, to authorize or for payment details (by its title or any of its buttons' names) is the
// account-holder's to answer, never closed. A promo offering an upgrade, a plan or credits asks nothing of them and is
// declined like any promo.
const AUTH_WORDS = /\b(sign[ -]?in|sign[ -]?up|log[ -]?in|authori[sz]|password|payment|billing)/i;

/**
 * Presses the control `target` names (a contract's target, an element, or a function resolving one) once, by trusted
 * input at its own point, and returns the element pressed. With `effect`, the press counts only once `effect()` holds:
 * it is waited for within `patienceMs` and the operation's deadline, pressed again every `repressMs` if given, and a
 * press the page never takes fails at press_no_effect. A popup drawn over the control is read only then (see
 * readPopup), and closed only where `closePopups` allows: a press that precedes the page check (an account button)
 * closes nothing.
 */
export async function pressTarget(target, environment, label,
  { effect, repressMs, patienceMs = EFFECT_PATIENCE_MS, closePopups = true } = {}) {
  const resolve = resolver(target, environment, label);
  let element = await pressOnce(resolve, environment, label, closePopups);
  if (!effect) return element;
  const startedAt = currentTime(environment);
  let pressedAt = startedAt;
  let presses = 1;
  for (let check = 1; ; check += 1) {
    if (effect()) return element;
    const now = currentTime(environment);
    if (check >= checks(patienceMs) || now - startedAt >= patienceMs || timeLeft(environment) <= 0) break;
    if (repressMs && now - pressedAt >= repressMs) {
      element = await pressOnce(resolve, environment, label, closePopups);
      pressedAt = currentTime(environment);
      presses += 1;
    }
    await environment.wait(Math.max(0, Math.min(POLL_MS, timeLeft(environment))));
  }
  throw new StageError('press_no_effect', `${label} was pressed ${presses} time${presses === 1 ? '' : 's'} over ${
    Math.floor((currentTime(environment) - startedAt) / 1_000)} s and the page did not change`);
}

/**
 * Presses an element now, for a step that cannot wait (a submit's Send, an observation's confirmation): it is checked
 * as pressTarget checks it, brought into the viewport as every press is (see inView), but measured once, and
 * something drawn over it fails the press, closing nothing (a submit clears its Send's popups before, see
 * readyToPress). The press is sent without waiting for the worker's answer: the page's own change (the turn's message,
 * the run starting) is what shows it was taken. A submit's Send names its submit (`send`, its request id), which the
 * worker presses only while it waits for that submit's answer (see pageInput); one it refuses leaves the page as it is.
 */
export function pressNow(element, environment, label, { send } = {}) {
  assertTrustedInput(environment, label);
  assertActionable(element, label);
  const rect = inView(element, environment);
  if (!sized(rect)) throw new StageError('actionable', `${label} has no size on the page`);
  const { point, hit } = aim(element, rect, environment);
  if (!reaches(hit, element)) {
    const popup = readPopup(hit, element, label, environment);
    throw new StageError(popup.stage ?? 'obstructed:unknown', popup.stage ? popup.detail : `${popup.detail}, not closed`);
  }
  Promise.resolve(environment.press(point, { reaches: (target) => reaches(target, element), send })).catch(() => {});
  return element;
}

/**
 * Makes an element ready for a press that follows at once (see pressNow): it is drawn still, and a popup over it is
 * closed by its own close control (see readPopup). Nothing is pressed on the element itself.
 */
export async function readyToPress(element, environment, label) {
  await pointToPress(() => element, environment, label, true);
}

/**
 * Drops the files of the submit `send` (its request id) onto an element by Chrome's own drag at the element's own
 * point, measured as a press's is (see pointToPress), as a person drops files from the desktop onto it. The worker
 * drags only that submit's files, the ones the app wrote, while it waits on that submit (see pageInput). It answers
 * the drag's events whose default the page prevented, in order (dragenter, dragover, drop), and the point it dropped at.
 */
export async function dropOnto(element, environment, label, { send }) {
  const { point } = await pointToPress(() => element, environment, label, true);
  assertInTime(environment, label);
  return { prevented: await environment.drop(point, { send }), point };
}

/** Rests the pointer on an element, by trusted input at its own point, as a person opens a menu entry's own menu. */
export async function hoverOver(element, environment, label, { closePopups = true } = {}) {
  const { point } = await pointToPress(() => element, environment, label, closePopups);
  assertInTime(environment, label);
  await environment.hover(point);
}

/**
 * Sends a key to the page by trusted input: to what has focus, as a person's key goes (the worker lists the keys). Like
 * a press, it is not begun past the operation's deadline (see assertInTime).
 */
export async function sendKey(environment, key) {
  assertTrustedInput(environment, `the ${key} key`);
  assertInTime(environment, `the ${key} key`);
  await environment.key(key);
}

/**
 * Sends a key without waiting for the worker's answer, as pressNow presses: for a cleanup that leaves the page as the
 * operation found it (a menu this operation opened), which still runs past the deadline, as what waits for nothing does.
 */
export function sendKeyNow(environment, key) {
  assertTrustedInput(environment, `the ${key} key`);
  Promise.resolve(environment.key(key)).catch(() => {});
}

/**
 * Checks `done` until it holds, for at most `patienceMs` of the page's clock and never past the operation's deadline.
 * A clock that does not move still ends it: the checks are bounded by count as well.
 */
export function until(environment, done, patienceMs, pollMs = POLL_MS) {
  return pollUntil(environment, Math.ceil(patienceMs / pollMs) + 1, pollMs, done);
}

/**
 * Presses once, at a point measured as reaching the control. What the press reached is Chrome's to say as it arrives
 * (see delivered): one that reached something drawn there since is stopped where it arrived, the page taking nothing
 * from it, and the point is measured again, so a popup drawn in between is read and closed as any other.
 */
async function pressOnce(resolve, environment, label, closePopups) {
  for (let missed = 0; ; missed += 1) {
    const { element, point } = await pointToPress(resolve, environment, label, closePopups);
    assertInTime(environment, label);
    const reached = await delivered(environment, point, element);
    if (!reached) return element;
    if (!closePopups || missed >= MAX_POPUPS) throw strayPress(reached, element, label, environment);
  }
}

/**
 * Presses `element` at `point`; answers what the press reached instead of it, if anything (see pressOnce). What reaches
 * the control is one rule (see reaches), read before the press and again as it arrives.
 */
async function delivered(environment, point, element) {
  return (await environment.press(point, { reaches: (target) => reaches(target, element) }))?.reached;
}

function strayPress(reached, element, label, environment) {
  const popup = readPopup(reached, element, label, environment);
  return new StageError(popup.stage ?? 'obstructed:unknown',
    `${popup.detail}, drawn there after the press was measured; the page took nothing from the press`);
}

/**
 * The element to press and the point to press it at: a point of where the page draws it (see aim), once it holds still
 * and the page's hit test there reaches it. Anything else drawn there takes no press meant for the control: it is read as
 * a popup (see readPopup) and, where allowed, closed before the point is measured again.
 */
async function pointToPress(resolve, environment, label, closePopups) {
  assertTrustedInput(environment, label);
  assertInTime(environment, label);
  // The popups already sent Escape (see closePopup).
  const escaped = new Set();
  let hovered = false;
  for (let closed = 0; ; closed += 1) {
    const element = located(resolve);
    assertActionable(element, label);
    const { point, hit } = aim(element, await stillRect(element, environment, label), environment);
    if (reaches(hit, element)) return { element, point };
    // A control its page draws only under the pointer leaves its point to what holds it (a file card's remove control)
    // or to a layer beside it (a document card's preview button), both seen 2026-12-05; a person moves the pointer there
    // first, so where what is hit is no popup it is hovered there once and aimed at again.
    if (!hovered && hit && !popupOf(hit, element).popup) {
      hovered = true;
      assertInTime(environment, label);
      await environment.hover(point);
      const takes = () => reaches(environment.elementFromPoint(point.x, point.y), element);
      await until(environment, takes, HOVER_PATIENCE_MS);
      closed -= 1;
      continue;
    }
    const popup = readPopup(hit, element, label, environment);
    if (popup.stage) throw new StageError(popup.stage, popup.detail);
    if (!closePopups || closed >= MAX_POPUPS) {
      throw new StageError('obstructed:unknown', `${popup.detail}, not closed${closePopups ? ` after ${closed}` : ''}`);
    }
    await closePopup(popup, point, environment, label, escaped);
  }
}

/**
 * Closes a popup drawn over a control by its one close control, pressed at its own point (never through anything over
 * it), then waits until the control's point no longer reaches the popup. One with no such control is sent Escape first,
 * once, and the point is measured again whether it left or not; one Escape left drawn is closed by its one icon-only
 * button, if it has one, and is otherwise obstructed:unknown.
 */
async function closePopup(popup, point, environment, label, escaped) {
  const gone = () => !popup.element.contains(environment.elementFromPoint(point.x, point.y));
  if (!popup.close && !escaped.has(popup.element)) {
    escaped.add(popup.element);
    await sendKey(environment, 'Escape');
    await until(environment, gone, GONE_PATIENCE_MS);
    return;
  }
  const close = popup.close ?? popup.icon;
  if (!close) throw new StageError('obstructed:unknown', `${popup.detail}, still drawn after Escape`);
  const what = popup.close ? 'close control' : 'icon-only button';
  const closeLabel = `the ${what} of what covers ${label}`;
  const { point: closeAt } = await pointToPress(() => close, environment, closeLabel, false);
  assertInTime(environment, closeLabel);
  const reached = await delivered(environment, closeAt, close);
  if (reached) throw strayPress(reached, close, closeLabel, environment);
  if (!await until(environment, gone, GONE_PATIENCE_MS)) {
    throw new StageError('obstructed:unknown', `${popup.detail}, still drawn after its ${what} was pressed`);
  }
}

/**
 * What a hit test found instead of the control, read only once a press's hit test misses it, which is after the page
 * check: the popup holding the hit, as a dialog, an alert or a popover is. One asking to sign in, authorize or pay is
 * obstructed:auth, and nothing is sent to it. Any other is closed (see closePopup): by its one close control (by name,
 * see CLOSE_NAMES; a modal one only by a close), else by Escape and then its one icon-only button (an unnamed control
 * drawing only an icon), if it has one, no close control, and draws it where a close control sits (see
 * inTopRightCorner); one drawn elsewhere (a carousel's arrow, a "next" button) is never pressed. A banner the page
 * keeps over its content (see bannerOf) is closed as a modal is, by its one close control, and never by Escape or an
 * icon. A hit in no popup, or in one holding the control too, is obstructed:unknown. The detail names the popup's
 * title and its buttons.
 */
function readPopup(hit, element, label, environment) {
  const { popup, banner } = popupOf(hit, element);
  if (!popup) {
    return {
      stage: 'obstructed:unknown',
      detail: `${label} is covered by ${hit ? `${described(hit)} (${layerOf(hit, element, environment)})`
        : 'nothing drawn at its point'}`,
    };
  }
  const buttons = [...popup.querySelectorAll?.('button, [role="button"]') ?? []].filter(rendered);
  const title = popupTitle(popup);
  const detail = `${label} is covered by ${popup.getAttribute?.('role') ?? String(popup.tagName).toLowerCase()} "${
    title.slice(0, 80)}" (buttons: ${buttons.map((button) => `"${accessibleName(button)}"`).join(', ') || 'none'})`;
  if (popup.querySelector?.('input[type="password"]') ||
      [title, ...buttons.map(accessibleName)].some((name) => AUTH_WORDS.test(name))) {
    return { stage: 'obstructed:auth', detail };
  }
  const modal = Boolean(banner) || popup.getAttribute?.('aria-modal') === 'true' || matchesModal(popup);
  const closes = (name) => {
    const closesModal = CLOSE_NAMES.get(name);
    return closesModal === true || (closesModal === false && !modal);
  };
  const named = buttons.filter((button) => closes(normalizedName(accessibleName(button))));
  // Where no control is named a close word alone, one named "dismiss" and the popup's own title closes it (Grok's
  // "Dismiss cookie notice" on its "Cookie notice", seen 2026-12-05 and 2026-12-06). Only "dismiss": "Close account"
  // on "Account" closes the account, and "X Premium" names a product.
  const titled = `dismiss ${normalizedName(title)}`;
  const closers = named.length > 0 || titled === 'dismiss ' ? named
    : buttons.filter((button) => normalizedName(accessibleName(button)) === titled);
  if (closers.length === 1) return { element: popup, close: closers[0], detail };
  if (banner) return { stage: 'obstructed:unknown', detail };
  const icons = buttons.filter((button) => !/[\p{L}\p{N}]/u.test(accessibleName(button)));
  const icon = closers.length === 0 && icons.length === 1 ? icons[0] : undefined;
  if (icon && !inTopRightCorner(icon, popup, environment)) {
    return { element: popup, detail: `${detail}, its one icon-only button not in its top-right corner` };
  }
  return { element: popup, ...icon ? { icon } : {}, detail };
}

/**
 * The popup or banner holding a hit, where it does not hold the control too (see readPopup); else none.
 */
function popupOf(hit, element) {
  const found = hit?.closest?.(POPUPS);
  const banner = found ? undefined : bannerOf(hit) ?? pinnedLayerOf(hit, element);
  const popup = found ?? banner;
  return popup && !within(element, popup) ? { popup, banner } : {};
}

/**
 * Where a control is pressed, and what the page's hit test finds there: its centre, unless something that is no popup
 * covers the centre (another extension's toolbar, a layer of the page's own), when it is the first of its other points
 * (see OTHER_POINTS) the hit test reaches, as a person presses the part of a button left in view. What covers it is
 * never pressed, closed or hidden. A popup over the centre is read and closed first (see readPopup); a control covered
 * at every point answers its centre, so the failure names what covers it there (owner, 2026-11-27).
 */
function aim(element, rect, environment) {
  const at = (x, y) => ({ point: { x, y }, hit: environment.elementFromPoint(x, y) });
  const { x, y } = centre(rect);
  const middle = at(x, y);
  if (!middle.hit || reaches(middle.hit, element) || popupOf(middle.hit, element).popup) return middle;
  for (const [across, down] of OTHER_POINTS) {
    const other = at(rect.left + rect.width * across, rect.top + rect.height * down);
    if (reaches(other.hit, element)) return other;
  }
  return middle;
}

/**
 * What a cover in no popup belongs to, as failure evidence alone: its layer, the outermost element holding it but not
 * the control; the first position other than static from the cover up to that layer (drawn fixed, absolute or sticky,
 * else in the page's flow); what the layer is a child of; its size against the viewport, where the page knows both; and
 * its buttons, an unnamed one as icon-only.
 */
function layerOf(hit, element, environment) {
  const layer = layerHolding(hit, element);
  const position = drawnPosition(hit, layer);
  const box = environment.rectOf?.(layer);
  const size = box && environment.innerWidth && environment.innerHeight
    ? `, ${Math.round(box.width)}x${Math.round(box.height)} px of a ${environment.innerWidth}x${
      environment.innerHeight} viewport` : '';
  const buttons = [...layer.querySelectorAll?.('button, [role="button"]') ?? []].filter(rendered).slice(0, 8)
    .map((button) => (/[\p{L}\p{N}]/u.test(accessibleName(button))
      ? `"${accessibleName(button).slice(0, 30)}"` : 'an icon-only button'));
  return `its layer: ${String(layer.tagName).toLowerCase()} ${position ? `drawn ${position}` : 'in the page\'s flow'
  }, a child of ${String(layer.parentElement?.tagName ?? 'nothing').toLowerCase()}${size}; buttons: ${
    buttons.join(', ') || 'none'}`;
}

/** The outermost element holding a hit but not the control: a child of body, or of whatever holds the control. */
function layerHolding(hit, element) {
  let layer = hit;
  while (layer.parentElement && !['BODY', 'HTML'].includes(layer.parentElement.tagName) &&
    !layer.parentElement.contains(element)) layer = layer.parentElement;
  return layer;
}

/** The first position other than static or relative from a hit up to its layer (fixed, absolute, sticky), if any. */
function drawnPosition(hit, layer) {
  for (let node = hit; node; node = node === layer ? null : node.parentElement) {
    const drawn = node.ownerDocument?.defaultView?.getComputedStyle?.(node)?.position;
    if (drawn && drawn !== 'static' && drawn !== 'relative') return drawn;
  }
  return undefined;
}

/**
 * A layer the page pins over everything, however it is marked (an announcement drawn as a bare div): the hit's layer
 * (see layerHolding) is a child of body, itself drawn fixed, holds no editor and no turns, and has a close control that
 * closes a modal (see CLOSE_NAMES). It is then read as a banner is (see readPopup): closed by its one such control,
 * never by Escape or an icon, and one with two is not closed (owner, 2026-11-28).
 * A layer in a shadow root (another extension's toolbar) is a child of no body, so it is never one.
 */
function pinnedLayerOf(hit, element) {
  const layer = hit && layerHolding(hit, element);
  if (layer?.parentElement?.tagName !== 'BODY' ||
    layer.ownerDocument?.defaultView?.getComputedStyle?.(layer)?.position !== 'fixed' ||
    layer.querySelector?.(NO_BANNER_HOLDS)) return undefined;
  return [...layer.querySelectorAll?.('button, [role="button"]') ?? []].filter(rendered)
    .some((button) => CLOSE_NAMES.get(normalizedName(accessibleName(button))) === true) ? layer : undefined;
}

/**
 * Whether a button is drawn inside a popup with its centre in the popup's top-right corner (see CORNER_MIN_PX), where a
 * close control sits. A popup that draws no box of its own (display: contents) holds nothing inside it, so no corner.
 */
function inTopRightCorner(button, popup, environment) {
  const box = environment.rectOf(popup);
  const rect = environment.rectOf(button);
  const corner = (size) => Math.min(Math.max(size / 3, CORNER_MIN_PX), size / 2);
  const at = centre(rect);
  return rect.left >= box.left && rect.right <= box.right && rect.top >= box.top && rect.bottom <= box.bottom &&
    at.x >= box.right - corner(box.width) && at.y <= box.top + corner(box.height);
}

/**
 * The banner holding a hit, if any: a region or status line (a cookie or consent banner, a toast) that the page keeps
 * over its content, drawn fixed or sticky itself, holding no editor and no turns. A region in the page's flow (a
 * panel) is the page's own, and so is one inside a fixed or sticky element: an app drawn fixed would make every panel
 * in it a banner.
 */
function bannerOf(hit) {
  const banner = hit?.closest?.(BANNERS);
  if (!banner || banner.querySelector?.(NO_BANNER_HOLDS)) return undefined;
  const position = banner.ownerDocument?.defaultView?.getComputedStyle?.(banner)?.position;
  return ['fixed', 'sticky'].includes(position) ? banner : undefined;
}

/**
 * Whether the browser holds a popup modal (a <dialog> opened with showModal()), whatever its attributes say. A page
 * reader that knows no :modal (an offline page) holds none so.
 */
function matchesModal(popup) {
  try {
    return popup.matches?.(':modal') === true;
  } catch {
    return false;
  }
}

/** A popup's title: the name it is given, else its first heading, else its text. */
function popupTitle(popup) {
  if (popup.getAttribute?.('aria-label') || popup.getAttribute?.('aria-labelledby')) return accessibleName(popup);
  const heading = popup.querySelector?.('h1, h2, h3, h4, h5, h6, [role="heading"]');
  return accessibleName(heading ?? popup);
}

function described(element) {
  const name = accessibleName(element).slice(0, 80);
  return `${String(element.tagName ?? 'an element').toLowerCase()}${name ? ` "${name}"` : ''}`;
}

/** Waits until a control is drawn at the same place across a frame, with a size; one that never is takes no press. */
async function stillRect(element, environment, label) {
  const startedAt = currentTime(environment);
  for (let check = 1; ; check += 1) {
    const before = inView(element, environment);
    await environment.nextFrame();
    const after = environment.rectOf(element);
    if (sized(after) && Math.abs(after.left - before.left) <= 1 && Math.abs(after.top - before.top) <= 1 &&
        Math.abs(after.width - before.width) <= 1 && Math.abs(after.height - before.height) <= 1) return after;
    if (check >= checks(STABLE_PATIENCE_MS, STABLE_POLL_MS) ||
        currentTime(environment) - startedAt >= STABLE_PATIENCE_MS || timeLeft(environment) <= 0) {
      throw new StageError('actionable', `${label} ${sized(after) ? 'kept moving on the page' : 'has no size on the page'}`);
    }
    await environment.wait(Math.max(0, Math.min(STABLE_POLL_MS, timeLeft(environment))));
  }
}

/** Where an element is drawn, brought into the viewport first where the page's viewport is known and it lies outside. */
function inView(element, environment) {
  const rect = environment.rectOf(element);
  const { innerWidth: width, innerHeight: height } = environment;
  if (Number.isFinite(width) && Number.isFinite(height) &&
      (rect.left < 0 || rect.top < 0 || rect.right > width || rect.bottom > height)) {
    element.scrollIntoView?.({ block: 'center', inline: 'center' });
    return environment.rectOf(element);
  }
  return rect;
}

function assertActionable(element, label) {
  const why = !enabledControl(element) ? 'is disabled'
    : element.closest?.('[inert]') ? 'is inert'
      : element.isConnected === false || !rendered(element) ? 'is not drawn' : undefined;
  if (why) throw new StageError('actionable', `${label} ${why}`);
}

function assertTrustedInput(environment, label) {
  if (typeof environment.press !== 'function') {
    throw new StageError('actionable', `${label} cannot be pressed: the page has no trusted input`);
  }
}

/**
 * Past the operation's deadline only what does not wait still runs, as a wait still makes its first check (see
 * pollUntil): the worker reads the answer for a short margin only. A press that waits for the worker's input (and a
 * hover) takes longer than that margin, so it is not begun; pressNow, which waits for nothing, still presses.
 */
function assertInTime(environment, label) {
  if (timeLeft(environment) <= 0) throw new Error(`${label} was not pressed: the operation is out of time`);
}

/** Whether a hit test's element is the control, inside it, or the pressable element holding it. */
function reaches(hit, element) {
  if (!hit) return false;
  if (element.contains?.(hit) || within(hit, element)) return true;
  return hit === element.parentElement?.closest?.(PRESSABLE);
}

/** Whether `node` is `holder` or inside it, across open shadow roots (a hit is read inside them). */
function within(node, holder) {
  for (let at = node; at; at = at.parentElement ?? at.getRootNode?.()?.host) {
    if (at === holder) return true;
  }
  return false;
}

function located(resolve) {
  try {
    return resolve();
  } catch (error) {
    throw error instanceof StageError ? error
      : new StageError('locate', error instanceof Error ? error.message : String(error));
  }
}

function resolver(target, environment, label) {
  if (typeof target === 'function') return target;
  if (typeof target?.getAttribute === 'function') return () => target;
  return () => resolveTarget(target, environment, label);
}

const sized = (rect) => rect.width > 0 && rect.height > 0;
const centre = (rect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
const checks = (patienceMs, pollMs = POLL_MS) => (Math.ceil(patienceMs / pollMs) + 1) * CHECKS_PER_POLL;
