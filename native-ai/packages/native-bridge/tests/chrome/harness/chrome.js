// Real Chrome, headless (or with its windows, under NATIVE_AI_CHROME_HEADFUL=1), with the real unpacked extension:
// every provider host resolves to a local fixture server, so no provider is ever contacted, and the browser is driven
// over its DevTools pipe.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { OWNED_KEY, RUN_KEY } from '../../../extension/owned-tabs.js';
import { PROVIDER_CONTRACTS } from '../../../extension/provider-contracts.js';
import { createCdp } from './cdp.js';
import { fixtureRequests } from './fixtures.js';
import { releaseAfter } from './teardown.js';

export const CHROME_PATH = process.env.CHROME_PATH;
/** Why these tests cannot run here, reported as NOT_RUN; false when a Chrome is named and present. */
export const NOT_RUN = CHROME_PATH && existsSync(CHROME_PATH) ? false
  : 'NOT_RUN: CHROME_PATH names no Chrome that can load an unpacked extension';
/** NATIVE_AI_CHROME_HEADFUL=1 keeps Chrome's windows, for the tests only a browser with windows can answer. */
export const HEADFUL = process.env.NATIVE_AI_CHROME_HEADFUL === '1';
/** Why a test that needs Chrome's windows cannot run here, reported as NOT_RUN; false when it can. */
export const HEADFUL_NOT_RUN = NOT_RUN ||
  (!HEADFUL && 'NOT_RUN: set NATIVE_AI_CHROME_HEADFUL=1 to run Chrome with its windows (it needs a display)');
export const EXTENSION_DIRECTORY = new URL('../../../extension/', import.meta.url).pathname;
/** The id the manifest's key gives the extension, which a native host's manifest must name. */
export const EXTENSION_ID = 'eanbllcogmljkjeidnfcialadbgcomkj';
export const PROVIDER_HOSTS = PROVIDER_CONTRACTS.map(({ contract }) => new URL(contract.providerOrigin).host);

/** Whether an execution context Chrome announced is the extension's content-script world in a page. */
export const isContentScriptWorld = (context) => context?.auxData?.type === 'isolated' &&
  context.origin === `chrome-extension://${EXTENSION_ID}`;

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Waits until `probe` answers something truthy, polling every 100 ms for at most `timeoutMs`. */
export async function until(probe, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(100);
  }
}

/**
 * The command line of every running process that names something under the directory `path`. A busy host's command
 * lines run past execFile's default 1 MiB of output, so the whole table is read.
 */
async function processesUnder(path) {
  const { stdout } = await promisify(execFile)('ps', ['-A', '-ww', '-o', 'args='], { maxBuffer: 1024 * 1024 * 1024 });
  return stdout.split('\n').filter((line) => line.includes(`${path}/`));
}

/**
 * A scratch directory under /tmp, short enough for the bridge's Unix sockets, holding a `home` (where Chrome looks
 * for native-messaging hosts and the host keeps its socket) and a Chrome profile. After the test, every browser
 * launched on it is killed, and it is removed once no process names it: Chrome's renderers, services and crash
 * handler, and the hosts it started, each stop on their own once their browser is gone, and write into it until then.
 */
export async function scratch(t) {
  const base = await mkdtemp(join('/tmp', 'nbc-'));
  const browsers = [];
  releaseAfter(t, async () => {
    try {
      let failure;
      for (const browser of browsers)
        await Promise.resolve().then(() => browser.kill()).catch((error) => { failure ??= error; });
      if (failure) throw failure;
    } finally {
      await until(async () => (await processesUnder(base)).length === 0, 30_000,
        `every process naming ${base} to stop`);
      await rm(base, { recursive: true, force: true });
    }
  });
  const home = join(base, 'h');
  await mkdir(home, { mode: 0o700 });
  return { base, home, profile: join(base, 'profile'), browsers };
}

