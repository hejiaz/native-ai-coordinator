// The page side of finding or opening a session's tab: the page shown in time, the account it shows, the settings its
// menus choose, and the models its model menu offers. Only the provider's own page is ever pressed.
import {
  isOfferedModelNames, outcomeDetail, stageOfError, validOfferedModelName,
} from './protocol-contract.js';
import {
  CHECKS_PER_POLL, assertPageShown, currentTime, entryName, namedMatches, normalizedName, pollUntil, primaryName,
  readCanonicalSettingIfPresent, renderedMatches, resolveTarget, timeLeft, unique,
} from './page-reading.js';
import { readAccount } from './page-identity.js';
import { hoverOver, pressTarget, sendKey, sendKeyNow, until } from './page-press.js';

export const SETTING_NAMES = Object.freeze(['nativeMode', 'model', 'effort']);

// A page can take seconds after loading before it draws its account button or reacts to input (a press it drops
// leaves the button unexpanded), and seconds after a press before it draws a menu, so the account button and every
// menu are waited for by time, inside the host's 30 s answer, checked every POLL_MS; a clock that does not move still
// ends the wait after MENU_CHECKS checks.
const MENU_PATIENCE_MS = 8_000;
const POLL_MS = 250;
const MENU_CHECKS = Math.ceil(MENU_PATIENCE_MS / POLL_MS) * CHECKS_PER_POLL;
// A press the page dropped is made again no sooner than this.
const REPRESS_MS = 1_000;
// How long each way a menu entry's own menu may open is given to show it, before the next is tried.
const SUBMENU_STEP_MS = 1_500;
// How long a control drawn late, or an option's choice, is waited for: the time these checks take (about 3 s), each
// wait ending early once the page changes (see pollUntil), inside the operation's deadline.
const MENU_PRESSES = Object.freeze({ polls: 12, pollMs: 250 });
const MENU_ITEMS = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';
const MENU_ENTRIES = `${MENU_ITEMS}, [role="option"]`;
// What a menu drawn without menu roles offers to press (chatgpt.com's "+" menu draws plain buttons), and what it shows
// it will not take a press on.
const PRESSABLE = 'button, [role="button"], [role="option"], a[href]';
const DISABLED = '[aria-disabled="true"]';
// Every entry a menu draws that an option could be: its menu entries and what it offers to press.
const OPTION_ENTRIES = `${MENU_ENTRIES}, ${PRESSABLE}`;
// How long a page is given to read visible: the time these checks take (about 5 s, see pollUntil).
const SHOWN_POLLS = 20;
const SHOWN_POLL_MS = 250;

/**
 * The dispatcher gives the page's tab focus emulation and its layout width before each message (see
 * background-tab.js); the document may read visible a moment later. Wait briefly for that before reading or acting. A
 * page that stays hidden cannot establish identity or turn state. A page given a new width reads it at once but lays
 * out again only in its next frame, after its resize event, so a shown page is read once it has drawn that frame.
 */
export async function untilShown(environment) {
  await pollUntil(environment, SHOWN_POLLS, SHOWN_POLL_MS, () => environment.visibilityState !== 'hidden');
  assertPageShown(environment);
  await environment.nextFrame();
}

/** The account a provider's own page shows, read without pressing anything. */
export function readPageAccount(profile, environment) {
  const actual = new URL(environment.href);
  if (actual.origin !== profile.providerOrigin) throw new Error('provider origin does not match');
  return { providerOrigin: actual.origin, accountId: readAccount(profile.identity.account, environment) };
}

/**
 * Like readPageAccount, for a page that shows its account only in the menu its own account button opens:
 * when the account is not already shown, the button is pressed once, the menu is read, and Escape closes it. The
 * worker asks for this only in a tab the extension owns, never in one of the user's tabs. The account is not known
 * yet, so a popup over the button is never closed: the press fails instead.
 */
export async function revealPageAccount(profile, environment) {
  const descriptor = profile.identity.account;
  try {
    return readPageAccount(profile, environment);
  } catch (error) {
    // Only the provider's own page is ever pressed.
    if (!descriptor.reveal || new URL(environment.href).origin !== profile.providerOrigin) throw error;
  }
  await drawnAccountButton(descriptor.reveal, environment);
  const button = () => unique(environment.queryAll(descriptor.reveal), 'account button');
  const opened = {};
  let failure;
  try {
    return await openMenu(button, () => readPageAccount(profile, environment), environment, 'account button',
      { closePopups: false, opened });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await dismissMenu(button, environment, opened, failure);
  }
}

