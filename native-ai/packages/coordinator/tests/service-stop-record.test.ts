import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parse, Task } from '@native-ai/shared';

import { CoordinatorService } from '../src/index.ts';
import {
  TARGET, targets, sendDecision, FakeEndpoint, ManualClock, policy, SequentialIds,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

/** A service whose router queues one step that never reaches a session, on a clock that moves only when told. */
async function queuedStepService(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-stop-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'queued only', artifactIds: [],
    }, routed) },
    clock, ids: new SequentialIds(), instanceId: 'stop-record',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { database, service, clock };
}

test('the stop records when it stopped the task and how many queued steps it cancelled, once', async (t) => {
  const { database, service, clock } = await queuedStepService(t);
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'stop with a step queued', agentFolder: '.',
  });
  await service.runUntilIdle({ maxOperations: 2 });
  const [queued] = await database.listAssignments(task.taskId);
  assert.equal(queued?.state, 'queued');
  assert.equal((await database.readTask(task.taskId))?.stoppedAt, undefined, 'a running task records no stop');

  clock.advanceTo('2026-09-19T11:05:00.000Z');
  await service.stopTask(task.taskId);
  const stopped = await database.readTask(task.taskId);
  assert.equal(stopped?.state, 'stopped');
  assert.equal(stopped?.stoppedAt, '2026-09-19T11:05:00.000Z');
  assert.equal(stopped?.queuedStepsCancelled, 1);
  assert.equal((await database.readAssignment(queued!.assignmentId))?.state, 'cancelled');

  clock.advanceTo('2026-09-19T11:30:00.000Z');
  await service.stopTask(task.taskId);
  await service.runUntilIdle();
  const again = await database.readTask(task.taskId);
  assert.deepEqual([again?.stoppedAt, again?.queuedStepsCancelled], ['2026-09-19T11:05:00.000Z', 1],
    'a second stop changes neither');
});

test('a stop that found no queued step records that it cancelled none', async (t) => {
  const { database, service } = await queuedStepService(t);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'stop before any step', agentFolder: '.' });
  await service.stopTask(task.taskId);
  const stopped = await database.readTask(task.taskId);
  assert.equal(stopped?.queuedStepsCancelled, 0);
  assert.equal(typeof stopped?.stoppedAt, 'string');
});

test('a task records its stop exactly while it is stopped', async (t) => {
  const { database, service } = await queuedStepService(t);
  const created = await service.createTask({ workspaceId: 'workspace-1', goal: 'shape', agentFolder: '.' });
  const running = (await database.readTask(created.taskId))!;
  const stop = { stoppedAt: '2026-09-19T11:05:00.000Z', queuedStepsCancelled: 1 };
  assert.doesNotThrow(() => parse(Task, { ...running, state: 'stopped', ...stop }, 'task'));
  assert.throws(() => parse(Task, { ...running, state: 'stopped' }, 'task'), /stoppedAt/u,
    'a stopped task without its stop time');
  assert.throws(() => parse(Task, { ...running, state: 'stopped', stoppedAt: stop.stoppedAt }, 'task'),
    /queuedStepsCancelled/u, 'or without what it cancelled');
  assert.throws(() => parse(Task, { ...running, ...stop }, 'task'), /stoppedAt/u, 'a running task with a stop');
});