/** A copy of the shipped extension at `folder`, changed by `change(folder)`: a mutant or another build of it. */
export async function extensionCopy(folder, change = async () => {}) {
  await cp(EXTENSION_DIRECTORY, folder, { recursive: true });
  await change(folder);
  return folder;
}

/**
 * Registers the native-messaging host `launcher` for the extension, both where Chrome looks under its home and in its
 * profile, so the browser starts it when the extension connects.
 */
export async function registerNativeHost({ home, profile }, launcher) {
  const manifest = JSON.stringify({
    name: 'com.native_ai.coordinator', description: 'test host', path: launcher, type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  });
  for (const directory of [join(home, '.config', 'google-chrome', 'NativeMessagingHosts'),
    join(profile, 'NativeMessagingHosts')]) {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'com.native_ai.coordinator.json'), manifest);
  }
}

/**
 * The arguments of every Chrome on the fixture server at `port`: headless, unless `headful` keeps its windows, every
 * provider host resolved to the server, and its certificate accepted. On macOS its passwords go to a mock keychain: a
 * Chrome run with a scratch home finds no keychain there, and macOS would ask the owner for one at every start.
 */
export function fixtureArguments({ port, headful = HEADFUL, platform = process.platform }) {
  return [
    ...headful ? [] : ['--headless=new'], ...platform === 'darwin' ? ['--use-mock-keychain'] : [],
    '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--ignore-certificate-errors',
    `--host-resolver-rules=${PROVIDER_HOSTS.map((host) => `MAP ${host} 127.0.0.1:${port}`).join(', ')}`,
  ];
}

/** Chrome's arguments for a scratch profile on the fixture server at `port`, driven over its DevTools pipe. */
export function chromeArguments({ profile, port, args = [], headful = HEADFUL, platform = process.platform }) {
  return [
    ...fixtureArguments({ port, headful, platform }),
    '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--enable-features=IntensiveWakeUpThrottling:grace_period_seconds/10/grace_period_seconds_loaded/10',
    ...args, 'about:blank',
  ];
}

/** How many of the fixture server's latest requests a stalled wait names. */
const NAMED_REQUESTS = 20;

/** What the browser's side showed of a wait that stalled: the fixture server's requests and Chrome's last stderr. */
function browserSide(port, stderr) {
  const requests = fixtureRequests(port);
  const latest = requests?.slice(-NAMED_REQUESTS).map(({ host, path }) => `${host}${path}`).join(', ');
  const taken = requests === undefined ? `no fixture server serves port ${port}`
    : `the fixture server took ${requests.length} requests, the latest ${NAMED_REQUESTS} at most: ${latest || 'none'}`;
  return `${taken}\n${stderr ? `Chrome's last stderr:\n${stderr}` : 'Chrome wrote nothing to stderr'}`;
}

