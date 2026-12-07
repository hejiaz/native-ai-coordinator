import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorService, OWNER_PAUSE_REASON, pausedByOwner } from '../src/index.ts';
import { writeTask } from './database-test-support.ts';
import {
  TARGET, askUserDecision, targets, sendDecision, FakeClock, FakeEndpoint, finishDecision, policy, relabeledTargets,
  SequentialIds,
} from './service-test-support.ts';
import { assertPausedFor } from './pause-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('an instruction recorded while paused remains deferred until explicit resume', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-paused-instruction-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const sequential = policy();
  sequential.autonomy.max_parallel_native_turns = 1;
  sequential.autonomy.max_new_assignments_per_task = 1;
  await database.savePolicy(sequential, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  let routerCalls = 0;
  const routedEvents: string[] = [];
  const routedInstructions: string[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      routerCalls++;
      routedEvents.push(...(input.refused ?? []).map(({ summary }) => summary));
      routedInstructions.push(...input.instructions.map(({ text }) => text));
      return input.outcomeContext.length > 0 ? finishDecision() : sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'deferred work',
        artifactIds: [],
      }, input);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'paused-instruction',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'initial request', agentFolder: '.' });
  await service.pauseTask(task.taskId);

  const updated = await service.addInstruction(task.taskId, 'Use the revised requirement.', 1);
  await service.runUntilIdle();

  assert.equal(updated.state, 'paused');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal(routerCalls, 0);
  assert.equal(endpoint.submissions, 0);
  assert.equal((await database.listInstructions(task.taskId)).at(-1)?.revision, 2);

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  assert.equal(routerCalls, 2);
  assert.equal(endpoint.submissions, 1);
  assert.ok(routedInstructions.includes('Use the revised requirement.'), 'the router is handed the instructions to act on');
  assert.deepEqual(routedEvents, [],
    'the owner\'s own Pause is not handed to the router as an event to act on');
});

test('a paused task keeps why it paused until it runs or stops again, and an owner\'s pause says so', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-pause-reason-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'open a chat', artifactIds: [],
    }, routed) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'pause-reason',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'open a chat', agentFolder: '.' });
  // A setup fault no longer pauses (owner, 2026-11-23); a fault outside any step's setup still pauses for the owner.
  await database.pauseForOwner({
    eventId: 'extension-gone', taskId: task.taskId, source: 'coordinator', correlationId: 'extension-gone',
    type: 'operation_failed', payload: { detail: 'the browser extension is not connected' },
    receivedAt: '2026-09-19T00:00:30.000Z',
  });
  const reason = async () => (await database.readTask(task.taskId))?.pauseReason;

  assert.equal(await reason(), 'the browser extension is not connected');
  const recorded = (await database.listEvents(task.taskId)).length;
  await service.pauseTask(task.taskId);
  assert.equal(await reason(), 'the browser extension is not connected', 'pausing it again keeps why it paused');
  assert.equal((await database.listEvents(task.taskId)).length, recorded,
    'and records no pause of its own, since nothing paused');
  await service.resumeTask(task.taskId);
  assert.equal(await reason(), undefined, 'a resumed task names no pause');
  await service.pauseTask(task.taskId);
  assert.equal(await reason(), 'you paused it', 'a later pause names its own reason, not an earlier one');
  const paused = await assertPausedFor(database, task.taskId, 'you paused it');
  assert.deepEqual([paused.source, paused.type], ['user', 'task_paused']);
  assert.equal(pausedByOwner((await database.readTask(task.taskId))!), true, 'the owner\'s Pause is the owner\'s');
  await service.stopTask(task.taskId);
  assert.equal(await reason(), undefined, 'a stopped task names no pause');
  assert.equal(pausedByOwner((await database.readTask(task.taskId))!), false, 'a stopped task is no one\'s pause');
});

test('who paused a task is read from the event that paused it, never from the reason it shows', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-pause-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => finishDecision() }, clock, ids: new SequentialIds(), instanceId: 'pause-owner',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const pausedBy = async (source: string, type: string, detail: string) => {
    const { taskId } = await service.createTask({ workspaceId: 'workspace-1', goal: `paused by ${source}`, agentFolder: '.' });
    const at = clock.now();
    await database.pauseForOwner({
      eventId: `pause:${taskId}`, taskId, source, correlationId: `pause:${taskId}`, type, payload: { detail },
      receivedAt: at, handledAt: at,
    });
    const task = (await database.readTask(taskId))!;
    assert.deepEqual([task.state, task.pauseReason], ['paused', detail], 'the task shows the reason it was given');
    return pausedByOwner(task);
  };

  assert.equal(await pausedBy('coordinator', 'operation_failed', OWNER_PAUSE_REASON), false,
    'a pause the coordinator made is not the owner\'s, whatever its reason says');
  assert.equal(await pausedBy('user', 'task_paused', 'Paused from the phone'), true,
    'the owner\'s own Pause is the owner\'s, whatever its reason says');
});

