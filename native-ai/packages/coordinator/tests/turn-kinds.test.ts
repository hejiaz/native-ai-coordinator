import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { NativeSessionLostError, type RecordedTurn } from '@native-ai/endpoint';
import { publishArtifact } from '@native-ai/workspace';
import { CoordinatorService, RouterTurnLostError, type CoordinatorRouter } from '../src/index.ts';
import { RouterAdapter, input, nativeRouter, routerContext, setup } from './native-router-support.ts';
import {
  FakeClock, FakeEndpoint, ManualClock, SequentialIds, TARGET, targets, sendDecision, finishDecision, policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';
import type { EndpointResolutionContext } from '../src/runtime/contracts.ts';

const RUNNING = { delivery: 'acknowledged' as const, turn: 'running' as const, artifact: 'not_expected' as const };

test('a router turn that runs past the turn limit is lost: it fails, never resent, and its chat closes', async (t) => {
  const { database } = await setup(t);
  const clock = new ManualClock();
  const adapter = new RouterAdapter();
  adapter.submit = async (_locator: string, { request }: RecordedTurn) => {
    adapter.submissions++;
    return { attemptId: request.attemptId, state: RUNNING, attemptStartedAtMs: 1 };
  };
  adapter.observe = async (_locator: string, { attemptId }: RecordedTurn) => {
    adapter.observations++;
    return { attemptId, state: RUNNING, attemptStartedAtMs: 1 };
  };
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller', now: () => clock.now(),
  });
  assert.deepEqual(await router.reserve(input(), routerContext(), 1), ['send']);

  clock.advanceTo('2026-09-19T00:30:00.000Z');
  assert.deepEqual(await router.settle(1), ['observe'], 'within the limit it is read again');
  assert.equal((await database.readRouterTurn('route'))?.state.turn, 'running');

  clock.advanceTo('2026-09-19T03:00:00.000Z');
  await assert.rejects(() => router.decide(input(), routerContext()), RouterTurnLostError);
  const turn = await database.readRouterTurn('route');
  assert.equal(turn?.state.turn, 'failed', 'a lost turn holds no capacity');
  assert.match(turn?.ambiguityReason ?? '', /120-minute limit.*never resent/);
  assert.equal((await database.readSession(turn!.sessionId))?.state, 'closed', 'the next route opens a new chat');
  assert.equal(adapter.submissions, 1);
});

async function workerService(t: TestContext, name: string, router: CoordinatorRouter) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const sequential = policy();
  sequential.autonomy.max_parallel_native_turns = 1;
  await database.savePolicy(sequential, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock, ids: new SequentialIds(), instanceId: name,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { clock, database, endpoint, service, sequential };
}

const ONE_TURN: CoordinatorRouter = {
  decide: async (routed) => routed.outcomeContext.length === 0 ? sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'one turn', artifactIds: [],
  }, routed) : finishDecision(),
};

// Every finish is accepted: text the surface attributed to the turn is its reply whatever it holds, of any size, an
// empty reply included, and the step's file is that reply exactly.
test('a worker reply the surface attributed is the step\'s file exactly, whatever its size or content', async (t) => {
  for (const [name, reply] of [['large', 'é'.repeat(1024 * 1024)], ['empty', ''], ['blank', ' \n']] as const) {
    const { database, endpoint, service } = await workerService(t, `worker-reply-${name}`, ONE_TURN);
    endpoint.collectOverride = { provenance: 'native_export_to_local', reply };
    const events: string[] = [];
    service.subscribe(({ type }) => { events.push(type); });
    const task = await service.createTask({ agentFolder: '.', workspaceId: 'workspace-1', goal: `a ${name} reply` });
    await service.runUntilIdle({ maxOperations: 20 });

    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(attempt?.state.turn, 'completed', `${name}: the turn completes`);
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['candidate_ready'],
      `${name}: its step has its result`);
    const saved = await database.readArtifact(`artifact:${attempt!.attemptId}:reply`);
    const root = (await database.readWorkspace('workspace-1'))!.rootPath;
    assert.equal(await readFile(join(root, saved!.relativePath), 'utf8'), reply, `${name}: the file is the reply`);
    assert.ok(!events.includes('operation_failed') && !events.includes('routing_blocked'), `${name}: never paused`);
    assert.equal(endpoint.submissions, 1);
  }
});

