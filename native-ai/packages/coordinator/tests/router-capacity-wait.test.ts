import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AttemptSnapshot, RecordedTurn } from '@native-ai/endpoint';
import { createDefaultPolicy } from '@native-ai/policy';

import { CoordinatorService, type CoordinatorRouter } from '../src/index.ts';
import { capRefusal, ResourceBusyError } from '../src/database.ts';
import {
  TARGET, targets, sendDecision, FakeClock, FakeEndpoint, finishDecision, ManualClock, policy, SequentialIds,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('a dispatch while another task holds the only worker slot commits once and opens when the slot frees',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-slot-wait-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const endpoint = new FakeEndpoint();
    endpoint.submitAsRunning = true;
    endpoint.uniqueCreateLocators = true;
    let holding = true;
    const observe = endpoint.observe.bind(endpoint);
    endpoint.observe = async (locator: string, turn: RecordedTurn): Promise<AttemptSnapshot> => holding
      ? {
        attemptId: turn.attemptId, attemptStartedAtMs: 1,
        state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
      }
      : observe(locator, turn);
    const asked: string[] = [];
    const router: CoordinatorRouter = {
      decide: async (input) => {
        asked.push(input.instructions[0]!.text);
        return input.outcomeContext.length === 0
          ? sendDecision({
              kind: 'create_assignment', targetId: TARGET.targetId, objective: `work on ${input.instructions[0]!.text}`,
              artifactIds: [],
            }, input)
          : finishDecision();
      },
    };
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    // Two turns at once leave one worker slot beside the router's.
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, router, clock: new FakeClock(),
      ids: new SequentialIds(), instanceId: 'controller',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const first = await service.createTask({ workspaceId: 'workspace-1', goal: 'first', agentFolder: '.' });
    await service.runUntilIdle({ maxOperations: 10 });
    assert.equal((await database.turnLeaseUsage()).worker, 1, 'the first task holds the one worker slot');

    const second = await service.createTask({ workspaceId: 'workspace-1', goal: 'second', agentFolder: '.' });
    await service.runUntilIdle({ maxOperations: 30 });
    const runs = (await database.listRoutingRuns(second.taskId)).length;
    await service.runUntilIdle({ maxOperations: 30 });
    assert.deepEqual(asked.filter((goal) => goal === 'second'), ['second'], 'the planner decided once');
    assert.equal((await database.listAssignments(second.taskId)).length, 1, 'and its step is committed');
    assert.equal((await database.listAttempts(second.taskId)).length, 0, 'which waits for the slot');
    assert.equal((await database.listRoutingRuns(second.taskId)).length, runs, 'with no routing run per check');
    const reasons = database['database'].prepare(
      "SELECT json_extract(payload_json, '$.reason') AS reason FROM queue_items WHERE task_id=?",
    ).all(second.taskId).map(({ reason }) => reason);
    assert.equal(reasons.includes('capacity_wait'), false);

    holding = false;
    while ((await database.listAttempts(second.taskId)).length === 0) await service.runUntilIdle({ maxOperations: 1 });
    assert.equal((await database.readTask(first.taskId))?.state, 'completed');
    assert.deepEqual(asked.filter((goal) => goal === 'second'), ['second'], 'the step opens as decided');
    await service.runUntilIdle({ maxOperations: 200 });
    assert.equal((await database.readTask(second.taskId))?.state, 'completed');
  });

// A report on every retry would log "resource busy" once a second for as long as the turn waits.
test('a turn waiting for native-turn capacity is reported once, not on every retry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-busy-once-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const endpoint = new FakeEndpoint();
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  let held = true;
  const reserve = database.reserveDispatch.bind(database);
  database.reserveDispatch = async (...args) => {
    if (held) throw new ResourceBusyError('no native-turn capacity is available; router capacity is reserved');
    return reserve(...args);
  };
  const router: CoordinatorRouter = {
    decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'produce the answer',
          artifactIds: [],
        }, input)
      : finishDecision(),
  };
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock, ids: new SequentialIds(),
    instanceId: 'controller',
  });
  const busy: string[] = [];
  service.subscribe((event) => { if (event.type === 'resource_busy') busy.push(event.detail ?? ''); });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Create a result', agentFolder: '.' });
  for (let wait = 0; wait < 30; wait++) {
    await service.runUntilIdle();
    clock.advanceTo((await database.nextQueueWakeAt())!);
  }
  assert.deepEqual(busy, ['no native-turn capacity is available; router capacity is reserved']);

  held = false;
  await service.runUntilIdle({ maxOperations: 50 });
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('router turns running for other tasks count toward the cap, not toward worker slots', () => {
  // One worker turn and two other tasks' router turns run. Of the three worker slots, the routers leave room for only
  // one more turn under the cap of four.
  assert.equal(capRefusal({ all: 3, worker: 1 }, 'worker', 4), null);
  assert.equal(capRefusal({ all: 4, worker: 2 }, 'worker', 4), 'no native-turn capacity is available');
});

test('by default a second task\'s worker turn starts while another task\'s worker turn and a router turn run', () => {
  // Tasks run in parallel: one task's long worker turn (a Deep research run) must not keep every other task from
  // opening its first step.
  const cap = createDefaultPolicy().autonomy.max_parallel_native_turns;
  assert.equal(capRefusal({ all: 2, worker: 1 }, 'worker', cap), null);
});
