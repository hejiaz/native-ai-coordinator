import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { JobRecord } from '@native-ai/shared';
import { LocalJobManager, type LocalJobStore } from '../src/jobs.ts';

class MemoryJobStore implements LocalJobStore {
  readonly records = new Map<string, JobRecord>();
  async readJob(jobId: string): Promise<JobRecord | null> { return structuredClone(this.records.get(jobId) ?? null); }
  async listJobs(workspaceId: string): Promise<JobRecord[]> {
    return [...this.records.values()].filter((job) => job.workspaceId === workspaceId).map((job) => structuredClone(job));
  }
  async putJob(job: JobRecord): Promise<void> { this.records.set(job.jobId, structuredClone(job)); }
}

async function roots(): Promise<{ root: string; workspaceRoot: string; store: MemoryJobStore }> {
  const root = await fs.mkdtemp(join(tmpdir(), 'native-ai-jobs-'));
  const workspaceRoot = join(root, 'workspace');
  await fs.mkdir(workspaceRoot, { recursive: true });
  return { root, workspaceRoot, store: new MemoryJobStore() };
}

function managerOptions(dirs: Awaited<ReturnType<typeof roots>>, ownerInstanceId: string) {
  return { store: dirs.store, workspaceId: 'workspace', workspaceRoot: dirs.workspaceRoot, ownerInstanceId };
}

test('local jobs use structured argv, persist through the coordinator store, and never invoke a shell', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const marker = join(dirs.root, 'shell-expanded');
  const literal = `literal; touch ${marker}`;
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
  });

  const started = await manager.start({
    jobId: 'structured-argv',
    executable: process.execPath,
    args: ['-e', 'process.stdout.write(process.argv[1])', literal],
    cwd: dirs.workspaceRoot,
  });
  assert.equal(started.state, 'running');

  const finished = await manager.wait('structured-argv');
  assert.equal(finished.state, 'succeeded');
  assert.equal(finished.stdout, literal);
  assert.equal(await fs.stat(marker).then(() => true, () => false), false);

  const persisted = dirs.store.records.get('structured-argv');
  assert.ok(persisted);
  assert.equal(persisted.jobId, 'structured-argv');
  assert.equal(persisted.state, 'succeeded');
  assert.deepEqual(persisted.args, ['-e', 'process.stdout.write(process.argv[1])', literal]);
});

test('local jobs do not inherit unrelated parent secrets', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const prior = process.env.NATIVE_AI_UNRELATED_SECRET;
  process.env.NATIVE_AI_UNRELATED_SECRET = 'must-not-reach-job';
  t.after(() => {
    if (prior === undefined) delete process.env.NATIVE_AI_UNRELATED_SECRET;
    else process.env.NATIVE_AI_UNRELATED_SECRET = prior;
  });
  const manager = await LocalJobManager.open(managerOptions(dirs, 'coordinator-a'));

  await manager.start({
    jobId: 'minimal-environment',
    executable: process.execPath,
    args: ['-e', 'process.stdout.write(JSON.stringify({secret:process.env.NATIVE_AI_UNRELATED_SECRET??null,explicit:process.env.NATIVE_AI_EXPLICIT??null,path:typeof process.env.PATH==="string"}))'],
    cwd: dirs.workspaceRoot,
    env: { NATIVE_AI_EXPLICIT: 'allowed' },
  });
  const finished = await manager.wait('minimal-environment');

  assert.deepEqual(JSON.parse(finished.stdout), { secret: null, explicit: 'allowed', path: true });
});

test('an atomic start reservation failure prevents process spawn and durable job creation', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const marker = join(dirs.root, 'must-not-exist');
  let reservations = 0;
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
  });

  await assert.rejects(() => manager.start({
    jobId: 'denied-before-spawn',
    executable: process.execPath,
    args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "bad")', marker],
    cwd: dirs.workspaceRoot,
    reserveStart: async () => {
      reservations += 1;
      throw new Error('attempt authority changed before local job start');
    },
  }), /authority changed/);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(reservations, 1);
  assert.equal(await fs.stat(marker).then(() => true, () => false), false);
  assert.equal(manager.get('denied-before-spawn'), undefined);
  assert.equal(dirs.store.records.size, 0);
});

