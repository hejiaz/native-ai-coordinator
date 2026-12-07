// The desktop as it launches, end to end on this machine: the renderer controller, main's account detection on a
// manual timer, main's dispatch and privileged facade, the utility client over a stand-in process that runs the
// coordinator runtime behind the real request and response checks, the production providers, and the real native
// messaging broker of each browser profile, whose extension is a fake that answers each identify as its test says.
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { TestContext } from 'node:test';

import type { UtilityProcess } from 'electron';
import {
  bridgeSocketPath,
  browserProfileSocketPath,
  createInstallationKey,
  encodeNativeMessage,
  NativeMessageDecoder,
  startNativeMessagingBroker,
} from '@native-ai/native-bridge';

import { createDesktopCoordinatorRuntime, type DesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { createDispatchCore } from '../main/ipc/dispatch-core.ts';
import { createUtilityServiceFacade } from '../main/ipc/utility-client.ts';
import { validateUtilityRequest } from '../main/ipc/utility-protocol.ts';
import { createAccountDetection } from '../main/privileged/connect-detected.ts';
import { privilegedFacade } from './privileged-test-support.ts';
import { createProductionBridgeRuntime } from '../main/providers/bridge-runtime.ts';
import { createProductionProviders } from '../main/providers/endpoint-runtime.ts';
import { createProductionCliRuntime } from '../main/providers/official-client.ts';
import { createDesktopAppController } from '../renderer/controller.ts';
import type { AnyCommandEnvelope, AnyReadEnvelope, NativeAIAPI } from '../shared/contracts.ts';
import { TEST_ROOTS } from './canonical-fixtures.ts';

/** What a fake extension's page answers an identify at one provider origin with, or how it fails to. */
export type PageAnswer =
  | { accountId: string; models?: Record<string, string[] | { unread: string }> }
  | { accountId: null; reason: string }
  | 'silent'
  | 'disconnect';

/** A request the native host relays to the extension, as much of it as the fake extension reads. */
interface BrowserRequest {
  requestId?: string;
  operation: string;
  binding: { providerOrigin: string; sessionClaim?: string };
  payload: { attemptId?: string };
}

/** Runs `run` once, `delayMs` from now, only when the test says that much time has passed. */
export function manualTimer() {
  const timers: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
  const watchers = new Set<(delayMs: number) => void>();
  return {
    timers,
    timer: (run: () => void, delayMs: number) => {
      const entry = { run, delayMs, cancelled: false };
      timers.push(entry);
      for (const watcher of watchers) watcher(delayMs);
      return () => { entry.cancelled = true; };
    },
    /** Calls `watcher` with each delay set from now on, until the returned stop is called. */
    watch: (watcher: (delayMs: number) => void) => {
      watchers.add(watcher);
      return () => { watchers.delete(watcher); };
    },
    pending: () => timers.filter(({ cancelled }) => !cancelled).map(({ delayMs }) => delayMs),
    /** Runs every timer still pending, as if its delay had passed, waits for `settled` if any ran, says how many. */
    async elapse(settled: () => Promise<unknown>): Promise<number> {
      const due = timers.filter((entry) => !entry.cancelled);
      for (const entry of due) { entry.cancelled = true; entry.run(); }
      if (due.length) await settled();
      return due.length;
    },
  };
}

/**
 * A utility process stand-in: each message main posts is checked as the worker checks it and served by `runtime`;
 * each reply goes back through the utility client, which checks it against the result schemas.
 */
class RuntimeUtilityProcess {
  private readonly listeners = new Map<string, Array<(value?: unknown) => void>>();
  private readonly runtime: () => DesktopCoordinatorRuntime;
  readonly served: string[] = [];

  constructor(runtime: () => DesktopCoordinatorRuntime) { this.runtime = runtime; }

  on(event: string, listener: (value?: unknown) => void): this {
    this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]);
    return this;
  }

  once(event: string, listener: (value?: unknown) => void): this {
    return this.on(event, listener);
  }

  postMessage(message: { id: number }): void {
    void this.serve(message).then((reply) => {
      for (const listener of this.listeners.get('message') ?? []) listener(structuredClone(reply));
    });
  }

  private async serve(message: { id: number }): Promise<unknown> {
    try {
      const request = validateUtilityRequest(structuredClone(message));
      const runtime = this.runtime();
      this.served.push(request.kind === 'command' ? request.value.command
        : request.kind === 'read' ? request.value.read : request.value.kind);
      const value = request.kind === 'command' ? await runtime.facade.command(request.value)
        : request.kind === 'read' ? await runtime.facade.read(request.value) : await runtime.internal(request.value);
      return { id: message.id, ok: true, value };
    } catch (error) {
      return { id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

/**
 * One test's machine: a home short enough for the bridge sockets (the app derives their folder from the home), an app
 * data folder and an installation key. Everything it starts stops, last started first, once the test ends.
 */
export async function launchHarness(t: TestContext) {
  const started: Array<() => Promise<unknown> | unknown> = [];
  t.after(async () => { for (const stop of started.reverse()) await stop(); });
  const previousHome = process.env.HOME;
  const home = await mkdtemp('/tmp/na-home-');
  process.env.HOME = home;
  started.push(async () => {
    process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-launch-'));
  started.push(() => rm(userDataDir, { recursive: true, force: true }));
  // The folder the owner picks whenever the app asks for a workspace.
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-launch-workspace-'));
  started.push(() => rm(workspaceRoot, { recursive: true, force: true }));
  const key = createInstallationKey();

  /**
   * One browser profile's native host, as Chrome starts it for the extension: the real broker on the profile's
   * socket, fed by a fake extension that answers each identify with `answer(origin)`, waiting `responseTimeoutMs`.
   */
  async function browserProfile(
    browserProfileId: string,
    answer: (providerOrigin: string) => PageAnswer,
    { responseTimeoutMs = 300 }: { responseTimeoutMs?: number } = {},
  ) {
    const browserInput = new PassThrough();
    const browserOutput = new PassThrough();
    const asked: string[] = [];
    const released: string[] = [];
    const decoder = new NativeMessageDecoder('toChrome');
    const broker = await startNativeMessagingBroker({
      socketPath: bridgeSocketPath(userDataDir), installationKey: async () => key.publicKey, browserInput,
      browserOutput, responseTimeoutMs,
    });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      browserInput.end();
      await broker.close();
    };
    started.push(close);
    const write = (requestId: string, value: object) => {
      if (!closed) browserInput.write(encodeNativeMessage({ requestId, status: 'ok', value }, 'fromChrome'));
    };
    browserOutput.on('data', (chunk: Buffer) => {
      for (const request of decoder.push(chunk) as BrowserRequest[]) {
        if (!request.requestId || closed) continue;
        // A session's tab stops being kept loaded once the app lets go of the session.
        if (request.operation === 'release_hold') {
          released.push(request.binding.sessionClaim!);
          write(request.requestId, { released: true });
          continue;
        }
        const { providerOrigin } = request.binding;
        asked.push(providerOrigin);
        const page = answer(providerOrigin);
        if (page === 'silent') continue;
        // Chrome ends a native host whose extension went away.
        if (page === 'disconnect') { void close(); continue; }
        write(request.requestId,
          { browserProfileId, providerOrigin, ...page.accountId === null ? page : { models: {}, ...page } });
      }
    });
    browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId }, 'fromChrome'));
    const socket = browserProfileSocketPath(bridgeSocketPath(userDataDir), browserProfileId);
    for (let wait = 0; wait < 200 && !await access(socket).then(() => true, () => false); wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { asked, released, close };
  }

  /**
   * The desktop on this machine's app data, as the app launches it: the runtime with the production providers and the
   * installation key, main's account detection, whose minute timer the test drives, and a renderer controller.
   * `restart` closes the runtime and opens it again on the same folder behind the same utility client.
   */
  async function desktop() {
    const open = () => createDesktopCoordinatorRuntime(userDataDir, {
      fakeProviderEnabled: false,
      providers: (database) => createProductionProviders(
        createProductionBridgeRuntime(userDataDir, database,
          { status: 'ready', value: { installationKey: key.privateKey } }),
        createProductionCliRuntime(userDataDir, database),
      ),
    });
    let runtime = await open();
    let running = true;
    const close = async () => {
      if (!running) return;
      running = false;
      await runtime.close();
    };
    started.push(close);
    const child = new RuntimeUtilityProcess(() => runtime);
    const utility = createUtilityServiceFacade(child as unknown as UtilityProcess);
    const authority = {
      chooseDirectory: async () => workspaceRoot, revealFile: async () => {}, openFile: async () => {},
      detectOfficialClient: async () => undefined,
    };
    const clock = manualTimer();
    const detection = createAccountDetection(utility, authority, clock.timer);
    const core = createDispatchCore(privilegedFacade(utility, authority, Date.now, detection), TEST_ROOTS);
    const api: NativeAIAPI = {
      command: ((request: AnyCommandEnvelope) => core.dispatchCommand(request)) as NativeAIAPI['command'],
      read: ((request: AnyReadEnvelope) => core.dispatchRead(request)) as NativeAIAPI['read'],
      subscribe: () => () => {},
    };
    const controller = createDesktopAppController(api);
    // The end of the pass the timers start: a wake after which no pass is reading browser pages, or, for a pass that
    // found what it found before and so wakes nobody, the next read it schedules. Its one-second Checking notice is
    // set as it begins, not as it ends.
    const passEnds = () => new Promise<void>((resolve) => {
      const done = () => { stopWake(); stopClock(); resolve(); };
      const stopWake = detection.subscribe(() => {
        if (!detection.latest().results.some(({ outcome }) => outcome === 'checking')) done();
      });
      const stopClock = clock.watch((delayMs) => { if (delayMs !== 1_000) done(); });
    });
    return {
      controller,
      clock,
      child,
      runtime: () => runtime,
      /** Runs the detection main runs at every launch, and starts the renderer, which reads what it found. */
      async launch() {
        await detection.run();
        await controller.start();
      },
      /**
       * Lets main's pending retry timers fire, waits for the pass they start, and has the renderer read what it found,
       * as main's wake makes it; says how many timers fired.
       */
      async retryPasses() {
        const ended = passEnds();
        const fired = await clock.elapse(() => ended);
        await controller.refreshDetection();
        return fired;
      },
      async restart() {
        await close();
        runtime = await open();
        running = true;
      },
      close,
    };
  }

  return { home, userDataDir, workspaceRoot, key, browserProfile, desktop };
}
