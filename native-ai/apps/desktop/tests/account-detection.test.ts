import assert from 'node:assert/strict';
import test from 'node:test';

import { BRIDGE_HOST_UNREACHABLE, BRIDGE_SOCKET_PATH_TOO_LONG } from '@native-ai/native-bridge';

import type { DesktopInternalResults, PrivilegedUtilityFacade } from '../main/coordinator/internal-contracts.ts';
import { createAccountDetection } from '../main/privileged/connect-detected.ts';
import type { ReadResults } from '../shared/contracts.ts';
import { validateEventEnvelope } from '../shared/schema.ts';
import { command, privilegedFacade } from './privileged-test-support.ts';

type BrowserAccounts = DesktopInternalResults['connect_browser_accounts'];

const METHODS = [
  { providerId: 'anthropic', method: 'browser' },
  { providerId: 'openai', method: 'official_client' },
];
const CLAUDE = { connectionId: 'account:claude', providerId: 'anthropic', connected: true };
const GEMINI = { connectionId: 'account:gemini', providerId: 'google', connected: true };
const unread = (providerId: string, providerOrigin: string, browserProfileId?: string) =>
  ({ providerId, providerOrigin, reason: 'no answer', ...browserProfileId ? { browserProfileId } : {} });

/**
 * A utility stand-in at provider setup revision 7, whose browser pages answer as `browser` says for the providers a
 * pass asks of (every one when it names none). Each internal request is logged as `kind[:providers]`.
 */
function fakeUtility(browser: (providerIds?: readonly string[]) => Promise<BrowserAccounts>) {
  const log: string[] = [];
  const backend: PrivilegedUtilityFacade = {
    read: async (request) => {
      if (request.read === 'provider_setup') {
        return { revision: 7, methods: METHODS, candidates: [], termsDisclosures: [] } as never;
      }
      throw new Error(`unexpected read ${request.read}`);
    },
    internal: (async (request: { kind: string; providerId?: string; providerIds?: string[] }) => {
      log.push(`${request.kind}${request.providerIds ? `:${request.providerIds.join(',')}` : ''}`);
      if (request.kind === 'connect_official_client') {
        return { connectionId: 'client:openai', providerId: 'openai', connected: true };
      }
      if (request.kind === 'connect_browser_accounts') return browser(request.providerIds);
      throw new Error(`unexpected internal request ${request.kind}`);
    }) as PrivilegedUtilityFacade['internal'],
    command: (async () => { throw new Error('detection runs no utility command'); }) as PrivilegedUtilityFacade['command'],
    subscribe: () => () => {},
  };
  return { backend, log };
}

/** Timers that run only when the test says their time has passed. */
function manualTimer() {
  const timers: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
  return {
    timer: (run: () => void, delayMs: number) => {
      const entry = { run, delayMs, cancelled: false };
      timers.push(entry);
      return () => { entry.cancelled = true; };
    },
    pending: () => timers.filter(({ cancelled }) => !cancelled).map(({ delayMs }) => delayMs),
    /** Runs every timer still pending, as if its delay had passed. */
    elapse: () => {
      for (const entry of timers.filter(({ cancelled }) => !cancelled)) { entry.cancelled = true; entry.run(); }
    },
  };
}

/** Lets every pending promise and immediate run. */
const settled = async () => { for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve)); };

/** Main's detection over `utility`, on a Mac with the Codex client installed, and the privileged facade that serves it. */
function mainProcess(utility: ReturnType<typeof fakeUtility>) {
  const clock = manualTimer();
  const authority = {
    detectOfficialClient: async () => '/Users/owner/.local/bin/codex',
  };
  const detection = createAccountDetection(utility.backend, authority, clock.timer);
  const facade = privilegedFacade(utility.backend, authority, Date.now, detection);
  const read = () => facade.read({ requestId: 'request:detected', read: 'detected_accounts', params: {} }) as
    Promise<ReadResults['detected_accounts']>;
  /** The next wake after which no pass is reading browser pages: the end of the pass running or about to run. */
  const passEnds = () => new Promise<void>((resolve) => {
    const stop = detection.subscribe(() => {
      if (detection.latest().results.some(({ outcome }) => outcome === 'checking')) return;
      stop();
      resolve();
    });
  });
  /** Lets a minute pass, and waits for the pass main then runs. */
  const retryPasses = async () => {
    const ended = passEnds();
    clock.elapse();
    await ended;
  };
  const browserRows = async () => (await read()).results.filter(({ method }) => method === 'browser');
  return { clock, detection, facade, read, passEnds, retryPasses, browserRows };
}