// A reply the surface did not attribute to the turn was not read: it is a failed read, read again within the retries,
// then ended as any unreadable reply is, its step blocked and routed, the turn never sent again.
test('a worker reply the surface did not attribute is read again, then its step is blocked and routed, never resent',
  async (t) => {
    const unattributed = { provenance: 'unknown' as const, reply: 'an answer', reason: 'the page named no reply' };
    for (const later of ['attributed', 'never'] as const) {
      const { clock, database, endpoint, service } = await workerService(t, `worker-unattributed-${later}`, ONE_TURN);
      endpoint.collectSequence = later === 'attributed'
        ? [unattributed, { provenance: 'native_export_to_local', reply: 'the answer' }]
        : [unattributed, unattributed];
      endpoint.operationLog = [];
      const events: string[] = [];
      service.subscribe(({ type }) => { events.push(type); });
      const task = await service.createTask({ agentFolder: '.', workspaceId: 'workspace-1', goal: `read ${later}` });
      for (let round = 0; round < 6; round++) {
        await service.runUntilIdle({ maxOperations: 20 });
        const wake = await database.nextQueueWakeAt();
        if (!wake) break;
        clock.advanceTo(wake);
      }

      const [attempt, ...others] = await database.listAttempts(task.taskId);
      assert.equal(others.length, 0, `${later}: no successor takes its request`);
      assert.equal(endpoint.operationLog.filter((operation) => operation === 'collect').length, 2,
        `${later}: the collect is read again within the retries`);
      assert.ok(events.includes('operation_retrying'), `${later}: as a retry`);
      assert.ok(!events.includes('operation_failed') && !events.includes('routing_blocked'), `${later}: never paused`);
      assert.equal(endpoint.submissions, 1, `${later}: never resent`);
      if (later === 'attributed') {
        assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['candidate_ready']);
        continue;
      }
      assert.equal(attempt?.ambiguityReason, 'the provider took the turn, but its reply could not be read after 2 ' +
        'reads (last page: the page named no reply); it was not sent again');
      assert.deepEqual((await database.listOutcomes(task.taskId)).map(({ reportedStatus }) => reportedStatus),
        ['blocked']);
      assert.ok((await database.listEvents(task.taskId)).some(({ type }) => type === 'worker_blocked'),
        `${later}: its task routes again`);
    }
  });

// A collect cannot load the conversation again, so a turn whose delivery is unknown and whose collected reply was not
// attributed is never queued for a reload read: it ends saying no reload was made.
test('an unattributed collect of a turn of unknown delivery is not read as reloaded, and says no reload was made',
  async (t) => {
    const { clock, database, endpoint, service } = await workerService(t, 'collect-unknown-delivery', ONE_TURN);
    Object.assign(endpoint, { reloadAfterMs: 0 });
    const submit = endpoint.submit.bind(endpoint);
    endpoint.submit = async (locator, turn) => {
      const handle = await submit(locator, turn);
      return { ...handle, state: { delivery: 'unknown', turn: 'completed', artifact: 'pending' } };
    };
    const unattributed = { provenance: 'unknown' as const, reason: 'the page named no reply' };
    endpoint.collectSequence = [unattributed, unattributed, unattributed, unattributed];
    endpoint.operationLog = [];
    const task = await service.createTask({ agentFolder: '.', workspaceId: 'workspace-1', goal: 'collect unknown' });
    for (let round = 0; round < 8; round++) {
      await service.runUntilIdle({ maxOperations: 20 });
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(endpoint.operationLog.filter((operation) => operation === 'collect').length, 2,
      'read twice, as the retries allow, and never again as a reload');
    assert.equal(attempt?.ambiguityReason, 'native delivery stayed unknown (the page named no reply); a collect does '
      + 'not load its conversation again, so the turn may have been sent and was not sent again');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.equal(endpoint.submissions, 1);
  });

test('a worker turn whose page is gone is never lost: it is retried, then its step is blocked and routed', async (t) => {
  for (const read of ['observe', 'collect'] as const) {
    const { database, endpoint, service } = await workerService(t, `worker-lost-${read}`, ONE_TURN);
    endpoint.submitAsRunning = read === 'observe';
    endpoint[read] = async () => { throw new NativeSessionLostError('session tab is gone'); };
    const events: string[] = [];
    service.subscribe(({ type }) => { events.push(type); });
    const task = await service.createTask({
      agentFolder: '.', workspaceId: 'workspace-1', goal: `lose the page on ${read}` });
    await service.runUntilIdle({ maxOperations: 20 });

    const [attempt] = await database.listAttempts(task.taskId);
    assert.ok(events.includes('operation_retrying'), `${read}: the read is retried first`);
    assert.equal(attempt?.state.turn, 'failed', `${read}: then the turn ends`);
    assert.doesNotMatch(attempt?.ambiguityReason ?? '', /native turn lost/, `${read}: never as lost`);
    assert.match(attempt?.ambiguityReason ?? '', /^the provider took the turn, but its reply could not be read/);
    assert.notEqual((await database.readSession(attempt!.sessionId))?.state, 'closed', `${read}: its chat stays`);
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.ok(!events.includes('reconciliation_required') && !events.includes('operation_failed'),
      `${read}: its task never pauses`);
    assert.equal(endpoint.submissions, 1, `${read}: never resent`);
  }
});

test('a sent turn\'s failed read is retried whatever policy was saved since it was sent', async (t) => {
  const { database, endpoint, service, sequential } = await workerService(t, 'read-after-policy', ONE_TURN);
  endpoint.submitAsRunning = true;
  const observe = endpoint.observe.bind(endpoint);
  let failed = false;
  endpoint.observe = async (...args) => {
    if (failed) return observe(...args);
    failed = true;
    await database.savePolicy(sequential, 1);
    throw new Error('the page did not answer');
  };
  const events: string[] = [];
  service.subscribe(({ type }) => { events.push(type); });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'read after a policy change', agentFolder: '.',
  });
  await service.runUntilIdle({ maxOperations: 20 });

  assert.ok(failed);
  assert.ok(events.includes('operation_retrying'), 'the read is retried');
  assert.equal(endpoint.submissions, 1, 'never resent');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), []);
});