test('stdout and stderr are bounded independently without losing the terminal result', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
    maxOutputBytesPerStream: 32,
  });

  await manager.start({
    jobId: 'bounded-output',
    executable: process.execPath,
    args: ['-e', "process.stdout.write('o'.repeat(256)); process.stderr.write('e'.repeat(256))"],
    cwd: dirs.workspaceRoot,
  });
  const finished = await manager.wait('bounded-output');

  assert.equal(finished.state, 'succeeded');
  assert.ok(Buffer.byteLength(finished.stdout) <= 32);
  assert.ok(Buffer.byteLength(finished.stderr) <= 32);
  assert.equal(finished.stdoutTruncated, true);
  assert.equal(finished.stderrTruncated, true);
});

test('sensitive output values are redacted even when a value crosses stream chunks', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
    sensitiveOutputValues: ['supersecret'],
  });

  await manager.start({
    jobId: 'redacted-output',
    executable: process.execPath,
    args: [
      '-e',
      "process.stdout.write('before super'); setTimeout(() => process.stdout.write('secret after'), 30)",
    ],
    cwd: dirs.workspaceRoot,
  });
  const finished = await manager.wait('redacted-output');

  assert.equal(finished.state, 'succeeded');
  assert.equal(finished.stdout, 'before [REDACTED] after');
  assert.equal(finished.stdout.includes('supersecret'), false);
  assert.equal(dirs.store.records.get('redacted-output')?.stdout, 'before [REDACTED] after');
});

test('per-job sensitive values are redacted and are not retained in the durable invocation record', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open(managerOptions(dirs, 'coordinator-a'));

  await manager.start({
    jobId: 'per-job-redaction',
    executable: process.execPath,
    args: ['-e', 'process.stderr.write(process.env.TEST_LOG_SECRET)'],
    cwd: dirs.workspaceRoot,
    env: { TEST_LOG_SECRET: 'token-for-one-job' },
    sensitiveOutputValues: ['token-for-one-job'],
  });
  const finished = await manager.wait('per-job-redaction');

  assert.equal(finished.stderr, '[REDACTED]');
  assert.equal(JSON.stringify(dirs.store.records.get('per-job-redaction')).includes('token-for-one-job'), false);
});

test('bounded stdout and stderr are durable while the process is still running', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  let resolveOutput!: (job: JobRecord) => void;
  const outputPersisted = new Promise<JobRecord>((resolve) => { resolveOutput = resolve; });
  const observingStore: LocalJobStore = {
    readJob: (jobId) => dirs.store.readJob(jobId),
    listJobs: (workspaceId) => dirs.store.listJobs(workspaceId),
    putJob: async (job) => {
      await dirs.store.putJob(job);
      if (job.state === 'running' && job.stdout === 'partial-out' && job.stderr === 'partial-err') {
        resolveOutput(structuredClone(job));
      }
    },
  };
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
    store: observingStore,
    maxOutputBytesPerStream: 11,
    killGraceMs: 20,
  });
  t.after(async () => {
    await manager.cancel('streaming').catch(() => undefined);
    await manager.wait('streaming').catch(() => undefined);
  });

  await manager.start({
    jobId: 'streaming',
    executable: process.execPath,
    args: ['-e', "process.stdout.write('partial-output'); process.stderr.write('partial-error'); setInterval(() => {}, 1000)"],
    cwd: dirs.workspaceRoot,
  });
  const durable = await new Promise<JobRecord>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('output was not persisted')), 2_000);
    void outputPersisted.then((job) => {
      clearTimeout(timeout);
      resolve(job);
    }, reject);
  });

  assert.equal(durable.state, 'running');
  assert.equal(durable.stdout, 'partial-out');
  assert.equal(durable.stderr, 'partial-err');
  assert.equal(durable.stdoutTruncated, true);
  assert.equal(durable.stderrTruncated, true);
});

test('chatty output is coalesced into a bounded number of durable writes without losing the final output', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  let runningOutputWrites = 0;
  const countingStore: LocalJobStore = {
    readJob: (jobId) => dirs.store.readJob(jobId),
    listJobs: (workspaceId) => dirs.store.listJobs(workspaceId),
    putJob: async (job) => {
      if (job.state === 'running' && job.stdout !== '') runningOutputWrites += 1;
      await dirs.store.putJob(job);
    },
  };
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'), store: countingStore, outputPersistIntervalMs: 1_000,
  });

  await manager.start({
    jobId: 'chatty',
    executable: process.execPath,
    args: ['-e', "let i = 0; const t = setInterval(() => { process.stdout.write(`line ${i}\\n`); if (++i === 40) clearInterval(t); }, 2)"],
    cwd: dirs.workspaceRoot,
  });
  const finished = await manager.wait('chatty');

  const expected = Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join('');
  assert.equal(finished.state, 'succeeded');
  assert.equal(finished.stdout, expected);
  assert.equal(dirs.store.records.get('chatty')?.stdout, expected);
  assert.ok(runningOutputWrites <= 1, `expected coalesced output writes, saw ${runningOutputWrites}`);
});

