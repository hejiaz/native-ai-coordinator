import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { offeredModelId } from '../../extension/protocol-contract.js';
import { startBridge } from './harness/bridge.js';
import { NOT_RUN, until } from './harness/chrome.js';
import { OWNER, PROVIDERS, modelMenuOf, pageOf } from './pages/providers.js';
import { closedPageLog, identifyAt, mutant, openChat, pageLog, providerAt, surfaceClient } from './pages/turns.js';

// A create that chooses a model, on every provider's fixture page in real Chrome (popups, tabs and models on
// chatgpt.com's), under the changes a provider's page goes through without notice: its layout, its timing, its menus'
// state, its window's width, its models, its popups and the tabs it opens. Each
// variation either works or fails at a named stage, and in every one no press reaches anything but the control meant,
// and no press, hover or key is an event the extension's script dispatched (the page reads each one's isTrusted).

const MODEL_MENU = (entries) => ({ model: { checked: 'Latest', entries: entries.map((name) => ({ name })) } });
const OFFERED = ['Latest', 'GPT-5.6 Sol', 'GPT-5.5'];
const PROMO = '<html><body><p>Promo</p></body></html>';

async function createOnModel(t, behaviour, { extension, entries = OFFERED } = {}) {
  const bridge = await startBridge(t, {
    ...extension ? { extension } : {},
    pageFor: ({ host, path }) => {
      if (providerAt(host) !== 'openai') return undefined;
      return path?.startsWith('/promo') || path?.startsWith('/log') ? PROMO
        : pageOf('openai', { behaviour: { menuDelayMs: 150, menus: MODEL_MENU(entries), ...behaviour } });
    },
  });
  const client = surfaceClient(bridge, 'openai', { nativeModeId: 'chat', modelId: 'gpt-5-5', offered: OFFERED });
  const created = await openChat(client).catch((error) => ({ error }));
  const pages = (await bridge.browser.targets()).filter(({ type, url }) => type === 'page' && URL.canParse(url) &&
    new URL(url).origin === 'https://chatgpt.com');
  const app = pages.find(({ url }) => !new URL(url).pathname.startsWith('/promo'));
  // A refused create closes the tab it took; its page kept its log in the origin's storage.
  const log = app ? await bridge.browser.inTarget(app.targetId, 'window.fixtureLog')
    : await closedPageLog(bridge, 'https://chatgpt.com');
  return { created, log, pages };
}

/** No press reached a wrong element, and none was a script's own event. */
function noWrongPress(log) {
  assert.deepEqual(log.stray, [], 'no press reached anything but the control meant');
  assert.deepEqual(log.strayFocus, [], 'no press moved focus to anything but the control meant');
  assert.equal(log.untrusted, 0, 'every press, hover and key was trusted input');
}

// Every browser provider's fixture page, under the layout and timing changes a provider ships without notice: a create
// that chooses a model other than the one its page shows (DeepSeek, which has no model menu, its Search mode), and
// reads the account. Each works, and in each no press reaches anything but the control meant, none is a script's own
// event, and every menu the create opened is closed again.
const SURFACES = {
  openai: { mode: 'chat', models: OFFERED, current: 'Latest', wanted: 'GPT-5.5' },
  anthropic: { mode: 'cowork', models: ['Opus 5.5', 'Sonnet 5.5', 'Haiku 5.5'], current: 'Opus 5.5', wanted: 'Sonnet 5.5' },
  google: { mode: 'chat', models: ['3.5 Flash', '4 Neon'], current: '3.5 Flash', wanted: '4 Neon' },
  xai: { mode: 'chat', models: ['Fast', 'Expert', 'Heavy'], current: 'Fast', wanted: 'Expert' },
  moonshot: { mode: 'chat', models: ['K3.1 Pro', 'Instant'], current: 'K3.1 Pro', wanted: 'Instant' },
  zhipu: { mode: 'chat', models: ['GLM-5.3', 'GLM-5.2'], current: 'GLM-5.2', wanted: 'GLM-5.3' },
  deepseek: { mode: 'search' },
};

