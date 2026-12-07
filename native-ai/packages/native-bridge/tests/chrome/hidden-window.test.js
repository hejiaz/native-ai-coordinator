// Whether a page driven behind the extension window's own page keeps reading visible and drawing while that window
// is minimized or covered, or the display sleeps. Chrome decides a page's visibility in the browser, and only a Chrome
// with its windows decides it as the account-holder's does (headless Chrome reads a minimized window's page visible),
// so this runs under NATIVE_AI_CHROME_HEADFUL=1, on a Mac; there NATIVE_AI_DISPLAY_SLEEP=1 also sleeps the display.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { startBridge } from './harness/bridge.js';
import { HEADFUL_NOT_RUN, sleep } from './harness/chrome.js';
import { drawingPage, inTabPage } from './pages/drawing.js';
import { PROVIDERS, replyOf } from './pages/providers.js';
import { collectReply, ok, openChat, providerAt, sendTurn, surfaceClient } from './pages/turns.js';

/** Why the display is not slept here, reported as NOT_RUN; false when it is. */
const DISPLAY_SLEEP_NOT_RUN = process.platform !== 'darwin'
  ? 'NOT_RUN: only macOS sleeps its display on command (pmset displaysleepnow)'
  : process.env.NATIVE_AI_DISPLAY_SLEEP !== '1' && 'NOT_RUN: set NATIVE_AI_DISPLAY_SLEEP=1 to sleep the display';

/** How long each state holds; its samples leave out its start, while it takes effect, and the window's restore. */
const HOLD_MS = 20_000;
const SETTLE_MS = 3_000;

const run = promisify(execFile);

/** What a page sampled (see drawing.js) from `from` to `to`, summed up. */
function summary(samples, from, to) {
  const inState = samples.filter(({ t }) => t >= from && t <= to);
  const rates = inState.map(({ frames, ms }) => Math.round(frames * 1_000 / ms)).sort((a, b) => a - b);
  return {
    samples: inState.length,
    hidden: inState.filter(({ visibility }) => visibility === 'hidden').length,
    framesPerSecond: { min: rates[0] ?? null, median: rates[Math.floor(rates.length / 2)] ?? null },
    viewportHeight: [...new Set(inState.map(({ height }) => height))],
  };
}

