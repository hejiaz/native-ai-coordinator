import { resolve } from 'node:path';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { ArtifactRef, WorkspaceRecord, WorktreeRecord } from '@native-ai/shared';

import type { InternalFileAuthority } from './internal-contracts.ts';

/** Resolve an artifact against its durable checkout identity, never merely its relative path. */
export async function artifactFileAuthority(
  database: CoordinatorDatabase,
  workspace: WorkspaceRecord,
  artifact: ArtifactRef,
  worktrees?: readonly WorktreeRecord[],
): Promise<InternalFileAuthority | null> {
  if (artifact.readiness !== 'ready' || artifact.workspaceId !== workspace.workspaceId) return null;
  let rootPath = workspace.rootPath;
  if (artifact.worktreeId) {
    const worktree = (worktrees ?? await database.listWorktrees(workspace.workspaceId)).find((candidate) =>
      candidate.worktreeId === artifact.worktreeId && candidate.baselineCommit === artifact.baseCommit &&
      candidate.state !== 'removed');
    if (!worktree) return null;
    rootPath = worktree.rootPath;
  }
  return {
    workspaceId: workspace.workspaceId,
    artifactId: artifact.artifactId,
    workspaceRoot: rootPath,
    absolutePath: resolve(rootPath, artifact.relativePath),
    relativePath: artifact.relativePath,
    ...(artifact.revisionHash ? { revisionHash: artifact.revisionHash } : {}),
    ...(artifact.worktreeId ? { worktreeId: artifact.worktreeId, baseCommit: artifact.baseCommit } : {}),
  };
}