test('main keeps the latest detection, which the renderer reads, and wakes it as a pass begins to read the pages and '
  + 'as each pass ends', async () => {
  const utility = fakeUtility(async () => ({ accounts: [CLAUDE], unreachable: [] }));
  const main = mainProcess(utility);
  assert.deepEqual(await main.read(), { revision: 0, results: [] }, 'before the first pass begins it has found nothing');
  const wakes: unknown[] = [];
  main.detection.subscribe((event) => wakes.push(validateEventEnvelope(event)));

  await main.detection.run();
  const launch = await main.read();
  assert.deepEqual(launch, { revision: 2, results: [
    { providerId: 'openai', method: 'official_client', connectionId: 'client:openai', outcome: 'connected',
      detail: 'Connected and verified.' },
    { providerId: 'anthropic', method: 'browser', connectionId: 'account:claude', outcome: 'connected',
      detail: 'Connected and verified.' },
  ] });
  assert.deepEqual(wakes, [{ event: 'detection_changed', cursor: 1, payload: {} },
    { event: 'detection_changed', cursor: 2, payload: {} }], 'one as the pass begins to read the pages, one as it ends');

  const checked = await main.facade.command(command('connect_detected_accounts', {}, 7));
  assert.deepEqual(checked.results, launch.results, 'the owner\'s Check answers with what its pass found');
  assert.equal((await main.read()).revision, 4, 'and main keeps it as the latest detection');
  assert.equal(wakes.length, 4);
  assert.deepEqual(main.clock.pending(), [], 'a detection every page answered schedules nothing');
});

test('while no browser profile\'s host serves, main tries again every five seconds without waking the renderer, and '
  + 'asks nothing else; once a host serves, it reads the pages and nothing runs again', async () => {
  let serving = false;
  const utility = fakeUtility(async () => {
    if (!serving) throw new Error(BRIDGE_HOST_UNREACHABLE);
    return { accounts: [CLAUDE], unreachable: [] };
  });
  const main = mainProcess(utility);
  await main.detection.run();
  assert.deepEqual(await main.browserRows(), [{ method: 'browser', outcome: 'deferred', detail: BRIDGE_HOST_UNREACHABLE }]);
  assert.deepEqual(main.clock.pending(), [5_000], 'an extension added now is found within seconds, not a minute');

  const wakes: string[] = [];
  main.detection.subscribe(() => wakes.push(main.detection.latest().results.map(({ outcome }) => outcome).join()));
  utility.log.length = 0;
  main.clock.elapse();
  await settled();
  assert.deepEqual(utility.log, ['connect_browser_accounts'], 'every origin, and no official client again');
  assert.deepEqual(wakes, [], 'a host still absent changes nothing the renderer shows');
  assert.deepEqual(main.clock.pending(), [5_000]);

  serving = true;
  await main.retryPasses();
  assert.deepEqual((await main.read()).results.map(({ providerId, outcome }) => `${providerId}:${outcome}`),
    ['openai:connected', 'anthropic:connected'], 'the clients the launch found stay found');
  assert.deepEqual(main.clock.pending(), []);
});

test('a detection that left pages unread reads only those again each minute, and keeps what the others answered',
  async () => {
    const answers: BrowserAccounts[] = [
      { accounts: [CLAUDE], unreachable: [unread('google', 'https://gemini.google.com', 'a'),
        unread('google', 'https://gemini.google.com', 'b'), unread('xai', 'https://grok.com')] },
      { accounts: [GEMINI], unreachable: [unread('xai', 'https://grok.com')] },
      { accounts: [], unreachable: [] },
    ];
    const utility = fakeUtility(async () => answers.shift()!);
    const main = mainProcess(utility);
    await main.detection.run();
    assert.deepEqual((await main.browserRows()).at(-1), { method: 'browser', outcome: 'partial',
      detail: 'Some provider pages did not answer: https://gemini.google.com: no answer; https://grok.com: no answer' });
    assert.deepEqual(main.clock.pending(), [60_000]);

    utility.log.length = 0;
    await main.retryPasses();
    assert.deepEqual(utility.log, ['connect_browser_accounts:google,xai']);
    assert.deepEqual((await main.browserRows()).map(({ connectionId, outcome, detail }) =>
      `${connectionId ?? 'extension'}:${outcome}${outcome === 'partial' ? `: ${detail}` : ''}`), [
      'account:claude:connected', 'account:gemini:connected',
      'extension:partial: Some provider pages did not answer: https://grok.com: no answer',
    ]);
    assert.deepEqual(main.clock.pending(), [60_000]);

    utility.log.length = 0;
    await main.retryPasses();
    assert.deepEqual(utility.log, ['connect_browser_accounts:xai']);
    assert.deepEqual((await main.browserRows()).map(({ connectionId }) => connectionId),
      ['account:claude', 'account:gemini'], 'every page has answered');
    assert.deepEqual(main.clock.pending(), []);
  });

