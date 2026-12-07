import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import type { JobRecord } from '@native-ai/shared';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { privilegedFacade } from './privileged-test-support.ts';
import { taskAuthority, testProviders } from './canonical-fixtures.ts';

test('a user-selected executable becomes a durable opaque job template', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-template-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-template-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:templates', absolutePath: workspaceRoot,
    displayName: 'Templates', expectedRevision: 0,
  });
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    chooseExecutable: async () => process.execPath,
    revealFile: async () => {}, openFile: async () => {},
  });

  const picked = await facade.command({
    requestId: 'request:pick-executable', command: 'pick_job_executable', expectedRevision: 0, payload: {},
  });
  assert.equal('selectionToken' in picked, true);
  if (!('selectionToken' in picked)) return;
  const created = await facade.command({
    requestId: 'request:create-template', command: 'create_job_template', expectedRevision: 0,
    payload: {
      workspaceId: 'workspace:templates', selectionToken: picked.selectionToken, label: 'Node printer',
      fixedArgs: ['-e', 'process.stdout.write(process.argv[1])'], allowUserArgs: true, timeoutMs: 5_000,
    },
  });
  const before = await facade.read({
    requestId: 'request:templates', read: 'jobs', params: { workspaceId: 'workspace:templates' },
  });
  assert.deepEqual(before.availableExecutables, [{
    executableId: created.templateId, label: 'Node printer', allowUserArgs: true,
  }]);
  assert.equal(JSON.stringify(before).includes(process.execPath), false);

  const started = await facade.command({
    requestId: 'request:start-template', command: 'start_job', expectedRevision: before.revision,
    payload: { workspaceId: 'workspace:templates', executableId: created.templateId, args: ['durable-template'] },
  });
  assert.equal('jobId' in started, true);
  if (!('jobId' in started)) return;
  await runtime.internal({ kind: 'wait_job', workspaceId: 'workspace:templates', jobId: started.jobId });
  const after = await facade.read({
    requestId: 'request:templates:after', read: 'jobs', params: { workspaceId: 'workspace:templates' },
  });
  assert.equal(after.items[0]?.stdout, 'durable-template');
});

test('local job templates run by opaque ID and never expose their path or fixed arguments', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const registered = await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:jobs', absolutePath: workspaceRoot,
    displayName: 'Jobs', expectedRevision: 0,
  });
  assert.ok('acceptedRevision' in registered);
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    chooseExecutable: async () => process.execPath,
    revealFile: async () => {}, openFile: async () => {},
  });
  const print = await createTemplate(facade, 'workspace:jobs', {
    label: 'Test printer', fixedArgs: ['-e', 'process.stdout.write(process.argv[1])'], allowUserArgs: true,
  });
  const before = await facade.read({ requestId: 'request:jobs', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });

  const started = await facade.command({
    requestId: 'request:start-job', command: 'start_job', expectedRevision: before.revision,
    payload: { workspaceId: 'workspace:jobs', executableId: print, args: ['hello'] },
  });
  assert.equal('jobId' in started, true);
  if (!('jobId' in started)) return;
  await runtime.internal({ kind: 'wait_job', workspaceId: 'workspace:jobs', jobId: started.jobId });

  const after = await facade.read({ requestId: 'request:jobs:after', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  assert.deepEqual(after.items, [{
    jobId: started.jobId,
    executableLabel: 'Test printer',
    args: ['hello'],
    status: 'succeeded',
    stdout: 'hello',
    stderr: '',
    outputTruncated: false,
  }]);
  assert.equal(JSON.stringify(after).includes(process.execPath), false);
  assert.equal(JSON.stringify(after).includes('process.stdout.write'), false);

  assert.deepEqual(await facade.command({
    requestId: 'request:disallowed-job', command: 'start_job', expectedRevision: after.revision,
    payload: { workspaceId: 'workspace:jobs', executableId: 'not-allowed', args: [] },
  }), {
    status: 'unsupported', operation: 'start_job', detail: 'Executable ID not-allowed is not allowed.',
  });
});