/** Launches Chrome on the scratch profile, resolving every provider host to the fixture server at `port`. */
export async function launchChrome({ home, profile, browsers }, port, args = []) {
  const child = spawn(CHROME_PATH, chromeArguments({ profile, port, args }),
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
  let log = '';
  child.stderr.on('data', (chunk) => { log = `${log}${chunk}`.slice(-4_000); });
  const exited = new Promise((resolve) => { child.once('exit', resolve); });
  const cdp = createCdp(child.stdio[4], child.stdio[3]);
  const browser = browserOn(cdp, child, exited, () => browserSide(port, log));
  browsers.push(browser);
  await Promise.race([cdp.send('Browser.getVersion'),
    exited.then(() => { throw new Error(`Chrome exited at start: ${log}`); })]);
  return browser;
}

function browserOn(cdp, child, exited, browserSideNow) {
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
  /** Fails a wait that stalled, naming what the browser's side showed meanwhile. */
  const stalled = (error) => { throw new Error(`${error.message}\n${browserSideNow()}`, { cause: error }); };
  /** Runs `expression` in a fresh session on `targetId`, awaiting its promise and answering its value. */
  const evaluateIn = async (targetId, expression, contextId) => {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    try {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true, ...(contextId ? { contextId } : {}),
      }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    } finally {
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };
  /**
   * Runs `use(contexts, evaluate)` on the page at `url`: `contexts` holds every execution context the page has (Chrome
   * reports those it already holds as its runtime is enabled) and each it creates meanwhile, and `evaluate(contextId,
   * expression)` answers an expression's value in one of them.
   */
  const inPage = async (url, use) => {
    const page = (await targets()).find((target) => target.type === 'page' && target.url === url) ??
      await until(async () => (await targets()).find((target) => target.type === 'page' && target.url === url),
        15_000, `a page at ${url}`).catch(stalled);
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    const contexts = [];
    const stop = cdp.on((message) => {
      if (message.sessionId === sessionId && message.method === 'Runtime.executionContextCreated') {
        contexts.push(message.params.context);
      }
    });
    const evaluate = async (contextId, expression) => {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
        expression, awaitPromise: true, returnByValue: true, contextId,
      }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };
    try {
      await cdp.send('Runtime.enable', {}, sessionId);
      return await use(contexts, evaluate);
    } finally {
      stop();
      await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
  };
  const findWorker = async (extensionId) => (await targets()).find(({ type, url }) =>
    type === 'service_worker' && url.split('?')[0] === `chrome-extension://${extensionId}/background.js`);
  /** The extension's running worker; a stopped one is woken as a closed tab wakes it (its tabs.onRemoved). */
  const worker = async (extensionId) => {
    if (!await findWorker(extensionId)) {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      await cdp.send('Target.closeTarget', { targetId });
    }
    return until(() => findWorker(extensionId), 15_000, 'the worker');
  };
  return {
    cdp,
    child,
    exited,
    targets,
    /**
     * Loads the unpacked extension at `folder` with Developer mode on, as the owner loads it at chrome://extensions:
     * without it Chrome disables an unpacked extension the moment it reloads itself.
     */
    async loadExtension(folder) {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'chrome://extensions' });
      await until(async () => evaluateIn(targetId, 'typeof chrome.developerPrivate === \'object\'').catch(() => false),
        10_000, 'chrome://extensions');
      await evaluateIn(targetId, 'new Promise((resolve) => ' +
        'chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, resolve))');
      await cdp.send('Target.closeTarget', { targetId });
      return (await cdp.send('Extensions.loadUnpacked', { path: folder })).id;
    },
    /**
     * Evaluates `expression` in the main world of target `targetId` (a page, say), awaiting its promise, in a session
     * attached for it alone. The session adds the page no capturer, so the page reads hidden or visible as Chrome
     * decides without it.
     */
    inTarget: evaluateIn,
    /** Evaluates `expression` in the extension's service worker as it runs now, woken if it is stopped. */
    async inWorker(extensionId, expression) {
      // A worker that is still starting answers from a context its extension has not set up yet.
      const ready = await until(async () => {
        const { targetId } = await worker(extensionId);
        return await evaluateIn(targetId, 'typeof chrome?.runtime?.id === \'string\'').catch(() => false) && targetId;
      }, 15_000, 'a started worker');
      return evaluateIn(ready, expression);
    },
    /** Stops the extension's service worker, as Chrome stops an idle one; the next event starts a new one. */
    async stopWorker(extensionId) {
      const { targetId } = await worker(extensionId);
      await cdp.send('Target.closeTarget', { targetId });
      await until(async () => (await findWorker(extensionId))?.targetId !== targetId, 10_000, 'the worker to stop');
    },
    /** Every tab of the browser, as the extension's worker sees them through the tabs API. */
    async tabs(extensionId) {
      return this.inWorker(extensionId,
        '(async () => (await chrome.tabs.query({})).map(({ id, url, windowId, active, discarded, status }) => ' +
        '({ id, url, windowId, active, discarded, status })))()');
    },
    async windows(extensionId) {
      return this.inWorker(extensionId,
        '(async () => (await chrome.windows.getAll({ windowTypes: [\'normal\'] })).map(({ id }) => id))()');
    },
    /**
     * Evaluates `expression` in the content script's isolated world of the page at `url`, once that page runs it:
     * the module imports and the environment are the ones a provider page gives the extension.
     */
    async inContentScript(url, expression) {
      return inPage(url, async (contexts, evaluate) => evaluate(
        (await until(() => contexts.find(isContentScriptWorld), 15_000, `the content script at ${url}`)
          .catch(stalled)).id, expression));
    },
    /**
     * Evaluates `expression` in every world of the extension's content scripts the page at `url` holds now, an
     * orphaned one (its extension turned off since it ran) included; answers each world's value.
     */
    async inContentScriptWorlds(url, expression) {
      return inPage(url, (contexts, evaluate) =>
        Promise.all(contexts.filter(isContentScriptWorld).map(({ id }) => evaluate(id, expression))));
    },
    /**
     * Turns the extension off or on, as its toggle at chrome://extensions does. The page stays open, as the
     * account-holder's does after the toggle: closing it would wake the extension's worker (its tabs.onRemoved), so
     * the worker would start its run before the next operation asks.
     */
    async setExtensionEnabled(extensionId, enabled) {
      const open = (await targets()).find(({ type, url }) => type === 'page' && url.startsWith('chrome://extensions'));
      const targetId = open?.targetId ??
        (await cdp.send('Target.createTarget', { url: 'chrome://extensions' })).targetId;
      await until(async () => evaluateIn(targetId, 'typeof chrome.management === \'object\'').catch(() => false),
        10_000, 'chrome://extensions');
      await evaluateIn(targetId, `chrome.management.setEnabled(${JSON.stringify(extensionId)}, ${enabled})`);
    },
    async openPage(url) {
      return (await cdp.send('Target.createTarget', { url })).targetId;
    },
    /**
     * Makes the tab at `url`, which this harness opened, one the extension owns, as if the extension had opened it, and
     * prepares it as the worker prepares a tab before each message (focus emulation, its debugger attached), so a
     * test driving its content script directly sends trusted input the worker accepts. The tab is recorded in the
     * extension's own owned-tab record (owned-tabs.js), which a worker reads once per start: the record is written
     * only once the extension's run has begun (a worker started, its record read), then a fresh worker reads it.
     * pageInput's check is untouched: input still goes only to a tab the record holds.
     */
    async ownPage(extensionId, url) {
      const tabId = await until(async () => (await this.tabs(extensionId)).find((tab) => tab.url === url)?.id,
        15_000, `the tab at ${url}`).catch(stalled);
      // A stopped worker is woken by a closed tab, whose removal reads the record and begins the extension's run.
      await this.stopWorker(extensionId);
      await until(() => this.inWorker(extensionId,
        `chrome.storage.session.get(${JSON.stringify(RUN_KEY)}).then((stored) => stored[${JSON.stringify(RUN_KEY)}])`),
      15_000, 'the extension\'s run to begin').catch(stalled);
      await this.inWorker(extensionId, `(async () => {
        const key = ${JSON.stringify(OWNED_KEY)};
        const owned = (await chrome.storage.local.get(key))[key] ?? [];
        await chrome.storage.local.set({ [key]: [...owned.filter((id) => id !== ${tabId}), ${tabId}] });
      })()`);
      await this.stopWorker(extensionId);
      await this.inWorker(extensionId, `(async () => {
        await chrome.debugger.attach({ tabId: ${tabId} }, '1.3').catch((error) => {
          if (!/already attached/i.test(String(error?.message))) throw error;
        });
        await chrome.debugger.sendCommand({ tabId: ${tabId} }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      })()`);
      return tabId;
    },
    /** Closes the browser as a user would, so its session can be restored at the next start. */
    async close() {
      await cdp.send('Browser.close').catch(() => {});
      await Promise.race([exited, sleep(10_000).then(() => child.kill('SIGKILL'))]);
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return exited;
    },
  };
}