test('a worker send is refused once, by its send authority where the send begins, naming the rule', async (t) => {
  const { database, endpoint, service, sequential } = await workerService(t, 'send-authority', ONE_TURN);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'one turn', agentFolder: '.' });
  while ((await database.listAttempts(task.taskId)).length === 0) await service.runUntilIdle({ maxOperations: 1 });
  assert.equal((await database.listAttempts(task.taskId))[0]?.state.delivery, 'prepared');

  await database.savePolicy(sequential, 1);
  await service.runUntilIdle({ maxOperations: 1 });
  const [refused] = await database.listAttempts(task.taskId);
  assert.equal(refused?.ambiguityReason, 'the policy changed after it was decided, so it was not sent');
  assert.equal(endpoint.submissions, 0);
  assert.deepEqual((await database.listOutcomes(task.taskId)).map(({ reportedStatus, conciseFinding }) =>
    [reportedStatus, conciseFinding]), [['blocked', 'the policy changed after it was decided, so it was not sent']],
  'the turn failed as not sent, saying which rule refused it');

  // The task routes again, and routing finds the policy changed: the account-holder decides what to do next.
  await service.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) =>
    ['configuration_changed', 'operation_failed'].includes(type)).map(({ type }) => type), ['configuration_changed']);
  assert.equal(endpoint.submissions, 0);
});

test('an instruction that lands while a new chat\'s open is taken refuses the open where it starts, and is routed',
  async (t) => {
    const { database, endpoint, service } = await workerService(t, 'open-after-instruction', ONE_TURN);
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'one turn', agentFolder: '.' });
    const claim = database.claimNextQueue.bind(database);
    let instructed = false;
    database.claimNextQueue = async (...args) => {
      const item = await claim(...args);
      if (item?.kind === 'open_session' && !instructed) {
        instructed = true;
        await service.addInstruction(task.taskId, 'Change of plan.', 1);
      }
      return item;
    };
    const refusals: string[] = [];
    service.subscribe(({ type, detail }) => { if (type === 'configuration_changed') refusals.push(detail ?? ''); });

    await service.runUntilIdle();
    assert.deepEqual(refusals, ['dispatch instruction revision changed'], 'the open is refused where it starts');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ instructionRevision, state }) =>
      [instructionRevision, state]), [[1, 'cancelled'], [2, 'candidate_ready']]);
    assert.equal(endpoint.submissions, 1, 'only the new instruction\'s turn went out');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

test('a policy saved while a new chat opens is caught at the turn\'s send, and the task waits for an explicit resume',
  async (t) => {
    const { database, endpoint, service, sequential } = await workerService(t, 'open-after-policy', ONE_TURN);
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'one turn', agentFolder: '.' });
    const claim = database.claimNextQueue.bind(database);
    let saved = false;
    database.claimNextQueue = async (...args) => {
      const item = await claim(...args);
      if (item?.kind === 'open_session' && !saved) {
        saved = true;
        await database.savePolicy(sequential, 1);
      }
      return item;
    };

    await service.runUntilIdle();
    const [refused] = await database.listAttempts(task.taskId);
    assert.equal(refused?.policyRevision, 1, 'the turn names the policy its step was decided under');
    assert.equal(refused?.ambiguityReason, 'the policy changed after it was decided, so it was not sent');
    assert.equal(endpoint.submissions, 0);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  });

