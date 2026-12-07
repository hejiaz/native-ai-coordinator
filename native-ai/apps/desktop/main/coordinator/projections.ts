import type { CoordinatorDatabase } from '@native-ai/coordinator';
import { providerConnectionManifests } from '@native-ai/endpoint/manifest';
import { taskFolder } from '@native-ai/workspace';
import {
  canonicalJson, sha256, type JobRecord, type NativeSessionRecord, type WorkspaceRecord,
} from '@native-ai/shared';
import type { TaskSummary, WorkspaceSummary } from '../../shared/contracts.ts';

/** The one optimistic revision token for a value the app shows or edits: a hash of its canonical JSON. */
export function snapshotRevision(value: unknown): number {
  return Number.parseInt(sha256(canonicalJson(value)).slice(0, 8), 16);
}

export function assertSessionRevision(session: NativeSessionRecord, expectedRevision: number): void {
  const current = session.controlRevision;
  if (current !== expectedRevision) {
    throw new Error(`session revision conflict: expected ${expectedRevision}, current ${current}`);
  }
}

/** A task as the task list names it; what it waits on its owner for is read beside it. */
export function taskSummary(
  task: Awaited<ReturnType<CoordinatorDatabase['listTasks']>>[number],
): Omit<TaskSummary, 'attention' | 'stopping'> {
  return {
    taskId: task.taskId,
    workspaceId: task.workspaceId,
    goal: task.goal,
    status: task.state,
    instructionRevision: task.instructionRevision,
    folder: taskFolder(task),
  };
}

export function workspaceSummary(workspace: WorkspaceRecord): WorkspaceSummary {
  return { workspaceId: workspace.workspaceId, displayName: workspace.displayName };
}

export function bootstrapRevision(
  workspaces: WorkspaceRecord[],
  tasks: Awaited<ReturnType<CoordinatorDatabase['listTasks']>>,
): number {
  if (workspaces.length === 0 && tasks.length === 0) return 0;
  return snapshotRevision({ workspaces: workspaces.map(workspaceSummary), tasks: tasks.map(taskSummary) });
}

export async function assertBootstrapRevision(
  database: CoordinatorDatabase,
  expectedRevision: number,
): Promise<void> {
  const current = bootstrapRevision(await database.listWorkspaces(), await database.listTasks());
  if (current !== expectedRevision) {
    throw new Error(`workspace revision conflict: expected ${expectedRevision}, current ${current}`);
  }
}

/** Every registered workspace's jobs, including workspaces that have no tasks. */
export async function listAllJobs(database: CoordinatorDatabase): Promise<JobRecord[]> {
  const workspaces = await database.listWorkspaces();
  return (await Promise.all(workspaces.map(({ workspaceId }) => database.listJobs(workspaceId)))).flat();
}

/**
 * The jobs read's revision: the templates and each job's lifecycle. A running job's output, and the time each write of
 * it stamps, are saved every quarter second without an event, so they move no revision.
 */
export function jobsRevision(
  jobs: JobRecord[],
  templates: Awaited<ReturnType<CoordinatorDatabase['listJobTemplates']>> = [],
): number {
  if (jobs.length === 0 && templates.length === 0) return 0;
  const lifecycles = jobs.map(({ stdout: _o, stderr: _e, stdoutTruncated: _ot, stderrTruncated: _et, updatedAt: _u,
    ...lifecycle }) => lifecycle);
  return snapshotRevision({ jobs: lifecycles, templates });
}

/** Each provider's ways to connect an account, named by the account binding's own method values. */
export function publicProviderSetupMethods() {
  return providerConnectionManifests().map(({ providerId, method, label, signInUrl }) => ({
    providerId,
    method,
    label,
    origin: new URL(signInUrl).origin,
    credentialNotice: method === 'browser'
      ? 'Provider sign-in stays in the provider browser. The app reaches its pages only through the Chrome ' +
        'extension, which answers the app\'s installation key.'
      : 'Provider sign-in stays in the official client. Transport eligibility and any separate charges must be verified before use.',
  }));
}
