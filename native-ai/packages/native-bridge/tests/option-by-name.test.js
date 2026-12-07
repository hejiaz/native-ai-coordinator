import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { selectSettings } from '../extension/page-open.js';
import { PROVIDER_CONTRACTS } from '../extension/provider-contracts.js';
import { resolveSurfaceProfile } from '../extension/surface-contract.js';
import { ADDED, plusMenuVariant } from './fixtures/chatgpt-plus-menu-variants.js';
import { pageEnvironment } from './page-environment.js';

const captured = readFileSync(new URL('./fixtures/chatgpt-conversation-plus-menu.html', import.meta.url), 'utf8');
const contract = PROVIDER_CONTRACTS.find(({ providerId }) => providerId === 'openai').contract;
const profile = resolveSurfaceProfile(contract, { browserProfileId: 'owner', nativeModeId: 'deep_research' });
const MENTION = '<span contenteditable="false" app-mention-path="app://connector_openai_deep_research">Deep research' +
  '</span>';

/**
 * The kept ChatGPT conversation whose "+" button draws `variant`'s menu at the first wait after its press, as the page
 * draws it after the press returns; a "More" entry draws its own menu at the first wait after the pointer reaches it.
 * Deep research, clicked, puts its mention in the composer. The page's clock moves with each wait. `waits` delays the
 * menu by that many waits; `pressed` runs on the "+" button's press, for what the page draws beside its menu. `mode`
 * draws a new chat's "Composer mode" group with that mode pressed, a press on the other taking it; the "+" menu of a
 * page in Work lists no Deep research (`absent`), as the 2026-12-02 and 2026-12-04 failures listed.
 */
function changedMenu(variant, aside = '', { waits = 1, pressed, mode } = {}) {
  const { menu, submenu } = plusMenuVariant(captured, variant);
  const group = mode === undefined ? '' : '<div role="group" aria-label="Composer mode">' +
    ['Chat', 'Work'].map((name) => `<button aria-pressed="${name === mode}">${name}</button>`).join('') + '</div>';
  const environment = pageEnvironment(`<html><body><div>${group}${captured}</div>${aside}</body></html>`,
    'https://chatgpt.com/');
  const document = environment.documentElement.ownerDocument;
  const pressedMode = () => document.querySelector('[aria-label="Composer mode"] [aria-pressed="true"]')?.textContent;
  for (const button of document.querySelectorAll('[aria-label="Composer mode"] button')) {
    button.addEventListener('click', () => {
      for (const other of button.parentElement.children) other.setAttribute('aria-pressed', String(other === button));
    });
  }
  const page = { picked: 0, submenus: 0 };
  const due = [];
  let now = 1_000;
  let waited = 0;
  const later = (draw, after = 1) => due.push({ at: waited + after, draw });
  const plus = document.querySelector('form button[aria-label="Add files and more"]');
  plus.addEventListener('pointerdown', () => {
    plus.setAttribute('aria-expanded', 'true');
    pressed?.(document, plus);
    const drawn = pressedMode() === 'Work' ? plusMenuVariant(captured, 'absent').menu : menu;
    later(() => document.body.insertAdjacentHTML('beforeend', `<div>${drawn}</div>`), waits);
  });
  document.addEventListener('pointerover', (event) => {
    if (!event.target.closest?.('[data-more]') || page.submenus > 0) return;
    page.submenus += 1;
    later(() => document.body.insertAdjacentHTML('beforeend', `<div>${submenu}</div>`));
  });
  document.addEventListener('click', (event) => {
    const row = event.target.closest?.('button');
    if (!row || row.closest('form') || !row.textContent.startsWith('Deep research')) return;
    page.picked += 1;
    document.querySelector('.ProseMirror').innerHTML = MENTION;
  });
  Object.assign(environment, {
    nowMs: () => now,
    wait: async (ms) => {
      now += ms;
      waited += 1;
      for (const { draw } of due.filter(({ at }) => at <= waited)) draw();
      due.splice(0, due.length, ...due.filter(({ at }) => at > waited));
    },
  });
  return { environment, page };
}