test('queued durable writes retain their invocation-time output snapshot', async (t) => {
  const dirs = await roots();
  const marker = join(dirs.root, 'second-output-written');
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  let releaseFirstOutput!: () => void;
  const firstOutputGate = new Promise<void>((resolve) => { releaseFirstOutput = resolve; });
  let resolveCaptured!: (job: JobRecord) => void;
  const firstOutputCaptured = new Promise<JobRecord>((resolve) => { resolveCaptured = resolve; });
  let captured = false;
  const delayedStore: LocalJobStore = {
    readJob: (jobId) => dirs.store.readJob(jobId),
    listJobs: (workspaceId) => dirs.store.listJobs(workspaceId),
    putJob: async (job) => {
      if (!captured && job.state === 'running' && job.stdout === 'one') {
        captured = true;
        resolveCaptured(job);
        await firstOutputGate;
      }
      await dirs.store.putJob(job);
    },
  };
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
    store: delayedStore,
    killGraceMs: 20,
    outputPersistIntervalMs: 0,
  });
  t.after(async () => {
    releaseFirstOutput();
    await manager.cancel('snapshot').catch(() => undefined);
    await manager.wait('snapshot').catch(() => undefined);
  });

  await manager.start({
    jobId: 'snapshot',
    executable: process.execPath,
    args: [
      '-e',
      "const fs=require('node:fs'); process.stdout.write('one'); setTimeout(() => { process.stdout.write('two'); fs.writeFileSync(process.argv[1], 'done'); }, 30); setInterval(() => {}, 1000)",
      marker,
    ],
    cwd: dirs.workspaceRoot,
  });
  const firstSnapshot = await firstOutputCaptured;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await fs.stat(marker).then(() => true, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  assert.equal(await fs.stat(marker).then(() => true, () => false), true);
  assert.equal(firstSnapshot.stdout, 'one');
  releaseFirstOutput();
});

test('a slow durable write of a job is never overtaken, and each later write keeps the job as it was when asked',
  async (t) => {
    const dirs = await roots();
    t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
    let releaseRunning!: () => void;
    const runningGate = new Promise<void>((resolve) => { releaseRunning = resolve; });
    const written: Array<[string, string]> = [];
    const slowStore: LocalJobStore = {
      readJob: (id) => dirs.store.readJob(id),
      listJobs: (workspaceId) => dirs.store.listJobs(workspaceId),
      putJob: async (record) => {
        if (record.state === 'running') await runningGate;
        written.push([record.state, record.stdout]);
        await dirs.store.putJob(record);
      },
    };
    const manager = await LocalJobManager.open({
      ...managerOptions(dirs, 'coordinator-a'), store: slowStore, outputPersistIntervalMs: 0,
    });
    t.after(() => releaseRunning());
    const started = manager.start({
      jobId: 'ordered', executable: process.execPath, cwd: dirs.workspaceRoot,
      args: ['-e', "process.stdout.write('one'); setTimeout(() => {}, 50)"],
    });
    // The child writes and then exits, and a write is asked for each, while the running write is still in flight.
    for (let attempt = 0; attempt < 400 && manager.get('ordered')?.state !== 'succeeded'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(manager.get('ordered')?.state, 'succeeded');
    releaseRunning();
    await started;
    for (let attempt = 0; attempt < 400 && dirs.store.records.get('ordered')?.state !== 'succeeded'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(written, [['starting', ''], ['running', ''], ['running', 'one'], ['succeeded', 'one']]);
  });

test('UTF-8 output never exceeds the configured durable byte bound', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
    maxOutputBytesPerStream: 1,
  });

  await manager.start({
    jobId: 'utf8-bound',
    executable: process.execPath,
    args: ['-e', "process.stdout.write('\u00e9')"],
    cwd: dirs.workspaceRoot,
  });
  const finished = await manager.wait('utf8-bound');

  assert.ok(Buffer.byteLength(finished.stdout, 'utf8') <= 1);
  assert.equal(finished.stdoutTruncated, true);
});

