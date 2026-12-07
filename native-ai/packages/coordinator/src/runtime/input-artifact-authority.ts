import { artifactMatchesExecutionLocation, type ReadyFileArtifactRef } from '@native-ai/shared';
import type { ArtifactResolver } from '@native-ai/endpoint';
import type { CoordinatorDatabase } from '../database.ts';
import { checkoutLocation } from './workspace-location.ts';

/**
 * Which ready file of this workspace an artifact id names, in the checkout recorded on it: the one owner of that rule.
 * Of a row of this workspace it does not resolve, it gives the path, which the refusal names; of another workspace's
 * row, nothing. The pinned artifact owns its source checkout; this grants no execution or write access to that checkout.
 */
export function artifactSourceResolver(database: CoordinatorDatabase, workspaceId: string): ArtifactResolver {
  return async (artifactId) => {
    const artifact = await database.readArtifact(artifactId);
    if (!artifact || artifact.workspaceId !== workspaceId) return undefined;
    const unresolved = { unresolvedPath: artifact.relativePath };
    if (artifact.readiness !== 'ready') return unresolved;
    const workspace = await database.readWorkspace(workspaceId);
    if (!workspace) return unresolved;
    const location = checkoutLocation(workspace,
      artifact.worktreeId ? await database.listWorktrees(workspaceId) : [], artifact);
    if (!location || !artifactMatchesExecutionLocation(artifact, location)) return unresolved;
    // The artifact schema gives every ready row its revision and timestamp.
    return { artifact: artifact as ReadyFileArtifactRef, sourceRoot: location.rootPath };
  };
}
