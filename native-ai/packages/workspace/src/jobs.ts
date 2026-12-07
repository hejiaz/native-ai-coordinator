import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';

import {
  Job, minimalChildEnvironment, nowIso, parse, serializeByKey, superviseChild, type JobRecord, type JobState,
  type SupervisedChild,
} from '@native-ai/shared';
import { BoundedRedactedLog, type LogSnapshot } from './job-output.ts';
import {
  assertContained, assertNonempty, cloneRecord, LocalJobError, nonnegativeInteger, normalizeSensitiveValues,
  positiveInteger, validateStart, type StartLocalJob,
} from './job-record.ts';

export { LocalJobError, type StartLocalJob } from './job-record.ts';

export type LocalJobStatus = JobState;

/** A surviving PID is not proof that it is still the original child; PID reuse keeps this deliberately weak. */
export type OrphanProcessState = 'pid_present_unverified' | 'absent' | 'unknown';

export type LocalJobRecord = JobRecord;

export interface LocalJobStore {
  readJob(jobId: string): Promise<JobRecord | null>;
  listJobs(workspaceId: string): Promise<JobRecord[]>;
  putJob(record: JobRecord): Promise<void>;
}

export interface LocalJobManagerOptions {
  store: LocalJobStore;
  workspaceId: string;
  workspaceRoot: string;
  worktreeId?: string;
  /** A fresh stable identity for this coordinator process instance. */
  ownerInstanceId: string;
  defaultTimeoutMs?: number;
  maxOutputBytesPerStream?: number;
  killGraceMs?: number;
  /** Minimum spacing of in-flight output writes; the terminal write always carries the final output. */
  outputPersistIntervalMs?: number;
  /** Exact sensitive values replaced before any job output is persisted. */
  sensitiveOutputValues?: readonly string[];
}

export interface CancelJobResult {
  status: 'cancellation_requested' | 'already_terminal' | 'not_owned' | 'not_found';
  job?: LocalJobRecord;
}

interface ActiveJob {
  child: SupervisedChild;
  completion: Promise<LocalJobRecord>;
  rejectCompletion: (error: unknown) => void;
  cancelRequested: boolean;
  timedOut: boolean;
  timeoutTimer?: NodeJS.Timeout;
  outputPersistTimer?: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 5000;
const DEFAULT_OUTPUT_PERSIST_INTERVAL_MS = 250;

/**
 * Owns durable local command execution for one coordinator process. A reopened manager never adopts or
 * relaunches another owner's process: it marks the record orphaned for explicit reconciliation.
 */
export class LocalJobManager {
  private readonly records = new Map<string, LocalJobRecord>();
  private readonly active = new Map<string, ActiveJob>();
  private readonly persistTails = new Map<string, Promise<void>>();
  private readonly store: LocalJobStore;
  private readonly workspaceId: string;
  private readonly workspaceRoot: string;
  private readonly worktreeId?: string;
  private readonly ownerInstanceId: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultOutputBytes: number;
  private readonly killGraceMs: number;
  private readonly outputPersistIntervalMs: number;
  private readonly sensitiveOutputValues: readonly string[];

  private constructor(
    store: LocalJobStore,
    workspaceId: string,
    workspaceRoot: string,
    worktreeId: string | undefined,
    ownerInstanceId: string,
    defaultTimeoutMs: number,
    defaultOutputBytes: number,
    killGraceMs: number,
    outputPersistIntervalMs: number,
    sensitiveOutputValues: readonly string[],
  ) {
    this.store = store;
    this.workspaceId = workspaceId;
    this.workspaceRoot = workspaceRoot;
    this.worktreeId = worktreeId;
    this.ownerInstanceId = ownerInstanceId;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.defaultOutputBytes = defaultOutputBytes;
    this.killGraceMs = killGraceMs;
    this.outputPersistIntervalMs = outputPersistIntervalMs;
    this.sensitiveOutputValues = sensitiveOutputValues;
  }