test('a held session tab behind the extension window\'s own page reads visible, draws and takes a turn while the '
  + 'window is minimized, covered or the display sleeps, as an unheld tab beside it and the window\'s page read hidden',
{ skip: HEADFUL_NOT_RUN, timeout: 300_000 }, async (t) => {
  const answers = [['First answer.'], ['Second answer.']].map((paragraphs) => replyOf('google', paragraphs));
  const bridge = await startBridge(t, {
    pageFor: ({ host }) => ({
      // Gemini's Send does nothing while its page reads hidden.
      google: () => drawingPage('google', { behaviour: { sendOnlyWhenVisible: true, replyHtml: answers } }),
      openai: () => drawingPage('openai'),
    })[providerAt(host)]?.(),
  });
  const { browser, extensionId } = bridge;
  const inWorker = (expression) => browser.inWorker(extensionId, expression);

  // The control: a discovery reads ChatGPT's new chat in a spare it leaves open, unheld, its focus emulation ended.
  await ok(surfaceClient(bridge, 'openai', { nativeModeId: 'chat' }), 'discover', {});
  // The held tab: a session's operations hold its tab, which keeps its focus emulation until the app lets it go.
  const client = surfaceClient(bridge, 'google', { nativeModeId: 'chat' });
  const session = await openChat(client);
  const first = await sendTurn(client, session, 'First question.');
  const minted = { ...session, conversationLocator: PROVIDERS.google.minted };
  assert.equal(await collectReply(client, minted, first.turn, 60_000), 'First answer.');

  const held = Number(first.sent.session.browserTargetId.slice('tab:'.length));
  const tabs = await browser.tabs(extensionId);
  const { windowId } = tabs.find(({ id }) => id === held);
  const control = tabs.find(({ url }) => url === PROVIDERS.openai.newChat);
  const windowPageUrl = `chrome-extension://${extensionId}/window.html`;
  assert.equal(control?.windowId, windowId, 'the control sits in the held tab\'s window');
  assert.deepEqual(tabs.filter((tab) => tab.windowId === windowId && tab.active).map(({ url }) => url),
    [windowPageUrl], 'both sit behind the window\'s own page');
  const { targetId: windowPage } = (await browser.targets())
    .find(({ type, url }) => type === 'page' && url === windowPageUrl);
  const setWindow = (update) => inWorker(`chrome.windows.update(${windowId}, ${JSON.stringify(update)})
    .then(({ state }) => state)`);
  const windowState = () => inWorker(`chrome.windows.get(${windowId}).then(({ state }) => state)`);
  // Chrome's debugging bar, shown while the extension is attached to a tab, may change the page's viewport.
  t.diagnostic(JSON.stringify({
    chrome: (await browser.cdp.send('Browser.getVersion')).product, platform: process.platform,
    heldViewportHeight: {
      beforeFocusEmulation: await inTabPage(bridge, held, '() => window.drawing.heightAtLoad'),
      withFocusEmulation: await inTabPage(bridge, held, '() => innerHeight'),
    },
  }));

  let cover;
  const states = [
    { name: 'shown' },
    {
      name: 'minimized',
      enter: () => setWindow({ state: 'minimized' }),
      // A page in a minimized window is worked, not only measured: the session's next turn is sent and collected there.
      during: async () => {
        const second = await sendTurn(client, minted, 'Second question.');
        assert.equal(await collectReply(client, minted, second.turn, 60_000), 'Second answer.');
        assert.equal(await windowState(), 'minimized', 'the turn ran with the window minimized, and left it so');
      },
    },
    {
      name: 'covered',
      // A second window at the window's bounds, in front of it.
      enter: async () => {
        cover = await inWorker(`chrome.windows.get(${windowId}).then(({ left, top, width, height }) =>
          chrome.windows.create({ url: 'about:blank', type: 'normal', left, top, width, height, focused: true }))
          .then(({ id }) => id)`);
      },
      leave: () => inWorker(`chrome.windows.remove(${cover})`),
    },
    {
      name: 'display asleep',
      skip: DISPLAY_SLEEP_NOT_RUN,
      enter: () => run('pmset', ['displaysleepnow']),
      leave: () => run('caffeinate', ['-u', '-t', '2']),
    },
  ];
  const nothing = async () => {};
  for (const { name, skip = false, enter = nothing, during = nothing, leave = nothing } of states) {
    await t.test(name, { skip }, async (state) => {
      // Each state starts from the window shown: normal, and in front.
      await setWindow({ state: 'normal', focused: true });
      await sleep(SETTLE_MS);
      await enter();
      try {
        await sleep(SETTLE_MS);
        const from = Date.now();
        await sleep(HOLD_MS - SETTLE_MS);
        const to = Date.now();
        const windowPageVisibility = await browser.inTarget(windowPage, 'document.visibilityState');
        const report = {
          state: name, seconds: Math.round((to - from) / 1_000), windowPage: windowPageVisibility,
          tabs: {
            held: summary(await inTabPage(bridge, held, '() => window.drawing.samples'), from, to),
            control: summary(await inTabPage(bridge, control.id, '() => window.drawing.samples'), from, to),
          },
        };
        state.diagnostic(JSON.stringify(report));
        const { held: heldTab, control: controlTab } = report.tabs;
        assert.ok(heldTab.samples > 0 && controlTab.samples > 0, 'each page sampled itself in the state');
        assert.equal(heldTab.hidden, 0, 'the held tab read hidden in no sample');
        // Headless Chrome 155 drew a held page at about 1 frame/s once its composer had taken focus, so a second's
        // sample may hold none: the page draws when most of its seconds drew.
        assert.ok(heldTab.framesPerSecond.median > 0, 'the held tab drew in most of its samples');
        assert.equal(controlTab.hidden, controlTab.samples, 'the control tab read hidden in every sample');
        // The window's page reads hidden in every state but shown: the state took effect.
        assert.equal(windowPageVisibility, name === 'shown' ? 'visible' : 'hidden', 'the window\'s own page');
        await during();
      } finally {
        await leave();
      }
    });
  }
});
