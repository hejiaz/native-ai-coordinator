import type { CoordinatorDatabase } from '@native-ai/coordinator';
import { reachesWorkspace } from '@native-ai/policy';
import { workspacePermitsTarget, type NativeOperation } from '@native-ai/shared';
import { manifestAccountGroup } from '@native-ai/endpoint';

const READ_TOOLS = new Set(['workspace_list', 'workspace_read', 'workspace_search']);
const WRITE_TOOLS = new Set(['workspace_write', 'workspace_publish']);

export async function assertWorkspaceBridgeToolAuthority(
  database: CoordinatorDatabase,
  workspaceId: string,
  connectionId: string,
  tool?: string,
): Promise<void> {
  const [workspace, targets] = await Promise.all([database.readWorkspace(workspaceId), database.readTargets()]);
  const participating = workspace ? targets.filter(({ entry }) => workspacePermitsTarget(workspace.accountParticipation, {
    accountBindingId: entry.accountBindingId, accountGroupId: manifestAccountGroup(entry.providerId, entry.nativeModeId).id,
  })) : [];
  if (!participating.some(({ entry }) => entry.accountBindingId === connectionId)) {
    throw new Error('workspace bridge requires a connected account taking part in the workspace');
  }
  const offered = participating.filter(({ entry, unavailable }) =>
    unavailable === undefined && entry.accountBindingId === connectionId);
  if (offered.length === 0) throw new Error('workspace bridge account is not connected to its subscription');
  if (!offered.some(({ entry }) => reachesWorkspace(entry, requiredOperations(tool)))) {
    throw new Error('workspace bridge operation is unavailable for this exact provider account');
  }
}

function requiredOperations(tool: string | undefined): NativeOperation[] {
  if (tool && READ_TOOLS.has(tool)) return ['workspace_read'];
  if (tool && WRITE_TOOLS.has(tool)) return ['workspace_write'];
  return ['workspace_read', 'workspace_write'];
}