// A window narrower than chatgpt.com's 768 px breakpoint (757 px, recorded 2026-11-23). A driven page never lays out
// at it: it lays out at the primary display's work area, the window's own width aside.
const NARROW_PX = 757;

const LAYOUTS = [
  ['as drawn', {}],
  ['wrapped in new containers of hashed class names', { wrapApp: true }],
  ['drawing its menus four seconds after each press, its toggles re-rendering two seconds after',
    { menuDelayMs: 4_000, toggleDelayMs: 2_000 }],
  ['dropping presses while it starts, its menu buttons reporting open while none is drawn',
    { ignorePressesMs: 2_000, staleExpanded: true }],
  [`in a window ${NARROW_PX} px wide`, {}, { narrow: true }],
];

/**
 * Opens the extension's window `NARROW_PX` wide before any session, as the account-holder may have left it: the
 * extension opens its tabs in its own window as it finds it.
 */
async function narrowWindow(bridge) {
  await bridge.browser.inWorker(bridge.extensionId, `chrome.windows.create({ url: chrome.runtime.getURL('window.html'), ` +
    `width: ${NARROW_PX}, height: 900, focused: false, type: 'normal' }).then(({ id }) => id)`);
}

/** The width of the primary display's work area, which every driven page lays out at. */
async function workAreaWidth(bridge) {
  return bridge.browser.inWorker(bridge.extensionId,
    'chrome.system.display.getInfo().then((displays) => displays.find(({ isPrimary }) => isPrimary).workArea.width)');
}

/** A bridge serving `providerId`'s fixture page with its model menu (see SURFACES) and `behaviour`. */
async function providerBridge(t, providerId, behaviour, { narrow = false } = {}) {
  const { models, current } = SURFACES[providerId];
  const bridge = await startBridge(t, {
    pageFor: ({ host, path }) => {
      if (providerAt(host) !== providerId) return undefined;
      return path?.startsWith('/log') ? PROMO : pageOf(providerId, { behaviour: {
        menuDelayMs: 150, ...models ? { menus: modelMenuOf(providerId, models, current) } : {}, ...behaviour,
      } });
    },
  });
  if (narrow) await narrowWindow(bridge);
  return bridge;
}

for (const providerId of Object.keys(SURFACES)) {
  for (const [layout, behaviour, { narrow = false } = {}] of LAYOUTS) {
    const { mode, models, wanted } = SURFACES[providerId];
    test(`${providerId}: a create ${models ? `choosing ${wanted}` : `in ${mode}`} works on a page ${layout}`,
      { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
        const bridge = await providerBridge(t, providerId, behaviour, { narrow });
        const client = surfaceClient(bridge, providerId,
          { nativeModeId: mode, ...models ? { modelId: offeredModelId(wanted), offered: models } : {} });
        const created = await openChat(client).catch((error) => ({ error }));
        const log = await pageLog(bridge, new URL(PROVIDERS[providerId].newChat).origin);
        noWrongPress(log);
        assert.equal(created.error, undefined, String(created.error));
        // The create's tab is held for its session, so its page stays at that width.
        if (narrow) assert.equal(log.widths.at(-1), await workAreaWidth(bridge), JSON.stringify(log.widths));
        assert.deepEqual(log.openMenus, [], 'every menu the create opened is closed');
        if (!models) assert.equal(log.toggles, 1);
      });
  }
}

// The page never lays out at a narrow window's width: an identify lays it out at the work area's, reads the account
// from its profile button, and closes the menu it opened.
test('openai: in a window 757 px wide an identify lays the page out at the work area\'s width and reads its account',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const bridge = await providerBridge(t, 'openai', {}, { narrow: true });
    const identified = await identifyAt(bridge, 'https://chatgpt.com');
    // The identify's tab is closed once it answered; its page kept its log in the origin's storage.
    const reader = await bridge.browser.openPage('https://chatgpt.com/log');
    const log = await until(() => bridge.browser.inTarget(reader, 'JSON.parse(localStorage.getItem(\'fixtureLog\'))'),
      10_000, 'the identified page\'s log');
    noWrongPress(log);
    // Its tab, held for no session, ends its emulation as the identify ends, so the page may lay out narrow again
    // before it is closed.
    assert.ok(log.widths.includes(await workAreaWidth(bridge)), JSON.stringify(log.widths));
    assert.equal(identified.status, 'ok', JSON.stringify(identified));
    assert.equal(identified.value.accountId, OWNER);
    assert.deepEqual(identified.value.models, { chat: OFFERED });
    assert.deepEqual(log.openMenus, [], 'the menu is closed again');
    assert.equal(log.keys.filter((key) => key !== 'Escape').length, 0, 'no key but Escape reached the page');
  });

