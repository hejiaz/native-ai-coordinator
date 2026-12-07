import {
  createInstallationKey,
  InstallationPrivateKey,
  installationKeyPath,
  installationPublicKey,
  nativeHostConfigPath,
} from '@native-ai/native-bridge';
import { atomicWritePrivate, bool, exactly, parse, record, text, v, variant } from '@native-ai/shared';
import { ProtectedCredentialStore, type SafeStorageAdapter } from '../security/credential-store.ts';
import { privateRoots, redactedMessage } from '../security/redacted-message.ts';
import { WorkspaceBridgeSecretBindings } from '../workspace/mcp-credentials.ts';

/** What the coordinator's bridge client needs from main: the installation key that opens every connection. */
const StoredInstallationKey = record({ installationKey: InstallationPrivateKey });

/** The installation key main read for the bridge, or why it could not. */
export const ProductionBridgeBootstrapResult = variant('status', [
  record({ status: exactly('ready'), value: StoredInstallationKey }),
  record({ status: exactly('failed'), detail: text() }),
]);
export type ProductionBridgeBootstrapResult = v.InferOutput<typeof ProductionBridgeBootstrapResult>;

const CoordinatorWorkerBootstrap = record({
  fakeProviderEnabled: bool(),
  productionBridge: ProductionBridgeBootstrapResult,
  workspaceBridges: variant('status', [
    record({ status: exactly('ready'), value: WorkspaceBridgeSecretBindings }),
    record({ status: exactly('failed'), detail: text() }),
  ]),
});
export type CoordinatorWorkerBootstrap = v.InferOutput<typeof CoordinatorWorkerBootstrap>;

/** The main process's bootstrap, checked as the utility receives it; any malformed part refuses the whole of it. */
export function validateCoordinatorWorkerBootstrap(value: unknown): CoordinatorWorkerBootstrap {
  try {
    return parse(CoordinatorWorkerBootstrap, value, 'utility bootstrap');
  } catch {
    throw new Error('utility bootstrap is invalid');
  }
}

/**
 * Main-process boundary: safeStorage is used here and nowhere in the utility. The installation's one bridge key is
 * read from the OS-protected credential store, created there the first time, and host.json is written with its public
 * half, so the native host authenticates the coordinator from the moment it starts. The returned key is meant for
 * Electron's private main-to-utility message port; it is never put in an environment variable, database, workspace,
 * diagnostic, or renderer response.
 */
export async function activateProductionBridge(
  userDataDir: string,
  safeStorage: SafeStorageAdapter,
): Promise<ProductionBridgeBootstrapResult> {
  try {
    const store = new ProtectedCredentialStore(safeStorage, installationKeyPath(userDataDir), StoredInstallationKey);
    let stored = await store.load();
    if (!stored) {
      stored = { installationKey: createInstallationKey().privateKey };
      await store.save(stored);
    }
    await atomicWritePrivate(nativeHostConfigPath(userDataDir),
      JSON.stringify({ schemaVersion: 3, publicKey: installationPublicKey(stored.installationKey) }, null, 2));
    return { status: 'ready', value: stored };
  } catch (error) {
    return { status: 'failed', detail: redactedMessage(error, privateRoots(userDataDir)) };
  }
}
