import { join } from 'node:path';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import { ensurePrivateDirectory, sha256, type WorktreeRecord } from '@native-ai/shared';
import { WorktreeManager } from '@native-ai/workspace';
import { snapshotRevision } from './projections.ts';

export function worktreesRevision(worktrees: WorktreeRecord[]): number {
  return worktrees.length === 0 ? 0 : snapshotRevision(worktrees);
}

export async function createAssignmentWorktree(input: {
  database: CoordinatorDatabase;
  userDataDir: string;
  workspaceId: string;
  assignmentId: string;
  worktreeId: string;
  baseline: string;
  expectedRevision: number;
}): Promise<{ revision: number; worktree: WorktreeRecord }> {
  const existing = await input.database.listWorktrees(input.workspaceId);
  assertRevision(existing, input.expectedRevision);
  const [workspace, assignment] = await Promise.all([
    input.database.readWorkspace(input.workspaceId),
    findAssignment(input.database, input.workspaceId, input.assignmentId),
  ]);
  if (!workspace || !assignment) throw new Error('worktree assignment is unavailable in the exact workspace');
  // `create_worktree` is a pre-open operation: it accepts only an exact queued assignment with no native
  // session and cannot retrofit isolation onto running work.
  if (assignment.state !== 'queued' || assignment.sessionId !== null) {
    throw new Error('worktree binding requires an exact queued assignment with no native session');
  }
  const parent = checkoutsFolder(input.userDataDir, input.workspaceId);
  await ensurePrivateDirectory(parent, { label: 'worktrees', repair: true });
  const manager = new WorktreeManager(workspace.rootPath);
  const handle = await manager.create({
    purpose: 'overlapping_version_controlled_edits',
    worktreeId: input.worktreeId,
    baseline: input.baseline,
    worktreePath: join(parent, sha256(input.worktreeId).slice(0, 32)),
  });
  const at = new Date().toISOString();
  const record: WorktreeRecord = {
    worktreeId: input.worktreeId,
    workspaceId: input.workspaceId,
    assignmentId: assignment.assignmentId,
    rootPath: handle.worktreePath,
    baselineCommit: handle.baselineCommit,
    state: 'active',
    createdAt: at,
    updatedAt: at,
  };
  try {
    await input.database.bindAssignmentWorktree(record);
  } catch (error) {
    await manager.cleanup({
      worktreePath: handle.worktreePath,
      publishedCommit: handle.baselineCommit,
      activeSessionIds: [],
    }).catch(() => undefined);
    throw error;
  }
  return { revision: worktreesRevision([...existing, record]), worktree: record };
}

export async function integrateAssignmentWorktree(input: {
  database: CoordinatorDatabase;
  workspaceId: string;
  worktreeId: string;
  resultCommit: string;
  expectedRevision: number;
}): Promise<{ revision: number; worktree: WorktreeRecord }> {
  const worktrees = await input.database.listWorktrees(input.workspaceId);
  assertRevision(worktrees, input.expectedRevision);
  const record = requireWorktree(worktrees, input.worktreeId);
  const workspace = await input.database.readWorkspace(input.workspaceId);
  if (!workspace) throw new Error('worktree workspace is unavailable');
  if (!(await take(input.database, record, 'active', 'integrating'))) {
    const { state } = requireWorktree(await input.database.listWorktrees(input.workspaceId), input.worktreeId);
    throw new Error(state === 'integrating' ? 'the working copy is already being merged'
      : state === 'removing' ? 'the working copy is being removed' : `worktree is ${state}, not active`);
  }
  try {
    const assignment = await findAssignment(input.database, input.workspaceId, record.assignmentId);
    if (assignment?.state === 'queued' && assignment.sessionId !== null) {
      throw new Error('the working copy\'s first session is opening');
    }
    const integrated = await new WorktreeManager(workspace.rootPath).integrate({
      worktreePath: record.rootPath,
      baselineCommit: record.baselineCommit,
      resultCommit: input.resultCommit,
    });
    const updated: WorktreeRecord = {
      ...record, state: 'integrated', resultCommit: integrated.resultCommit, updatedAt: new Date().toISOString(),
    };
    await input.database.putWorktree(updated);
    return { revision: worktreesRevision(replace(worktrees, updated)), worktree: updated };
  } catch (error) {
    await input.database.putWorktree({ ...record, state: 'active', updatedAt: new Date().toISOString() });
    throw error;
  }
}

/**
 * Startup recovery for a copy a prior process left mid-operation (crash or kill). One left 'integrating' returns to
 * 'active', exactly as a failed in-process integration does: retrying the same result commit is idempotent because
 * an already-merged commit is "Already up to date", and an unfinished merge leaves the target repository unclean, so
 * the retry still fails closed. One left 'removing' may be partly deleted, so it is never merged: it becomes
 * cleanup_blocked, which Remove discards.
 */
