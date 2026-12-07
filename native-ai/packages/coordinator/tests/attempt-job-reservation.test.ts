import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { DerivedTarget } from '@native-ai/policy';
import { everyOperation, type JobRecord } from '@native-ai/shared';

import type { CoordinatorDatabase } from '../src/index.ts';
import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { targets, policy } from './database-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const AT = '2026-09-19T00:00:00.000Z';
const target = {
  targetId: 'provider/mode/model#provider_default', surfaceId: 'provider/mode/model',
  key: {
    providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode',
    modelId: 'model', effortId: 'provider_default',
  },
};

function runtimeTargets(): DerivedTarget[] {
  const offered = targets();
  offered[0]!.entry.operations = everyOperation(() => ({ support: 'supported', evidence: 'policy_assessment' }));
  offered[0]!.entry.liveWorkspace = true;
  return offered;
}

/** A database whose one worker turn is running, sent through the ordinary reservation and send start. */
async function runningAttempt(t: TestContext): Promise<CoordinatorDatabase> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-attempt-job-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0, AT);
  offerTargets(database, runtimeTargets());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'account', accountGroupId: 'account' }],
  }, AT);
  await database.createTask({
    ...taskAuthority(3),
    taskId: 'task', workspaceId: 'workspace', goal: 'run one approved job', instructionRevision: 1,
    policyRevision: 1, state: 'active', remainingTurnBudget: 3, createdAt: AT, updatedAt: AT,
  }, {
    instructionId: 'instruction', taskId: 'task', revision: 1, text: 'run one approved job', createdAt: AT,
  }, {
    eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction',
    payload: {}, receivedAt: AT,
  }, {
    queueItemId: 'route', taskId: 'task', kind: 'route', urgency: 1, availableAt: AT,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT,
  });
  await database.putSession('workspace', {
    sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: 'native:one',
    observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
    workspaceBindingIds: ['workspace'], state: 'ready',
    controllerInstanceId: 'controller', updatedAt: AT,
  });
  await database.putAssignment({
    ...assignmentAuthority('attempt-job'),
    assignmentId: 'assignment', taskId: 'task', sessionId: 'session', objective: 'run one approved job',
    deliveryFingerprint: 'fingerprint', instructionRevision: 1, state: 'queued',
    createdAt: AT, updatedAt: AT,
  });
  const attempt = {
    attemptId: 'attempt', request: workerRequest({
      attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1,
      objective: 'run one approved job', inputArtifactIds: [],
    }),
    taskId: 'task', sessionId: 'session', transport: 'browser', capacityPoolId: 'provider:account', policyRevision: 1,
    deliveryFingerprint: 'fingerprint',
    state: { delivery: 'prepared' as const, turn: 'not_started' as const, artifact: 'not_expected' as const },
    preparedAt: AT, updatedAt: AT, resultArtifactIds: [],
  };
  await database.reserveDispatch({
    attempt,
    queueItem: {
      queueItemId: 'send', taskId: 'task', kind: 'send', urgency: 1, availableAt: AT,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId: 'attempt' }, createdAt: AT, updatedAt: AT,
    },
  });
  assert.equal((await database.claimNextQueue(
    'controller', AT, '2026-09-19T00:01:00.000Z',
  ))?.queueItemId, 'send');
  assert.equal((await database.beginAttemptSend('attempt', 'send', AT)).status, 'started');
  await database.updateAttempt('attempt', {
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' }, updatedAt: AT,
    submittedAt: AT,
  });
  return database;
}

test('a local job goes on across a target change that keeps its target eligible, and is refused once it is not',
  async (t) => {
    const database = await runningAttempt(t);
    const relabeled = runtimeTargets();
    relabeled[0]!.entry.confidence = 'high';
    offerTargets(database, relabeled);
    await database.reserveAttemptJob(job('job:relabeled'), 'attempt', 'account', '2026-09-19T00:00:01.000Z');
    assert.equal((await database.readJob('job:relabeled'))?.attemptId, 'attempt');

    const readOnly = runtimeTargets();
    readOnly[0]!.entry.operations.workspace_write = { support: 'unsupported', evidence: 'policy_assessment' };
    offerTargets(database, readOnly);
    await assert.rejects(
      () => database.reserveAttemptJob(job('job:read-only'), 'attempt', 'account', '2026-09-19T00:00:02.000Z'),
      /local side effect requires a target that reaches the workspace itself/,
    );
    assert.equal(await database.readJob('job:read-only'), null);
  });

