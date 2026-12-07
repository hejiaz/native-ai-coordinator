// Electron's main process for the utility check, wired as the app wires it: the built coordinator utility forked
// through utilityProcess, read through the app's utility client, and quit through the app's lifecycle and runtime
// close. It answers once, is then stopped so it cannot answer, and the quit must go on without it. Each step is one
// JSON line on stdout.
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PassThrough } from 'node:stream';

import { app, utilityProcess } from 'electron';

import { createUtilityServiceFacade } from '../../main/ipc/utility-client.ts';
import { createDesktopLifecycle, type QuitImpact } from '../../main/lifecycle/electron-lifecycle.ts';
import { createRuntimeClose } from '../../main/lifecycle/runtime-close.ts';
import { runAsNativeHostIfRequested } from '../../main/providers/native-host-mode.ts';
import {
  NativeMessageDecoder, bridgeSocketPath, browserProfileSocketPath, browserProfileSockets, createInstallationKey,
  encodeNativeMessage, invokeBrowserProfile, nativeHostConfigPath,
} from '@native-ai/native-bridge';

const scenarioOutput = process.stdout;
const report = (step: string, value: Record<string, unknown> = {}): void => {
  scenarioOutput.write(`${JSON.stringify({ step, ...value })}\n`);
};
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

if (process.env.NATIVE_AI_CHECK_NATIVE_HOST_QUIT === '1') {
  void nativeHostQuitScenario().catch((error: unknown) => {
    report('failed', { detail: String(error) });
    app.exit(1);
  });
} else app.whenReady().then(async () => {
  const worker = utilityProcess.fork(process.env.NATIVE_AI_CHECK_WORKER!, [], {
    serviceName: 'Native AI Coordinator',
    env: { NATIVE_AI_USER_DATA_DIR: process.env.NATIVE_AI_CHECK_USER_DATA!, HOME: process.env.HOME ?? '' },
  });
  // Electron gives the utility's pid only once the process has spawned, so it is read after the spawn.
  const spawned = once(worker, 'spawn');
  const exited = new Promise<number>((resolve) => { worker.once('exit', resolve); });
  const utility = createUtilityServiceFacade(worker);
  worker.postMessage({ kind: 'bootstrap', value: {
    fakeProviderEnabled: false,
    productionBridge: { status: 'failed', detail: 'no browser bridge in this check' },
    workspaceBridges: { status: 'ready', value: [] },
  } });
  const quitImpact = (): Promise<QuitImpact> =>
    utility.read({ requestId: `quit-impact:${crypto.randomUUID()}`, read: 'quit_impact', params: {} });
  report('answered', { impact: await quitImpact() });
  await spawned;
  const pid = worker.pid;
  if (pid === undefined) throw new Error('the spawned utility has no pid');

  process.kill(pid, 'SIGSTOP');
  let asked: QuitImpact | undefined | 'never' = 'never';
  const began = Date.now();
  const lifecycle = createDesktopLifecycle({
    platform: process.platform,
    windowCount: () => 0,
    createWindow: async () => {},
    requestQuit: () => { report('quit', { impact: asked ?? 'unknown', afterMs: Date.now() - began }); },
    inspectQuitImpact: quitImpact,
    confirmQuit: async (impact) => { asked = impact; return true; },
    pauseRuntimeForInterruption: async () => {},
    reconcileRuntimeAfterInterruption: async () => {},
    closeRuntime: createRuntimeClose({
      updates: { close: () => {}, settle: async () => {} }, remote: { close: async () => {} }, utility, worker,
    }),
    reportQuitError: (error) => { report('quit_failed', { detail: String(error) }); },
  });
  await lifecycle.beforeQuit({ preventDefault: () => {} });
  const exit = await Promise.race([exited, new Promise<'running'>((resolve) => {
    setTimeout(() => { resolve('running'); }, 10_000);
  })]);
  report('closed', { exit, alive: alive(pid), unavailable: utility.unavailable() ?? null });
  if (alive(pid)) process.kill(pid, 'SIGKILL');
  app.exit(0);
}).catch((error: unknown) => {
  report('failed', { detail: String(error) });
  app.exit(1);
});

/** Real Electron's app.quit must not close a live browser pipe; that pipe ending still ends the native host. */
async function nativeHostQuitScenario(): Promise<void> {
  const root = process.env.NATIVE_AI_CHECK_USER_DATA!;
  const configPath = nativeHostConfigPath(root);
  const key = createInstallationKey();
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify({ schemaVersion: 3, publicKey: key.publicKey }), { mode: 0o600 });
  const browserInput = new PassThrough();
  const browserOutput = new PassThrough();
  // Only this test process substitutes Chrome's pipes; the real host code owns its framing and shutdown.
  Object.defineProperty(process, 'stdin', { value: browserInput });
  Object.defineProperty(process, 'stdout', { value: browserOutput });
  const profile = 'native-host-quit-profile';
  const decoder = new NativeMessageDecoder('toChrome');
  browserOutput.on('data', (chunk: Buffer) => {
    for (const request of decoder.push(chunk) as Array<{ requestId: string }>) {
      const answer = { requestId: request.requestId, status: 'ok', value: 'still connected' };
      browserInput.write(encodeNativeMessage(answer, 'fromChrome'));
    }
  });
  runAsNativeHostIfRequested([process.execPath, '--native-messaging-host', '--config', configPath]);
  browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: profile }, 'fromChrome'));
  await app.whenReady();
  const socketPath = bridgeSocketPath(root);
  const deadline = Date.now() + 5_000;
  while ((await browserProfileSockets(socketPath)).length === 0) {
    if (Date.now() > deadline) throw new Error('native host did not listen');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  let cancelled = false;
  app.on('before-quit', (event) => { cancelled = event.defaultPrevented; });
  app.quit();
  report('application_quit', { cancelled });
  const result = await invokeBrowserProfile(browserProfileSocketPath(socketPath, profile), key.privateKey, {
    requestId: 'bridge:after-application-quit', operation: 'identify', binding: { providerOrigin: 'https://claude.ai' },
    payload: {},
  });
  report('after_application_quit', { result });
  report('browser_pipe_ending');
  browserInput.end();
}
