import { randomUUID } from 'node:crypto';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { JobRecord } from '@native-ai/shared';
import type { LocalJobManager, WorkspaceJobStatusSummary, WorkspaceJobToolOperations } from '@native-ai/workspace';

import { verifyExecutableIdentity } from '../security/executable-identity.ts';
import { observeJobCompletion, recordJobResult, type RuntimeJobManagers } from './job-runtime.ts';
import { requireWorkspaceAttemptAuthority } from './workspace-attempt-authority.ts';

export function createWorkspaceMcpJobTools(input: {
  database: CoordinatorDatabase;
  jobManagers: Pick<RuntimeJobManagers, 'require'>;
  workspaceId: string;
  connectionId: string;
  wakeCoordinator?: () => unknown | Promise<unknown>;
  nextJobId?: () => string;
}): WorkspaceJobToolOperations {
  const nextJobId = input.nextJobId ?? (() => `job:${randomUUID()}`);
  const manager = (worktree?: Awaited<ReturnType<typeof requireWorkspaceAttemptAuthority>>['worktree']) =>
    input.jobManagers.require(input.workspaceId, worktree);

  return {
    listApprovedJobs: async ({ attemptId, sessionId }) => {
      await requireWorkspaceAttemptAuthority(
        input.database, input.workspaceId, input.connectionId, attemptId, sessionId,
      );
      return (await input.database.listJobTemplates(input.workspaceId)).map(({ templateId, label, allowUserArgs }) => ({
        templateId, label, allowUserArgs,
      }));
    },
    startApprovedJob: async ({ templateId, attemptId, sessionId, args }) => {
      const { attempt, workspace, worktree } = await requireWorkspaceAttemptAuthority(
        input.database, input.workspaceId, input.connectionId, attemptId, sessionId,
      );
      const template = await input.database.readJobTemplate(templateId);
      if (!template || template.workspaceId !== input.workspaceId) {
        throw new Error('local job template is not approved for this workspace');
      }
      if (!template.allowUserArgs && args.length > 0) throw new Error('local job template does not accept arguments');
      const executable = await verifyExecutableIdentity({ path: template.executable, sha256: template.executableSha256 });
      const jobs = await manager(worktree);
      const job = await jobs.start({
        jobId: nextJobId(),
        executable,
        args: [...template.fixedArgs, ...args],
        cwd: worktree?.rootPath ?? workspace.rootPath,
        taskId: attempt.taskId,
        assignmentId: attempt.request.assignmentId,
        attemptId: attempt.attemptId,
        timeoutMs: template.timeoutMs,
        reserveStart: (record) => input.database.reserveAttemptJob(
          record, attempt.attemptId, input.connectionId, record.createdAt,
        ),
      });
      observeJobCompletion(jobs, job, (ended) => recordJobResult(input.database, ended, input.wakeCoordinator));
      return { jobId: job.jobId, state: job.state };
    },
    inspectJob: async ({ jobId, attemptId, sessionId, stdoutCursor, stderrCursor }) => {
      const { attempt, worktree } = await requireWorkspaceAttemptAuthority(
        input.database, input.workspaceId, input.connectionId, attemptId, sessionId,
      );
      return publicJob(requireBoundJob(await manager(worktree), jobId, attempt), stdoutCursor, stderrCursor);
    },
    cancelJob: async ({ jobId, attemptId, sessionId }) => {
      const { attempt, worktree } = await requireWorkspaceAttemptAuthority(
        input.database, input.workspaceId, input.connectionId, attemptId, sessionId,
      );
      const jobs = await manager(worktree);
      requireBoundJob(jobs, jobId, attempt);
      const result = await jobs.cancel(jobId);
      if (!result.job) throw new Error(`local job cancellation is ${result.status.replaceAll('_', ' ')}`);
      return { jobId: result.job.jobId, state: result.job.state };
    },
  };
}

function requireBoundJob(
  manager: LocalJobManager,
  jobId: string,
  authority: { taskId: string; request: { assignmentId: string } },
): JobRecord {
  const job = manager.get(jobId);
  if (!job || job.taskId !== authority.taskId || job.assignmentId !== authority.request.assignmentId) {
    throw new Error('local job is not bound to this exact task assignment');
  }
  return job;
}

function publicJob(
  job: JobRecord,
  stdoutCursor: number,
  stderrCursor: number,
): WorkspaceJobStatusSummary {
  const terminal = ['succeeded', 'failed', 'cancelled', 'timed_out'].includes(job.state);
  return {
    jobId: job.jobId,
    state: job.state,
    terminal,
    stdout: logPage(job.stdout, stdoutCursor, job.stdoutTruncated, terminal),
    stderr: logPage(job.stderr, stderrCursor, job.stderrTruncated, terminal),
    ...(job.error ? { error: job.error } : {}),
  };
}

function logPage(
  value: string,
  cursor: number,
  truncated: boolean,
  terminal: boolean,
): WorkspaceJobStatusSummary['stdout'] {
  if (cursor > value.length) throw new Error('job log cursor exceeds the available output');
  const maxBytes = 16 * 1024;
  let text = '';
  let bytes = 0;
  let nextCursor = cursor;
  for (const character of value.slice(cursor)) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    text += character;
    bytes += characterBytes;
    nextCursor += character.length;
  }
  return { cursor, nextCursor, text, complete: terminal && nextCursor === value.length && !truncated, truncated };
}
