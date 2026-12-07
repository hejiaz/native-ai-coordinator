import { join } from 'node:path';

import { LocalDiagnostics } from '@native-ai/coordinator';
import { createDesktopCoordinatorRuntime } from './coordinator/service.ts';
import { validateCoordinatorWorkerBootstrap, type CoordinatorWorkerBootstrap } from './providers/browser-bridge.ts';
import { createProductionBridgeRuntime } from './providers/bridge-runtime.ts';
import { createProductionCliRuntime } from './providers/official-client.ts';
import { createProductionProviders } from './providers/endpoint-runtime.ts';
import { runtimeUnavailable } from './ipc/utility-client.ts';
import { validateUtilityRequest } from './ipc/utility-protocol.ts';

/** Electron's utility parentPort delivers each message as a MessageEvent; the payload is its `data`. */
interface UtilityParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

const parentPort = (process as typeof process & { parentPort?: UtilityParentPort }).parentPort;
if (!parentPort) throw new Error('coordinator utility requires a parent message port');

const userDataDir = process.env.NATIVE_AI_USER_DATA_DIR;
if (!userDataDir) throw new Error('coordinator utility requires NATIVE_AI_USER_DATA_DIR');
let acceptBootstrap: (value: CoordinatorWorkerBootstrap) => void = () => {};
const bootstrapPromise = new Promise<CoordinatorWorkerBootstrap>((resolve) => { acceptBootstrap = resolve; });
let bootstrapped = false;
const diagnostics = new LocalDiagnostics({ directory: join(userDataDir, 'diagnostics') });
const runtimePromise = bootstrapPromise.then((bootstrap) => {
  if (bootstrap.workspaceBridges.status === 'failed') {
    throw new Error(bootstrap.workspaceBridges.detail);
  }
  return createDesktopCoordinatorRuntime(userDataDir, {
    fakeProviderEnabled: bootstrap.fakeProviderEnabled,
    diagnostics,
    initialWorkspaceBridges: bootstrap.workspaceBridges.value,
    // Both provider runtimes read the saved account bindings from the database this runtime opens.
    ...(!bootstrap.fakeProviderEnabled ? {
      providers: (database) => createProductionProviders(
        createProductionBridgeRuntime(userDataDir, database, bootstrap.productionBridge),
        createProductionCliRuntime(userDataDir, database),
      ),
    } : {}),
  });
});
// Posted before any request's own bootstrap failure, so main can tell an unavailable runtime from a refusal.
void runtimePromise.then((runtime) => runtime.subscribe((event) => {
  parentPort.postMessage({ kind: 'event', value: event });
}), (error: unknown) => {
  parentPort.postMessage(runtimeUnavailable(error));
});
let runtimeClosing: Promise<void> | undefined;

parentPort.on('message', async ({ data: message }) => {
  if (!message || typeof message !== 'object') return;
  const untrusted = message as { id?: unknown; kind?: unknown; value?: unknown };
  if (untrusted.kind === 'bootstrap') {
    if (bootstrapped) return;
    bootstrapped = true;
    acceptBootstrap(validateCoordinatorWorkerBootstrap(untrusted.value));
    return;
  }
  const id = untrusted.id;
  if (!Number.isSafeInteger(id)) return;
  try {
    const request = validateUtilityRequest(message);
    const runtime = await runtimePromise;
    if (request.kind === 'internal' && request.value.kind === 'shutdown_jobs') {
      // Main kills this process right after shutdown_jobs (a signal never reaches `beforeExit`), so close here.
      // A retried quit reuses the closed runtime instead of reading a closed database.
      const value = runtimeClosing ? { stoppedJobIds: [] } : await runtime.internal(request.value);
      runtimeClosing ??= runtime.close().catch(() => {});
      await runtimeClosing;
      parentPort.postMessage({ id, ok: true, value });
      return;
    }
    const value = request.kind === 'command'
      ? await runtime.facade.command(request.value)
      : request.kind === 'read'
        ? await runtime.facade.read(request.value)
        : await runtime.internal(request.value);
    parentPort.postMessage({ id, ok: true, value });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
