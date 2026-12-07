import type { JobRecord, JobTemplateRecord } from '@native-ai/shared';
import type { CommandName } from '../../shared/contracts.ts';
import { isUpdateStatus, type UpdateStatus } from '../coordinator/internal-contracts.ts';
import { snapshotRevision } from '../coordinator/projections.ts';
import { resolveExecutableIdentity } from '../security/executable-identity.ts';

export { isUpdateStatus, type UpdateStatus };

export function updateStatusRevision(status: unknown): number {
  if (!isUpdateStatus(status)) throw new Error('coordinator returned an invalid update status');
  return snapshotRevision(status);
}

export function safeJobSummary(job: JobRecord, templates: readonly JobTemplateRecord[]) {
  const template = templates.find((candidate) =>
    candidate.executable === job.executable && startsWith(job.args, candidate.fixedArgs));
  return {
    jobId: job.jobId,
    ...(job.taskId ? { taskId: job.taskId } : {}),
    executableLabel: template?.label ?? 'Unconfigured executable',
    args: template ? job.args.slice(template.fixedArgs.length) : [],
    status: job.state,
    stdout: job.stdout,
    stderr: job.stderr,
    outputTruncated: job.stdoutTruncated || job.stderrTruncated,
    ...(job.error ? { error: job.error } : {}),
  };
}

export function unsupported(operation: CommandName, detail: string) {
  return { status: 'unsupported' as const, operation, detail };
}

export async function verifyExecutable(selectedPath: string): Promise<{ path: string; sha256: string }> {
  return resolveExecutableIdentity(selectedPath);
}

function startsWith(values: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= values.length && prefix.every((value, index) => values[index] === value);
}
