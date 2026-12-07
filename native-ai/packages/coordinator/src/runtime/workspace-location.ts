import type {
  ArtifactRef,
  AssignmentRecord,
  NativeSessionRecord,
  ReadyFileArtifactRef,
  WorktreeRecord,
} from '@native-ai/shared';

import type { CoordinatorDatabase } from '../database.ts';

export interface ExecutionLocation {
  rootPath: string;
  worktree?: WorktreeRecord;
}

export async function assignmentExecutionLocation(
  database: CoordinatorDatabase,
  workspaceId: string,
  assignment: AssignmentRecord,
): Promise<ExecutionLocation> {
  return executionLocation(database, workspaceId, assignment.worktreeId);
}

export function assignmentExecutionLocationFromSnapshot(
  workspace: { workspaceId: string; rootPath: string },
  worktrees: readonly WorktreeRecord[],
  assignment: Pick<AssignmentRecord, 'worktreeId'>,
): ExecutionLocation {
  const location = checkoutLocation(workspace, worktrees, assignment);
  if (!location) throw new Error(`worktree is unavailable: ${assignment.worktreeId}`);
  return location;
}

/**
 * The checkout an assignment or session with `worktreeId` works in, from a snapshot of its workspace and worktrees: the
 * workspace's own without one, else its worktree's; undefined while that worktree is unavailable.
 */
export function checkoutLocation(
  workspace: { workspaceId: string; rootPath: string },
  worktrees: readonly WorktreeRecord[],
  { worktreeId }: { worktreeId?: string },
): ExecutionLocation | undefined {
  if (!worktreeId) return { rootPath: workspace.rootPath };
  const worktree = worktrees.find((candidate) => candidate.worktreeId === worktreeId);
  // A copy stays where its sessions and outputs are found until it is removed, a Merge or a Remove holding it
  // included: Remove deletes the folder only once no session works in it.
  if (!worktree || worktree.workspaceId !== workspace.workspaceId || worktree.state === 'removed') return undefined;
  return { rootPath: worktree.rootPath, worktree };
}

export async function sessionExecutionLocation(
  database: CoordinatorDatabase,
  workspaceId: string,
  session: NativeSessionRecord,
): Promise<ExecutionLocation> {
  const location = await executionLocation(database, workspaceId, session.worktreeId);
  if (location.worktree && location.worktree.baselineCommit !== session.worktreeBaseCommit) {
    throw new Error('native session worktree baseline no longer matches its durable identity');
  }
  return location;
}

export function stampArtifactLocation(artifact: ReadyFileArtifactRef, location: ExecutionLocation): ReadyFileArtifactRef;
export function stampArtifactLocation(artifact: ArtifactRef, location: ExecutionLocation): ArtifactRef;
export function stampArtifactLocation(artifact: ArtifactRef, location: ExecutionLocation): ArtifactRef {
  if (!location.worktree) return artifact;
  return { ...artifact, worktreeId: location.worktree.worktreeId, baseCommit: location.worktree.baselineCommit };
}

async function executionLocation(
  database: CoordinatorDatabase,
  workspaceId: string,
  worktreeId: string | undefined,
): Promise<ExecutionLocation> {
  const [workspace, worktrees] = await Promise.all([
    database.readWorkspace(workspaceId),
    worktreeId ? database.listWorktrees(workspaceId) : Promise.resolve([]),
  ]);
  if (!workspace) throw new Error(`unknown workspace: ${workspaceId}`);
  return assignmentExecutionLocationFromSnapshot(workspace, worktrees, { worktreeId });
}
