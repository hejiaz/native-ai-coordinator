import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openPayload, startBridge } from './harness/bridge.js';
import { HEADFUL_NOT_RUN, NOT_RUN } from './harness/chrome.js';

/** Three session creates at once, in a browser whose every normal window was closed; then its normal windows. */
async function createsAtOnce(t, extension) {
  const bridge = await startBridge(t, extension ? { extension } : {});
  const { browser, extensionId, client } = bridge;
  // The profile stays loaded with no window, as after the owner closed Chrome's last one.
  await browser.inWorker(extensionId, `(async () => {
    for (const { id } of await chrome.windows.getAll({ windowTypes: ['normal'] })) await chrome.windows.remove(id);
  })()`);
  const results = await Promise.all([1, 2, 3].map((session) =>
    client.invoke('open_session', openPayload('create'), { sessionClaim: `session:${session}` })));
  return { bridge, results, windows: await browser.windows(extensionId), tabs: await browser.tabs(extensionId) };
}

/** The URL of each active tab of window `windowId`, among `tabs`. */
const activeIn = (tabs, windowId) => tabs.filter((tab) => tab.windowId === windowId && tab.active).map(({ url }) => url);

test('three creates at once, with no browser window open, share the one unfocused window the first opens, behind its '
  + 'own page', { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { bridge, results, windows, tabs } = await createsAtOnce(t);
    assert.deepEqual(results.map(({ status }) => status), ['ok', 'ok', 'ok'], JSON.stringify(results));
    assert.equal(windows.length, 1);
    const created = tabs.filter(({ url }) => url === 'https://claude.ai/new');
    assert.equal(created.length, 3);
    assert.ok(created.every(({ windowId }) => windowId === windows[0]));
    assert.deepEqual(activeIn(tabs, windows[0]), [`chrome-extension://${bridge.extensionId}/window.html`],
      'the window\'s own page is its active tab, and no provider tab is made active');
  });

test('a create in the extension\'s window, minimized, opens its tab there and leaves the window minimized',
  { skip: NOT_RUN, timeout: 120_000 }, async (t) => {
    const { bridge, windows: [window] } = await createsAtOnce(t);
    const { browser, extensionId, client } = bridge;
    const state = () => browser.inWorker(extensionId, `chrome.windows.get(${window}).then(({ state }) => state)`);
    await browser.inWorker(extensionId, `chrome.windows.update(${window}, { state: 'minimized' }).then(() => true)`);
    assert.equal(await state(), 'minimized');
    const created = await client.invoke('open_session', openPayload('create'), { sessionClaim: 'session:4' });
    assert.equal(created.status, 'ok', JSON.stringify(created));
    const tabId = Number(created.session.browserTargetId.slice('tab:'.length));
    const tabs = await browser.tabs(extensionId);
    assert.equal(tabs.find(({ id }) => id === tabId)?.windowId, window);
    assert.deepEqual(activeIn(tabs, window), [`chrome-extension://${extensionId}/window.html`]);
    assert.equal(await state(), 'minimized', 'reuse leaves the window as the account-holder left it');
  });

/** Where the window of this extension's tabs opens, in a browser that has `others` of the owner's windows open. */
async function firstWindow(t, { others }) {
  const bridge = await startBridge(t);
  const { browser, extensionId, client } = bridge;
  await browser.inWorker(extensionId, `(async () => {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    for (const { id } of windows.slice(${others})) await chrome.windows.remove(id);
    if (windows.length < ${others}) await chrome.windows.create({ url: 'about:blank', focused: true });
  })()`);
  const result = await client.invoke('open_session', openPayload('create'), { sessionClaim: 'session:1' });
  assert.equal(result.status, 'ok', JSON.stringify(result));
  const seen = await browser.inWorker(extensionId, `(async () => {
    const { workArea } = (await chrome.system.display.getInfo()).find(({ isPrimary }) => isPrimary);
    const [{ windowId }] = await chrome.tabs.query({ url: 'https://claude.ai/new' });
    const window = await chrome.windows.get(windowId);
    return JSON.stringify({ workArea, window: { left: window.left, top: window.top, width: window.width,
      height: window.height, state: window.state, focused: window.focused } });
  })()`);
  const { workArea, window } = JSON.parse(seen);
  // Chrome/macOS classifies full-work-area geometry as zoomed. The exact normal creation request is pinned by the
  // dispatcher tests; observed native state remains in diagnostics, not a second extension-owned state contract.
  const { state: _nativeState, ...placement } = window;
  assert.deepEqual(placement, { ...workArea, focused: false }, seen);
}

test('the window the first create opens covers the primary display\'s work area without taking focus',
  { skip: HEADFUL_NOT_RUN, timeout: 120_000 }, (t) => firstWindow(t, { others: 0 }));

test('beside a window of the owner\'s in front, the window the first create opens still covers the work area, '
  + 'without taking focus', { skip: HEADFUL_NOT_RUN, timeout: 120_000 }, (t) => firstWindow(t, { others: 1 }));