// A chat that takes a step's files inline supports the workspace operations on the snapshot tier only: it never reaches
// the folder, so a turn on it makes no local side effect, though planning and dispatch hand it files.
test('a running turn on a target that takes its files inline reserves no local job', async (t) => {
  const database = await runningAttempt(t);
  const inline = runtimeTargets();
  delete inline[0]!.entry.liveWorkspace;
  offerTargets(database, inline);
  await assert.rejects(
    () => database.reserveAttemptJob(job('job:inline'), 'attempt', 'account', '2026-09-19T00:00:01.000Z'),
    /local side effect requires a target that reaches the workspace itself/,
  );
  assert.equal(await database.readJob('job:inline'), null);
});

test('attempt-correlated job reservation atomically rejects revocation and Stop before process spawn', async (t) => {
  const database = await runningAttempt(t);

  await database.reserveAttemptJob(job('job:allowed'), 'attempt', 'account', AT);
  assert.equal((await database.readJob('job:allowed'))?.attemptId, 'attempt');
  await database.putJob({ ...job('job:allowed'), state: 'running', startedAt: AT });
  await database.putJob({
    ...job('job:allowed'), state: 'succeeded', startedAt: AT,
    finishedAt: '2026-09-19T00:00:00.500Z', updatedAt: '2026-09-19T00:00:00.500Z', exitCode: 0,
  });
  assert.equal(await database.recordTerminalJobEvent('job:allowed', '2026-09-19T00:00:00.500Z'), true);
  assert.equal(await database.recordTerminalJobEvent('job:allowed', '2026-09-19T00:00:00.500Z'), false);
  const [jobEvent] = (await database.listEvents('task')).filter(({ type }) => type === 'local_job_result');
  assert.deepEqual(jobEvent?.payload, {
    jobId: 'job:allowed', assignmentId: 'assignment', attemptId: 'attempt', state: 'succeeded',
    exitCode: 0, stdoutTruncated: false, stderrTruncated: false,
  });

  await database.setWorkspaceAccountParticipation(
    'workspace', [], (await database.readWorkspaceParticipation('workspace')).revision, '2026-09-19T00:00:01.000Z',
  );
  await assert.rejects(
    () => database.reserveAttemptJob(job('job:revoked'), 'attempt', 'account', '2026-09-19T00:00:01.000Z'),
    /does not participate in this workspace/,
  );
  assert.equal(await database.readJob('job:revoked'), null);

  const task = await database.readTask('task');
  assert.ok(task);
  await database.appendInstruction({
    ...task, instructionRevision: task.instructionRevision + 1, updatedAt: '2026-09-19T00:00:01.500Z',
  }, task.instructionRevision, {
    instructionId: 'instruction:revised', taskId: task.taskId, revision: task.instructionRevision + 1,
    text: 'revised instruction racing with Stop', createdAt: '2026-09-19T00:00:01.500Z',
  }, {
    eventId: 'event:revised', taskId: task.taskId, source: 'user', correlationId: 'event:revised',
    type: 'instruction', payload: {}, receivedAt: '2026-09-19T00:00:01.500Z',
  }, {
    queueItemId: 'route:revised', taskId: task.taskId, kind: 'route', urgency: 1,
    availableAt: '2026-09-19T00:00:01.500Z', leaseOwner: null, leaseExpiresAt: null, state: 'ready',
    payload: {}, createdAt: '2026-09-19T00:00:01.500Z', updatedAt: '2026-09-19T00:00:01.500Z',
  });
  await database.enqueue({
    queueItemId: 'stop:cancel:attempt', taskId: task.taskId, kind: 'cancel', urgency: 100,
    availableAt: '2026-09-19T00:00:01.750Z', leaseOwner: null, leaseExpiresAt: null, state: 'ready',
    payload: { attemptId: 'attempt' },
    createdAt: '2026-09-19T00:00:01.750Z', updatedAt: '2026-09-19T00:00:01.750Z',
  });
  const staleStopSnapshot = { ...task, state: 'stopped' as const, updatedAt: '2026-09-19T00:00:02.000Z' };
  await Promise.all([
    database.stopTask(staleStopSnapshot),
    database.stopTask(staleStopSnapshot),
  ]);
  const stopped = await database.readTask('task');
  assert.equal(stopped?.state, 'stopped');
  assert.equal(stopped?.instructionRevision, task.instructionRevision + 1);
  const cancellation = await database.claimNextQueue(
    'cancellation-controller',
    '2026-09-19T00:00:02.000Z',
    '2026-09-19T00:01:02.000Z',
  );
  assert.equal(cancellation?.queueItemId, 'stop:cancel:attempt');
  assert.equal(await database.claimNextQueue(
    'second-cancellation-controller',
    '2026-09-19T00:00:02.000Z',
    '2026-09-19T00:01:02.000Z',
  ), null);
  await assert.rejects(
    () => database.reserveAttemptJob(job('job:stopped'), 'attempt', 'account', '2026-09-19T00:00:02.000Z'),
    /task is stopped|uncancelled active native turn/,
  );
  assert.equal(await database.readJob('job:stopped'), null);
});

