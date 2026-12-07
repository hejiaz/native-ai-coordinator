import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { JobRecord, WorktreeRecord } from '@native-ai/shared';
import { LocalJobManager } from '@native-ai/workspace';

/** The runtime's job managers: one for each workspace and one for each of its worktrees. */
export interface RuntimeJobManagers {
  /** The manager for the workspace, or for one of its worktrees, opened on first need. */
  require(workspaceId: string, worktree?: WorktreeRecord): Promise<LocalJobManager>;
  /** Every manager opened so far: each kept opening's manager, once its opening settles. */
  opened(): Promise<LocalJobManager[]>;
}

/**
 * The one place the runtime opens a job manager. Every durable write of a job, its start, each output write, its cancel
 * and its end, announces the job through `announce` once it is saved: job_changed is the one announcement that a job
 * changed.
 */
export function createRuntimeJobManagers(
  database: CoordinatorDatabase,
  instanceId: string,
  announce: (jobId: string) => void,
): RuntimeJobManagers {
  const managers = new Map<string, Promise<LocalJobManager>>();
  const store = {
    readJob: (jobId: string) => database.readJob(jobId),
    listJobs: (workspaceId: string) => database.listJobs(workspaceId),
    putJob: async (job: JobRecord) => {
      await database.putJob(job);
      announce(job.jobId);
    },
  };
  const open = async (workspaceId: string, worktree?: WorktreeRecord): Promise<LocalJobManager> => {
    const workspace = await database.readWorkspace(workspaceId);
    if (!workspace) throw new Error(`unknown workspace: ${workspaceId}`);
    return LocalJobManager.open({
      store,
      workspaceId,
      workspaceRoot: worktree?.rootPath ?? workspace.rootPath,
      ...(worktree ? { worktreeId: worktree.worktreeId } : {}),
      ownerInstanceId: instanceId,
    });
  };
  return {
    require: (workspaceId, worktree) => {
      const key = `${workspaceId}\0${worktree?.worktreeId ?? ''}`;
      const current = managers.get(key);
      if (current) return current;
      // Calls that come while the manager opens share that opening: a second manager would load the first one's
      // running jobs as orphaned. An opening that fails is not kept, so the next call opens again.
      const opening = open(workspaceId, worktree);
      managers.set(key, opening);
      opening.catch(() => managers.delete(key));
      return opening;
    },
    opened: async () => (await Promise.allSettled(managers.values()))
      .flatMap((opening) => opening.status === 'fulfilled' ? [opening.value] : []),
  };
}

export function observeJobCompletion(
  manager: LocalJobManager,
  job: Pick<JobRecord, 'jobId' | 'state'>,
  observe: (job: JobRecord) => void | Promise<void>,
): void {
  void manager.wait(job.jobId).then(observe).catch(() => {});
}

export async function reconcileStartupJobs(
  manager: LocalJobManager,
  observe?: (job: JobRecord) => void | Promise<void>,
): Promise<void> {
  for (const job of manager.list()) {
    const reconciled = job.state === 'orphaned' ? await manager.reconcileOrphaned(job.jobId) : job;
    if (observe) await observe(reconciled);
  }
}

/** Records an ended job's result for its task and wakes the coordinator to read it. */
export async function recordJobResult(
  database: CoordinatorDatabase,
  job: JobRecord,
  wakeCoordinator?: () => unknown | Promise<unknown>,
): Promise<void> {
  if (!['succeeded', 'failed', 'cancelled', 'timed_out'].includes(job.state)) return;
  const recorded = await database.recordTerminalJobEvent(job.jobId, job.finishedAt ?? job.updatedAt);
  if (recorded) await wakeCoordinator?.();
}

export async function shutdownJobManagers(managers: readonly LocalJobManager[]): Promise<string[]> {
  const stopped: string[] = [];
  const completions: Promise<unknown>[] = [];
  for (const manager of managers) {
    for (const job of manager.list()) {
      if (!['starting', 'running', 'cancelling'].includes(job.state)) continue;
      const result = await manager.cancel(job.jobId);
      if (result.status === 'cancellation_requested') {
        stopped.push(job.jobId);
        completions.push(manager.wait(job.jobId));
      }
    }
  }
  await Promise.allSettled(completions);
  return stopped;
}