test('a job started for a task reads back with that task, so the task can list its own runs', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-task-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-task-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:jobs', absolutePath: workspaceRoot,
    displayName: 'Jobs', expectedRevision: 0,
  });
  // Dispatch stays paused, so the task stays as created while its job runs.
  await runtime.internal({ kind: 'pause_runtime_for_interruption' });
  const bootstrap = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} });
  const task = await runtime.facade.command({
    requestId: 'request:create-task', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:jobs', goal: 'Run the tests.', agentFolder: '.' },
  });
  const facade = privilegedFacade({
    ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe,
  }, {
    chooseExecutable: async () => process.execPath,
    revealFile: async () => {}, openFile: async () => {},
  });
  const print = await createTemplate(facade, 'workspace:jobs', {
    label: 'Test printer', fixedArgs: ['-e', 'process.stdout.write(process.argv[1])'], allowUserArgs: true,
  });
  const jobs = (requestId: string) =>
    facade.read({ requestId, read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  const started = await facade.command({
    requestId: 'request:start-job', command: 'start_job', expectedRevision: (await jobs('request:jobs')).revision,
    payload: { workspaceId: 'workspace:jobs', executableId: print, args: ['hello'], taskId: task.taskId },
  });
  assert.equal('jobId' in started, true);
  if (!('jobId' in started)) return;
  await runtime.internal({ kind: 'wait_job', workspaceId: 'workspace:jobs', jobId: started.jobId });

  assert.deepEqual((await jobs('request:jobs:after')).items, [{
    jobId: started.jobId,
    taskId: task.taskId,
    executableLabel: 'Test printer',
    args: ['hello'],
    status: 'succeeded',
    stdout: 'hello',
    stderr: '',
    outputTruncated: false,
  }]);
});