  static async open(options: LocalJobManagerOptions): Promise<LocalJobManager> {
    assertNonempty(options.workspaceId, 'workspaceId');
    assertNonempty(options.ownerInstanceId, 'ownerInstanceId');
    // A folder that is gone still has its jobs' records to settle; each job's own folder is checked as it starts.
    const workspaceRoot = await fs.realpath(resolve(options.workspaceRoot)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return resolve(options.workspaceRoot);
      throw error;
    });
    const defaultTimeoutMs = positiveInteger(options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS, 'defaultTimeoutMs');
    const defaultOutputBytes = nonnegativeInteger(
      options.maxOutputBytesPerStream ?? DEFAULT_OUTPUT_BYTES,
      'maxOutputBytesPerStream',
    );
    const killGraceMs = nonnegativeInteger(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS, 'killGraceMs');
    const outputPersistIntervalMs = nonnegativeInteger(
      options.outputPersistIntervalMs ?? DEFAULT_OUTPUT_PERSIST_INTERVAL_MS,
      'outputPersistIntervalMs',
    );
    const sensitiveOutputValues = normalizeSensitiveValues(options.sensitiveOutputValues, 'sensitiveOutputValues');
    const manager = new LocalJobManager(
      options.store,
      options.workspaceId,
      workspaceRoot,
      options.worktreeId,
      options.ownerInstanceId,
      defaultTimeoutMs,
      defaultOutputBytes,
      killGraceMs,
      outputPersistIntervalMs,
      sensitiveOutputValues,
    );
    await manager.loadAndOrphanUnownedWork();
    return manager;
  }

  get(jobId: string): LocalJobRecord | undefined {
    const record = this.records.get(jobId);
    return record ? cloneRecord(record) : undefined;
  }

  list(): LocalJobRecord[] {
    return [...this.records.values()].map(cloneRecord);
  }