// chatgpt.com's model menu as seen on 2026-11-23, in a diagnosis of its menu and in a production run: it opens on a
// view of its own, a "Select model"
// view toggle (data-model-picker-view-toggle) and Power, with the model radios under aria-hidden="true" until the
// toggle is pressed. The models are read, and one chosen, only once the toggle has shown them; a radio the page hides
// is never offered nor pressed.
const TWO_VIEWS = { model: { ...modelMenuOf('openai', OFFERED, 'Latest').model, views: true } };

test('openai: a create chooses its model from the two-view model menu through its "Select model" toggle',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const bridge = await providerBridge(t, 'openai', { menus: TWO_VIEWS });
    const client = surfaceClient(bridge, 'openai', { nativeModeId: 'chat', modelId: 'gpt-5-5', offered: OFFERED });
    const created = await openChat(client).catch((error) => ({ error }));
    const log = await pageLog(bridge, 'https://chatgpt.com');
    noWrongPress(log);
    assert.equal(created.error, undefined, String(created.error));
    // The create opens the closed menu more than once (to choose, and to read the chosen entry): each time its button
    // is pressed exactly once and its toggle once, and its button is never pressed while it is open, which would shut it.
    assert.ok(log.views >= 2, 'the toggle showed the models, to choose one and then to read the one chosen');
    assert.deepEqual([log.buttonPresses.model, log.pressesWhileOpen], [log.views, 0]);
    assert.deepEqual(log.openMenus, [], 'the model menu is closed again');
  });

test('openai: an identify reads the models of the two-view model menu once its toggle shows them',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const bridge = await providerBridge(t, 'openai', { menus: TWO_VIEWS });
    const identified = await identifyAt(bridge, 'https://chatgpt.com');
    const reader = await bridge.browser.openPage('https://chatgpt.com/log');
    const log = await until(() => bridge.browser.inTarget(reader, 'JSON.parse(localStorage.getItem(\'fixtureLog\'))'),
      10_000, 'the identified page\'s log');
    noWrongPress(log);
    assert.equal(identified.status, 'ok', JSON.stringify(identified));
    assert.deepEqual(identified.value.models, { chat: OFFERED });
    assert.equal(log.views, 1, 'the toggle showed the models');
    assert.deepEqual([log.buttonPresses.model, log.pressesWhileOpen], [1, 0], 'its button is pressed once, to open it');
    assert.deepEqual(log.openMenus, [], 'the model menu is closed again');
  });

// An icon-only button 24 px square drawn at a place in its popup (which the fixture draws over the whole window).
const ICON_AT = (place) => `position:absolute;${place};width:24px;height:24px`;
const ICON = '<svg viewBox="0 0 12 12" width="12" height="12"><path d="M1 1L11 11M11 1L1 11" stroke="black"></path></svg>';