/**
 * Waits for the page's one account button. A page still drawing after a load has none yet, so it is waited for, within
 * the reveal's patience and the operation's deadline; a page that draws more than one is refused at once. Like the
 * account reads, it is found in the page's whole DOM, rendered or not: a copy the page keeps inert is left out by the
 * contract's selector.
 */
async function drawnAccountButton(selector, environment) {
  const startedAt = currentTime(environment);
  await until(environment, () => environment.queryAll(selector).length > 0, MENU_PATIENCE_MS);
  const buttons = environment.queryAll(selector);
  const waitedS = Math.round((currentTime(environment) - startedAt) / 1_000);
  if (buttons.length !== 1) {
    throw new Error(`account button must resolve to one element (page shows ${buttons.length}` +
      `${waitedS > 0 ? ` after ${waitedS} s` : ''}, ${pageState(environment)})`);
  }
}

/** The page as a failure finds it: each state the page reports, of its tab, its layout, its document and its load. */
function pageState(environment) {
  const age = Math.floor((currentTime(environment) - environment.loadedAtMs) / 1_000);
  const { innerWidth: width, innerHeight: height } = environment;
  return [
    `page ${environment.visibilityState ?? 'unknown'}`,
    ...(Number.isFinite(width) && Number.isFinite(height) ? [`viewport ${width}x${height}`] : []),
    ...(environment.readyState ? [`document ${environment.readyState}`] : []),
    ...(environment.wasDiscarded ? ['discarded before this load'] : []),
    ...(Number.isFinite(age) ? [`page age ${age} s`] : []),
  ].join(', ');
}

// Operations that act on the page read a menu-only account afresh; the rest reuse the one this page already revealed.
const PAGE_ACTIONS = new Set(['create_or_attach', 'submit']);
// What this page's last reveal read: the account, or why it failed, for an operation that then cannot read one. It is
// kept for the page it was read on, never across a load, and no operation here changes the account a loaded page
// shows; the operations that write a chat or a turn read it afresh all the same.
const reveals = new WeakMap();

/**
 * A page that shows its account only in the menu its own account button opens has that menu opened, read, and closed
 * (see revealPageAccount): before every operation that acts on the page, and once per page for one that only
 * reads it. An account the page already shows is read without a press, and a failed reveal leaves nothing for the
 * operation to fall back on.
 */
export async function revealAccount(operation, profile, environment) {
  const page = environment.page ?? environment;
  if (!profile.identity.account.reveal || (!PAGE_ACTIONS.has(operation) && reveals.get(page)?.accountId)) return;
  reveals.delete(page);
  try {
    reveals.set(page, { accountId: (await revealPageAccount(profile, environment)).accountId });
  } catch (error) {
    reveals.set(page, { failure: error instanceof Error ? error.message : '' });
  }
}

/** The account the page shows, or for a menu-only one, the account revealAccount last read on it. */
export function readOperationAccount(descriptor, environment) {
  try {
    return readAccount(descriptor, environment);
  } catch (error) {
    const reveal = reveals.get(environment.page ?? environment);
    if (descriptor.reveal && reveal?.accountId) return reveal.accountId;
    if (reveal?.failure === undefined) throw error;
    throw new Error(`${error.message} (account reveal: ${reveal.failure})`);
  }
}

/**
 * Opens what a control opens and returns what `read` reads once the page shows it: the one way every provider's menus
 * are opened, by what the page shows and never by a contract's instruction. What the page already shows is read
 * without a press. A menu entry's own menu opens as a person opens one (see openSubmenu). Any other control is pressed
 * (trusted input, see pressTarget) and `read` waited for by time, inside the operation's deadline, since a page may
 * draw its menu seconds after the press. A page still starting drops a press and draws no menu, so the control is
 * pressed again, at most once a second, only while no menu is drawn and its expanded state says closed, or said open
 * already before the first press (stale, with no menu behind it): a menu it opened is never toggled shut. A
 * control the page replaced is resolved again. The failure says what the control reported, how often it was pressed
 * and over how long, and what the page's menus listed. `opened.menu` records whether a menu is open for this step to
 * close (see dismissMenu): its read succeeded, a menu was drawn after its press, or the control reads open since the
 * press (and did not read open, stale, before it). A read after the press is told so
 * (`{ afterPress: true }`), so it can tell a menu this step opened from one the page already showed. A menu that opens
 * on a view of its own shows what `read` reads once its `view` entry is pressed (chatgpt.com's "Select model"): the
 * entry is pressed once, where the menu shows it and `read` reads nothing yet.
 */
