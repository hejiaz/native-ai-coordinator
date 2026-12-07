import { int, list, parse, record, v, type JobState } from '@native-ai/shared';

import {
  ATTEMPT_AUTHORITY,
  type AttemptToolAuthority,
  toolDefinitions,
  toolId,
  type WorkspaceToolDefinition,
} from './mcp-attempt-authority.ts';

export interface WorkspaceJobTemplateSummary {
  templateId: string;
  label: string;
  allowUserArgs: boolean;
}

export interface WorkspaceJobReceipt {
  jobId: string;
  state: JobState;
}

export interface WorkspaceJobLogPage {
  cursor: number;
  nextCursor: number;
  text: string;
  complete: boolean;
  truncated: boolean;
}

export interface WorkspaceJobStatusSummary {
  jobId: string;
  state: JobState;
  terminal: boolean;
  stdout: WorkspaceJobLogPage;
  stderr: WorkspaceJobLogPage;
  error?: string;
}

export interface WorkspaceJobToolOperations {
  listApprovedJobs(authority: AttemptToolAuthority): Promise<WorkspaceJobTemplateSummary[]>;
  startApprovedJob(input: AttemptToolAuthority & { templateId: string; args: string[] }): Promise<WorkspaceJobReceipt>;
  inspectJob(input: {
    jobId: string;
    attemptId: string;
    sessionId: string;
    stdoutCursor: number;
    stderrCursor: number;
  }): Promise<WorkspaceJobStatusSummary>;
  cancelJob(input: AttemptToolAuthority & { jobId: string }): Promise<WorkspaceJobReceipt>;
}

const ARGUMENT = 'must be a string without NUL, of at most 4096 UTF-8 bytes';
const argument = () => v.pipe(v.string(ARGUMENT), v.check((value) =>
  !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= 4096, ARGUMENT));

/** Each job tool's arguments, defined once: the server parses calls with them and advertises them. */
const JOB_TOOLS = {
  job_list_approved: {
    description: 'List the local job templates explicitly approved for this workspace.',
    input: record(ATTEMPT_AUTHORITY),
  },
  job_start: {
    description: 'Start one approved local job and return its durable ID promptly.',
    input: record({ templateId: toolId(), ...ATTEMPT_AUTHORITY, args: list(argument(), { maxItems: 64 }) }),
  },
  job_status: {
    description: 'Read bounded incremental output from the same durable local job without restarting it.',
    input: record({
      jobId: toolId(), ...ATTEMPT_AUTHORITY, stdoutCursor: v.optional(int(0), 0), stderrCursor: v.optional(int(0), 0),
    }),
  },
  job_cancel: {
    description: 'Request cancellation of the same durable local job.',
    input: record({ jobId: toolId(), ...ATTEMPT_AUTHORITY }),
  },
};

export const WORKSPACE_JOB_TOOLS: readonly WorkspaceToolDefinition[] = toolDefinitions(JOB_TOOLS);

export async function callWorkspaceJobTool(
  name: string,
  args: Record<string, unknown>,
  operations: WorkspaceJobToolOperations,
): Promise<string | undefined> {
  const input = <N extends keyof typeof JOB_TOOLS>(tool: N) =>
    parse(JOB_TOOLS[tool].input, args, `${tool} arguments`) as v.InferOutput<(typeof JOB_TOOLS)[N]['input']>;
  switch (name) {
    case 'job_list_approved': return JSON.stringify(await operations.listApprovedJobs(input(name)));
    case 'job_start': return JSON.stringify(await operations.startApprovedJob(input(name)));
    case 'job_status': return JSON.stringify(await operations.inspectJob(input(name)));
    case 'job_cancel': return JSON.stringify(await operations.cancelJob(input(name)));
    default: return undefined;
  }
}