for (const [variant, how] of [['unmarked', 'without its plugin attribute'],
  ['lower', 'without its plugin attribute, below six new entries'],
  ['more', 'behind a "More" entry that opens its own menu on the pointer']]) {
  test(`ChatGPT's Deep research is chosen by its name from a changed "+" menu: ${how}`, async () => {
    const { environment, page } = changedMenu(variant);
    assert.equal(await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true), undefined);
    assert.equal(page.picked, 1, 'Deep research is clicked once');
    assert.ok(environment.documentElement.ownerDocument.querySelector('.ProseMirror [app-mention-path]'));
  });
}

// chatgpt.com opens a new chat in the mode the account chose last, and Deep research is a plugin of Chat: a new chat
// that opens in Work shows a "+" menu without it (seen 2026-12-04, after Work steps on the same account).
test('a new ChatGPT chat that opens in Work is put in Chat before Deep research is chosen from its "+" menu',
  async () => {
    const { environment, page } = changedMenu('unmarked', '', { mode: 'Work' });
    assert.equal(await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true), undefined);
    assert.equal(page.picked, 1, 'Deep research is clicked once');
    const document = environment.documentElement.ownerDocument;
    assert.equal(document.querySelector('[aria-label="Composer mode"] [aria-pressed="true"]').textContent, 'Chat');
    assert.ok(document.querySelector('.ProseMirror [app-mention-path]'));
  });

test('a new ChatGPT chat already in Chat has Deep research chosen with no mode pressed', async () => {
  const { environment, page } = changedMenu('unmarked', '', { mode: 'Chat' });
  const document = environment.documentElement.ownerDocument;
  let modePresses = 0;
  for (const button of document.querySelectorAll('[aria-label="Composer mode"] button')) {
    button.addEventListener('click', () => { modePresses += 1; });
  }
  assert.equal(await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true), undefined);
  assert.equal(page.picked, 1);
  assert.equal(modePresses, 0);
});

test('a "+" menu that offers no Deep research fails unsent, naming every entry it listed, past ten', async () => {
  const { environment, page } = changedMenu('absent');
  const failure = await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true);
  assert.equal(page.picked, 0);
  // linkedom ends a text node at an entity, so "Add photos & files" reads as its first part here.
  assert.match(failure, new RegExp(`menu items: none; pressable outside its button's layer: "Add photos", "Add from ` +
    `library", "Create image", "Add browser tabs", "Web search", ${ADDED.map((name) => `"${name}"`).join(', ')}\\)$`));
});

test('a "+" menu whose "More" menu holds no Deep research fails unsent, naming what both menus listed', async () => {
  const { environment, page } = changedMenu('absentMore');
  const failure = await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true);
  assert.equal(page.picked, 0);
  assert.equal(page.submenus, 1, 'its "More" menu is opened');
  assert.match(failure, new RegExp(`menu items: ${ADDED.slice(0, 3).map((name) => `"${name}"`).join(', ')}`));
  assert.match(failure, /its menu lists "Add photos", "Add from library", "Create image", "Add browser tabs", "Web search", "More"/);
});

test('what the page showed before the menu was pressed is never taken for its option, though named alike',
  async () => {
    const { environment, page } = changedMenu('absent', '<nav><a href="/deep-research">Deep research</a></nav>');
    const document = environment.documentElement.ownerDocument;
    let followed = 0;
    document.querySelector('nav a').addEventListener('click', () => { followed += 1; });
    const failure = await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true);
    assert.match(failure, /nativeMode option must resolve to one element/);
    assert.equal(followed, 0);
    assert.equal(page.picked, 0);
  });

/** Counts every pointer and press reaching `element`. */
function touches(element) {
  const seen = { hovered: 0, pressed: 0 };
  element.addEventListener('pointerover', () => { seen.hovered += 1; });
  element.addEventListener('pointerdown', () => { seen.pressed += 1; });
  return seen;
}