test('jobs can time out or be cancelled and both outcomes are durable', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
    killGraceMs: 50,
  });

  await manager.start({
    jobId: 'timeout',
    executable: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: dirs.workspaceRoot,
    timeoutMs: 30,
  });
  assert.equal((await manager.wait('timeout')).state, 'timed_out');

  await manager.start({
    jobId: 'cancel',
    executable: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: dirs.workspaceRoot,
  });
  const cancelled = await manager.cancel('cancel');
  assert.equal(cancelled.status, 'cancellation_requested');
  assert.equal((await manager.wait('cancel')).state, 'cancelled');

  const reopened = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-b'),
  });
  assert.equal(reopened.get('timeout')?.state, 'timed_out');
  assert.equal(reopened.get('cancel')?.state, 'cancelled');
});

test('a cancelled shell job ends with the children it started', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open({ ...managerOptions(dirs, 'coordinator-a'), killGraceMs: 1_000 });
  await manager.start({
    jobId: 'shell', executable: '/bin/sh', args: ['-c', 'sleep 30 & echo "$!"; sleep 30'], cwd: dirs.workspaceRoot,
  });
  let grandchild = 0;
  for (let polls = 0; !grandchild; polls++) {
    assert.ok(polls < 200, 'the shell reports its background child');
    await new Promise((resolve) => setTimeout(resolve, 10));
    grandchild = Number.parseInt(manager.get('shell')?.stdout ?? '', 10) || 0;
  }
  await manager.cancel('shell');
  const stopped = await Promise.race([
    manager.wait('shell'), new Promise((resolve) => setTimeout(resolve, 5_000, 'still waiting')),
  ]);
  assert.equal((stopped as JobRecord).state, 'cancelled', 'the job settles though its child held the output pipe');
  const alive = () => { try { process.kill(grandchild, 0); return true; } catch { return false; } };
  for (let polls = 0; alive() && polls < 100; polls++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(alive(), false, 'the background child was stopped with its job');
});

test('restart marks a former running owner orphaned and exposes reconciliation without relaunching', async (t) => {
  const dirs = await roots();
  const first = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
    killGraceMs: 50,
  });
  t.after(async () => {
    await first.cancel('long-running');
    await first.wait('long-running').catch(() => undefined);
    await fs.rm(dirs.root, { recursive: true, force: true });
  });
  await first.start({
    jobId: 'long-running',
    executable: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    cwd: dirs.workspaceRoot,
  });

  const restarted = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-b'),
  });
  const orphan = restarted.get('long-running');
  assert.equal(orphan?.state, 'orphaned');
  assert.equal(orphan?.reconciliation?.required, true);
  assert.equal(orphan?.reconciliation?.priorOwnerInstanceId, 'coordinator-a');

  const observation = await restarted.reconcileOrphaned('long-running');
  assert.equal(observation.state, 'orphaned');
  assert.equal(observation.reconciliation?.processState, 'pid_present_unverified');
  assert.equal(await restarted.cancel('long-running').then((result) => result.status), 'not_owned');
});

test('an orphan whose process is observed absent becomes terminal instead of blocking forever', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const at = '2026-09-19T00:00:00.000Z';
  dirs.store.records.set('dead-process', {
    version: 1, jobId: 'dead-process', workspaceId: 'workspace', ownerInstanceId: 'coordinator-a',
    executable: process.execPath, args: [], cwd: dirs.workspaceRoot, state: 'running', pid: 99_999_999,
    timeoutMs: 1_000, maxOutputBytesPerStream: 32, createdAt: at, updatedAt: at,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  });
  const restarted = await LocalJobManager.open(managerOptions(dirs, 'coordinator-b'));
  const reconciled = await restarted.reconcileOrphaned('dead-process');
  assert.equal(reconciled.reconciliation?.processState, 'absent');
  assert.equal(reconciled.state, 'failed');
  assert.ok(reconciled.finishedAt);
});

test('job lifecycle promises reject instead of hanging when durable persistence fails', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  let failState: JobRecord['state'] | null = 'running';
  const failingStore: LocalJobStore = {
    readJob: (id) => dirs.store.readJob(id),
    listJobs: (workspaceId) => dirs.store.listJobs(workspaceId),
    putJob: async (record) => {
      if (record.state === failState) throw new Error(`simulated ${failState} persistence failure`);
      await dirs.store.putJob(record);
    },
  };
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'), store: failingStore, killGraceMs: 20,
  });
  await assert.rejects(
    manager.start({
      jobId: 'start-write-failure', executable: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'], cwd: dirs.workspaceRoot,
    }),
    /simulated running persistence failure/,
  );

  failState = 'succeeded';
  await manager.start({
    jobId: 'finish-write-failure', executable: process.execPath,
    args: ['-e', 'process.exit(0)'], cwd: dirs.workspaceRoot,
  });
  await assert.rejects(manager.wait('finish-write-failure'), /simulated succeeded persistence failure/);
});

