// What only a browser with windows can answer, run when NATIVE_AI_CHROME_HEADFUL=1 keeps Chrome's windows: where a new
// session tab goes while a window that takes no tabs was focused last, and whether the bridge stays connected while
// the browser runs on with every window closed, as Chrome on macOS does once its last window is closed.
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { browserProfileSockets } from '../../src/broker.ts';
import { browserProfileSocketPath } from '../../src/host-layout.ts';
import { openPayload, startBridge } from './harness/bridge.js';
import { HEADFUL_NOT_RUN, sleep, until } from './harness/chrome.js';

const EVERY_WINDOW_TYPE = JSON.stringify(['normal', 'popup', 'app', 'panel', 'devtools']);
const LAST_FOCUSED_TYPE =
  `chrome.windows.getLastFocused({ windowTypes: ${EVERY_WINDOW_TYPE} }).then(({ type }) => type)`;

/** Every window of the browser, of each type, as the extension's worker sees them. */
const everyWindow = (browser, extensionId) => browser.inWorker(extensionId, `(async () =>
  (await chrome.windows.getAll({ windowTypes: ${EVERY_WINDOW_TYPE} })).map(({ id, type }) => ({ id, type })))()`);

/** Restarts the bridge's browser with DevTools set to open in a window of its own rather than docked in the page. */
async function undockedDevTools(bridge) {
  await bridge.browser.close();
  const file = join(bridge.space.profile, 'Default', 'Preferences');
  const preferences = JSON.parse(await readFile(file, 'utf8'));
  preferences.devtools = {
    ...preferences.devtools, preferences: { ...preferences.devtools?.preferences, currentDockState: '"undocked"' },
  };
  await writeFile(file, JSON.stringify(preferences));
  return bridge.start();
}

test('a new session tab joins the coordinator window while a popup or a DevTools window was focused last',
  { skip: HEADFUL_NOT_RUN, timeout: 180_000 }, async (t) => {
    const { browser, extensionId, client } = await undockedDevTools(await startBridge(t));
    const [normal, ...others] = await browser.windows(extensionId);
    assert.deepEqual(others, [], 'the browser starts with one normal window');
    const seed = await client.invoke('open_session', openPayload('create'), { sessionClaim: 'session:seed' });
    assert.equal(seed.status, 'ok', JSON.stringify(seed));
    const seedTabId = Number(seed.session.browserTargetId.slice('tab:'.length));
    const { windowId: coordinator } = (await browser.tabs(extensionId)).find(({ id }) => id === seedTabId);
    assert.notEqual(coordinator, normal, 'provider tabs do not join the owner\'s window');
    const [page] = (await browser.targets()).filter(({ type, url }) => type === 'page' && url === 'about:blank');
    const focusLast = {
      // As an installed web app's window or an extension's popup is: a window Chrome opens no tab in.
      popup: () => browser.inWorker(extensionId,
        'chrome.windows.create({ url: \'about:blank\', type: \'popup\', focused: true }).then(({ id }) => id)'),
      devtools: async () => { await browser.cdp.send('Target.openDevTools', { targetId: page.targetId }); },
    };
    for (const [type, focus] of Object.entries(focusLast)) {
      await focus();
      await until(async () => await browser.inWorker(extensionId, LAST_FOCUSED_TYPE) === type, 10_000,
        `the ${type} window focused last`);
      const created = await client.invoke('open_session', openPayload('create'), { sessionClaim: `session:${type}` });
      assert.equal(created.status, 'ok', JSON.stringify(created));
      const tabId = Number(created.session.browserTargetId.slice('tab:'.length));
      const tab = (await browser.tabs(extensionId)).find(({ id }) => id === tabId);
      const windows = JSON.stringify(await everyWindow(browser, extensionId));
      assert.equal(tab?.windowId, coordinator, `after a ${type} window was focused: ${windows}`);
      assert.deepEqual((await browser.windows(extensionId)).sort(), [normal, coordinator].sort(),
        `no other normal window opened: ${windows}`);
      // Keep the seed tab so both cases must reuse the same coordinator-owned window.
      await browser.inWorker(extensionId, `chrome.tabs.remove(${tabId})`);
    }
  });

test('with every window closed, the bridge stays connected for two minutes and then opens a session tab',
  { skip: HEADFUL_NOT_RUN, timeout: 300_000 }, async (t) => {
    const { browser, extensionId, client, host, profileId } = await startBridge(t);
    const socket = browserProfileSocketPath(host.socketPath, profileId);
    const { ino: served } = await stat(socket);
    await browser.inWorker(extensionId, `(async () => {
      const windows = await chrome.windows.getAll({ windowTypes: ${EVERY_WINDOW_TYPE} });
      for (const { id } of windows) await chrome.windows.remove(id);
    })()`);
    await until(async () => (await everyWindow(browser, extensionId)).length === 0, 10_000, 'every window closed');
    // The host Chrome started serves the profile socket for as long as the extension's port stays open; a dropped port
    // ends it, and a reconnect binds the socket anew.
    const lapses = [];
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(1_000)) {
      assert.equal(browser.child.exitCode, null, 'the browser runs on with no window');
      const inode = await stat(socket).then(({ ino }) => ino, () => undefined);
      const live = (await browserProfileSockets(host.socketPath)).includes(socket);
      if (inode !== served || !live) lapses.push({ at: Date.now(), inode, live });
    }
    assert.deepEqual(lapses, [], 'the host never stopped serving and was never started again');
    const created = await client.invoke('open_session', openPayload('create'), { sessionClaim: 'session:windowless' });
    assert.equal(created.status, 'ok', JSON.stringify(created));
  });
