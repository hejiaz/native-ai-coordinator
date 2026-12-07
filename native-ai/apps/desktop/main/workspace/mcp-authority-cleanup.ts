import type { WorkspaceBridgeSecretBinding } from '@native-ai/workspace';

import type { SafeStorageAdapter } from '../security/credential-store.ts';
import { loadWorkspaceBridgeCredentials, saveWorkspaceBridgeCredentials } from './mcp-credentials.ts';

export interface WorkspaceBridgeRuntimeControl {
  set(binding: WorkspaceBridgeSecretBinding, enabled: boolean): Promise<void>;
}

export interface WorkspaceBridgeAuthorityCleanup {
  removed: number;
  rollback(): Promise<void>;
}

/** Stops listeners and removes their OS-protected credentials as one recoverable privileged operation. */
export async function removeWorkspaceBridgeAuthority(
  userDataDir: string,
  safeStorage: SafeStorageAdapter,
  workspaceId: string,
  runtime: WorkspaceBridgeRuntimeControl,
): Promise<WorkspaceBridgeAuthorityCleanup> {
  const before = await loadWorkspaceBridgeCredentials(userDataDir, safeStorage);
  const affected = before.filter((binding) => binding.workspaceId === workspaceId);
  const retained = before.filter((binding) => binding.workspaceId !== workspaceId);
  const stopped: WorkspaceBridgeSecretBinding[] = [];
  try {
    for (const binding of affected) {
      await runtime.set(binding, false);
      stopped.push(binding);
    }
    await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, retained);
  } catch (error) {
    await restoreStopped(userDataDir, safeStorage, before, stopped, runtime, error);
  }

  let restored = false;
  return {
    removed: affected.length,
    rollback: async () => {
      if (restored) return;
      restored = true;
      await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, before);
      for (const binding of affected) await runtime.set(binding, true);
    },
  };
}

async function restoreStopped(
  userDataDir: string,
  safeStorage: SafeStorageAdapter,
  before: WorkspaceBridgeSecretBinding[],
  stopped: WorkspaceBridgeSecretBinding[],
  runtime: WorkspaceBridgeRuntimeControl,
  cause: unknown,
): Promise<never> {
  try {
    await saveWorkspaceBridgeCredentials(userDataDir, safeStorage, before);
    for (const binding of stopped) await runtime.set(binding, true);
  } catch (rollbackError) {
    throw new AggregateError(
      [cause, rollbackError],
      'workspace bridge cleanup failed and its prior authority could not be fully restored',
    );
  }
  throw cause;
}