async function openMenu(resolveControl, read, environment, label, { closePopups, opened = {}, view } = {}) {
  let control = resolveControl();
  const shown = attempt(read);
  if (shown.done) {
    opened.menu = true;
    return shown.value;
  }
  if (isMenuEntry(control)) return openSubmenu(control, read, environment, label, { closePopups, opened });
  // The menu entries the page draws before the press belong to no menu it opens.
  const before = new Set(renderedMatches(environment, MENU_ENTRIES));
  const stale = control.getAttribute?.('aria-expanded') === 'true' && !menuDrawn(control, environment, before);
  const reported = [];
  const startedAt = currentTime(environment);
  let presses = 0;
  let pressedAt = -Infinity;
  const press = async () => {
    await pressTarget(control, environment, label, { closePopups });
    presses += 1;
    pressedAt = currentTime(environment);
  };
  let viewed = false;
  const showView = async () => {
    const toggle = view !== undefined && !viewed && timeLeft(environment) > 0 ? shownElement(view, environment) : undefined;
    if (!toggle) return false;
    viewed = true;
    opened.menu = true;
    await pressTarget(toggle, environment, `${label}'s view`, { closePopups });
    return true;
  };
  // A menu already open on a view of its own is shown its list by its view entry, never by its control, which would
  // shut it. An operation already out of time presses nothing (see pressTarget): the check below then says so.
  if (!await showView() && timeLeft(environment) > 0) await press();
  for (let check = 1; ; check += 1) {
    const result = attempt(() => read({ afterPress: true }));
    if (result.done) {
      opened.menu = true;
      return result.value;
    }
    if (await showView()) continue;
    // The page may replace a pressed control while drawing its menu: the retired node no longer describes that menu.
    if (control.isConnected === false) {
      control = resolveControl();
      reported.length = 0;
    }
    const expanded = control.getAttribute?.('aria-expanded') ?? 'unreported';
    if (reported.at(-1) !== expanded) reported.push(expanded);
    const now = currentTime(environment);
    const outOfTime = timeLeft(environment) <= 0;
    const drawn = menuDrawn(control, environment, before);
    // A control that reads open since its press (not stale) opened a menu, even one that draws no entry.
    if (drawn || (expanded === 'true' && !stale)) opened.menu = true;
    if (check >= MENU_CHECKS || now - startedAt >= MENU_PATIENCE_MS || outOfTime) {
      throw new Error(`${result.error.message} (menu expanded: ${reported.join(' then ')}${
        stale ? ' (stale before the first press)' : ''}, ${presses} press${presses === 1 ? '' : 'es'} over ${
        Math.floor((now - startedAt) / 1_000)} s${outOfTime ? ', out of time' : ''}${drawn ? ', its menu drawn' : ''}, ${
        pageState(environment)}${expanded === 'true' || drawn ? `, menu items: ${menuItems(control, environment)}` : ''})`);
    }
    // A control that reports nothing (Kimi's) is never pressed again: its menu may be drawn without menu roles.
    if (!drawn && (expanded === 'false' || stale) && now - pressedAt >= REPRESS_MS) await press();
    else await environment.wait(Math.max(0, Math.min(POLL_MS, timeLeft(environment))));
  }
}

/**
 * Opens a menu entry's own menu as a person does, each way verified before the next is tried, within a moment each:
 * the pointer resting on it (Kimi's More models opens so, never on a press: 2026-11-17), then a press, then ArrowRight
 * to the entry the press focused (Gemini's More tools menuitem opened so: 2026-11-20). No contract says which. A
 * popup over the entry is closed only where `closePopups` allows (see pressTarget); a read that succeeds is recorded
 * in `opened`, as openMenu records it.
 */
