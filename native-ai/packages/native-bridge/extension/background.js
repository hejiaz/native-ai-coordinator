import { createSendWindows, pageInput } from './background-tab.js';
import { PAGE_PRESS_MESSAGE, PAGE_WAIT_MAX_MS, PAGE_WAIT_MESSAGE } from './content-operations.js';
import { answerBrowserOperation, requestProfile, validateBrowserRequest, workerFailure } from './dispatcher.js';
import { createTabUsage, discardIdleTabs, IDLE_CHECK_ALARM } from './idle-tabs.js';
import { outcomeDetail } from './protocol-contract.js';
import { createOwnedTabStore, ownedTabRestorer } from './owned-tabs.js';
import { getOrCreateBrowserProfileId } from './profile-identity.js';
import { BUILD } from './build.js';

const NATIVE_HOST = 'com.native_ai.coordinator';
const RELOADED_KEY = 'native-ai.reloadedFor';
const MIN_RECONNECT_DELAY_MS = 1_000;
// Stays under the MV3 service-worker idle limit: a longer timer would be dropped with the worker, leaving the bridge
// unreachable after the app provisions the host until some browser event happens to wake the worker.
const MAX_RECONNECT_DELAY_MS = 20_000;

// Chromium owns this pipe and starts the native host only for this extension. The host authenticates the app's
// connection and relays its request unread, so this worker checks each request once, as it arrives, then runs it with
// the profile its own provider contract gives for the request's origin and mode, driving only tabs it opened.
// The runtime reports why this service worker started before the first host message can arrive, so the owned-tab
// record knows whether its stored tab ids still name this browser session's tabs.
const boot = { startup: false, updated: false };
chrome.runtime.onStartup?.addListener(() => { boot.startup = true; });
chrome.runtime.onInstalled?.addListener(({ reason }) => {
  if (reason === 'update') boot.updated = true;
});
const ownedTabs = createOwnedTabStore(chrome.storage.local, chrome.storage.session, ownedTabRestorer(chrome, boot));
// A session whose tab the account-holder closed, or whose window closed, opens its conversation again when next driven.
chrome.tabs.onRemoved?.addListener((tabId) => { void ownedTabs.forget(tabId); });
// A tab the browser discards (by itself, or for the idle check) comes back under a new id, still this extension's tab.
chrome.tabs.onReplaced?.addListener((addedTabId, removedTabId) => { void ownedTabs.replace(removedTabId, addedTabId); });
// Idle session tabs are discarded so provider pages left open between turns do not hold memory.
const tabUsage = createTabUsage(chrome.storage.session);
void chrome.alarms?.create(IDLE_CHECK_ALARM, { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener(({ name }) => {
  if (name === IDLE_CHECK_ALARM) void discardIdleTabs(chrome, ownedTabs, tabUsage).catch(() => {});
});
// Whether the worker sent each submit's Send press, which its own answers say (see createSendWindows).
const sendWindows = createSendWindows();
// The worker's one runtime listener answers a top-frame page of this extension's content script: one bounded wait,
// which reads and runs nothing, or one trusted input to its own owned tab (see pageInput); never an operation.
chrome.runtime.onMessage?.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isSafeInteger(sender.tab?.id)) return false;
  if (message?.type === PAGE_PRESS_MESSAGE) {
    void pageInput(chrome, (tabId) => ownedTabs.owns(tabId), message, sender, sendWindows)
      .then(respond, (error) => respond({ refused: outcomeDetail('input was not sent', error) }));
    return true;
  }
  if (message?.type !== PAGE_WAIT_MESSAGE || !Number.isFinite(message.ms)) return false;
  setTimeout(() => respond({}), Math.min(Math.max(message.ms, 0), PAGE_WAIT_MAX_MS));
  return true;
});
// A host that exits at once (not provisioned yet, or its manifest removed) is retried with a doubling delay, so the
// browser does not relaunch it every second; only a host that answered resets the delay, since a port always opens.
let reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
if (typeof chrome.runtime.connectNative === 'function') void connectCoordinatorHost();

async function connectCoordinatorHost() {
  const browserProfileId = await getOrCreateBrowserProfileId(chrome.storage.local);
  const port = chrome.runtime.connectNative(NATIVE_HOST);
  port.onMessage.addListener((request) => {
    reconnectDelayMs = MIN_RECONNECT_DELAY_MS;
    if (request?.kind === 'reload') {
      void reloadInto(request.build, port);
      return;
    }
    void forwardBrowserOperation(request, browserProfileId).then((response) => port.postMessage(response));
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
    setTimeout(() => { void connectCoordinatorHost(); }, delay);
  });
  port.postMessage({
    kind: 'browser_profile_hello', browserProfileId, ...(BUILD ? { build: BUILD } : {}),
    version: chrome.runtime.getManifest().version,
  });
}

/**
 * The host asks for a reload when this worker runs another build than the one the app installed where Chrome loads
 * the extension, or runs it under another manifest than the one installed with it. Bound automatic attempts to one per
 * installed build so a persistent mismatch cannot cause a reload loop. A declined repeat does not establish why the
 * running code is stale. Remembering the attempt survives the worker Chrome starts next.
 */
async function reloadInto(build, port) {
  if (typeof build !== 'string') return;
  if ((await chrome.storage.local.get(RELOADED_KEY))?.[RELOADED_KEY] === build) {
    port.postMessage({ kind: 'reload_declined' });
    return;
  }
  await chrome.storage.local.set({ [RELOADED_KEY]: build });
  chrome.runtime.reload();
}

/** The worker's answer to a request from the host; one it refuses, or cannot run, is its own (see workerFailure). */
async function forwardBrowserOperation(input, browserProfileId) {
  try {
    const request = validateBrowserRequest(input, browserProfileId);
    return await answerBrowserOperation(chrome, request, requestProfile(request, browserProfileId), ownedTabs,
      { tabUsage, sendWindows });
  } catch (error) {
    return workerFailure(input, error);
  }
}