test('a failed durable launch intent leaves no phantom job and the same id can be retried', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  let failFirstWrite = true;
  const recoveringStore: LocalJobStore = {
    readJob: (id) => dirs.store.readJob(id),
    listJobs: (workspaceId) => dirs.store.listJobs(workspaceId),
    putJob: async (record) => {
      if (failFirstWrite) {
        failFirstWrite = false;
        throw new Error('simulated launch intent persistence failure');
      }
      await dirs.store.putJob(record);
    },
  };
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'), store: recoveringStore,
  });
  const request = {
    jobId: 'retryable-id', executable: process.execPath,
    args: ['-e', 'process.exit(0)'], cwd: dirs.workspaceRoot,
  } as const;

  await assert.rejects(manager.start(request), /simulated launch intent persistence failure/);
  assert.equal(manager.get('retryable-id'), undefined);
  assert.equal(dirs.store.records.has('retryable-id'), false);

  await manager.start(request);
  assert.equal((await manager.wait('retryable-id')).state, 'succeeded');
});

test('a cancellation persistence failure does not leave the local process running', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  let failCancellationOnce = true;
  const failingStore: LocalJobStore = {
    readJob: (id) => dirs.store.readJob(id),
    listJobs: (workspaceId) => dirs.store.listJobs(workspaceId),
    putJob: async (record) => {
      if (record.state === 'cancelling' && failCancellationOnce) {
        failCancellationOnce = false;
        throw new Error('simulated cancellation persistence failure');
      }
      await dirs.store.putJob(record);
    },
  };
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'), store: failingStore, killGraceMs: 20,
  });
  await manager.start({
    jobId: 'cancel-write-failure', executable: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'], cwd: dirs.workspaceRoot,
  });

  await assert.rejects(manager.cancel('cancel-write-failure'), /simulated cancellation persistence failure/);
  const finished = await manager.wait('cancel-write-failure');
  assert.equal(finished.state, 'cancelled');
  assert.equal(dirs.store.records.get('cancel-write-failure')?.state, 'cancelled');
});

test('the job store may not return records for another workspace', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const at = '2026-09-19T00:00:00.000Z';
  const foreign: JobRecord = {
    version: 1, jobId: 'foreign', workspaceId: 'other', ownerInstanceId: 'other-owner',
    executable: process.execPath, args: [], cwd: dirs.workspaceRoot, state: 'succeeded', timeoutMs: 1,
    maxOutputBytesPerStream: 0, createdAt: at, updatedAt: at, stdout: '', stderr: '',
    stdoutTruncated: false, stderrTruncated: false,
  };
  const leakingStore: LocalJobStore = {
    ...dirs.store,
    readJob: (id) => dirs.store.readJob(id),
    putJob: (job) => dirs.store.putJob(job),
    listJobs: async () => [foreign],
  };
  await assert.rejects(
    () => LocalJobManager.open({
      ...managerOptions(dirs, 'coordinator-a'),
      store: leakingStore,
    }),
    /another workspace/,
  );
});

test('a job cwd outside the authorized workspace is rejected before persistence or spawn', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
  });
  const marker = join(dirs.root, 'must-not-exist');

  await assert.rejects(
    () => manager.start({
      jobId: 'outside-cwd',
      executable: process.execPath,
      args: ['-e', 'require("node:fs").writeFileSync(process.argv[1], "bad")', marker],
      cwd: dirs.root,
    }),
    /cwd must be inside the workspace/,
  );
  assert.equal(manager.get('outside-cwd'), undefined);
  assert.equal(dirs.store.records.size, 0);
  assert.equal(await fs.stat(marker).then(() => true, () => false), false);
});

test('a normal nonzero process exit remains failed after reopening durable state', async (t) => {
  const dirs = await roots();
  t.after(() => fs.rm(dirs.root, { recursive: true, force: true }));
  const manager = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-a'),
  });
  await manager.start({
    jobId: 'nonzero',
    executable: process.execPath,
    args: ['-e', 'process.stderr.write("failed normally"); process.exit(7)'],
    cwd: dirs.workspaceRoot,
  });

  const failed = await manager.wait('nonzero');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.exitCode, 7);
  assert.ok(failed.finishedAt);
  assert.equal(failed.stderr, 'failed normally');

  const reopened = await LocalJobManager.open({
    ...managerOptions(dirs, 'coordinator-b'),
  });
  assert.equal(reopened.get('nonzero')?.state, 'failed');
  assert.equal(reopened.get('nonzero')?.exitCode, 7);
});