test('local job cancellation uses the owning manager and persists the terminal state', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:jobs', absolutePath: workspaceRoot,
    displayName: 'Jobs', expectedRevision: 0,
  });
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    chooseExecutable: async () => process.execPath,
    revealFile: async () => {}, openFile: async () => {},
  });
  const wait = await createTemplate(facade, 'workspace:jobs', {
    label: 'Test waiter', fixedArgs: ['-e', 'process.stdout.write("running"); setInterval(() => {}, 1000)'],
    allowUserArgs: false,
  });
  const before = await facade.read({ requestId: 'request:jobs', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  const started = await facade.command({
    requestId: 'request:start-job', command: 'start_job', expectedRevision: before.revision,
    payload: { workspaceId: 'workspace:jobs', executableId: wait, args: [] },
  });
  assert.equal('jobId' in started, true);
  if (!('jobId' in started)) return;
  let durableOutput: JobRecord | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const snapshot = await runtime.internal({ kind: 'list_jobs', workspaceId: 'workspace:jobs' });
    if ('jobs' in snapshot) {
      durableOutput = snapshot.jobs.find((job) => job.jobId === started.jobId && job.stdout === 'running');
    }
    if (durableOutput) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(durableOutput?.state, 'running');
  const running = await facade.read({ requestId: 'request:running', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  const cancelled = await facade.command({
    requestId: 'request:cancel', command: 'cancel_job', expectedRevision: running.revision,
    payload: { workspaceId: 'workspace:jobs', jobId: started.jobId },
  });
  assert.equal('acceptedRevision' in cancelled, true);
  await runtime.internal({ kind: 'wait_job', workspaceId: 'workspace:jobs', jobId: started.jobId });
  const after = await facade.read({ requestId: 'request:cancelled', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  assert.equal(after.items[0]?.status, 'cancelled');
});

test('a running job\'s output moves no jobs revision: Start and Cancel sent with the jobs as read before it are taken',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-output-data-'));
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-output-workspace-'));
    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    t.after(() => runtime.close());
    t.after(() => Promise.all([
      rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
    ]));
    const workspaceId = 'workspace:output';
    await runtime.internal({
      kind: 'register_workspace', workspaceId, absolutePath: workspaceRoot, displayName: 'Output', expectedRevision: 0,
    });
    const facade = privilegedFacade(
      { ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe },
      {
        chooseExecutable: async () => process.execPath,
        revealFile: async () => {}, openFile: async () => {},
      },
    );
    const printer = await createTemplate(facade, workspaceId, {
      label: 'Printer', fixedArgs: ['-e', 'setInterval(() => process.stdout.write("."), 5)'], allowUserArgs: false,
    });
    let reads = 0;
    const readJobs = () => facade.read({ requestId: `request:jobs:${reads++}`, read: 'jobs', params: { workspaceId } });
    const start = (expectedRevision: number) => facade.command({
      requestId: `request:start:${reads++}`, command: 'start_job', expectedRevision,
      payload: { workspaceId, executableId: printer, args: [] },
    });
    const first = await start((await readJobs()).revision);
    assert.ok('jobId' in first);
    const output = (jobs: Awaited<ReturnType<typeof readJobs>>) =>
      jobs.items.find(({ jobId }) => jobId === first.jobId)?.stdout ?? '';
    // The owner's read while the job runs; it goes on printing, and each output write is saved after it.
    const seen = await readJobs();
    let printed = seen;
    for (let attempt = 0; attempt < 200 && output(printed).length <= output(seen).length; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      printed = await readJobs();
    }
    assert.ok(output(printed).length > output(seen).length, 'the job printed past what the owner read');

    const second = await start(seen.revision);
    assert.ok('jobId' in second, 'Start is taken with the jobs as read before the output');
    for (const { jobId } of [first, second]) {
      const cancelled = await facade.command({
        requestId: `request:cancel:${jobId}`, command: 'cancel_job', expectedRevision: seen.revision,
        payload: { workspaceId, jobId },
      });
      assert.ok('acceptedRevision' in cancelled, 'Cancel is taken with the jobs as read before the output');
      await runtime.internal({ kind: 'wait_job', workspaceId, jobId });
    }
    assert.deepEqual((await readJobs()).items.map(({ status }) => status), ['cancelled', 'cancelled']);
    assert.equal(printed.revision, seen.revision, 'output alone moves no jobs revision');
  });

test('a running job announces each output write it saves, so a read prompted between its prints shows the output so far',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-announce-data-'));
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-announce-workspace-'));
    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    t.after(() => runtime.close());
    t.after(() => Promise.all([
      rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
    ]));
    // Registered after the runtime started, the workspace's job manager opens for its first job.
    await runtime.internal({
      kind: 'register_workspace', workspaceId: 'workspace:announce', absolutePath: workspaceRoot,
      displayName: 'Announce', expectedRevision: 0,
    });
    await assertOutputAnnounced(t, runtime, 'workspace:announce', workspaceRoot);
  });

test('a job manager opened as the runtime starts announces each output write as well', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-startup-announce-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-startup-announce-workspace-'));
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const before = await createDesktopCoordinatorRuntime(userDataDir);
  try {
    await before.internal({
      kind: 'register_workspace', workspaceId: 'workspace:announce', absolutePath: workspaceRoot,
      displayName: 'Announce', expectedRevision: 0,
    });
  } finally { await before.close(); }
  // Started again on the same data, the runtime opens the known workspace's job manager as it starts.
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  try {
    await assertOutputAnnounced(t, runtime, 'workspace:announce', workspaceRoot);
  } finally { await runtime.close(); }
});

test('startup reconciles prior-owner jobs before returning without relaunching or adopting them', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-workspace-'));
  const at = '2026-09-19T00:00:00.000Z';
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:jobs', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'Jobs', accountParticipation: [],
  }, at);
  await database.putJob({
    version: 1,
    jobId: 'job:prior', workspaceId: 'workspace:jobs', ownerInstanceId: 'prior-process',
    executable: process.execPath, args: [], cwd: workspaceRoot, state: 'running', pid: 999_999_999,
    timeoutMs: 60_000, maxOutputBytesPerStream: 1024, createdAt: at, startedAt: at, updatedAt: at,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  });
  await database.putJob({
    version: 1,
    jobId: 'job:unverified-live', workspaceId: 'workspace:jobs', ownerInstanceId: 'prior-process',
    executable: process.execPath, args: [], cwd: workspaceRoot, state: 'running', pid: process.pid,
    timeoutMs: 60_000, maxOutputBytesPerStream: 1024, createdAt: at, startedAt: at, updatedAt: at,
    stdout: 'partial', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  });
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    revealFile: async () => {}, openFile: async () => {},
  });
  const jobs = await facade.read({ requestId: 'request:jobs', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  assert.deepEqual(jobs.items.map(({ jobId, status, stdout }) => ({ jobId, status, stdout })), [
    { jobId: 'job:prior', status: 'failed', stdout: '' },
    { jobId: 'job:unverified-live', status: 'orphaned', stdout: 'partial' },
  ]);

  const internal = await runtime.internal({ kind: 'list_jobs', workspaceId: 'workspace:jobs' });
  assert.equal('jobs' in internal && internal.jobs[0]?.reconciliation?.processState, 'absent');
  assert.equal('jobs' in internal && internal.jobs[1]?.reconciliation?.processState, 'pid_present_unverified');
});

