// Writing a turn's text and pressing Send. The composer is written until it holds exactly the text, and Send is pressed
// only while it does; a Send that cannot be pressed leaves the turn provably unsent.
import {
  assertPageShown, currentTime, enabledControl, optionalUniqueControl, pollUntil, rendered, timeLeft, uniqueControl,
} from './page-reading.js';
import { dropOnto, pressTarget } from './page-press.js';
import { StageError } from './protocol-contract.js';

// A write is given about 5 s of reads to be held (SEND_PATIENCE_MS), written at most SEND_POLLS times and never
// sooner than SEND_POLL_MS after the last write; the reads between writes may wake early as the page changes.
const SEND_POLLS = 20;
const SEND_POLL_MS = 250;
const SEND_PATIENCE_MS = (SEND_POLLS - 1) * SEND_POLL_MS;

/**
 * Writes a turn's text, then waits until the page holds it. An editor page (chatgpt.com, kimi.ai) takes a write into
 * its own state only after the write's task ends, renders Send only once it holds text, and draws a draft it holds
 * over a write it did not take; Send pressed in the write's own task sends whatever the editor held before (an
 * earlier prompt, or nothing). The composer is written, and again whenever it shows other text, until a later read
 * shows exactly this text beside the one enabled Send. After each write the page is read from a wait later, as it
 * changes, for SEND_POLL_MS (its own write's changes wake those reads, never another write); only that reading time
 * counts against SEND_PATIENCE_MS, never the time a write takes (a Lexical editor's line-by-line write), and once it
 * is spent the page is read once more before giving up. The submit then checks again and presses Send only if the
 * composer still holds the text; it never writes.
 */
export async function writeUntilHeld(profile, environment, text) {
  const holds = () => composerHolds(profile, environment, text);
  const ready = () => holds() && enabledControl(optionalUniqueControl(profile, environment, 'submit'));
  let readMs = 0;
  for (let write = 1; !ready(); write += 1) {
    if (write > 1 && (write > SEND_POLLS || readMs >= SEND_PATIENCE_MS || timeLeft(environment) <= 0)) return;
    if (!holds()) await writeComposer(profile, environment, text);
    const startedAt = currentTime(environment);
    // The write's own task never shows it taken, so the first read waits.
    let first = true;
    await pollUntil(environment, 2, SEND_POLL_MS, () => (first ? (first = false) : ready()));
    readMs += currentTime(environment) - startedAt;
  }
}

/**
 * The one Send control, once the composer visibly holds the turn text. A page that still reads hidden would not send
 * it, and a press on a disabled Send starts nothing, so neither is pressed. A disabled Send is undefined where the
 * caller waits for the page to enable it (`orDisabled`: a turn whose files the page shows attached may still upload).
 */
export function sendControl(profile, environment, text, { orDisabled = false } = {}) {
  assertPageShown(environment);
  if (!composerHolds(profile, environment, text)) throw new Error('composer does not hold the turn text');
  const send = uniqueControl(profile, environment, 'submit');
  if (enabledControl(send)) return send;
  if (orDisabled) return undefined;
  throw new StageError('actionable', 'send control is disabled');
}

/**
 * Takes an unsent turn's text back out of the composer, while `holds` finds it there; a composer that cannot be read
 * or cleared keeps what it shows. A field is cleared at once, an editor a task later (see writeComposer).
 */
export async function takeBack(profile, environment, holds) {
  try {
    if (holds()) await writeComposer(profile, environment, '');
  } catch {
    // The turn was still not sent.
  }
}

/**
 * Empties a new chat of what its page restored from the account's last draft, before a create picks a setting into it:
 * nothing it holds is the session's, which has sent nothing yet (chatgpt.com restores the last new-chat draft's text
 * into each new chat, kimi.ai its text and its files). Every create does this, whatever its provider.
 *
 * Text: an editor that shows nothing is left as it is, nothing pressed, and so is a field, which holds no mention and
 * whose turn replaces its whole value. The editor has its whole contents deleted (see the environment's
 * deleteContents); one that takes no such deletion (kimi.ai's Lexical) keeps its draft, which the turn's write types
 * over. What an editor keeps is never sent: a turn written over it replaces it, and one written beside it is never held
 * alone, so its submit refuses it unsent (see composerHolds).
 *
 * Files: each file the composer holds goes by a trusted press of its own remove control (the contract's
 * `attachmentRemove`), a failed one's too, since a file it keeps goes with the turn beside the turn's own (see
 * attachFiles, which counts only the turn's own names). A file still held after each was pressed once fails the
 * create, naming how many it keeps, before anything is picked or sent.
 */
