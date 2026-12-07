import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { JobRecord, WorktreeRecord } from '@native-ai/shared';
import { LocalJobManager } from '@native-ai/workspace';

import { createWorkspaceMcpJobTools } from '../main/coordinator/workspace-mcp-jobs.ts';
import { createRuntimeJobManagers, type RuntimeJobManagers } from '../main/coordinator/job-runtime.ts';

const AT = '2026-09-19T00:00:00.000Z';
const target = {
  targetId: 'provider/work/model#high', surfaceId: 'provider/work/model',
  key: {
    providerId: 'provider', accountBindingId: 'account:one', nativeModeId: 'work', modelId: 'model', effortId: 'high',
  },
};

test('workspace MCP jobs require exact active attempt authority and retain durable correlation', async (t) => {
  // Jobs record their canonical cwd (macOS tmpdir is under the /var -> /private/var symlink).
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-mcp-job-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'assignment-worktree');
  await mkdir(worktreeRoot);
  const records = new Map<string, JobRecord>();
  const manager = await LocalJobManager.open({
    workspaceId: 'workspace:one', workspaceRoot: worktreeRoot, worktreeId: 'worktree:one', ownerInstanceId: 'instance:one',
    store: {
      readJob: async (jobId) => records.get(jobId) ?? null,
      listJobs: async () => [...records.values()],
      putJob: async (job) => { records.set(job.jobId, structuredClone(job)); },
    },
  });
  const executableSha256 = createHash('sha256').update(await readFile(process.execPath)).digest('hex');
  const terminalEvents: string[] = [];
  let activeAttemptId = 'attempt:one';
  const readAttempt = async (attemptId: string) => ['attempt:one', 'attempt:two'].includes(attemptId) ? {
    attemptId, request: {
      attemptId, taskId: 'task:one', assignmentId: 'assignment:one', instructionRevision: 1,
      workspaceToolSessionId: 'session:one',
      objective: 'run tests', inputArtifactIds: [],
    },
    taskId: 'task:one', assignmentId: 'assignment:one', sessionId: 'session:one', target,
    transport: 'browser', capacityPoolId: 'provider:account',
    policyRevision: 1,
    purpose: 'run tests', deliveryFingerprint: 'fingerprint',
    inputArtifactRevisions: {}, state: {
      delivery: 'acknowledged' as const,
      turn: (attemptId === activeAttemptId ? 'running' : 'completed') as 'running' | 'completed',
      artifact: 'not_expected' as const,
    },
    preparedAt: AT, updatedAt: AT, resultArtifactIds: [],
  } : null;
  const database = {
    readWorkspace: async () => ({
      workspaceId: 'workspace:one', rootPath: root, additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'account' }],
    }),
    readAttempt,
    requireOngoingAttemptAuthority: async (attemptId: string) => {
      const attempt = await readAttempt(attemptId);
      if (!attempt) throw new Error(`unknown attempt: ${attemptId}`);
      if (attemptId !== activeAttemptId) throw new Error('attempt is not the exact active turn');
      return attempt;
    },
    readTask: async () => ({ taskId: 'task:one', workspaceId: 'workspace:one' }),
    readAssignment: async () => ({
      assignmentId: 'assignment:one', taskId: 'task:one', sessionId: 'session:one', worktreeId: 'worktree:one',
    }),
    listWorktrees: async () => [{
      worktreeId: 'worktree:one', workspaceId: 'workspace:one', assignmentId: 'assignment:one',
      rootPath: worktreeRoot, baselineCommit: 'a'.repeat(40), state: 'active', createdAt: AT, updatedAt: AT,
    }],
    readSession: async () => ({
      sessionId: 'session:one', requested: target, workspaceBindingIds: ['workspace:one'],
    }),
    listJobTemplates: async () => [{
      version: 1, templateId: 'template:node', workspaceId: 'workspace:one', label: 'Node check',
      executable: process.execPath, executableSha256, fixedArgs: ['-e', 'process.stdout.write("ok")'],
      allowUserArgs: false, timeoutMs: 5_000, revision: 1, createdAt: AT, updatedAt: AT,
    }],
    readJobTemplate: async (templateId: string) => templateId === 'template:node' ? ({
      version: 1, templateId: 'template:node', workspaceId: 'workspace:one', label: 'Node check',
      executable: process.execPath, executableSha256, fixedArgs: ['-e', 'process.stdout.write("ok")'],
      allowUserArgs: false, timeoutMs: 5_000, revision: 1, createdAt: AT, updatedAt: AT,
    }) : null,
    reserveAttemptJob: async (job: JobRecord, attemptId: string, connectionId: string) => {
      assert.equal(attemptId, 'attempt:one');
      assert.equal(connectionId, 'account:one');
      records.set(job.jobId, structuredClone(job));
    },
    recordTerminalJobEvent: async (jobId: string) => {
      terminalEvents.push(jobId);
      return true;
    },
  } as unknown as CoordinatorDatabase;
  let wakes = 0;
  const toolsFor = (connectionId: string) => createWorkspaceMcpJobTools({
    database, jobManagers: { require: async () => manager },
    workspaceId: 'workspace:one', connectionId,
    wakeCoordinator: () => { wakes++; },
    nextJobId: () => 'job:one',
  });
  const tools = toolsFor('account:one');

  const authority = { attemptId: 'attempt:one', sessionId: 'session:one' };
  assert.deepEqual(await tools.listApprovedJobs(authority), [{
    templateId: 'template:node', label: 'Node check', allowUserArgs: false,
  }]);
  await assert.rejects(() => tools.startApprovedJob({
    templateId: 'template:node', attemptId: 'attempt:one', sessionId: 'session:other', args: [],
  }), /selectors are not bound/);
  assert.equal(records.size, 0);
  const started = await tools.startApprovedJob({ templateId: 'template:node', ...authority, args: [] });
  assert.equal(started.jobId, 'job:one');
  const completed = await manager.wait(started.jobId);
  assert.equal(completed.state, 'succeeded');
  assert.equal(completed.stdout, 'ok');
  assert.equal(completed.taskId, 'task:one');
  assert.equal(completed.assignmentId, 'assignment:one');
  assert.equal(completed.attemptId, 'attempt:one');
  assert.equal(completed.worktreeId, 'worktree:one');
  assert.equal(completed.cwd, worktreeRoot);
  activeAttemptId = 'attempt:two';
  const continuationAuthority = {
    attemptId: 'attempt:two', sessionId: 'session:one',
  };
  await assert.rejects(() => tools.inspectJob({
    jobId: 'job:one', ...authority, stdoutCursor: 0, stderrCursor: 0,
  }), /exact active turn/);
  const first = await tools.inspectJob({
    jobId: 'job:one', ...continuationAuthority, stdoutCursor: 0, stderrCursor: 0,
  });
  assert.equal(first.stdout.text, 'ok');
  assert.equal(first.stdout.complete, true);
  const repeated = await tools.inspectJob({
    jobId: 'job:one', ...continuationAuthority,
    stdoutCursor: first.stdout.nextCursor, stderrCursor: first.stderr.nextCursor,
  });
  assert.equal(repeated.stdout.text, '');
  assert.equal(repeated.stdout.complete, true);
  await assert.rejects(() => tools.inspectJob({
    jobId: 'job:one', attemptId: 'attempt:other', sessionId: 'session:one',
    stdoutCursor: 0, stderrCursor: 0,
  }), /unknown attempt/);

  await assert.rejects(() => toolsFor('account:other').listApprovedJobs(continuationAuthority),
    /not bound to this exact workspace and provider connection/);
  // The terminal transition's truth is the recorded terminal event; the job manager's own writes announce the job.
  assert.deepEqual(terminalEvents, ['job:one']);
  assert.equal(wakes, 1);
});