test('startup persists orphan observations before draining a pending routing item', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-order-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-order-workspace-'));

  const setupRuntime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  await setupRuntime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:order', absolutePath: workspaceRoot,
    displayName: 'Order', expectedRevision: 0,
  });
  await setupRuntime.close();

  const at = '2026-09-19T00:00:00.000Z';
  const database = await CoordinatorDatabase.open({ userDataDir });
  const policy = await database.readPolicy();
  assert.ok(policy);
  for (let index = 0; index < 20; index += 1) {
    await database.putJob({
      version: 1,
      jobId: `job:order:${String(index).padStart(2, '0')}`,
      workspaceId: 'workspace:order',
      ownerInstanceId: 'prior-process',
      executable: process.execPath,
      args: [],
      cwd: workspaceRoot,
      state: 'running',
      pid: 999_900_000 + index,
      timeoutMs: 60_000,
      maxOutputBytesPerStream: 1024,
      createdAt: at,
      startedAt: at,
      updatedAt: at,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
  }
  const authority = taskAuthority(2);
  await database.createTask({
    ...authority, planningPreferences: { ...authority.planningPreferences, planner: policy.policy.router.planner },
    taskId: 'task:order', workspaceId: 'workspace:order', goal: 'Check startup ordering',
    instructionRevision: 1, policyRevision: policy.revision,
    state: 'active', remainingTurnBudget: 2, createdAt: at, updatedAt: at,
  }, {
    instructionId: 'instruction:order', taskId: 'task:order', revision: 1,
    text: 'Check startup ordering', createdAt: at,
  }, {
    eventId: 'event:order', taskId: 'task:order', source: 'user', correlationId: 'instruction:order',
    type: 'instruction', payload: {}, receivedAt: at,
  }, {
    queueItemId: 'queue:order', taskId: 'task:order', kind: 'route', urgency: 100,
    availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {},
    createdAt: at, updatedAt: at,
  });
  database.close();

  let resolveObservation!: (allReconciled: boolean) => void;
  const firstNativeResolution = new Promise<boolean>((resolve) => { resolveObservation = resolve; });
  let observed = false;
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    fakeProviderEnabled: true,
    providers: testProviders({ endpointResolver: {
      resolve: async () => {
        if (!observed) {
          observed = true;
          const reader = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
          try {
            const rows = reader.prepare('SELECT payload_json FROM jobs WHERE workspace_id=?').all('workspace:order') as
              Array<{ payload_json: string }>;
            resolveObservation(rows.length === 20 && rows.every(({ payload_json }) => {
              const job = JSON.parse(payload_json) as JobRecord;
              return job.reconciliation?.observedAt !== undefined;
            }));
          } finally {
            reader.close();
          }
        }
        return { status: 'unknown', operation: 'open', detail: 'offline ordering probe' };
      },
    } }),
  });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));

  const reconciledBeforeRouting = await new Promise<boolean>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('routing did not reach endpoint resolution')), 2_000);
    void firstNativeResolution.then((value) => {
      clearTimeout(timeout);
      resolve(value);
    }, reject);
  });
  assert.equal(reconciledBeforeRouting, true);
});