export async function emptyComposer(profile, environment) {
  try {
    const composer = optionalUniqueControl(profile, environment, 'composer');
    if (composer && !('value' in composer) && (compact(composerContent(composer)) !== '' ||
      composer.querySelector('[contenteditable="false"]'))) await environment.deleteContents(composer);
  } catch {
    // Nothing was sent.
  }
  await removeFiles(profile, environment);
}

async function removeFiles(profile, environment) {
  const selector = profile.controls.attachmentRemove;
  if (!selector) return;
  const held = () => environment.queryAll(selector);
  let failure;
  for (let presses = held().length; presses > 0; presses -= 1) {
    const [remove] = held();
    if (!remove) return;
    try {
      await pressTarget(remove, environment, "a restored file's remove control", { effect: () => !remove.isConnected });
    } catch (error) {
      failure = error;
      break;
    }
  }
  const kept = held().length;
  if (kept === 0) return;
  throw new Error(`the new chat keeps ${kept} file${kept === 1 ? '' : 's'} from its last draft (${
    failure instanceof Error ? failure.message : 'each was pressed once'})`);
}

/** Whether the composer shows exactly this text; an editor that splits lines into paragraphs drops their breaks. */
export function composerHolds(profile, environment, text) {
  const shown = composerText(profile, environment);
  return typeof shown === 'string' && compact(text) !== '' && compact(shown) === compact(text);
}

/** What the composer shows (see composerContent); nothing where the page shows no composer. */
export function composerText(profile, environment) {
  const composer = optionalUniqueControl(profile, environment, 'composer');
  return composer && composerContent(composer);
}

/**
 * What a composer element shows: a field's value, or an editor's text. It names nothing but its argument, so a read
 * that runs in a page of its own can run its source.
 */
/** A composer's text, without a non-editable mention the page holds in it (chatgpt.com's Deep research), a setting. */
export function composerContent(composer) {
  if ('value' in composer && composer.value !== undefined) return composer.value;
  if (!composer.querySelector?.('[contenteditable="false"]')) return composer.textContent;
  const text = composer.cloneNode(true);
  for (const fixed of text.querySelectorAll('[contenteditable="false"]')) fixed.remove();
  return text.textContent;
}

export function compact(text) {
  return text.replace(/\s+/g, '');
}

/**
 * A rich-text composer is written as typed text where the page takes typing: an editor that keeps its own model
 * (gemini.google.com's Quill) never sees text set on its element, so its Send stays disabled. Typing goes in a task
 * after the editor's contents are selected (see the environment's insertText); a field is set at once. Text is set
 * directly only on a field, or where the page cannot take typing.
 */
async function writeComposer(profile, environment, text) {
  const composer = uniqueControl(profile, environment, 'composer');
  if ('value' in composer) composer.value = text;
  else if (!composer.isContentEditable) throw new Error('composer is not editable');
  else if (await environment.insertText?.(composer, text) === true) return;
  else composer.textContent = text;
  composer.dispatchEvent(environment.createEvent('input'));
}

// Files dropped onto the composer are given about 10 s to show on the page as attached.
const ATTACH_POLLS = 41;
const ATTACH_POLL_MS = 250;

/**
 * Attaches a turn's files (`files`, each {name, path}) to the composer as a user drops them onto it from the desktop:
 * one drop of every file, by Chrome's own drag at the composer's point, which the worker sends with the files the app
 * wrote for the submit `send` (its request id), and only while it waits on that submit (see pageInput). Chrome takes
 * them through whatever the page draws there as the drag moves (a drop layer drawn once a drag enters). Each file is attached once the page's text, the composer's own aside,
 * names it more often than it did before the drop, so a file of the same name an earlier turn attached never stands
 * in for it; a name on what the contract marks as a failed attachment (`attachmentFailed`) does not count. Whether the
 * page has finished uploading a file it shows is the page's own answer to the Send that follows (see untilTaken in
 * content-operations.js), not how it draws the file. A page that took no drop, or that does not show every file
 * attached in time, fails the submit before its text is written, naming the files it does not show, how many file inputs the page has, which of the drag's events
 * the page prevented the default of, what it drew since the drop, and what is at the drop point now (a layer the page
 * drew over the composer for its own drag targets would have taken the drop).
 */
