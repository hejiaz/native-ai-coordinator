import type { CoordinatorDatabase } from '@native-ai/coordinator';

import { assertWorkspaceBridgeToolAuthority } from './workspace-bridge-authority.ts';

export function workspaceBridgeStatus(
  workspaceId: string,
  connectionId: string,
  state: 'running' | 'stopped',
) {
  return {
    workspaceId,
    connectionId,
    state,
    reachability: 'loopback_only' as const,
    providerAttachment: 'unverified' as const,
  };
}

export async function resolveWorkspaceBridgeConfig(
  database: CoordinatorDatabase,
  request: { workspaceId: string; connectionId: string; bearerToken?: string; pathSecret?: string },
) {
  await assertWorkspaceBridgeToolAuthority(database, request.workspaceId, request.connectionId);
  const workspace = await database.readWorkspace(request.workspaceId);
  if (!workspace) throw new Error('workspace bridge authority changed during configuration');
  if (!request.bearerToken || !request.pathSecret) throw new Error('workspace bridge credentials are unavailable');
  return {
    workspaceId: workspace.workspaceId,
    workspaceRoot: workspace.rootPath,
    connectionId: request.connectionId,
    bearerToken: request.bearerToken,
    pathSecret: request.pathSecret,
  };
}