test('a menu button the page draws beside a loading menu is never opened as its submenu', async () => {
  let options;
  const { environment, page } = changedMenu('unmarked', '', { waits: 8, pressed: (document, plus) => {
    plus.setAttribute('aria-haspopup', 'menu');
    plus.closest('form').insertAdjacentHTML('afterend',
      '<nav><button aria-haspopup="menu" aria-label="Open conversation options"></button></nav>');
    options = touches(document.querySelector('nav button'));
  } });
  assert.equal(await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true), undefined);
  assert.deepEqual(options, { hovered: 0, pressed: 0 });
  assert.equal(page.picked, 1);
});

test('a "+" button the page draws again while its menu loads is never pressed as a submenu entry', async () => {
  let replacement;
  const { environment, page } = changedMenu('unmarked', '', { waits: 8, pressed: (document, plus) => {
    replacement = plus.cloneNode(true);
    replacement.setAttribute('aria-haspopup', 'menu');
    plus.replaceWith(replacement);
    replacement.seen = touches(replacement);
  } });
  assert.equal(await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true), undefined);
  assert.deepEqual(replacement.seen, { hovered: 0, pressed: 0 });
  assert.equal(page.picked, 1);
});

test('a menu entry that says only that it opens a popup (a dialog, a file picker) is never opened as a submenu',
  async () => {
    const { environment, page } = changedMenu('absent');
    const document = environment.documentElement.ownerDocument;
    // The kept menu's "Add from library" opens the library dialog; marked here as a page may mark it, once drawn.
    let library;
    const wait = environment.wait;
    environment.wait = async (ms) => {
      await wait(ms);
      const row = [...document.querySelectorAll('[data-mention-section-items] button')]
        .find((button) => button.textContent.startsWith('Add from library'));
      if (!row || library) return;
      row.setAttribute('aria-haspopup', 'true');
      library = touches(row);
    };
    const failure = await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true);
    assert.match(failure, /nativeMode option must resolve to one element/);
    assert.deepEqual(library, { hovered: 0, pressed: 0 });
    assert.equal(page.picked, 0);
  });

test('a menu drawn inside its button\'s own layer offers its option by name when the option is a menu item',
  async () => {
    // As Gemini draws "More tools"' menu into the layer that holds the control opening it.
    const { environment, page } = changedMenu('absent', '', { pressed: (document, plus) => {
      plus.closest('form').insertAdjacentHTML('afterend',
        '<div role="menu"><button role="menuitem">Deep research</button></div>');
    } });
    assert.equal(await selectSettings(profile, environment, { nativeMode: 'deep_research' }, true), undefined);
    assert.equal(page.picked, 1);
  });

// A new chat opens in either mode (the account's last), and every create ends in the mode it wants: Chat and Work by
// pressing that tab, Deep research by pressing Chat and then its "+" entry. A tab already pressed is not pressed again.
for (const start of ['Chat', 'Work']) {
  for (const [wanted, tab] of [['chat', 'Chat'], ['work', 'Work'], ['deep_research', 'Chat']]) {
    test(`a new ChatGPT chat that opens in ${start} is created in ${wanted}`, async () => {
      const { environment, page } = changedMenu('unmarked', '', { mode: start });
      const document = environment.documentElement.ownerDocument;
      const presses = [];
      for (const button of document.querySelectorAll('[aria-label="Composer mode"] button')) {
        button.addEventListener('click', () => { presses.push(button.textContent); });
      }
      const wantedProfile = resolveSurfaceProfile(contract, { browserProfileId: 'owner', nativeModeId: wanted });
      assert.equal(await selectSettings(wantedProfile, environment, { nativeMode: wanted }, true), undefined);
      assert.equal(document.querySelector('[aria-label="Composer mode"] [aria-pressed="true"]').textContent, tab);
      assert.deepEqual(presses, start === tab ? [] : [tab]);
      assert.equal(page.picked, wanted === 'deep_research' ? 1 : 0);
    });
  }
}
