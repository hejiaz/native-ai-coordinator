import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { list, parse, record, v } from '@native-ai/shared';
import { WorkspaceBridgeSecretBinding, workspaceBridgeBindingKey } from '@native-ai/workspace';
import { ProtectedCredentialStore, type SafeStorageAdapter } from '../security/credential-store.ts';

/** Every workspace bridge's secrets, at most one per workspace and connection. */
export const WorkspaceBridgeSecretBindings = v.pipe(list(WorkspaceBridgeSecretBinding, { maxItems: 256 }),
  v.check((bindings) => new Set(bindings.map(({ workspaceId, connectionId }) =>
    workspaceBridgeBindingKey(workspaceId, connectionId))).size === bindings.length,
  'must not repeat a workspace and connection'));

const StoredCredentials = record({ bindings: WorkspaceBridgeSecretBindings });

const CREDENTIAL_FILE = 'workspace-bridges/credentials.safe';

export async function loadWorkspaceBridgeCredentials(
  userDataDir: string,
  safeStorage: SafeStorageAdapter,
): Promise<WorkspaceBridgeSecretBinding[]> {
  const path = join(userDataDir, CREDENTIAL_FILE);
  // No stored bindings needs no OS protection; the store still fails closed once a file exists.
  try { await fs.lstat(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return (await new ProtectedCredentialStore(safeStorage, path, StoredCredentials).load())?.bindings ?? [];
}

export const validateWorkspaceBridgeSecretBindings = (input: unknown): WorkspaceBridgeSecretBinding[] =>
  parse(WorkspaceBridgeSecretBindings, input, 'workspace bridge credentials');

export async function saveWorkspaceBridgeCredentials(
  userDataDir: string,
  safeStorage: SafeStorageAdapter,
  bindings: readonly WorkspaceBridgeSecretBinding[],
): Promise<void> {
  const store = new ProtectedCredentialStore(safeStorage, join(userDataDir, CREDENTIAL_FILE), StoredCredentials);
  if (bindings.length === 0) await store.clear();
  else await store.save({ bindings: [...bindings] });
}

export function createWorkspaceBridgeCredentials(
  workspaceId: string,
  connectionId: string,
): WorkspaceBridgeSecretBinding {
  return {
    workspaceId,
    connectionId,
    bearerToken: randomBytes(32).toString('base64url'),
    pathSecret: randomBytes(32).toString('base64url'),
  };
}

export function replaceWorkspaceBridgeCredential(
  bindings: readonly WorkspaceBridgeSecretBinding[],
  replacement: WorkspaceBridgeSecretBinding | undefined,
  workspaceId: string,
  connectionId: string,
): WorkspaceBridgeSecretBinding[] {
  const retained = bindings.filter((binding) => workspaceBridgeBindingKey(binding.workspaceId, binding.connectionId) !==
    workspaceBridgeBindingKey(workspaceId, connectionId));
  return replacement ? [...retained, replacement] : retained;
}