async function openSubmenu(entry, read, environment, label, { closePopups, opened = {} } = {}) {
  const before = new Set(renderedMatches(environment, OPTION_ENTRIES));
  let result = attempt(read);
  for (const step of [
    () => hoverOver(entry, environment, label, { closePopups }),
    () => pressTarget(entry, environment, label, { closePopups }),
    () => sendKey(environment, 'ArrowRight'),
  ]) {
    if (result.done) break;
    await step();
    await until(environment, () => (result = attempt(read)).done, SUBMENU_STEP_MS);
  }
  if (result.done) {
    opened.menu = true;
    return result.value;
  }
  // A menu the entry opened that holds no such option says what it lists, so a recurrence tells it from one that
  // never opened: the menu the entry names as its own, else what the page drew since the entry was first read.
  const own = submenuOf(entry);
  const listed = own ? renderedMatches(environment, `${own} :is(${MENU_ITEMS}, ${PRESSABLE})`)
    : drawnSince(environment, before);
  const how = listed.length > 0
    ? `tried the pointer, a press and ArrowRight, its menu drawn, menu items: ${
      listed.map((item) => `"${primaryName(item)}"`).join(', ')}`
    : 'did not open on the pointer, a press or ArrowRight';
  throw new Error(`${result.error.message} (${label}'s menu ${how}, ${pageState(environment)})`);
}