  async start(input: StartLocalJob): Promise<LocalJobRecord> {
    const jobSensitiveOutputValues = validateStart(input);
    if (this.records.has(input.jobId)) throw new LocalJobError(`job already exists: ${input.jobId}`);
    const cwd = await fs.realpath(resolve(input.cwd));
    assertContained(this.workspaceRoot, cwd, 'job cwd');
    const timeoutMs = positiveInteger(input.timeoutMs ?? this.defaultTimeoutMs, 'timeoutMs');
    const maxOutputBytesPerStream = nonnegativeInteger(
      input.maxOutputBytesPerStream ?? this.defaultOutputBytes,
      'maxOutputBytesPerStream',
    );
    const sensitiveOutputValues = [
      ...this.sensitiveOutputValues,
      ...jobSensitiveOutputValues,
    ];
    const createdAt = nowIso();
    const record: LocalJobRecord = {
      version: 1,
      jobId: input.jobId,
      workspaceId: this.workspaceId,
      ...(this.worktreeId ? { worktreeId: this.worktreeId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      executable: input.executable,
      args: [...input.args],
      cwd,
      ownerInstanceId: this.ownerInstanceId,
      state: 'starting',
      createdAt,
      updatedAt: createdAt,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timeoutMs,
      maxOutputBytesPerStream,
    };
    this.records.set(input.jobId, record);
    try {
      if (input.reserveStart) await input.reserveStart(cloneRecord(record));
      else await this.persist(record); // intent is durable before spawn
    } catch (error) {
      this.records.delete(input.jobId);
      throw error;
    }

    let child: SupervisedChild;
    const logs = {
      stdout: new BoundedRedactedLog(maxOutputBytesPerStream, sensitiveOutputValues),
      stderr: new BoundedRedactedLog(maxOutputBytesPerStream, sensitiveOutputValues),
    };
    try {
      child = superviseChild(input.executable, input.args, {
        cwd, env: minimalChildEnvironment(process.env, input.env), killGraceMs: this.killGraceMs,
        onText: (stream, text) => this.capture(logs[stream].write(text), record, active, stream),
      });
    } catch (error) {
      await this.finishSpawnFailure(record, error);
      return cloneRecord(record);
    }

    let resolveCompletion!: (value: LocalJobRecord) => void;
    let rejectCompletion!: (error: unknown) => void;
    const completion = new Promise<LocalJobRecord>((resolveValue, rejectValue) => {
      resolveCompletion = resolveValue;
      rejectCompletion = rejectValue;
    });
    void completion.catch(() => undefined);
    const active: ActiveJob = {
      child,
      completion,
      rejectCompletion,
      cancelRequested: false,
      timedOut: false,
    };
    this.active.set(input.jobId, active);

    let finalized = false;
    const finalize = async (code: number | null, signal: NodeJS.Signals | null, error?: unknown) => {
      if (finalized) return;
      finalized = true;
      if (active.timeoutTimer) clearTimeout(active.timeoutTimer);
      if (active.outputPersistTimer) clearTimeout(active.outputPersistTimer);
      this.active.delete(input.jobId);
      this.applyLogSnapshot(record, 'stdout', logs.stdout.finish());
      this.applyLogSnapshot(record, 'stderr', logs.stderr.finish());
      const finishedAt = nowIso();
      record.updatedAt = finishedAt;
      record.finishedAt = finishedAt;
      record.exitCode = code;
      record.signal = signal;
      if (active.timedOut) record.state = 'timed_out';
      else if (active.cancelRequested) record.state = 'cancelled';
      else if (error !== undefined || code !== 0) record.state = 'failed';
      else record.state = 'succeeded';
      if (error !== undefined) record.error = errorText(error);
      try {
        await this.persist(record);
        resolveCompletion(cloneRecord(record));
      } catch (persistError) {
        rejectCompletion(persistError);
      }
    };

    const started = child.started.then(() => {
      const startedAt = nowIso();
      record.pid = child.pid;
      record.state = 'running';
      record.startedAt = startedAt;
      record.updatedAt = startedAt;
      return this.persist(record).catch((persistError: unknown) => {
        child.terminate();
        throw persistError;
      });
    }, (error: unknown) => finalize(null, null, error));
    child.done.then(({ code, signal }) => finalize(code, signal), () => undefined);

    const timeout = setTimeout(() => {
      if (finalized) return;
      active.timedOut = true;
      record.timeoutRequestedAt = nowIso();
      record.updatedAt = record.timeoutRequestedAt;
      this.persistOrTerminate(record, active, 'timeout');
      child.terminate();
    }, timeoutMs);
    timeout.unref?.();
    active.timeoutTimer = timeout;

    await started;
    return cloneRecord(record);
  }

  async wait(jobId: string): Promise<LocalJobRecord> {
    const active = this.active.get(jobId);
    if (active) return active.completion;
    const record = this.records.get(jobId);
    if (!record) throw new LocalJobError(`unknown job: ${jobId}`);
    return cloneRecord(record);
  }

  async cancel(jobId: string): Promise<CancelJobResult> {
    const record = this.records.get(jobId);
    if (!record) return { status: 'not_found' };
    const active = this.active.get(jobId);
    if (!active) {
      return {
        status: record.state === 'orphaned' ? 'not_owned' : 'already_terminal',
        job: cloneRecord(record),
      };
    }
    active.cancelRequested = true;
    record.cancellationRequestedAt = nowIso();
    record.updatedAt = record.cancellationRequestedAt;
    record.state = 'cancelling';
    try {
      await this.persist(record);
    } finally {
      active.child.terminate();
    }
    return { status: 'cancellation_requested', job: cloneRecord(record) };
  }

  async reconcileOrphaned(jobId: string): Promise<LocalJobRecord> {
    const record = this.records.get(jobId);
    if (!record) throw new LocalJobError(`unknown job: ${jobId}`);
    if (record.state !== 'orphaned' || !record.reconciliation) {
      throw new LocalJobError(`job is not orphaned: ${jobId}`);
    }
    record.reconciliation.observedAt = nowIso();
    record.reconciliation.processState = observePid(record.pid);
    record.updatedAt = record.reconciliation.observedAt;
    if (record.reconciliation.processState === 'absent') {
      record.state = 'failed';
      record.finishedAt = record.reconciliation.observedAt;
      record.error = 'orphaned local process is no longer present';
    }
    await this.persist(record);
    return cloneRecord(record);
  }

  private capture(snapshot: LogSnapshot, record: LocalJobRecord, active: ActiveJob, field: 'stdout' | 'stderr'): void {
    if (!snapshot.changed) return;
    this.applyLogSnapshot(record, field, snapshot);
    record.updatedAt = nowIso();
    this.scheduleOutputPersist(record, active);
  }

  /** Coalesce output into at most one durable write per interval; each write snapshots the latest output, and
   *  finalize cancels the pending one because the terminal write already carries the final logs. */
  private scheduleOutputPersist(record: LocalJobRecord, active: ActiveJob): void {
    if (active.outputPersistTimer) return;
    active.outputPersistTimer = setTimeout(() => {
      active.outputPersistTimer = undefined;
      this.persistOrTerminate(record, active, 'output');
    }, this.outputPersistIntervalMs);
    active.outputPersistTimer.unref?.();
  }

  /** Best-effort persistence of an in-flight update; a failure fails the job rather than leaving it untracked. */
  private persistOrTerminate(record: LocalJobRecord, active: ActiveJob, label: 'output' | 'timeout'): void {
    void this.persist(record).catch((error) => {
      record.error = `${label} persistence failed: ${errorText(error)}`;
      active.rejectCompletion(error);
      active.child.terminate();
    });
  }

  private applyLogSnapshot(record: LocalJobRecord, field: 'stdout' | 'stderr', snapshot: LogSnapshot): void {
    record[field] = snapshot.value;
    record[`${field}Truncated`] = snapshot.truncated;
  }

  private async finishSpawnFailure(record: LocalJobRecord, error: unknown): Promise<void> {
    const at = nowIso();
    record.state = 'failed';
    record.error = errorText(error);
    record.updatedAt = at;
    record.finishedAt = at;
    await this.persist(record);
  }

  private async loadAndOrphanUnownedWork(): Promise<void> {
    for (const stored of await this.store.listJobs(this.workspaceId)) {
      const record = parse(Job, stored, 'job');
      if (record.workspaceId !== this.workspaceId) {
        throw new LocalJobError(`job belongs to another workspace: ${record.jobId}`);
      }
      if ((record.worktreeId ?? undefined) !== this.worktreeId) continue;
      if (this.records.has(record.jobId)) throw new LocalJobError(`duplicate durable job id: ${record.jobId}`);
      this.records.set(record.jobId, record);
      if (record.state === 'starting' || record.state === 'running' || record.state === 'cancelling') {
        const priorOwnerInstanceId = record.ownerInstanceId;
        record.ownerInstanceId = this.ownerInstanceId;
        record.state = 'orphaned';
        record.reconciliation = { required: true, priorOwnerInstanceId };
        record.updatedAt = nowIso();
        await this.persist(record);
      }
    }
  }

  /** Writes the record as it is now, after every earlier write of the same job. */
  private persist(record: LocalJobRecord): Promise<void> {
    const snapshot = cloneRecord(record);
    return serializeByKey(this.persistTails, record.jobId, () => this.store.putJob(snapshot));
  }
}

function observePid(pid: number | undefined): OrphanProcessState {
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return 'unknown';
  try {
    process.kill(pid as number, 0);
    return 'pid_present_unverified';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' ? 'absent' : 'unknown';
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
