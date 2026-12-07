import { absolutePath, bool, digest, exactly, int, oneOf, record, text, timestamp, v } from '../schema.ts';

const DAY_MS = 24 * 60 * 60 * 1_000;

export const JOB_STATES = [
  'starting', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'timed_out', 'orphaned',
] as const;
export type JobState = (typeof JOB_STATES)[number];

/** Job states whose process may still be alive; quit, update, and workspace deletion wait on them. */
export const UNRESOLVED_JOB_STATES: readonly JobState[] = ['starting', 'running', 'cancelling', 'orphaned'];

/** Privileged durable launch template. Renderer-facing views redact executable and fixed arguments. */
export const JobTemplate = record({
  version: exactly(1),
  templateId: text(),
  workspaceId: text(),
  label: text(),
  executable: absolutePath(),
  executableSha256: digest(),
  fixedArgs: v.array(
    v.pipe(v.string('must be a string'), v.check((arg) => !arg.includes('\0'), 'must not contain NUL')),
    'must be an array',
  ),
  allowUserArgs: bool(),
  timeoutMs: int(1, DAY_MS),
  revision: int(1),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type JobTemplateRecord = v.InferOutput<typeof JobTemplate>;

const INTEGER_OR_NULL = 'must be an integer or null';
const integerOrNull = v.nullable(v.pipe(v.number(INTEGER_OR_NULL), v.safeInteger(INTEGER_OR_NULL)));

export const Job = v.pipe(
  record({
    version: exactly(1),
    jobId: text(),
    workspaceId: text(),
    worktreeId: v.optional(text()),
    /** Optional task/assignment/attempt correlation when a coordinator-native tool launches the job. */
    taskId: v.optional(text()),
    assignmentId: v.optional(text()),
    attemptId: v.optional(text()),
    ownerInstanceId: text(),
    executable: text(),
    args: v.array(v.string('must be a string'), 'must be an array'),
    cwd: text(),
    state: oneOf(JOB_STATES),
    pid: v.optional(int(1)),
    timeoutMs: int(1),
    maxOutputBytesPerStream: int(0),
    createdAt: timestamp(),
    startedAt: v.optional(timestamp()),
    updatedAt: timestamp(),
    finishedAt: v.optional(timestamp()),
    exitCode: v.optional(integerOrNull),
    signal: v.optional(v.nullable(text())),
    stdout: v.string('must be a string'),
    stderr: v.string('must be a string'),
    stdoutTruncated: bool(),
    stderrTruncated: bool(),
    cancellationRequestedAt: v.optional(timestamp()),
    timeoutRequestedAt: v.optional(timestamp()),
    error: v.optional(text()),
    reconciliation: v.optional(record({
      required: exactly(true),
      priorOwnerInstanceId: text(),
      observedAt: v.optional(timestamp()),
      processState: v.optional(oneOf(['pid_present_unverified', 'absent', 'unknown'])),
    })),
  }),
  // Each correlation id requires its parents.
  v.forward(v.check((job) => !job.assignmentId || job.taskId !== undefined, 'requires taskId'), ['assignmentId']),
  v.forward(v.check((job) => !job.attemptId || (job.taskId !== undefined && job.assignmentId !== undefined),
    'requires taskId and assignmentId'), ['attemptId']),
);
export type JobRecord = v.InferOutput<typeof Job>;

export const Worktree = record({
  worktreeId: text(),
  workspaceId: text(),
  assignmentId: text(),
  rootPath: absolutePath(),
  baselineCommit: text(),
  resultCommit: v.optional(text()),
  state: oneOf(['active', 'integrating', 'integrated', 'cleanup_blocked', 'removing', 'removed']),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export type WorktreeRecord = v.InferOutput<typeof Worktree>;