test('a job that ends while its attempt\'s turn runs queues no route; one that ends after it queues one', async (t) => {
  const database = await runningAttempt(t);
  const ended = async (jobId: string, at: string) => {
    await database.putJob({
      ...job(jobId), state: 'succeeded', startedAt: AT, finishedAt: at, updatedAt: at, exitCode: 0,
    });
    assert.equal(await database.recordTerminalJobEvent(jobId, at), true);
    const event = (await database.listEvents('task')).find(({ eventId }) => eventId === `job-result:${jobId}`);
    const routes = database['database'].prepare(
      "SELECT queue_item_id FROM queue_items WHERE kind='route' AND state='ready'",
    ).all().map(({ queue_item_id: id }) => id);
    return { handledAt: event?.handledAt, routes };
  };
  for (const jobId of ['job:during', 'job:after']) {
    await database.reserveAttemptJob(job(jobId), 'attempt', 'account', AT);
    await database.putJob({ ...job(jobId), state: 'running', startedAt: AT });
  }

  // The turn that started the job reads its status itself, and its own outcome asks the planner.
  assert.deepEqual(await ended('job:during', '2026-09-19T00:00:01.000Z'),
    { handledAt: '2026-09-19T00:00:01.000Z', routes: [] });

  await database.updateAttempt('attempt', {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
    updatedAt: '2026-09-19T00:00:02.000Z',
  });
  assert.deepEqual(await ended('job:after', '2026-09-19T00:00:03.000Z'),
    { handledAt: undefined, routes: ['job-result-route:job:after'] });
});

test('a local job is refused for any account but its own turn\'s', async (t) => {
  const database = await runningAttempt(t);
  await assert.rejects(
    () => database.reserveAttemptJob(job('job:other-account'), 'attempt', 'account:other', AT),
    /not the active native turn's account/,
  );
  assert.equal(await database.readJob('job:other-account'), null);
  await database.reserveAttemptJob(job('job:own-account'), 'attempt', 'account', AT);
  assert.equal((await database.readJob('job:own-account'))?.attemptId, 'attempt');
});

function job(jobId: string): JobRecord {
  return {
    version: 1, jobId, workspaceId: 'workspace', taskId: 'task', assignmentId: 'assignment', attemptId: 'attempt',
    ownerInstanceId: 'controller', executable: '/usr/bin/true', args: [], cwd: '/tmp/workspace', state: 'starting',
    timeoutMs: 1_000, maxOutputBytesPerStream: 1_024, createdAt: AT, updatedAt: AT,
    stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  };
}