export async function attachFiles(profile, environment, files, send) {
  const composer = uniqueControl(profile, environment, 'composer');
  const names = files.map(({ name }) => name);
  const failed = profile.controls.attachmentFailed;
  const named = (name) => namedTimes(environment, composer, shownAs(name, names), failed);
  const before = names.map(named);
  const missing = () => names.filter((name, index) => named(name) <= before[index]);
  const inputs = () => `${environment.queryAll('input[type="file"]').length} file inputs`;
  const earlier = new Set(environment.queryAll('*'));
  const { prevented, point } = await dropOnto(composer, environment, 'composer', { send });
  const handled = `defaults prevented: ${prevented.length === 0 ? 'none' : prevented.join(', ')}`;
  if (!prevented.includes('drop')) throw new Error(`the page took no dropped file (${inputs()}; ${handled})`);
  if (await pollUntil(environment, ATTACH_POLLS, ATTACH_POLL_MS, () => missing().length === 0)) return;
  throw new Error(`the page does not show ${missing().join(', ')} attached (${inputs()}; ${handled}; ` +
    `${drawnSince(environment, composer, earlier, missing())}; at the drop point now: ${atPoint(environment, composer, point)})`);
}

// At most this many of the short texts a page drew since a drop are named, each at most SHOWN_TEXT_LENGTH long.
const SHOWN_TEXTS = 5;
const SHOWN_TEXT_LENGTH = 80;

/**
 * What the page drew outside the composer since the drop, for a failure to name: the short texts (or accessible
 * names) of the elements not on the page before it, so a drop the page ignored, a dialog it opened and a chip that
 * names a file another way read apart. Those holding a missing file's name without its extension come first, so a chip
 * that shows the name apart from its extension is not cut off by what else the page drew. What it added but does not
 * render (a style, a script, a hidden element) is not drawn (see page reading's rendered), so it is left out.
 */
function drawnSince(environment, composer, earlier, missing) {
  const texts = new Set();
  for (const element of environment.queryAll('*')) {
    if (earlier.has(element) || composer.contains(element) || !rendered(element)) continue;
    const text = shownText(element);
    if (text !== '' && text.length <= SHOWN_TEXT_LENGTH) texts.add(text);
  }
  if (texts.size === 0) return 'nothing new on the page since the drop';
  const stems = missing.map(stemOf).filter((stem) => stem !== '');
  const named = (text) => stems.some((stem) => text.includes(stem));
  const shown = [...texts].filter(named).concat([...texts].filter((text) => !named(text)));
  return `new on the page since the drop: ${shown.slice(0, SHOWN_TEXTS).map((text) => `"${text}"`).join(', ')}`;
}

/** What the page draws at the drop point now: the composer, or the element over it, by its text cut short. */
function atPoint(environment, composer, { x, y }) {
  const hit = environment.elementFromPoint(x, y);
  if (!hit) return 'nothing';
  if (composer.contains(hit)) return 'the composer';
  const text = shownText(hit);
  return text === '' ? `a ${String(hit.tagName ?? 'element').toLowerCase()} with no text` :
    `"${text.slice(0, SHOWN_TEXT_LENGTH)}"`;
}

/** An element's text, else its accessible name or title. */
function shownText(element) {
  return String(element.textContent ?? '').trim() || element.getAttribute?.('aria-label') ||
    element.getAttribute?.('title') || '';
}

/** A file's name without its extension: what a page that names a file by its stem shows. */
const stemOf = (name) => name.replace(/\.[^.]*$/, '');

/**
 * The texts that show `name` attached: its whole name, and its stem (kimi.com draws an attached step-1-0a1b2c3d.md as
 * "step-1-0a1b2c3d", seen 2026-11-30) unless another of the turn's files (`names`) has the same stem, so one card for
 * README never shows both README.md and README.txt.
 */
function shownAs(name, names) {
  const stem = stemOf(name);
  const shared = names.some((other) => other !== name && stemOf(other) === stem);
  return new Set([name, ...(shared ? [] : [stem])].filter((text) => text !== ''));
}

/**
 * How many elements outside the composer show one of `shown` as all their text, or as their title or accessible name.
 * A page shows an attached file by its name alone (a chip), so a longer name that holds it (release-notes.md for
 * notes.md) or a sentence that mentions it is not that file. Only the innermost element naming it counts: those that
 * hold it read the same whole text, so the composer's holders would count a name typed into it, and a failed
 * attachment's holders one on that failure. One inside what the contract marks as a failed attachment (`failed`) is
 * not counted.
 */
function namedTimes(environment, composer, shown, failed) {
  const names = (element) => [String(element.textContent ?? '').trim(), element.getAttribute?.('title'),
    element.getAttribute?.('aria-label')].some((text) => shown.has(text));
  const failures = failed ? environment.queryAll(failed) : [];
  return environment.queryAll('*').filter((element) => !composer.contains(element) &&
    !failures.some((failure) => failure.contains(element)) && names(element) &&
    ![...(element.children ?? [])].some(names)).length;
}