test('start_job refuses caller-supplied arguments for a fixed-argument template and dispatches nothing', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-fixedargs-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-fixedargs-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:jobs', absolutePath: workspaceRoot,
    displayName: 'Jobs', expectedRevision: 0,
  });
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    chooseExecutable: async () => process.execPath,
    revealFile: async () => {}, openFile: async () => {},
  });
  const fixed = await createTemplate(facade, 'workspace:jobs', {
    label: 'Fixed-argument tool', fixedArgs: ['-e', 'process.stdout.write("fixed")'], allowUserArgs: false,
  });
  const before = await facade.read({ requestId: 'request:jobs', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  await assert.rejects(facade.command({
    requestId: 'request:deny-args', command: 'start_job', expectedRevision: before.revision,
    payload: { workspaceId: 'workspace:jobs', executableId: fixed, args: ['injected'] },
  }), new RegExp(`Job template ${fixed} does not accept user arguments`));
  const after = await facade.read({ requestId: 'request:jobs:after', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  assert.equal(after.items.length, 0);
  assert.equal(after.revision, before.revision);
});

test('a job executable selection must be an absolute path and yields no template', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-relative-data-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    chooseExecutable: async () => 'node',
    revealFile: async () => {}, openFile: async () => {},
  });
  await assert.rejects(facade.command({
    requestId: 'request:relative', command: 'pick_job_executable', expectedRevision: 0, payload: {},
  }), /selected executable path must be absolute/);
});

test('a job summary flags truncated output when either stream alone is truncated', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-truncate-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-job-truncate-workspace-'));
  const at = '2026-09-19T00:00:00.000Z';
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:jobs', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'Jobs', accountParticipation: [],
  }, at);
  const base = {
    version: 1 as const, workspaceId: 'workspace:jobs', ownerInstanceId: 'prior-process',
    executable: process.execPath, args: [], cwd: workspaceRoot, state: 'succeeded' as const,
    pid: 999_999_999, timeoutMs: 60_000, maxOutputBytesPerStream: 1024,
    createdAt: at, startedAt: at, updatedAt: at, finishedAt: at, exitCode: 0,
  };
  await database.putJob({
    ...base, jobId: 'job:stdout-only', stdout: 'partial', stderr: '',
    stdoutTruncated: true, stderrTruncated: false,
  });
  await database.putJob({
    ...base, jobId: 'job:stderr-only', stdout: '', stderr: 'partial',
    stdoutTruncated: false, stderrTruncated: true,
  });
  await database.putJob({
    ...base, jobId: 'job:neither', stdout: '', stderr: '',
    stdoutTruncated: false, stderrTruncated: false,
  });
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    revealFile: async () => {}, openFile: async () => {},
  });
  const jobs = await facade.read({ requestId: 'request:jobs', read: 'jobs', params: { workspaceId: 'workspace:jobs' } });
  const byId = (jobId: string) => jobs.items.find((item) => item.jobId === jobId);
  assert.equal(byId('job:stdout-only')?.outputTruncated, true);
  assert.equal(byId('job:stderr-only')?.outputTruncated, true);
  assert.equal(byId('job:neither')?.outputTruncated, false);
});

test('quit impact reports an unresolved job in a workspace that has no tasks', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-quit-impact-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-quit-impact-workspace-'));
  const at = '2026-09-19T00:00:00.000Z';
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:taskless', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'Taskless', accountParticipation: [],
  }, at);
  await database.putJob({
    version: 1,
    jobId: 'job:unverified-live', workspaceId: 'workspace:taskless', ownerInstanceId: 'prior-process',
    executable: process.execPath, args: [], cwd: workspaceRoot, state: 'running', pid: process.pid,
    timeoutMs: 60_000, maxOutputBytesPerStream: 1024, createdAt: at, startedAt: at, updatedAt: at,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  });
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const impact = await runtime.facade.read({ requestId: 'request:quit', read: 'quit_impact', params: {} });
  assert.deepEqual(impact.localJobIds, ['job:unverified-live']);
});