/** What `read` returns, or why it could not. */
function attempt(read) {
  try {
    return { done: true, value: read() };
  } catch (error) {
    return { done: false, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

/** Whether a control is an entry of a menu, whose own menu opens as a submenu does (see openSubmenu). */
function isMenuEntry(control) {
  return control.matches?.(MENU_ITEMS) === true || Boolean(control.parentElement?.closest?.('[role="menu"]'));
}

/**
 * Whether the page draws a menu: the one a control names as its own (aria-controls) renders an entry or something to
 * press, or the page renders a menu entry it did not draw `before`. A closed menu a page keeps in place, not rendered
 * (Gemini's popovers), draws none.
 */
function menuDrawn(control, environment, before) {
  const menu = control.getAttribute?.('aria-controls');
  return (Boolean(menu) &&
    renderedMatches(environment, `[id=${JSON.stringify(menu)}] :is(${MENU_ITEMS}, ${PRESSABLE})`).length > 0) ||
    renderedMatches(environment, MENU_ENTRIES).some((entry) => !before.has(entry));
}

/**
 * The names of the menu entries the page renders, every one, so a menu that changed says what it lists now. A page
 * whose menu entries carry no menu role draws the menu in a layer of its own beside the one holding its button, so
 * with none, what can be pressed outside the button's layer is listed, named as such: a button whose menu draws
 * nothing reports open as well. An entry the page shows disabled is marked as such, and beside the button's layer is
 * listed though it takes no press.
 */
function menuItems(button, environment) {
  const named = (element) => `"${primaryName(element)}"${element.matches?.(DISABLED) ? ' (disabled)' : ''}`;
  const names = (elements) => elements.map(named).join(', ');
  const roled = renderedMatches(environment, MENU_ITEMS);
  if (roled.length > 0) return names(roled);
  const layer = button.closest?.('body > *');
  const beside = layer
    ? renderedMatches(environment, `${PRESSABLE}, ${DISABLED}`).filter((element) => !layer.contains(element)) : [];
  return beside.length > 0 ? `none; pressable outside its button's layer: ${names(beside)}` : 'none';
}

/**
 * A setting chosen from a menu needs the menu open first, and its options render after the press returns. Each control
 * a setting names opens (see openMenu) until the next one shows; an option the page already shows (chatgpt.com's Work,
 * beside the "+" menu that holds its Deep research) is pressed without opening the menu. Every option, in a menu or
 * shown directly, is then pressed once and
 * waited for until the page shows it chosen (see pressOptionUntilShown). A create chooses every setting it names. A
 * bound chat sets again only what the account keeps across chats, and, before a turn (`turn`), what the page picks for
 * one message only (`perMessage`), so a setting its chat keeps is never changed there.
 * A pinned model its opened menu no longer lists is refused at model_gone (see listedOption), the menu closed and
 * nothing in it pressed. The operation's own check then verifies every setting and chooses nothing. Returns why this
 * step stopped, for that check's failure (see selectSettingsStaged for where).
 */
export async function selectSettings(profile, environment, wanted, creating, turn = false) {
  return (await selectSettingsStaged(profile, environment, wanted, creating, turn))?.failure;
}

/**
 * selectSettings, answering where its step stopped as well as why: `{ failure, stage }`, the stage its error carries
 * (see StageError; none for a step that names none), or undefined where it did not stop. A model no longer offered
 * also answers the names its menu offered instead, for the modes a check reads that menu for (`offeredModels`, see
 * menuModes), read as a check reads a menu.
 */
export async function selectSettingsStaged(profile, environment, wanted, creating, turn = false) {
  // A pick the page did not take is named once every setting after it was chosen too (see pressOptionUntilShown).
  let untaken;
  try {
    for (const name of profile.selection.order ?? SETTING_NAMES) {
      const descriptor = profile.selection[name];
      const action = descriptor?.options?.[wanted[name]];
      const chosen = () => readCanonicalSettingIfPresent(descriptor, environment) === wanted[name];
      const again = descriptor?.scope === 'account' || (turn && pickedPerMessage(descriptor, wanted[name]));
      if (wanted[name] === 'provider_default' || !action || (!creating && !again) || chosen()) continue;
      // A value picked from within another (`within`: Deep research within ChatGPT's Chat) has that one chosen first
      // where the page shows a different value; a page that shows none (a bound conversation) is left as it is.
      const base = descriptor.within?.[wanted[name]];
      const showing = base === undefined ? undefined : readCanonicalSettingIfPresent(descriptor, environment);
      if (showing !== undefined && showing !== base) {
        await resolveWhenShown(descriptor.options[base], environment, `${name} option`);
        await pressOptionUntilShown(descriptor.options[base],
          () => readCanonicalSettingIfPresent(descriptor, environment) === base, environment, name, descriptor);
      }
      if (descriptor.prepare && !shown(action, environment)) {
        await resolveWhenShown(descriptor.prepare[0], environment, `${name} prepare control`);
        for (let at = 0; at < descriptor.prepare.length - 1; at += 1) {
          const target = descriptor.prepare[at];
          const next = descriptor.prepare[at + 1];
          await openMenu(() => resolveTarget(target, environment, `${name} prepare control`),
            () => resolveTarget(next, environment, `${name} prepare control`), environment, `${name} prepare control`);
        }
        const control = () => resolveTarget(descriptor.prepare.at(-1), environment, `${name} prepare control`);
        // The entries its list shows before this step presses anything belong to no menu this step opens, nor does
        // anything drawn in its control's own layer (see menuEntries).
        const before = {
          listed: new Set(descriptor.list ? renderedMatches(environment, descriptor.list.selector) : []),
          drawn: new Set(renderedMatches(environment, OPTION_ENTRIES)),
          layer: shownElement(descriptor.prepare.at(-1), environment)?.closest?.('body > *') ?? undefined,
        };
        const option = await openMenu(control,
          (read) => (chosen() ? null : menuParent(action, descriptor, environment) ?? listedOption(action, descriptor,
            environment, name, read?.afterPress ? before : undefined)), environment, `${name} prepare control`,
          { view: descriptor.list?.view });
        if (option === null) continue;
        if (option.byName || option.submenus) {
          const entry = option.byName ?? await optionInSubmenus(action, option.submenus, before, environment, name);
          const note = await pressOptionUntilShown(entry, chosen, environment, name, descriptor);
          untaken ??= note;
          continue;
        }
        if (option.gone) {
          const modes = menuModes(profile, environment);
          await dismissMenu(control, environment, { menu: true });
          const offered = isOfferedModelNames(option.offered) && modes.length > 0
            ? { offeredModels: Object.fromEntries(modes.map((mode) => [mode, option.offered])) } : {};
          return { failure: `model "${action.accessibleName}" is no longer offered: its menu lists ${
            option.gone.map((listed) => `"${listed}"`).join(', ')}`, stage: 'model_gone', ...offered };
        }
      }
      const entry = await submenuEntry(action, descriptor, environment, name);
      const note = await pressOptionUntilShown(entry, chosen, environment, name, descriptor);
      untaken ??= note;
    }
    return untaken === undefined ? undefined : { failure: untaken };
  } catch (error) {
    return { failure: error instanceof Error ? error.message : String(error), stage: stageOfError(error) };
  }
}

/**
 * The option a menu shows. Read after this step's press (`before`, what the page drew before it: `listed`, the
 * list's entries, `drawn`, every entry, and `layer`, its control's), an option its markup no longer finds is the one
 * entry the menu drew since, named exactly as it wants (`byName`; see drawnOption), so a layout change alone never
 * loses it. A model menu whose newly drawn entries name none so and open no submenu that could hold it no longer
 * offers that model: what it lists is returned as `gone`, and nothing in it is pressed; a similar name is another model
 * ("GPT-5.5" is not "GPT-5.5 Pro"). Any other menu that drew entries opening menus of their own returns them
 * (`submenus`), to be searched (see optionInSubmenus). A menu the page already showed is never read so.
 * Anything else not shown yet is thrown, for openMenu to read again.
 */
function listedOption(action, descriptor, environment, name, before) {
  try {
    return resolveTarget(action, environment, `${name} option`);
  } catch (error) {
    if (!before) throw error;
    const byName = drawnOption(action, environment, before);
    if (byName) return { byName };
    const entries = name === 'model' && descriptor.list
      ? renderedMatches(environment, descriptor.list.selector).filter((entry) => !before.listed.has(entry)) : [];
    if (entries.length > 0 && !entries.some(submenuOf) && namedMatches(action, entries).length === 0) {
      return { gone: entries.map((entry) => entryName(entry, descriptor.list.name)),
        offered: offeredNames(descriptor.list, environment, entries) };
    }
    const submenus = action.accessibleName ? menuEntries(environment, before).filter(opensMenu) : [];
    if (submenus.length > 0) return { submenus };
    throw error;
  }
}

/** The entries the page renders that it did not render `before`. */
function drawnSince(environment, before) {
  return renderedMatches(environment, OPTION_ENTRIES).filter((entry) => !before.has(entry));
}

/**
 * The entries a menu opened since `before` drew: those with a menu role, and what can be pressed outside its control's
 * layer (the layer a menu without menu roles is drawn in; see menuItems). What the page draws in the control's own
 * layer meanwhile (a sidebar, the control drawn again) is no menu's.
 */
function menuEntries(environment, before) {
  return drawnSince(environment, before.drawn).filter((entry) => entry.matches?.(MENU_ITEMS) ||
    (before.layer !== undefined && !before.layer.contains(entry)));
}

/** The one entry of the menu named exactly as the option wants (see namedMatches); none where several are. */
function drawnOption(action, environment, before) {
  const named = action.accessibleName ? namedMatches(action, menuEntries(environment, before)) : [];
  return named.length === 1 ? named[0] : undefined;
}

/** Whether an entry says it opens a menu of its own. */
function opensMenu(entry) {
  return entry.getAttribute?.('aria-haspopup') === 'menu';
}

/**
 * The option in the menu one of `submenus` opens, each opened as a person opens one (see openSubmenu) and read as
 * the menu step reads its own (see drawnOption). An option in none fails, saying what the menu and each submenu listed.
 */
async function optionInSubmenus(action, submenus, before, environment, name) {
  const listed = menuEntries(environment, before).map((entry) => `"${primaryName(entry)}"`).join(', ');
  const missed = [];
  for (const entry of submenus) {
    try {
      return await openSubmenu(entry, () => {
        const option = drawnOption(action, environment, before);
        if (!option) throw new Error(`"${primaryName(entry)}" lists no ${name} option "${action.accessibleName}"`);
        return option;
      }, environment, `${name} submenu entry`);
    } catch (error) {
      if (stageOfError(error)) throw error;
      missed.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new Error(`${name} option "${action.accessibleName}" is in no menu: its menu lists ${listed}; ${
    missed.join('; ')}`);
}

/**
 * The entry to press for an option: the option itself, or its entry in the submenu a menu entry opens (Kimi's K3,
 * under More models; see openSubmenu), found there as withSubmenus reads it.
 */
async function submenuEntry(action, descriptor, environment, name) {
  const parent = menuParent(action, descriptor, environment);
  if (!parent) return action;
  const option = { selector: submenuItems(parent), accessibleName: action.accessibleName,
    ...action.name ? { name: action.name } : {} };
  await openSubmenu(parent, () => resolveTarget(option, environment, `${name} submenu option`), environment,
    `${name} submenu entry`);
  return option;
}

/**
 * The menu entry whose submenu holds the option: the option's own entry where it opens one, else, once the menu has
 * drawn entries of its own, the entry that opens a submenu. Undefined where the option is pressed itself.
 */
function menuParent(action, descriptor, environment) {
  const option = shownElement(action, environment);
  if (option) return submenuOf(option) ? option : undefined;
  const entries = descriptor.list ? renderedMatches(environment, descriptor.list.selector) : [];
  const parents = entries.filter(submenuOf);
  return parents.length > 0 && parents.length < entries.length ? parents[0] : undefined;
}

/** The selector of the menu an entry opens of its own (aria-haspopup="menu", aria-controls), or null. */
function submenuOf(element) {
  const menu = element.getAttribute?.('aria-haspopup') === 'menu' ? element.getAttribute('aria-controls') : null;
  return menu ? `[id=${JSON.stringify(menu)}]` : null;
}

function submenuItems(entry) {
  return `${submenuOf(entry)} :is(${MENU_ITEMS})`;
}

/**
 * The models a model menu offers: its entries' names, and those of each submenu an entry opens (Kimi's More models,
 * which names its model only while that model is current), read once the entry's own menu opens (see openSubmenu).
 */
async function withSubmenus(list, environment, offered) {
  const names = [...offered];
  for (const entry of renderedMatches(environment, list.selector).filter(submenuOf)) {
    const items = { ...list, selector: submenuItems(entry) };
    const listed = await openSubmenu(entry, () => {
      const found = offeredNames(items, environment);
      if (found.length === 0) throw new Error('model submenu lists no model');
      return found;
    }, environment, 'model submenu entry');
    for (const name of listed) if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** Whether a setting's value is picked into the composer for one message only, so each turn picks it again. */
export function pickedPerMessage(descriptor, value) {
  return descriptor?.perMessage?.includes(value) === true;
}

function shown(target, environment) {
  return shownElement(target, environment) !== undefined;
}

function shownElement(target, environment) {
  try {
    return resolveTarget(target, environment, 'option');
  } catch {
    return undefined;
  }
}

/**
 * Presses a setting's option once and waits until the page shows it chosen. A page can show the choice only after the
 * press returns: a toggle (DeepSeek's Search) re-renders, and a tool chosen from a menu (Gemini's Deep research) shows
 * its chip once the menu has closed. A second press would switch either back, so a choice still not shown is left to
 * the operation's check. A setting the page names only as its menu's checked entry never shows here, so its press
 * waits out MENU_PRESSES' time before that entry is read (see readMarkedSettings). A model control that still names
 * another model the menu offers may say the page did not take the pick, or only that it draws it late: that is
 * answered, naming the model shown, and the settings after it are still chosen, so the operation's check decides.
 */
async function pressOptionUntilShown(action, chosen, environment, name, descriptor) {
  await activate(action, environment, `${name} option`);
  const taken = await pollUntil(environment, MENU_PRESSES.polls, MENU_PRESSES.pollMs, chosen);
  if (taken || name !== 'model') return undefined;
  const shown = readShownName(descriptor, environment);
  return shown === undefined ? undefined
    : `model option "${action.accessibleName}" was pressed, but the page shows model "${shown}"`;
}

/** The offered model a model control names, as its page shows it; undefined where it names none (see canonicalValue). */
function readShownName(descriptor, environment) {
  try {
    const value = readCanonicalSettingIfPresent(descriptor, environment);
    if (value === undefined || value === null) return undefined;
    return Object.keys(descriptor.values ?? {}).find((shown) => descriptor.values[shown] === value) ?? value;
  } catch {
    return undefined;
  }
}

/**
 * A page can name a setting only as the entry its menu marks as chosen, and that menu opens only on a primary press
 * and lists its entries after the press returns (chatgpt.com's model menu does). Before an operation checks such a
 * setting against the one it names, the menu is pressed until it lists something, the marked entries' names are read,
 * and the menu is closed. Nothing is chosen. Returns those names by setting, for the operation's checks, which never
 * press anything; a menu that could not be read leaves its setting unobserved.
 */
export async function readMarkedSettings(profile, environment, wanted) {
  const marked = {};
  for (const name of ['model', 'effort']) {
    const descriptor = profile.selection[name];
    if (!descriptor?.list?.checked || wanted[name] === 'provider_default') continue;
    try {
      if (readCanonicalSettingIfPresent(descriptor, environment) === wanted[name]) continue;
      marked[name] = await readMenu(descriptor, environment, `${name} prepare control`, () => {
        if (renderedMatches(environment, descriptor.list.selector).length === 0) {
          throw new Error('setting menu lists nothing');
        }
        return renderedMatches(environment, descriptor.list.checked).map((entry) => entryName(entry, descriptor.list.name));
      });
    } catch {
      // The operation's check names the setting it could not verify.
    }
  }
  return marked;
}

/**
 * The modes whose models the model menu shown now lists: the mode the page shows, and, where a session's model is
 * chosen before its mode (`selection.order` names the model first), each mode its mode control chooses, since each of
 * those is chosen on a page whose menu lists these same models. None where the page shows no one mode.
 */
function menuModes(profile, environment) {
  let shown;
  try {
    shown = readCanonicalSettingIfPresent(profile.selection.nativeMode, environment);
  } catch {
    return [];
  }
  if (shown === undefined) return [];
  const order = profile.selection.order ?? SETTING_NAMES;
  const model = order.indexOf('model');
  const modelFirst = model !== -1 && model < order.indexOf('nativeMode');
  return [...new Set([shown, ...modelFirst ? Object.keys(profile.selection.nativeMode?.options ?? {}) : []])];
}

/**
 * What the page's model menu offers, by each mode it lists the models of (see menuModes), read only on the provider's
 * own page: each entry by its own name, with nothing chosen. Entries the list ignores, and page text that is not a
 * short one-line name, are left out. A menu that could not be read, or that names no model, is those modes' `unread`
 * and why, so a reader keeps what it knew of them. A profile that declares no such list, or a page that shows no one
 * mode, answers nothing.
 */
export async function readModelMenu(profile, environment) {
  const descriptor = profile.selection.model;
  if (!descriptor?.list || new URL(environment.href).origin !== profile.providerOrigin) return {};
  const modes = menuModes(profile, environment);
  if (modes.length === 0) return {};
  const forEach = (models) => Object.fromEntries(modes.map((mode) => [mode, models]));
  try {
    return forEach(await readMenu(descriptor, environment, 'model prepare control', () => {
      const offered = offeredNames(descriptor.list, environment);
      if (offered.length === 0) throw new Error('model menu lists no model');
      return offered;
    }, (offered) => withSubmenus(descriptor.list, environment, offered)));
  } catch (error) {
    return forEach({ unread: outcomeDetail('model menu was not read', error) });
  }
}

/**
 * Opens a menu by its one prepare control until `read` returns what it lists (see openMenu), reads what `readOpen`
 * adds while the menu is open, then closes it.
 */
async function readMenu(descriptor, environment, label, read, readOpen = (listed) => listed) {
  const button = () => resolveTarget(descriptor.prepare[0], environment, label);
  const opened = {};
  let failure;
  try {
    await resolveWhenShown(descriptor.prepare[0], environment, label);
    return await readOpen(await openMenu(button, read, environment, label, { opened, view: descriptor.list?.view }));
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await dismissMenu(button, environment, opened, failure);
  }
}

/**
 * A menu's cleanup is Escape, sent only where this step opened a menu (`opened.menu`, see openMenu), never after a
 * press stopped by something drawn over its control (nothing is pressed on that failure), and only while its button
 * is still the one control. It never replaces the original read failure.
 */
async function dismissMenu(resolveButton, environment, opened, failure) {
  if (!opened.menu || String(failure?.stage).startsWith('obstructed')) return;
  try {
    resolveButton();
    // Past the deadline it is sent without waiting (see sendKeyNow), so the answer is not held past the worker's margin.
    if (timeLeft(environment) > 0) await sendKey(environment, 'Escape');
    else sendKeyNow(environment, 'Escape');
  } catch {
    // The menu's read already answered.
  }
}

/**
 * The model names a menu's `entries` (by default all it shows) offer, read as an identify reads them. An entry that
 * shows the list's `unavailable` words, in its text or in a note to assistive technology, is one the account's plan
 * cannot pick, and is none.
 */
function offeredNames(list, environment, entries = renderedMatches(environment, list.selector)) {
  const ignored = new Set((list.ignore ?? []).map(normalizedName));
  const names = [];
  for (const element of entries) {
    if (list.unavailable && flatText(element.textContent).includes(flatText(list.unavailable))) continue;
    const name = entryName(element, list.name);
    if (validOfferedModelName(name) && !ignored.has(normalizedName(name)) && !names.includes(name)) names.push(name);
  }
  return names;
}

/** Text in one case and with single spaces, to find words in an entry's text and notes alike. */
const flatText = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** A control the page renders a moment late is waited for, within MENU_PRESSES' time; one still not shown fails. */
async function resolveWhenShown(target, environment, label) {
  const shown = () => {
    try {
      return Boolean(resolveTarget(target, environment, label));
    } catch {
      return false;
    }
  };
  await pollUntil(environment, MENU_PRESSES.polls, MENU_PRESSES.pollMs, shown);
  return resolveTarget(target, environment, label);
}

/** Presses a control the page shows, once (see pressTarget). */
function activate(target, environment, label) {
  return pressTarget(target, environment, label);
}