// chatgpt.com's popups and tabs, over a create that chooses a model.
const WORKS = [
  ['showing a promo popup over the page', { overlay: { delayMs: 300, html: '<div role="dialog"><h2>New: Canvas</h2>' +
    '<p>Write and code together.</p><button data-overlay-close>Got it</button></div>' } }],
  ['showing a cookie dialog with a close control', { overlay: { html: '<div role="dialog" aria-label="Cookies">' +
    'We use cookies. <button data-overlay-close aria-label="Close">×</button></div>' } }],
  ['showing a "What\'s new" modal of two buttons and no close control, which Escape closes', { overlay: {
    escapes: true, html: '<div role="dialog" aria-modal="true"><h2>What\'s new</h2><p>Projects now share files.</p>' +
      '<button>Learn more</button><button>Try it</button></div>' } }],
  ['showing a promo whose one unnamed control is an icon-only button in its top-right corner', { overlay: {
    html: '<div role="dialog"><h2>Meet GPT-5.6</h2><button>Learn more</button>' +
      `<button data-overlay-close style="${ICON_AT('top:8px;right:8px')}">${ICON}</button></div>` } }],
  // A banner the page keeps over its content (drawn fixed, as the fixture draws every overlay) is closed by its one
  // control of a close name.
  ['showing a fixed status toast until its dismiss control is pressed', { overlay: { delayMs: 300,
    html: '<div role="status">Saved to your library. <button data-overlay-close aria-label="Dismiss">×</button></div>' } }],
  ['showing a fixed cookie region with a close control', { overlay: { html: '<div role="region" ' +
    'aria-label="Cookies">We use cookies. <button data-overlay-close aria-label="Close">×</button></div>' } }],
  // A layer pinned over the page however it is marked (GLM's announcement, a bare div drawn fixed over everything) is
  // closed by its one close control (owner, 2026-11-28).
  ['showing an unmarked announcement pinned over the page, closed by its Close', { overlay: { html: '<div>' +
    '<h2>GLM-5.4 Launches</h2><p>Featuring a new model.</p><button data-overlay-close>Close</button>' +
    '<button aria-label="Page 1 of 2"></button><button aria-label="Page 2 of 2"></button><button>Next</button>' +
    '</div>' } }],
  // A modal popup on a page that hides every other part of itself while it is open (as Radix's modal layers do on
  // chatgpt.com) is still a popup over drawn controls, closed as any other.
  ['showing a "What\'s new" modal that hides the rest of the page from assistive technology, which Escape closes', {
    overlay: { escapes: true, hidesOthers: true, html: '<div role="dialog" aria-modal="true"><h2>What\'s new</h2>' +
      '<p>Projects now share files.</p><button>Learn more</button><button>Try it</button></div>' } }],
  ['showing a promo that hides the rest of the page, closed by its one close control', { overlay: {
    hidesOthers: true, html: '<div role="dialog"><h2>New: Canvas</h2><p>Write and code together.</p>' +
      '<button>Learn more</button><button data-overlay-close>Not now</button></div>' } }],
  // A popup drawn as the pointer reaches the model button, after its point was measured: the press is stopped where it
  // arrives, focus included (the popup takes focus as a dialog does), and the popup is closed before the button is
  // pressed again.
  ['showing a promo as the pointer reaches the model button, before its press arrives', { overlay: {
    onPointerAt: '[data-menu-button="model"]', html: '<div role="dialog" tabindex="-1"><h2>New: Canvas</h2>' +
      '<p>Write and code together.</p><button data-overlay-close>Got it</button></div>' } }],
  ['opening a page of its own in a new tab as its menu opens', { opensTab: true }],
];

for (const [variation, behaviour] of WORKS) {
  test(`a model is chosen and verified on a page ${variation}`, { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { created, log, pages } = await createOnModel(t, behaviour);
    assert.equal(created.error, undefined, String(created.error));
    noWrongPress(log);
    if (behaviour.overlay) assert.equal(log.overlayClosed, 1, 'the popup was closed once, by its own control or Escape');
    if (behaviour.opensTab) {
      assert.equal(log.tabsOpened, 1);
      assert.equal(pages.length, 2, 'the provider\'s tab is left as it opened, never adopted or closed');
    }
  });
}