// A pause releases a turn whose send never began (owner, 2026-11-23); Resume admits its step again, and the step's new
// turn, decided under the old policy, is refused at its send.
test('a step whose turn a pause released is refused at its send once the task resumes on a newer policy',
  async (t) => {
    const { database, endpoint, service, sequential } = await workerService(t, 'resume-after-policy', ONE_TURN);
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'one turn', agentFolder: '.' });
    while ((await database.listAttempts(task.taskId)).length === 0) await service.runUntilIdle({ maxOperations: 1 });
    // A paused task's send is not taken; the task resumes on the policy saved meanwhile.
    await service.pauseTask(task.taskId);
    await database.savePolicy(sequential, 1);
    await service.resumeTask(task.taskId);
    assert.equal((await database.readTask(task.taskId))?.policyRevision, 2);

    await service.runUntilIdle();
    const [released, refused, ...others] = await database.listAttempts(task.taskId);
    assert.equal(others.length, 0);
    assert.equal(released?.state.delivery, 'failed', 'the pause released the unsent turn');
    assert.equal(refused?.policyRevision, 1, 'the new turn names the policy its step was decided under');
    assert.equal(refused?.ambiguityReason, 'the policy changed after it was decided, so it was not sent');
    assert.equal(endpoint.submissions, 0);
  });

test('a turn composed in its chat after a policy change is reserved under it and refused at its send', async (t) => {
  let routes = 0;
  const { database, endpoint, service, sequential } = await workerService(t, 'continue-after-policy', {
    decide: async (routed) => routes++ === 0
      ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'first turn', artifactIds: [],
      }, routed)
      : sendDecision({
        kind: 'continue_session', sessionId: routed.activeSessions[0]!.sessionId, instruction: 'second turn',
        artifactIds: [],
      }, routed),
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'two turns in one chat', agentFolder: '.',
  });
  while ((await database.listAssignments(task.taskId)).length < 2) await service.runUntilIdle({ maxOperations: 1 });

  await database.savePolicy(sequential, 1);
  await service.runUntilIdle({ maxOperations: 20 });
  const [, refused] = await database.listAttempts(task.taskId);
  assert.equal(refused?.policyRevision, 1, 'the turn names the policy its step was decided under');
  assert.equal(refused?.ambiguityReason, 'the policy changed after it was decided, so it was not sent');
  assert.equal(endpoint.submissions, 1, 'only the first turn went out');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
});