// Shared attempt-record builder: mirrors the monolithic fixture above but lets a single
// field diverge so the fail-closed authority selectors can be verified independently.
function attemptRecord({
  attemptId,
  taskId = 'task:one',
  assignmentId = 'assignment:one',
  sessionId = 'session:one',
  workspaceToolSessionId = 'session:one',
  turn = 'running',
}: {
  attemptId: string;
  taskId?: string;
  assignmentId?: string;
  sessionId?: string;
  workspaceToolSessionId?: string;
  turn?: 'running' | 'completed';
}) {
  return {
    attemptId,
    request: {
      attemptId, taskId, assignmentId, instructionRevision: 1,
      workspaceToolSessionId,
      objective: 'run tests', inputArtifactIds: [],
    },
    taskId, assignmentId, sessionId, target,
    transport: 'browser', capacityPoolId: 'provider:account',
    policyRevision: 1,
    purpose: 'run tests', deliveryFingerprint: 'fingerprint',
    inputArtifactRevisions: {}, state: {
      delivery: 'acknowledged' as const,
      turn,
      artifact: 'not_expected' as const,
    },
    preparedAt: AT, updatedAt: AT, resultArtifactIds: [],
  };
}

// Reusable harness that constructs the coordinator database mock + MCP job tools with
// per-test overrides. Defaults reproduce the always-aligned fixture so authority passes
// unless a test deliberately diverges one lookup.
async function makeTools(t: { after(fn: () => unknown): void }, config: {
  allowUserArgs?: boolean;
  runningAttemptId?: string | (() => string);
  readAttempt?: (attemptId: string) => Promise<unknown>;
  readAssignment?: (assignmentId: string) => Promise<unknown>;
  readTask?: (taskId: string) => Promise<unknown>;
  readSession?: () => Promise<unknown>;
  requireOngoingAttemptAuthority?: (attemptId: string) => Promise<unknown>;
  jobManagers?: Pick<RuntimeJobManagers, 'require'>;
  nextJobId?: () => string;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-mcp-job-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktreeRoot = join(root, 'assignment-worktree');
  await mkdir(worktreeRoot);
  const records = new Map<string, JobRecord>();
  const executableSha256 = createHash('sha256').update(await readFile(process.execPath)).digest('hex');
  const activeTurn = () => (typeof config.runningAttemptId === 'function'
    ? config.runningAttemptId()
    : (config.runningAttemptId ?? 'attempt:one'));
  const template = {
    version: 1, templateId: 'template:node', workspaceId: 'workspace:one', label: 'Node check',
    executable: process.execPath, executableSha256, fixedArgs: ['-e', 'process.stdout.write("ok")'],
    allowUserArgs: config.allowUserArgs ?? false, timeoutMs: 5_000, revision: 1, createdAt: AT, updatedAt: AT,
  };
  const readAttempt = config.readAttempt ?? (async (attemptId: string) =>
    ['attempt:one', 'attempt:two'].includes(attemptId)
      ? attemptRecord({ attemptId, turn: attemptId === activeTurn() ? 'running' : 'completed' })
      : null);
  const events: Array<{ jobId: string }> = [];
  const database = {
    readWorkspace: async () => ({
      workspaceId: 'workspace:one', rootPath: root, additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'account' }],
    }),
    readAttempt,
    requireOngoingAttemptAuthority: config.requireOngoingAttemptAuthority ?? (async (attemptId: string) => {
      const attempt = await readAttempt(attemptId);
      if (!attempt) throw new Error(`unknown attempt: ${attemptId}`);
      if (attemptId !== activeTurn()) throw new Error('attempt is not the exact active turn');
      return attempt;
    }),
    readTask: config.readTask ?? (async () => ({ taskId: 'task:one', workspaceId: 'workspace:one' })),
    readAssignment: config.readAssignment ?? (async () => ({
      assignmentId: 'assignment:one', taskId: 'task:one', sessionId: 'session:one', worktreeId: 'worktree:one',
    })),
    listWorktrees: async () => [{
      worktreeId: 'worktree:one', workspaceId: 'workspace:one', assignmentId: 'assignment:one',
      rootPath: worktreeRoot, baselineCommit: 'a'.repeat(40), state: 'active', createdAt: AT, updatedAt: AT,
    }],
    readSession: config.readSession ?? (async () => ({
      sessionId: 'session:one', requested: target, workspaceBindingIds: ['workspace:one'],
    })),
    listJobTemplates: async () => [template],
    readJobTemplate: async (templateId: string) => templateId === 'template:node' ? template : null,
    reserveAttemptJob: async (job: JobRecord) => { records.set(job.jobId, structuredClone(job)); },
    recordTerminalJobEvent: async () => true,
    readJob: async (jobId: string) => records.get(jobId) ?? null,
    listJobs: async () => [...records.values()],
    putJob: async (job: JobRecord) => { records.set(job.jobId, structuredClone(job)); },
  } as unknown as CoordinatorDatabase;
  const tools = createWorkspaceMcpJobTools({
    database,
    jobManagers: config.jobManagers
      ?? createRuntimeJobManagers(database, 'instance:one', (jobId) => events.push({ jobId })),
    workspaceId: 'workspace:one', connectionId: 'account:one',
    wakeCoordinator: () => {},
    nextJobId: config.nextJobId ?? (() => 'job:one'),
  });
  return { tools, database, records, events, root, worktreeRoot };
}