/**
 * Runs a job that prints, waits for a file, then prints again, and asserts that an announcement after the first print,
 * before the job ends, prompts a jobs read that shows it, with a cursor past the start's so the window keeps it.
 */
async function assertOutputAnnounced(
  t: { after(fn: () => unknown): void },
  runtime: Awaited<ReturnType<typeof createDesktopCoordinatorRuntime>>,
  workspaceId: string,
  workspaceRoot: string,
): Promise<void> {
  const facade = privilegedFacade({ ...runtime.facade, internal: runtime.internal, subscribe: runtime.subscribe }, {
    chooseExecutable: async () => process.execPath,
    revealFile: async () => {}, openFile: async () => {},
  });
  // It prints, waits until the file named by its argument appears, then prints again.
  const printer = await createTemplate(facade, workspaceId, {
    label: 'Two prints', allowUserArgs: true, fixedArgs: ['-e', [
      'process.stdout.write("first");',
      'const timer = setInterval(() => {',
      '  if (!require("node:fs").existsSync(process.argv[1])) return;',
      '  clearInterval(timer);',
      '  process.stdout.write("second");',
      '}, 10);',
    ].join('\n')],
  });
  let reads = 0;
  const readJobs = () => facade.read({ requestId: `request:jobs:${reads++}`, read: 'jobs', params: { workspaceId } });
  type Read = { cursor: number; items: Awaited<ReturnType<typeof readJobs>>['items'] };
  // Each announcement prompts a jobs read at once, as the window's does.
  const prompted: Array<Promise<Read>> = [];
  t.after(runtime.subscribe((envelope) => {
    if (envelope.event !== 'job_changed') return;
    prompted.push(readJobs().then(({ items }) => ({ cursor: envelope.cursor, items })));
  }));
  const release = join(workspaceRoot, 'release');
  const started = await facade.command({
    requestId: 'request:start', command: 'start_job', expectedRevision: (await readJobs()).revision,
    payload: { workspaceId, executableId: printer, args: [release] },
  });
  assert.ok('jobId' in started);
  const job = ({ items }: Read) => items.find(({ jobId }) => jobId === started.jobId);
  let between: Read | undefined;
  for (let waited = 0; !between && waited < 300; waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    between = (await Promise.all(prompted)).find((read) => job(read)?.status === 'running'
      && job(read)?.stdout === 'first');
  }
  await writeFile(release, '');
  await runtime.internal({ kind: 'wait_job', workspaceId, jobId: started.jobId });
  assert.ok(between, 'an announcement after the first print, before the job ends, prompts a read that shows it');
  const [first] = await Promise.all(prompted);
  assert.ok(between.cursor > first!.cursor, 'its cursor moved past the start\'s, so the window does not drop it');
  assert.equal(job({ cursor: 0, items: (await readJobs()).items })?.stdout, 'firstsecond');
}

async function createTemplate(
  facade: ReturnType<typeof privilegedFacade>,
  workspaceId: string,
  template: { label: string; fixedArgs: string[]; allowUserArgs: boolean },
): Promise<string> {
  const picked = await facade.command({
    requestId: `request:pick:${template.label}`, command: 'pick_job_executable', expectedRevision: 0, payload: {},
  });
  if (!('selectionToken' in picked)) throw new Error('executable selection failed');
  const jobs = await facade.read({ requestId: `request:jobs:${template.label}`, read: 'jobs', params: { workspaceId } });
  const created = await facade.command({
    requestId: `request:create:${template.label}`, command: 'create_job_template', expectedRevision: jobs.revision,
    payload: { workspaceId, selectionToken: picked.selectionToken, ...template, timeoutMs: 60_000 },
  });
  return created.templateId;
}