test('a session\'s surface learns the exact input revisions its delivered turns carried, only while unchanged uploads '
  + 'are skipped', async (t) => {
  for (const skip of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), `native-ai-received-${skip}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const saved = policy();
    saved.efficiency.avoid_unchanged_uploads = skip;
    await database.savePolicy(saved, 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    const contexts: EndpointResolutionContext[] = [];
    const service = new CoordinatorService({
      database, clock: new FakeClock(), ids: new SequentialIds(), instanceId: `received-${skip}`,
      endpointResolver: { resolve: async (_target, context) => { contexts.push(context); return endpoint; } },
      router: { decide: async (routed) => routed.outcomeContext.length === 0 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'read the input',
        artifactIds: ['input-artifact'],
      }, routed) : finishDecision() },
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'use input', agentFolder: '.' });
    const input = await publishArtifact({
      artifactId: 'input-artifact', workspaceDir, workspaceId: 'workspace-1', relPath: 'input.txt',
      bytes: 'authorized revision', producerAttemptId: 'seed',
    });
    await database.putArtifact(task.taskId, input, '2026-09-19T00:00:00.000Z');
    await service.runUntilIdle();

    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(attempt?.state.delivery, 'acknowledged');
    const surface = contexts.find(({ sessionId }) => sessionId === attempt!.sessionId)!;
    assert.deepEqual([...await surface.receivedInputRevisions!()], skip ? [`input-artifact@${input.revisionHash}`] : [],
      skip ? 'the delivered revision is known to the session' : 'with the setting off, every input is sent in full');
  }
});

test('an input file changed after routing is caught once, before the send, and the task routes again', async (t) => {
  const { database, endpoint, service } = await workerService(t, 'input-revision', {
    decide: async (routed) => routed.outcomeContext.length === 0 ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'consume pinned input',
      artifactIds: ['input-artifact'],
    }, routed) : finishDecision(),
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'use input', agentFolder: '.' });
  const workspaceDir = (await database.readWorkspace('workspace-1'))!.rootPath;
  await database.putArtifact(task.taskId, await publishArtifact({
    artifactId: 'input-artifact', workspaceDir, workspaceId: 'workspace-1', relPath: 'input.txt',
    bytes: 'authorized revision', producerAttemptId: 'seed',
  }), '2026-09-19T00:00:00.000Z');
  while ((await database.listAssignments(task.taskId)).length === 0) await service.runUntilIdle({ maxOperations: 1 });
  await writeFile(join(workspaceDir, 'input.txt'), 'changed after routing', 'utf8');

  await service.runUntilIdle({ maxOperations: 2 });
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(endpoint.submissions, 0);
  assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['failed', 'failed'], 'it never went out');
  assert.equal(attempt?.ambiguityReason, 'input artifact revision is stale or missing: input.txt');
  assert.deepEqual((await database.listOutcomes(task.taskId)).map(({ reportedStatus }) => reportedStatus), ['blocked']);
  assert.equal((await database.readTask(task.taskId))?.state, 'active', 'the router plans again with the new revision');
});

test('an input file published again under its id after routing is caught before the send, not sent', async (t) => {
  const { database, endpoint, service } = await workerService(t, 'input-republished', {
    decide: async (routed) => routed.outcomeContext.length === 0 ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'consume pinned input',
      artifactIds: ['input-artifact'],
    }, routed) : finishDecision(),
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'use input', agentFolder: '.' });
  const workspaceDir = (await database.readWorkspace('workspace-1'))!.rootPath;
  const publish = (bytes: string) => publishArtifact({
    artifactId: 'input-artifact', workspaceDir, workspaceId: 'workspace-1', relPath: 'input.txt', bytes,
    producerAttemptId: 'seed',
  });
  const authorized = await publish('authorized revision');
  await database.putArtifact(task.taskId, authorized, '2026-09-19T00:00:00.000Z');
  while ((await database.listAssignments(task.taskId)).length === 0) await service.runUntilIdle({ maxOperations: 1 });
  await database.putArtifact(task.taskId, { ...authorized, readiness: 'unavailable' }, '2026-09-19T00:00:01.000Z');
  await database.putArtifact(task.taskId, await publish('next revision'), '2026-09-19T00:00:02.000Z');

  await service.runUntilIdle({ maxOperations: 2 });
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.request.inputArtifactRevisions['input-artifact'], authorized.revisionHash);
  assert.equal(endpoint.submissions, 0);
  assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['failed', 'failed'], 'it never went out');
  assert.equal(attempt?.ambiguityReason, 'input artifact revision changed before send: input.txt');
});

// A file's id carries its revision, so a newer revision recorded at its path is a new row that supersedes the one a step
// pinned: the send start refuses the pinned id, and names the file by its path, the one name the planner's brief shows.
test('an input file whose newer revision is recorded after routing is refused before the send, by its path',
  async (t) => {
    const { database, endpoint, service } = await workerService(t, 'input-superseded', {
      decide: async (routed) => routed.outcomeContext.length === 0 ? sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'consume pinned input',
        artifactIds: ['input-artifact'],
      }, routed) : finishDecision(),
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'use input', agentFolder: '.' });
    const workspaceDir = (await database.readWorkspace('workspace-1'))!.rootPath;
    const publish = (artifactId: string, bytes: string) => publishArtifact({
      artifactId, workspaceDir, workspaceId: 'workspace-1', relPath: 'input.txt', bytes, producerAttemptId: 'seed',
    });
    await database.putArtifact(task.taskId, await publish('input-artifact', 'authorized revision'),
      '2026-09-19T00:00:00.000Z');
    while ((await database.listAssignments(task.taskId)).length === 0) await service.runUntilIdle({ maxOperations: 1 });
    await database.putArtifact(task.taskId, await publish('input-artifact-next', 'next revision'),
      '2026-09-19T00:00:01.000Z');
    assert.equal((await database.readArtifact('input-artifact'))?.readiness, 'superseded');

    await service.runUntilIdle({ maxOperations: 2 });
    const [attempt] = await database.listAttempts(task.taskId);
    assert.equal(endpoint.submissions, 0);
    assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['failed', 'failed'], 'it never went out');
    assert.equal(attempt?.ambiguityReason, 'input artifact is not resolvable: input.txt');
  });