test('a pause landing while a route is being set up is kept, its decision is discarded, and no turn is spent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-pause-during-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'pause-during-route',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'pause me mid-route', agentFolder: '.' });
  const budget = (await database.readTask(task.taskId))!.remainingTurnBudget;
  // The route reads the task, then awaits storage; the user's pause lands in that window.
  const listNativeConversationHolders = database.listNativeConversationHolders.bind(database);
  let paused = false;
  database.listNativeConversationHolders = async () => {
    const holders = await listNativeConversationHolders();
    if (!paused) {
      paused = true;
      await service.pauseTask(task.taskId);
    }
    return holders;
  };
  await service.runUntilIdle();
  const after = await database.readTask(task.taskId);
  assert.ok(paused);
  assert.equal(after?.state, 'paused');
  assert.equal(after?.remainingTurnBudget, budget);
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).map((run) => run.state), ['stale']);
  assert.ok(!(await database.listEvents(task.taskId)).some((event) => event.type === 'operation_failed'));
});

test('a resume whose route cannot be queued never leaves the task active with nothing to run', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resume-atomic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => askUserDecision('Which file?') },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'resume-atomic',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Ask first', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal(await database.pendingQueueCount(), 0);

  // The process dies between committing the resume and queueing its route.
  const enqueue = database.enqueue.bind(database);
  database.enqueue = async () => { throw new Error('simulated crash before enqueue'); };
  await service.resumeTask(task.taskId).catch(() => undefined);
  database.enqueue = enqueue;

  const state = (await database.readTask(task.taskId))?.state;
  assert.ok(state === 'paused' || await database.pendingQueueCount() > 0,
    `resumed task is ${state} with nothing queued to run it`);
});

test('each dispatch pause reason is lifted on its own, so another resume cannot dispatch during an interruption', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-pause-reasons-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  let routerCalls = 0;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => { routerCalls++; return finishDecision(); } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'pause-reasons',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  await service.pauseForInterruption();
  await service.createTask({ workspaceId: 'workspace-1', goal: 'wait for the network', agentFolder: '.' });

  await service.pauseDispatch('update_install');
  service.resumeDispatch('update_install');
  await service.pauseDispatch();
  service.resumeDispatch();
  await service.runUntilIdle();
  assert.equal(routerCalls, 0, 'another pause reason resuming leaves the interruption pause in place');

  await service.pauseDispatch('update_install');
  await service.reconcileAfterInterruption();
  service.resumeDispatch();
  await service.runUntilIdle();
  assert.equal(routerCalls, 0, 'an update install pause outlives the interruption');

  service.resumeDispatch('update_install');
  await service.runUntilIdle();
  assert.ok(routerCalls > 0, 'dispatch resumes once no pause reason remains');
});

test('an account check during routing leaves the task running, whether its targets change or not', async (t) => {
  for (const refreshed of ['same', 'changed'] as const) {
    const root = await mkdtemp(join(tmpdir(), `native-ai-catalog-${refreshed}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    let refreshes = 0;
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (input) => {
        if (refreshes++ === 0) offerTargets(database, refreshed === 'same' ? targets() : relabeledTargets());
        return input.outcomeContext.length > 0 ? finishDecision() : sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'work', artifactIds: [],
        }, input);
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: `catalog-${refreshed}`,
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'initial request', agentFolder: '.' });
    await service.runUntilIdle();

    assert.notEqual((await database.readTask(task.taskId))?.state, 'paused');
    assert.equal(endpoint.submissions, 1, 'the routed work is dispatched to its still eligible target');
  }
});

test('resume decides on the task as it is when resume writes: a write to the task after the click neither refuses nor is undone', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resume-in-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  // A budget charge lands on the task while resume is under way, between the owner's click and resume's write.
  let chargeOn: string | undefined;
  const racing = new Proxy(database, { get(target, key) {
    if (key === 'readPolicy' && chargeOn) {
      return async () => {
        const current = (await target.readTask(chargeOn!))!;
        chargeOn = undefined;
        await writeTask(target, { ...current, remainingTurnBudget: current.remainingTurnBudget - 1 });
        return target.readPolicy();
      };
    }
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = new CoordinatorService({
    database: racing, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'resume-in-write',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'resume me', agentFolder: '.' });
  await service.pauseTask(task.taskId);
  const before = (await database.readTask(task.taskId))!.remainingTurnBudget;

  chargeOn = task.taskId;
  await service.resumeTask(task.taskId);

  const resumed = (await database.readTask(task.taskId))!;
  assert.equal(chargeOn, undefined, 'the charge landed during resume');
  assert.equal(resumed.state, 'active');
  assert.equal(resumed.remainingTurnBudget, before - 1, 'resume keeps the charge that landed before its write');
});

test('resume refuses a task that is not paused: a running task runs on and a stopped one stays stopped', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-resume-unpaused-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'resume-unpaused',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'keep running', agentFolder: '.' });

  await assert.rejects(() => service.resumeTask(task.taskId), /task is active, not paused/);
  await service.stopTask(task.taskId);
  await assert.rejects(() => service.resumeTask(task.taskId), /task is stopped, not paused/);
  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
});
