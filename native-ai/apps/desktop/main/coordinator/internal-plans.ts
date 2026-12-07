import { join, sep } from 'node:path';

import type { CoordinatorDatabase, UpdateGate } from '@native-ai/coordinator';
import { sha256File, UNRESOLVED_JOB_STATES } from '@native-ai/shared';
import type { ArtifactRef, WorkspaceRecord } from '@native-ai/shared';
import { boundedWorkspaceWalk, taskFolder } from '@native-ai/workspace';

import type { InternalDeletionPlan, InternalExportPlan, InternalFileAuthority } from './internal-contracts.ts';
import { artifactFileAuthority } from './artifact-location.ts';
import { listAllJobs, snapshotRevision } from './projections.ts';

export async function exportPlan(workspaceId: string, database: CoordinatorDatabase): Promise<InternalExportPlan> {
  const workspace = await requireWorkspace(database, workspaceId);
  const [allTasks, artifacts, sessions, worktrees] = await Promise.all([
    database.listTasks(),
    database.listArtifactsByWorkspace(workspaceId),
    database.listSessions(workspaceId),
    database.listWorktrees(workspaceId),
  ]);
  const tasks = allTasks.filter((task) => task.workspaceId === workspaceId);
  const files = (await Promise.all(artifacts.map((artifact) =>
    artifactFileAuthority(database, workspace, artifact, worktrees))))
    .filter((file): file is InternalFileAuthority => file !== null);
  const manifest = {
    schemaVersion: 1 as const,
    workspaceId,
    taskIds: tasks.map(({ taskId }) => taskId),
    sessionIds: sessions.map(({ sessionId }) => sessionId),
    artifacts: files.map(({ artifactId, relativePath, revisionHash, worktreeId, baseCommit }) => ({
      artifactId,
      relativePath,
      ...(revisionHash ? { revisionHash } : {}),
      ...(worktreeId ? { worktreeId, baseCommit } : {}),
    })),
  };
  return {
    workspaceId,
    revision: snapshotRevision({
      files: files.map(({ absolutePath: _absolutePath, workspaceRoot: _workspaceRoot, ...file }) => file),
      manifest,
    }),
    files,
    manifest,
    excludedSensitiveEntries: ['credentials', 'diagnostic content', 'absolute paths'],
  };
}

/** What deleting a workspace's generated files and records, or with `taskId` that task's, would remove. */
export async function deletionPlan(
  workspaceId: string, database: CoordinatorDatabase, taskId?: string,
): Promise<InternalDeletionPlan> {
  const workspace = await requireWorkspace(database, workspaceId);
  const task = taskId === undefined ? undefined : await database.readTask(taskId);
  if (taskId !== undefined && task?.workspaceId !== workspaceId) throw new Error(`unknown task: ${taskId}`);
  const [artifacts, worktrees] = await Promise.all([
    task ? database.listArtifacts(task.taskId) : database.listArtifactsByWorkspace(workspaceId),
    database.listWorktrees(workspaceId),
  ]);
  const folder = task && taskFolder(task);
  const inFolder = (relativePath: string) => folder !== undefined && relativePath.startsWith(`${folder}/`);
  const generatedFiles = (await Promise.all(artifacts.map(async (artifact) => {
    if (!['native_write', 'native_export_to_local'].includes(artifact.provenance)) return null;
    if (folder !== undefined && (artifact.worktreeId || !inFolder(artifact.relativePath))) return null;
    return artifactFileAuthority(database, workspace, artifact, worktrees);
  }))).filter((file): file is InternalFileAuthority => file !== null);
  const applicationRecords = await database.previewWorkspaceDeletion(workspaceId, taskId);
  const blockers = [...applicationRecords.blockers];
  let taskScope: InternalDeletionPlan['task'];
  if (task && folder) {
    // A file in this task's folder that another task works from stays, and so does the task.
    for (const other of (await database.listTasks()).filter((candidate) =>
      candidate.workspaceId === workspaceId && candidate.taskId !== task.taskId)) {
      for (const path of usedPaths(await database.listArtifacts(other.taskId)).filter(inFolder)) {
        blockers.push(`another task uses ${path}`);
      }
    }
    const recorded = new Set(generatedFiles.map(({ relativePath }) => relativePath));
    const walk = await boundedWorkspaceWalk(join(workspace.rootPath, folder), workspace.rootPath);
    const unrecordedFiles = await Promise.all(walk.files.map((path) => path.split(sep).join('/'))
      .filter((relativePath) => !recorded.has(relativePath))
      .map(async (relativePath) => {
        const absolutePath = join(workspace.rootPath, relativePath);
        return { workspaceRoot: workspace.rootPath, absolutePath, relativePath,
          revisionHash: await sha256File(absolutePath, 'task folder file') };
      }));
    taskScope = { taskId: task.taskId, workspaceRoot: workspace.rootPath, folder, unrecordedFiles };
  }
  const records = { fingerprint: applicationRecords.fingerprint, counts: applicationRecords.counts, blockers };
  return {
    workspaceId,
    revision: snapshotRevision({ generatedFiles, applicationRecords: records, task: taskScope }),
    generatedFiles,
    applicationRecords: records,
    ...(taskScope ? { task: taskScope } : {}),
  };
}

/** The local files a task's artifacts name, once each. */
function usedPaths(artifacts: readonly ArtifactRef[]): string[] {
  return [...new Set(artifacts.flatMap((artifact) => artifact.worktreeId ? [] : [artifact.relativePath]))];
}

export async function requireWorkspace(database: CoordinatorDatabase, workspaceId: string): Promise<WorkspaceRecord> {
  const workspace = await database.readWorkspace(workspaceId);
  if (!workspace) throw new Error(`unknown workspace: ${workspaceId}`);
  return workspace;
}

export async function updateStatus(updateGate: UpdateGate, database: CoordinatorDatabase) {
  const { activeNativeTurns, activeLocalJobs } = await updateActivity(database);
  return updateGate.status(activeNativeTurns, activeLocalJobs);
}

export async function updateActivity(database: CoordinatorDatabase) {
  const activeLocalJobs = (await listAllJobs(database)).filter(({ state }) => UNRESOLVED_JOB_STATES.includes(state)).length;
  return { activeNativeTurns: (await database.turnLeaseUsage()).all, activeLocalJobs };
}

/** An active task keeps the computer awake between turns too, so waits, retries, and the phone remote proceed. */
export async function keepAwakeStatus(database: CoordinatorDatabase): Promise<boolean> {
  const policy = await database.readPolicy();
  if (policy && !policy.policy.autonomy.keep_awake_while_working) return false;
  if ((await database.listTasks()).some(({ state }) => state === 'active')) return true;
  if ((await database.turnLeaseUsage()).all > 0) return true;
  return (await listAllJobs(database)).some(({ state }) => UNRESOLVED_JOB_STATES.includes(state));
}