// The caller's sessionId must be bound to the attempt's own sessionId, whatever workspaceToolSessionId the request
// recorded.
test('workspace tools reject when the attempt session diverges from the caller session', async (t) => {
  const { tools } = await makeTools(t, {
    readAttempt: async (attemptId) => attemptId === 'attempt:one'
      ? attemptRecord({ attemptId, sessionId: 'session:mismatch', workspaceToolSessionId: 'session:one' })
      : null,
  });
  await assert.rejects(
    () => tools.listApprovedJobs({ attemptId: 'attempt:one', sessionId: 'session:one' }),
    /selectors are not bound/,
  );
});

// A job started under one assignment must not be inspectable or cancellable through a valid authority for a different
// assignment sharing the same worktree-less (workspace-level) job manager.
test('workspace tools isolate jobs across assignments in a shared workspace job manager', async (t) => {
  let active = 'attempt:one';
  const attemptSpecs: Record<string, { taskId: string; assignmentId: string }> = {
    'attempt:one': { taskId: 'task:one', assignmentId: 'assignment:one' },
    'attempt:two': { taskId: 'task:two', assignmentId: 'assignment:two' },
  };
  let shared: LocalJobManager | undefined;
  const { tools, root } = await makeTools(t, {
    runningAttemptId: () => active,
    jobManagers: { require: async () => shared! },
    readAttempt: async (attemptId) => attemptSpecs[attemptId]
      ? attemptRecord({
          attemptId, ...attemptSpecs[attemptId], sessionId: 'session:one',
          turn: attemptId === active ? 'running' : 'completed',
        })
      : null,
    readAssignment: async (assignmentId) => ({
      assignmentId, taskId: assignmentId === 'assignment:two' ? 'task:two' : 'task:one',
      sessionId: 'session:one', worktreeId: undefined,
    }),
    readTask: async (taskId) => ({ taskId, workspaceId: 'workspace:one' }),
  });
  const records = new Map<string, JobRecord>();
  const manager = await LocalJobManager.open({
    workspaceId: 'workspace:one', workspaceRoot: root, ownerInstanceId: 'instance:one',
    store: {
      readJob: async (jobId) => records.get(jobId) ?? null,
      listJobs: async () => [...records.values()],
      putJob: async (job) => { records.set(job.jobId, structuredClone(job)); },
    },
  });
  shared = manager;

  const started = await tools.startApprovedJob({
    templateId: 'template:node', attemptId: 'attempt:one', sessionId: 'session:one', args: [],
  });
  assert.equal(started.jobId, 'job:one');
  await manager.wait('job:one');

  // Authority B (task:two/assignment:two) resolves cleanly but does not own job:one.
  active = 'attempt:two';
  const foreign = { attemptId: 'attempt:two', sessionId: 'session:one' } as const;
  await assert.rejects(
    () => tools.inspectJob({ jobId: 'job:one', ...foreign, stdoutCursor: 0, stderrCursor: 0 }),
    /not bound to this exact task assignment/,
  );
  await assert.rejects(
    () => tools.cancelJob({ jobId: 'job:one', ...foreign }),
    /not bound to this exact task assignment/,
  );
});