const FAILS = [
  ['a sign-in dialog over the page', 'obstructed:auth', { overlay: { html: '<div role="dialog" aria-modal="true">' +
    '<h2>Log in to continue</h2><input type="password"><button>Log in</button>' +
    '<button data-overlay-close aria-label="Close">×</button></div>' } }],
  ['a dialog over the page that asks a choice', 'obstructed:unknown', { overlay: { html: '<div role="dialog" ' +
    'aria-modal="true"><h2>Choose a workspace</h2><button>Personal</button><button>Team</button></div>' } }],
  ['a modal "Delete this chat?" over the page asking Cancel or OK', 'obstructed:unknown', { overlay: { html: '<div ' +
    'role="dialog" aria-modal="true"><h2>Delete this chat?</h2><button>Cancel</button>' +
    '<button data-overlay-close>OK</button></div>' } }],
  ['a sign-in dialog that hides the rest of the page', 'obstructed:auth', { overlay: { hidesOthers: true,
    html: '<div role="dialog" aria-modal="true"><h2>Log in to continue</h2><input type="password">' +
      '<button>Log in</button><button data-overlay-close aria-label="Close">×</button></div>' } }],
  ['a sign-in popup marked only aria-modal that hides the rest of the page', 'obstructed:auth', { overlay: {
    hidesOthers: true, html: '<div aria-modal="true"><h2>Log in to continue</h2><input type="password">' +
      '<button>Log in</button><button data-overlay-close aria-label="Close">×</button></div>' } }],
  // A banner kept over the page with no control of a close name is never sent Escape nor pressed.
  ['a fixed cookie region over the page with no close control', 'obstructed:unknown', { overlay: { html: '<div ' +
    'role="region" aria-label="Cookies">We use cookies. <button data-overlay-close>Accept all</button></div>' } }],
  // A banner is judged by its own position: a panel of an app drawn fixed is the page's own, not a banner. The app holds
  // its composer, as an app does, so it is no layer pinned over the page either (owner, 2026-11-28).
  ['an "Artifact" region with a Close, in an app drawn fixed', 'obstructed:unknown', { overlay: { html: '<div>' +
    '<div role="region" aria-label="Artifact" style="height:100%"><p>Artifact</p>' +
    '<button data-overlay-close aria-label="Close">×</button></div><div contenteditable="true"></div></div>' } }],
  // A popup's sole icon-only button is pressed only in its top-right corner, where a close control sits.
  ['a promo whose one unnamed control is an icon-only button at its bottom left', 'obstructed:unknown', { overlay: {
    html: '<div role="dialog"><h2>Meet GPT-5.6</h2><button>Learn more</button>' +
      `<button data-overlay-close style="${ICON_AT('bottom:8px;left:8px')}">${ICON}</button></div>` } }],
  // A popup that draws no box of its own (display:contents) has no corner: its icon is never pressed, wherever drawn.
  ['a promo drawing no box of its own whose one unnamed control is an icon-only button at the top left',
    'obstructed:unknown', { overlay: { html: '<div><div role="dialog" style="display:contents">' +
      '<div style="position:absolute;inset:0"><h2>Meet GPT-5.6</h2><button>Learn more</button>' +
      `<button data-overlay-close style="${ICON_AT('top:8px;left:8px')}">${ICON}</button></div></div></div>` } }],
];

for (const [variation, stage, behaviour] of FAILS) {
  test(`a create on a page showing ${variation} stops at ${stage}, pressing nothing`,
    { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
      const { created, log } = await createOnModel(t, behaviour);
      assert.match(String(created.error), new RegExp(`"stage":"${stage}"`));
      assert.match(String(created.error), /"sent":false/);
      noWrongPress(log);
      assert.equal(log.overlayClosed, 0, 'the dialog is the account-holder\'s to answer');
      assert.equal(log.sends, 0);
    });
}

// A closed <dialog> or a hidden popover the page keeps in its DOM is drawn nowhere, so the parts the page hides beside
// it stay hidden: nothing of them is pressed, and the create stops before any press.
for (const [kept, html] of [['a closed <dialog>', '<dialog><h2>Turn on notifications?</h2><button>Not now</button>' +
  '</dialog>'], ['a hidden popover', '<div popover><p>Tip: press / to search your chats.</p></div>']]) {
  test(`a page that hides its parts beside ${kept} it keeps draws none of them, and nothing is pressed`,
    { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
      const { created, log } = await createOnModel(t, { overlay: { kept: true, hidesOthers: true, html } });
      assert.match(String(created.error), /"stage":"locate"/);
      assert.match(String(created.error), /"sent":false/);
      noWrongPress(log);
      assert.deepEqual([log.presses, log.sends, log.overlayClosed], [0, 0, 0]);
    });
}