export async function recoverInterruptedOperation(
  database: CoordinatorDatabase,
  worktree: WorktreeRecord,
): Promise<WorktreeRecord> {
  const state = worktree.state === 'integrating' ? 'active'
    : worktree.state === 'removing' ? 'cleanup_blocked' : undefined;
  if (!state) return worktree;
  const recovered: WorktreeRecord = { ...worktree, state, updatedAt: new Date().toISOString() };
  await database.putWorktree(recovered);
  return recovered;
}

/**
 * Removes a working copy: a merged one only once its result is published and its checkout clean, and failing that it
 * becomes cleanup_blocked; an active or cleanup_blocked one is discarded, unmerged work included, which the owner
 * confirmed. Either way never while its session still works in it. A copy another Merge or Remove holds is returned
 * as it is, untouched.
 */
export async function removeAssignmentWorktree(input: {
  database: CoordinatorDatabase;
  userDataDir: string;
  workspaceId: string;
  worktreeId: string;
  expectedRevision: number;
}): Promise<{ revision: number; worktree: WorktreeRecord }> {
  const worktrees = await input.database.listWorktrees(input.workspaceId);
  assertRevision(worktrees, input.expectedRevision);
  const record = requireWorktree(worktrees, input.worktreeId);
  if (held(record)) return { revision: worktreesRevision(worktrees), worktree: record };
  const published = record.state === 'integrated' ? record.resultCommit : undefined;
  if (!published && !['active', 'cleanup_blocked'].includes(record.state)) {
    throw new Error(`worktree is ${record.state}; it cannot be removed`);
  }
  if (!(await take(input.database, record, record.state, 'removing'))) {
    const current = await input.database.listWorktrees(input.workspaceId);
    const now = requireWorktree(current, input.worktreeId);
    if (held(now)) return { revision: worktreesRevision(current), worktree: now };
    throw new Error(`worktree revision conflict: the working copy is ${now.state} now`);
  }
  try {
    // Read once the copy is taken: no first session begins in it after this.
    const [workspace, assignment] = await Promise.all([
      input.database.readWorkspace(input.workspaceId),
      findAssignment(input.database, input.workspaceId, record.assignmentId),
    ]);
    if (!workspace || !assignment) throw new Error('worktree assignment is unavailable in the exact workspace');
    const session = assignment.sessionId ? await input.database.readSession(assignment.sessionId) : null;
    const activeSessionIds = session && session.state !== 'closed' ? [session.sessionId] : [];
    const manager = new WorktreeManager(workspace.rootPath);
    if (published) {
      await manager.cleanup({ worktreePath: record.rootPath, publishedCommit: published, activeSessionIds });
    } else {
      await manager.discard({
        worktreePath: record.rootPath, activeSessionIds,
        checkoutsFolder: checkoutsFolder(input.userDataDir, input.workspaceId),
      });
    }
  } catch (error) {
    await input.database.putWorktree({
      ...record, state: published ? 'cleanup_blocked' : record.state, updatedAt: new Date().toISOString(),
    });
    throw error;
  }
  const updated: WorktreeRecord = { ...record, state: 'removed', updatedAt: new Date().toISOString() };
  await input.database.putWorktree(updated);
  return { revision: worktreesRevision(replace(worktrees, updated)), worktree: updated };
}

/** The app's own folder, under app data, for a workspace's working copies. */
function checkoutsFolder(userDataDir: string, workspaceId: string): string {
  return join(userDataDir, 'worktrees', sha256(workspaceId).slice(0, 24));
}

/**
 * Takes `record` for one Merge or Remove. The copy's state is the one record of an operation under way on it, moved
 * from `from` in one commit, so of two operations on one copy only the first goes on, and no first session begins in
 * a copy one holds. False when another moved it first.
 */
function take(
  database: CoordinatorDatabase, record: WorktreeRecord, from: WorktreeRecord['state'],
  state: 'integrating' | 'removing',
): Promise<boolean> {
  return database.moveWorktree(from, { ...record, state, updatedAt: new Date().toISOString() });
}

/** Whether a Merge or a Remove holds the copy. */
function held(record: WorktreeRecord): boolean {
  return record.state === 'integrating' || record.state === 'removing';
}

async function findAssignment(database: CoordinatorDatabase, workspaceId: string, assignmentId: string) {
  const assignment = await database.readAssignment(assignmentId);
  if (!assignment) return undefined;
  const task = await database.readTask(assignment.taskId);
  return task?.workspaceId === workspaceId ? assignment : undefined;
}

function assertRevision(worktrees: WorktreeRecord[], expected: number): void {
  const current = worktreesRevision(worktrees);
  if (current !== expected) throw new Error(`worktree revision conflict: expected ${expected}, current ${current}`);
}

function requireWorktree(worktrees: WorktreeRecord[], worktreeId: string): WorktreeRecord {
  const record = worktrees.find((candidate) => candidate.worktreeId === worktreeId);
  if (!record) throw new Error(`unknown worktree: ${worktreeId}`);
  return record;
}

function replace(worktrees: WorktreeRecord[], updated: WorktreeRecord): WorktreeRecord[] {
  return worktrees.map((record) => record.worktreeId === updated.worktreeId ? updated : record);
}