test('a job an agent starts through the workspace tools announces the writes its job manager saves', async (t) => {
  const { tools, records, events } = await makeTools(t);
  const started = await tools.startApprovedJob({
    templateId: 'template:node', attemptId: 'attempt:one', sessionId: 'session:one', args: [],
  });
  for (let waited = 0; waited < 300 && records.get(started.jobId)?.state !== 'succeeded'; waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(records.get(started.jobId)?.state, 'succeeded');
  assert.ok(events.some(({ jobId }) => jobId === started.jobId), 'its saved writes announce it');
});

// A template that forbids user arguments must reject caller-supplied args before any job is started.
test('workspace tools reject caller args for a template that forbids them', async (t) => {
  const { tools, records } = await makeTools(t, { allowUserArgs: false });
  await assert.rejects(
    () => tools.startApprovedJob({
      templateId: 'template:node', attemptId: 'attempt:one', sessionId: 'session:one', args: ['--evil'],
    }),
    /does not accept arguments/,
  );
  assert.equal(records.size, 0);
});

// Opening a job manager for an unregistered workspace must fail closed with the domain error rather than an opaque
// downstream TypeError. A failed opening is not kept: once the workspace is registered, the next call opens it.
test('the runtime job managers refuse an unregistered workspace', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-job-managers-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  let registered = false;
  const database = {
    readWorkspace: async () => registered ? { workspaceId: 'workspace:late', rootPath: root } : null,
    listJobs: async () => [],
  } as unknown as CoordinatorDatabase;
  const managers = createRuntimeJobManagers(database, 'instance:one', () => {});
  await assert.rejects(() => managers.require('workspace:late'), /unknown workspace/);
  registered = true;
  assert.ok(await managers.require('workspace:late'));
});