// Chrome hides a native popover on Escape only for a key event carrying Escape's key code, as a person's key does;
// a page's keyCode readers need it too.
test('a native popover over the page is hidden by the trusted Escape, which reaches the page with key code 27',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { created, log } = await createOnModel(t, { overlay: { html: '<div popover><p>Tip: press / to search ' +
      'your chats.</p></div>' } });
    assert.equal(created.error, undefined, String(created.error));
    noWrongPress(log);
    assert.equal(log.overlayClosed, 1, 'the popover was hidden once');
    assert.ok(log.escapeKeyCodes.length > 0 && log.escapeKeyCodes.every((code) => code === 27),
      `every Escape carried key code 27: ${JSON.stringify(log.escapeKeyCodes)}`);
  });

// A dialog the page opened with showModal() is modal by the browser's own state: its "Not now" answers it, so it is
// never pressed; Escape closes it, as Chrome closes a modal dialog.
test('a showModal() dialog whose one button is "Not now" is closed by Escape, its button never pressed',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { created, log } = await createOnModel(t, { overlay: { html: '<dialog><h2>Turn on notifications?</h2>' +
      '<button>Not now</button></dialog>' } });
    assert.equal(created.error, undefined, String(created.error));
    noWrongPress(log);
    assert.equal(log.overlayClosed, 1, 'the dialog was closed once, by Escape');
  });

// A popup that Escape does not close and that has no control to close it by stops a create at obstructed:unknown,
// having sent nothing; the app tries such a setup again, and once the popup has left on its own the create works.
test('a create stopped by a popup that later leaves on its own works when it is tried again',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const leavesAfterMs = 15_000;
    const bridge = await startBridge(t, {
      pageFor: ({ host }) => providerAt(host) === 'openai' ? pageOf('openai', { behaviour: { menuDelayMs: 150,
        menus: MODEL_MENU(OFFERED), overlay: { leavesAfterMs, html: '<div role="dialog" aria-modal="true">' +
          '<h2>Updating your workspace</h2><p>One moment.</p></div>' } } }) : undefined,
    });
    const client = surfaceClient(bridge, 'openai', { nativeModeId: 'chat', modelId: 'gpt-5-5', offered: OFFERED });
    const startedAt = Date.now();
    const first = await openChat(client).catch((error) => ({ error }));
    assert.match(String(first.error), /"stage":"obstructed:unknown"/);
    assert.match(String(first.error), /"sent":false/);
    assert.ok(Date.now() - startedAt < leavesAfterMs, 'the first create ended while the popup was drawn');
    await sleep(startedAt + leavesAfterMs + 2_000 - Date.now());
    const retried = await openChat(client).catch((error) => ({ error }));
    assert.equal(retried.error, undefined, String(retried.error));
    const pages = (await bridge.browser.targets()).filter(({ type, url }) => type === 'page' && URL.canParse(url) &&
      new URL(url).origin === 'https://chatgpt.com');
    for (const { targetId } of pages) {
      const log = await bridge.browser.inTarget(targetId, 'window.fixtureLog');
      noWrongPress(log);
      assert.equal(log.overlayClosed, 0, 'the popup left on its own');
    }
  });

test('a pinned model the page renamed fails as model_gone, and the model of the longer name is never chosen',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { created, log } = await createOnModel(t, {}, { entries: ['Latest', 'GPT-5.5 Pro', 'GPT-5.6 Sol'] });
    assert.match(String(created.error), /"stage":"model_gone"/);
    noWrongPress(log);
    assert.equal(log.sends, 0);
  });

test('a worker that sends no press leaves the menu shut, so the model is never chosen',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    // The guarded rule: a press is the worker's mouse press. Without it the trusted input only moves the pointer.
    const noPress = await mutant(t, 'background-tab.js', '\'mousePressed\'', '\'mouseMoved\'');
    const { created, log } = await createOnModel(t, {}, { extension: noPress });
    assert.match(String(created.error), /"stage":"(press_no_effect|model_gone)"|model selection could not be verified/);
    assert.equal(log.presses, 0);
  });