test('a retry still reading the provider pages says it is checking them once it outlasts a second, not the last '
  + 'pass\'s not connected, until its own answer replaces that', async () => {
  // A launch whose host served only after Chrome opened: the launch pass and the first retry find no host serving; the
  // next retry finds it serving and asks the provider origins one at a time, and has not answered when the app is quit.
  let reads = 0;
  let readBegan!: () => void;
  const began = new Promise<void>((resolve) => { readBegan = resolve; });
  let answer!: (accounts: BrowserAccounts) => void;
  const utility = fakeUtility(async () => {
    reads += 1;
    if (reads < 3) throw new Error(BRIDGE_HOST_UNREACHABLE);
    readBegan();
    return new Promise<BrowserAccounts>((resolve) => { answer = resolve; });
  });
  const main = mainProcess(utility);
  const shown: string[] = [];
  main.detection.subscribe(() => shown.push(main.detection.latest().results
    .filter(({ method }) => method === 'browser').map(({ outcome }) => outcome).join()));
  await main.detection.run();
  main.clock.elapse();
  await settled();
  const notConnected = { method: 'browser', outcome: 'deferred', detail: BRIDGE_HOST_UNREACHABLE };
  assert.deepEqual(await main.browserRows(), [notConnected]);

  const ended = main.passEnds();
  main.clock.elapse();
  await began;
  assert.deepEqual(await main.browserRows(), [notConnected], 'a host found within a second shows no Checking');
  assert.deepEqual(main.clock.pending(), [1_000]);
  main.clock.elapse();
  assert.deepEqual(await main.browserRows(), [{ method: 'browser', outcome: 'checking',
    detail: 'Checking the provider pages in Chrome, one at a time.' }], 'the earlier not connected is not current');
  assert.deepEqual(shown, ['checking', 'deferred', 'checking'],
    'the launch pass and the retry that reads the pages wake the renderer; the retry that found no host does not');

  answer({ accounts: [CLAUDE], unreachable: [] });
  await ended;
  assert.deepEqual(await main.browserRows(), [{ providerId: 'anthropic', method: 'browser',
    connectionId: 'account:claude', outcome: 'connected', detail: 'Connected and verified.' }]);
  assert.deepEqual(main.clock.pending(), []);
});

test('a browser half that failed, or needs the account-holder, is not run again', async () => {
  for (const reason of [BRIDGE_SOCKET_PATH_TOO_LONG, 'browser accounts cannot be connected in this mode']) {
    const main = mainProcess(fakeUtility(async () => { throw new Error(reason); }));
    await main.detection.run();
    assert.deepEqual((await main.browserRows()).map(({ outcome }) => outcome),
      [reason === BRIDGE_SOCKET_PATH_TOO_LONG ? 'needs_attention' : 'failed']);
    assert.deepEqual(main.clock.pending(), [], reason);
  }
});

test('the owner\'s Check runs a whole detection after the pass running now, against the setup the owner saw, and '
  + 'replaces the waiting retry', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let passes = 0;
    const utility = fakeUtility(async () => {
      passes += 1;
      if (passes === 1) await held;
      throw new Error(BRIDGE_HOST_UNREACHABLE);
    });
    const main = mainProcess(utility);
    const launch = main.detection.run();
    const check = main.facade.command(command('connect_detected_accounts', {}, 7));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(passes, 1, 'the Check waits for the pass running');
    release();
    await Promise.all([launch, check]);
    assert.deepEqual(utility.log, ['connect_official_client', 'connect_browser_accounts', 'connect_official_client',
      'connect_browser_accounts']);
    assert.deepEqual(main.clock.pending(), [5_000], 'one retry waits, the later pass\'s');

    const before = (await main.read()).revision;
    await assert.rejects(main.facade.command(command('connect_detected_accounts', {}, 6)),
      /provider setup revision conflict/);
    assert.equal((await main.read()).revision, before, 'a Check against another setup changes nothing');
    assert.deepEqual(main.clock.pending(), [5_000], 'and leaves the retry waiting');
  });