// The first calls for one workspace, or one of its worktrees, may race (two seats' job tools, or a seat's and the
// window's): they share the one manager the first opens. A second manager would load the first one's running jobs as
// orphaned, and replace it for every later call.
test('the runtime job managers open one manager for a workspace or worktree two first calls race for', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-job-managers-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  let loads = 0;
  const database = {
    readWorkspace: async () => ({ workspaceId: 'workspace:one', rootPath: root }),
    listJobs: async () => { loads++; return []; },
  } as unknown as CoordinatorDatabase;
  const managers = createRuntimeJobManagers(database, 'instance:one', () => {});
  const worktree: WorktreeRecord = {
    worktreeId: 'worktree:one', workspaceId: 'workspace:one', assignmentId: 'assignment:one', rootPath: root,
    baselineCommit: 'a'.repeat(40), state: 'active', createdAt: AT, updatedAt: AT,
  };

  const [first, second] = await Promise.all([managers.require('workspace:one'), managers.require('workspace:one')]);
  assert.equal(first, second, 'both calls for the workspace get one manager');
  const [inWorktree, again] = await Promise.all([
    managers.require('workspace:one', worktree), managers.require('workspace:one', worktree),
  ]);
  assert.equal(inWorktree, again, 'both calls for the worktree get one manager');
  assert.notEqual(inWorktree, first, 'the worktree has a manager of its own');
  assert.deepEqual(await managers.opened(), [first, inWorktree]);
  assert.equal(loads, 2, 'each manager loads its jobs once, as it opens');
});
