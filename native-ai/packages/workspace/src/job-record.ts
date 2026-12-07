// Local job start validation and record copying for the job manager.

import { isInsideRoot, type JobRecord } from '@native-ai/shared';

export class LocalJobError extends Error {}

export interface StartLocalJob {
  jobId: string;
  executable: string;
  args: readonly string[];
  cwd: string;
  taskId?: string;
  assignmentId?: string;
  attemptId?: string;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  maxOutputBytesPerStream?: number;
  /** Additional job-specific values replaced before output is persisted; never stored in the job record. */
  sensitiveOutputValues?: readonly string[];
  /** Optional atomic authority check + initial durable insert, invoked before process spawn. */
  reserveStart?: (record: JobRecord) => Promise<void>;
}

export function cloneRecord(record: JobRecord): JobRecord {
  return {
    ...record,
    args: [...record.args],
    ...(record.reconciliation ? { reconciliation: { ...record.reconciliation } } : {}),
  };
}

export function validateStart(input: StartLocalJob): string[] {
  assertNonempty(input.jobId, 'jobId');
  assertNonempty(input.executable, 'executable');
  if (input.executable.includes('\0')) throw new LocalJobError('executable contains a null byte');
  if (!Array.isArray(input.args) || input.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new LocalJobError('args must be an array of strings without null bytes');
  }
  assertNonempty(input.cwd, 'cwd');
  assertIdentityLineage({ taskId: input.taskId, assignmentId: input.assignmentId, attemptId: input.attemptId });
  return normalizeSensitiveValues(input.sensitiveOutputValues, 'sensitiveOutputValues');
}

export function normalizeSensitiveValues(values: readonly string[] | undefined, label: string): string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string' || value.length === 0)) {
    throw new LocalJobError(`${label} must contain non-empty strings`);
  }
  return [...new Set(values)];
}

/** Optional ids must be non-empty when present, and each id requires its parents. */
function assertIdentityLineage(ids: {
  taskId?: string; assignmentId?: string; attemptId?: string; worktreeId?: string;
}): void {
  for (const [name, value] of Object.entries(ids)) {
    if (value !== undefined) assertNonempty(value, name);
  }
  if (ids.assignmentId && !ids.taskId) throw new LocalJobError('assignmentId requires taskId');
  if (ids.attemptId && (!ids.taskId || !ids.assignmentId)) {
    throw new LocalJobError('attemptId requires taskId and assignmentId');
  }
}

export function assertContained(root: string, candidate: string, label: string): void {
  if (!isInsideRoot(root, candidate, { allowRoot: true })) {
    throw new LocalJobError(`${label} must be inside the workspace`);
  }
}

export function assertNonempty(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '') throw new LocalJobError(`${label} must be non-empty`);
}

export function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new LocalJobError(`${label} must be a positive integer`);
  return value;
}

export function nonnegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new LocalJobError(`${label} must be a nonnegative integer`);
  return value;
}
