import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { DerivedTarget } from '@native-ai/policy';
import type { RouterInput } from '@native-ai/routing';
import { PENDING_NATIVE_LOCATOR } from '@native-ai/shared';
import {
  CoordinatorService,
  type CoordinatorRouter,
  type EndpointResolver,
} from '../src/index.ts';

import {
  TARGET,
  targets,
  askUserDecision,
  sendDecision,
  FakeEndpoint,
  finishDecision,
  ManualClock,
  plannerOnItsOwnSurface,
  policy,
  SequentialIds,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const step = (input: RouterInput) => sendDecision({
  kind: 'create_assignment', targetId: TARGET.targetId, objective: 'produce the answer', artifactIds: [],
}, input);
/** Each task runs one step and finishes. */
const finishing: CoordinatorRouter = {
  decide: async (input) => input.outcomeContext.length === 0 ? step(input) : finishDecision(),
};
/** Each task runs one step and asks the owner, which pauses it. */
const asking: CoordinatorRouter = {
  decide: async (input) => input.outcomeContext.length === 0 ? step(input) : askUserDecision('Shall I go on?'),
};

/**
 * A service whose transport records each session it closes (`released`) and each session whose tab it lets go
 * (`holds`), refusing either while `failing` or `holdsFailing` is set.
 */
async function releasing(
  t: TestContext, offered: DerivedTarget[] = targets(), router = finishing, configured = policy(),
) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-surface-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(configured, 0);
  offerTargets(database, offered);
  const endpoint = new FakeEndpoint();
  const state = {
    released: [] as Array<string | undefined>, failing: false,
    holds: [] as Array<string | undefined>, holdsFailing: false,
  };
  const endpointResolver: EndpointResolver = {
    resolve: async () => endpoint,
    releaseSession: async (target, context) => {
      assert.equal(target.targetId, TARGET.targetId);
      state.released.push(context.sessionId);
      if (state.failing) throw new Error('native bridge is not configured');
    },
    releaseHold: async (target, context) => {
      assert.equal(target.targetId, TARGET.targetId);
      if (state.holdsFailing) throw new Error('extension not connected');
      state.holds.push(context.sessionId);
    },
  };
  const clock = new ManualClock();
  let service = new CoordinatorService({
    database, endpointResolver, router, clock, ids: new SequentialIds(), instanceId: 'controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const runTask = async (goal: string) => {
    const task = await service.createTask({ agentFolder: '.', workspaceId: 'workspace-1', goal });
    await service.runUntilIdle();
    const [sessionId] = new Set((await database.listAttempts(task.taskId)).map((attempt) => attempt.sessionId));
    return (await database.readSession(sessionId!))!;
  };
  /** Drains the queue, advancing the clock to each wake, for at most `forMs`. */
  const drainFor = async (forMs: number) => {
    const until = Date.parse(clock.now()) + forMs;
    for (let drained = await service.runUntilIdle(); drained.nextWakeAt && Date.parse(drained.nextWakeAt) <= until;
      drained = await service.runUntilIdle()) clock.advanceTo(drained.nextWakeAt);
  };
  /** The app starts again over the same records: its service has reattached no session yet. */
  const restart = async () => {
    service = new CoordinatorService({
      database, endpointResolver, router, clock, ids: new SequentialIds(), instanceId: 'controller-restarted',
    });
    await service.start();
    return service;
  };
  return { database, endpoint, endpointResolver, service, state, runTask, drainFor, restart };
}

/**
 * Holds the endpoint's next reopen at its surface, as a page still loading would, until `finish` is called. The owner's
 * reopen runs from an app command beside the queue's drain, which runs whenever any task has work.
 */
function pausedReopen(endpoint: FakeEndpoint) {
  const reopen = endpoint.reopen.bind(endpoint);
  let reached!: () => void;
  let finish!: () => void;
  const atSurface = new Promise<void>((resolve) => { reached = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  endpoint.reopen = async () => {
    reached();
    await finished;
    return reopen();
  };
  return { atSurface, finish };
}

test('a worker attach that supersedes an idle router chat on its conversation releases that chat\'s surface', async (t) => {
  const attachOnly = targets();
  attachOnly[0]!.entry = {
    ...attachOnly[0]!.entry,
    operations: {
      ...attachOnly[0]!.entry.operations,
      create: { support: 'unsupported', evidence: 'policy_assessment' },
      attach: { support: 'supported', evidence: 'policy_assessment' },
    },
  };
  const configured = policy();
  plannerOnItsOwnSurface(configured, attachOnly);
  const { database, endpoint, state, runTask } = await releasing(t, attachOnly, finishing, configured);
  // A router chat that names no task: it holds the conversation only until it is needed.
  await database.putSession('workspace-1', {
    sessionId: 'idle-router', controlRevision: 1, purpose: 'router', requested: TARGET,
    nativeLocator: 'fake-session', observedModel: TARGET.key.modelId,
    observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace-1'],
    state: 'ready', controllerInstanceId: 'controller',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  const worker = await runTask('attach the conversation');

  assert.equal(endpoint.attachCalls, 1);
  assert.equal(worker.nativeLocator, 'fake-session');
  assert.equal((await database.readSession('idle-router'))?.state, 'closed');
  assert.deepEqual(state.released, ['idle-router'], 'the superseded chat is released once, after the claim commits');
});

test('a close the surface refuses is tried again by the one wait rule until it reaches the surface, once',
  async (t) => {
  const { endpoint, service, state, runTask, drainFor } = await releasing(t);
  endpoint.uniqueCreateLocators = true;
  const first = await runTask('First result');

  state.failing = true;
  assert.equal((await service.closeSession(first.sessionId, first.updatedAt)).state, 'closed');
  await service.runUntilIdle();
  assert.deepEqual(state.released, [first.sessionId], 'the close is released as it commits');
  await drainFor(60_000);
  const tries = state.released.length;
  assert.ok(tries > 1, 'the wait rule tries it again while the surface refuses');

  state.failing = false;
  await drainFor(60_000);
  assert.equal(state.released.length, tries + 1, 'the close reaches the surface once it answers');
  await runTask('Second result');
  await drainFor(10 * 60_000);
  assert.deepEqual(new Set(state.released), new Set([first.sessionId]), 'no other session is closed');
  assert.equal(state.released.length, tries + 1, 'a released surface is never released again');
});

test('a release the bridge did not take is delivered once it answers, and a session closed meanwhile is closed instead',
  async (t) => {
    const { database, endpoint, service, state, runTask, drainFor } = await releasing(t);
    endpoint.uniqueCreateLocators = true;
    state.holdsFailing = true;
    const first = await runTask('First result');
    const second = await runTask('Second result');
    await drainFor(10 * 60_000);
    assert.deepEqual(state.holds, [], 'nothing is let go while the bridge is down');

    await service.closeSession(second.sessionId, (await database.readSession(second.sessionId))!.updatedAt);
    state.holdsFailing = false;
    await drainFor(60_000);
    assert.deepEqual(state.holds, [first.sessionId], 'the open session is let go once the bridge answers');
    assert.deepEqual(state.released, [second.sessionId], 'the closed session\'s waiting release closes it');
    await drainFor(10 * 60_000);
    assert.deepEqual([state.holds.length, state.released.length], [1, 1], 'a delivered release is never sent again');
    assert.equal(await database.pendingQueueCount(), 0);
  });

test('a stop\'s release the bridge did not take outlasts the stop and is delivered once it answers', async (t) => {
  const { database, service, state, runTask, drainFor } = await releasing(t, targets(), asking);
  state.holdsFailing = true;
  const session = await runTask('First result');
  const [task] = await database.listTasks();
  assert.equal(task?.state, 'paused');
  await service.stopTask(task!.taskId);
  await drainFor(60_000);
  assert.deepEqual(state.holds, []);

  state.holdsFailing = false;
  await drainFor(60_000);
  assert.deepEqual(state.holds, [session.sessionId]);
});

test('an Ask to a finished task\'s chat holds its tab while it runs, and lets it go once as it ends', async (t) => {
  const { database, endpoint, service, state, runTask, drainFor } = await releasing(t);
  const session = await runTask('First result');
  const [task] = await database.listTasks();
  assert.equal(task?.state, 'completed');
  assert.deepEqual(state.holds, [session.sessionId], 'the finished task lets its chat go');

  endpoint.submitAsRunning = true;
  endpoint.observeAsRunning = true;
  await service.sendSessionInput({
    taskId: task!.taskId, sessionId: session.sessionId, content: 'Why?', mode: 'ask',
    expectedSessionRevision: (await database.readSession(session.sessionId))!.controlRevision,
  });
  await drainFor(60_000);
  assert.deepEqual(state.holds, [session.sessionId], 'the running Ask keeps the chat held');

  endpoint.observeAsRunning = false;
  await drainFor(10 * 60_000);
  assert.deepEqual(state.holds, [session.sessionId, session.sessionId], 'the Ask lets the chat go as it ends');
});

// The extension holds every tab an operation of a session takes, until the app lets the session go: it cannot know
// whether the app still holds the session. So a session the app no longer holds (its task ended) is let go once more
// after anything reattaches it: a restarted app's attach, the owner's reopen (Check again), or an attach or reopen
// whose page refused it after its tab was taken. A reopen is let go once it is recorded or refused, never while it is
// under way: the queue's drain runs beside it.
test('a restarted app\'s reattach of a chat no task holds lets the chat\'s tab go exactly once, after its reopen',
  async (t) => {
    const { database, endpoint, state, runTask, drainFor, restart } = await releasing(t);
    const session = await runTask('First result');
    assert.deepEqual(state.holds, [session.sessionId], 'the finished task lets its chat go');

    const restarted = await restart();
    const reopen = pausedReopen(endpoint);
    const reopening = restarted.reopenSession(session.sessionId,
      (await database.readSession(session.sessionId))!.updatedAt);
    await reopen.atSurface;
    await restarted.runUntilIdle();
    assert.deepEqual(state.holds, [session.sessionId], 'nothing is let go while the reopen is under way');
    reopen.finish();
    assert.equal((await reopening).status, 'supported');
    assert.deepEqual([endpoint.attachCalls, endpoint.reopenCalls], [1, 1], 'the reattach attached, then reopened');
    await drainFor(10 * 60_000);

    assert.deepEqual(state.holds, [session.sessionId, session.sessionId], 'the reattached chat is let go once');
    assert.equal(await database.pendingQueueCount(), 0, 'nothing is left owed');
  });

test('the owner\'s reopen of a closed chat, while the queue drains, never closes the chat it reopens, and lets it go '
  + 'once it is recorded', async (t) => {
  const { database, endpoint, service, state, runTask, drainFor } = await releasing(t);
  const session = await runTask('First result');
  const closed = await service.closeSession(session.sessionId, session.updatedAt);
  await drainFor(60_000);
  assert.deepEqual([state.released, state.holds], [[session.sessionId], [session.sessionId]],
    'the task\'s end let the chat go, and its close closed it');

  const reopen = pausedReopen(endpoint);
  const reopening = service.reopenSession(session.sessionId, closed.updatedAt);
  await reopen.atSurface;
  await service.runUntilIdle();
  assert.deepEqual([state.released, state.holds], [[session.sessionId], [session.sessionId]],
    'nothing reaches the chat while its reopen is under way');
  reopen.finish();
  assert.equal((await reopening).status, 'supported');
  assert.equal(endpoint.attachCalls, 1, 'the close dropped the chat\'s adapter, so the reopen attached first');
  await drainFor(10 * 60_000);

  assert.deepEqual(state.released, [session.sessionId], 'nothing closes the reopened chat');
  assert.deepEqual(state.holds, [session.sessionId, session.sessionId], 'the reopened chat is let go once');
  assert.equal((await database.readSession(session.sessionId))?.state, 'ready');
  assert.equal(await database.pendingQueueCount(), 0);
});

test('a reopen whose attach its page refused still lets go a chat no task holds, once', async (t) => {
  const { database, endpoint, state, runTask, drainFor, restart } = await releasing(t);
  const session = await runTask('First result');
  const restarted = await restart();
  endpoint.attachFailure = 'browser operation could not be verified: native mode option matched zero';

  await assert.rejects(restarted.reopenSession(session.sessionId,
    (await database.readSession(session.sessionId))!.updatedAt), /matched zero/);
  assert.deepEqual([endpoint.attachCalls, endpoint.reopenCalls], [1, 0], 'nothing went on past the refused attach');
  await drainFor(10 * 60_000);

  assert.deepEqual(state.holds, [session.sessionId, session.sessionId]);
  assert.equal(await database.pendingQueueCount(), 0);
});

test('an Ask whose attach its page refused, in a restarted app, still lets go a chat no task holds, once',
  async (t) => {
    const { database, endpoint, state, runTask, drainFor, restart } = await releasing(t);
    const session = await runTask('First result');
    const [task] = await database.listTasks();
    const restarted = await restart();
    endpoint.attachFailure = 'browser operation could not be verified: native mode option matched zero';

    await restarted.sendSessionInput({
      taskId: task!.taskId, sessionId: session.sessionId, content: 'Why?', mode: 'ask',
      expectedSessionRevision: (await database.readSession(session.sessionId))!.controlRevision,
    });
    await drainFor(10 * 60_000);

    assert.equal(endpoint.attachCalls, 1, 'the Ask attached the chat once, and no turn of it began');
    assert.deepEqual(state.holds, [session.sessionId, session.sessionId], 'the refused attach took the tab; it is let go');
    assert.equal(await database.pendingQueueCount(), 0);
  });

test('the owner\'s reopen of a chat no task holds lets the chat\'s tab go once', async (t) => {
  const { database, endpoint, service, state, runTask, drainFor } = await releasing(t);
  const session = await runTask('First result');

  const reopened = await service.reopenSession(session.sessionId,
    (await database.readSession(session.sessionId))!.updatedAt);
  assert.equal(reopened.status, 'supported');
  assert.deepEqual([endpoint.attachCalls, endpoint.reopenCalls], [0, 1], 'the running app reopened, attaching nothing');
  await drainFor(10 * 60_000);

  assert.deepEqual(state.holds, [session.sessionId, session.sessionId]);
  assert.equal(await database.pendingQueueCount(), 0);
});

test('a reopen its page refused still lets go a chat no task holds, once', async (t) => {
  const { database, endpoint, service, state, runTask, drainFor } = await releasing(t);
  const session = await runTask('First result');
  endpoint.reopen = async () => {
    endpoint.reopenCalls++;
    return { status: 'unknown', detail: 'browser operation could not be verified' };
  };

  const reopened = await service.reopenSession(session.sessionId,
    (await database.readSession(session.sessionId))!.updatedAt);
  assert.equal(reopened.status, 'unknown');
  assert.deepEqual([endpoint.attachCalls, endpoint.reopenCalls], [0, 1], 'the reopen reached the page, which refused it');
  await drainFor(10 * 60_000);

  assert.deepEqual(state.holds, [session.sessionId, session.sessionId], 'the refused reopen took the tab; it is let go');
  assert.equal(await database.pendingQueueCount(), 0);
});

test('a restarted app\'s reattach of a chat its paused task holds lets nothing go', async (t) => {
  const { database, endpoint, state, runTask, drainFor, restart } = await releasing(t, targets(), asking);
  const session = await runTask('First result');
  assert.equal((await database.listTasks())[0]?.state, 'paused');

  const restarted = await restart();
  assert.equal((await restarted.reopenSession(session.sessionId,
    (await database.readSession(session.sessionId))!.updatedAt)).status, 'supported');
  assert.equal(endpoint.attachCalls, 1);
  await drainFor(10 * 60_000);

  assert.deepEqual(state.holds, [], 'the paused task keeps its chat held');
  assert.equal(await database.pendingQueueCount(), 0);
});

test('a close still owed when its session reopens never closes the reopened session', async (t) => {
  const { database, endpoint, service, state, runTask, drainFor } = await releasing(t);
  endpoint.uniqueCreateLocators = true;
  const first = await runTask('First result');
  state.failing = true;
  const closed = await service.closeSession(first.sessionId, first.updatedAt);
  await service.runUntilIdle();
  state.failing = false;

  endpoint.identityLocator = first.nativeLocator;
  const reopened = await service.reopenSession(first.sessionId, closed.updatedAt);
  assert.equal(reopened.status, 'supported');
  assert.equal(endpoint.reopenCalls, 1);
  await drainFor(10 * 60_000);

  assert.deepEqual(state.released, [first.sessionId], 'nothing closes the reopened session');
  assert.equal((await database.readSession(first.sessionId))?.state, 'ready');
});

test('a close still owed when its session reopens for a task that has not ended releases nothing of it', async (t) => {
  const { database, endpoint, service, state, runTask, drainFor } = await releasing(t, targets(), asking);
  const session = await runTask('First result');
  assert.equal((await database.listTasks())[0]?.state, 'paused');
  state.failing = true;
  const closed = await service.closeSession(session.sessionId, session.updatedAt);
  await service.runUntilIdle();
  state.failing = false;

  endpoint.identityLocator = session.nativeLocator;
  assert.equal((await service.reopenSession(session.sessionId, closed.updatedAt)).status, 'supported');
  await drainFor(10 * 60_000);

  assert.deepEqual(state.released, [session.sessionId], 'only the refused close reached the surface');
  assert.deepEqual(state.holds, [], 'the paused task holds its reopened chat');
  assert.equal(await database.pendingQueueCount(), 0, 'nothing is left owed');
});

test('an open that claims an idle router chat\'s conversation releases that chat, on create and on reopen', async (t) => {
  const { database, endpoint, service, state, runTask } = await releasing(t);
  const idleRouter = (sessionId: string, nativeLocator: string) => database.putSession('workspace-1', {
    sessionId, controlRevision: 1, purpose: 'router', requested: TARGET, nativeLocator,
    observedModel: TARGET.key.modelId, observedEffort: TARGET.key.effortId, evidence: 'control_observed',
    workspaceBindingIds: ['workspace-1'], state: 'ready',
    controllerInstanceId: 'controller', updatedAt: '2026-01-01T00:00:00.000Z',
  });
  // The created chat turns out to be the conversation an idle router chat still holds.
  await idleRouter('idle-router:create', endpoint.createLocator);
  const worker = await runTask('create the conversation');
  assert.equal(worker.nativeLocator, endpoint.createLocator);
  assert.deepEqual(state.released, ['idle-router:create']);

  const closed = await service.closeSession(worker.sessionId, worker.updatedAt);
  await service.runUntilIdle();
  await idleRouter('idle-router:reopen', endpoint.createLocator);
  assert.equal((await service.reopenSession(worker.sessionId, closed.updatedAt)).status, 'supported');
  assert.equal((await database.readSession('idle-router:reopen'))?.state, 'closed');
  await service.runUntilIdle();
  assert.deepEqual(state.released, ['idle-router:create', worker.sessionId, 'idle-router:reopen']);
});

test('a closed session with no recorded conversation has nothing to reopen, so its surface is never touched', async (t) => {
  const { database, endpoint, service, runTask } = await releasing(t);
  const worker = await runTask('First result');
  const closed = await service.closeSession(worker.sessionId, worker.updatedAt);
  await database.putSession('workspace-1', {
    ...closed, sessionId: 'pending-chat', nativeLocator: PENDING_NATIVE_LOCATOR,
  });

  const reopened = await service.reopenSession('pending-chat');

  assert.deepEqual(reopened, { status: 'unknown', detail: 'session has no recoverable exact native identity' });
  assert.equal(endpoint.reopenCalls, 0);
});

test('a reopen its native surface refuses answers why and leaves the closed session as it was', async (t) => {
  const { database, endpoint, service, state, runTask } = await releasing(t);
  const worker = await runTask('First result');
  const closed = await service.closeSession(worker.sessionId, worker.updatedAt);
  await service.runUntilIdle();
  const log: string[] = [];
  let atReopen: unknown;
  const identify = endpoint.identify.bind(endpoint);
  endpoint.identify = async () => { log.push('identify'); return identify(); };
  endpoint.reopen = async () => {
    log.push('reopen');
    atReopen = await database.readSession(worker.sessionId);
    return { status: 'unknown', detail: 'reopen requires an exact conversation' };
  };

  const reopened = await service.reopenSession(worker.sessionId, closed.updatedAt);

  assert.deepEqual(reopened, { status: 'unknown', detail: 'reopen requires an exact conversation' });
  assert.deepEqual(log.slice(log.indexOf('reopen')), ['reopen'], 'nothing is identified after a refused reopen');
  const current = await database.readSession(worker.sessionId);
  assert.equal(current?.state, 'closed');
  assert.deepEqual(current, atReopen, 'a refused reopen records nothing');
  assert.deepEqual(state.released, [worker.sessionId], 'only the close released the surface');
});

for (const refused of [false, true]) {
  test(`a close already queued waits until its session's reopen is ${refused ? 'refused' : 'recorded'}`, async (t) => {
    const { database, endpoint, service, state, runTask, drainFor } = await releasing(t);
    const session = await runTask('First result');
    const closed = await service.closeSession(session.sessionId, session.updatedAt);
    // Keep the close queued: Check again can arrive before the background drain starts.
    if (refused) endpoint.reopen = async () => ({ status: 'unknown', detail: 'page refused reopen' });
    const reopen = pausedReopen(endpoint);
    const reopening = service.reopenSession(session.sessionId, closed.updatedAt);
    await reopen.atSurface;
    try {
      await service.runUntilIdle();
      assert.deepEqual(state.released, [], 'the queued close must not reach the page during reopen');
      assert.deepEqual(state.holds, [session.sessionId], 'the reopen keeps its tab held');
    } finally {
      reopen.finish();
      await reopening;
    }
    await drainFor(60_000);
    assert.equal((await database.readSession(session.sessionId))?.state, refused ? 'closed' : 'ready');
    assert.deepEqual(state.released, refused ? [session.sessionId] : [], 'only a still-closed session is closed');
    assert.deepEqual(state.holds, refused ? [session.sessionId] : [session.sessionId, session.sessionId]);
    assert.equal(await database.pendingQueueCount(), 0, 'the release is delivered once after reopen settles');
  });
}

test('the owner\'s reopen of a chat whose close is at its surface waits until the close has finished', async (t) => {
  const { database, endpoint, endpointResolver, service, state, runTask, drainFor } = await releasing(t);
  const session = await runTask('First result');
  const closed = await service.closeSession(session.sessionId, session.updatedAt);
  const releaseSession = endpointResolver.releaseSession!;
  let reached!: () => void;
  let finish!: () => void;
  const atSurface = new Promise<void>((resolve) => { reached = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  endpointResolver.releaseSession = async (target, context) => {
    reached();
    await finished;
    return releaseSession(target, context);
  };
  const draining = service.runUntilIdle();
  await atSurface;

  const reopening = service.reopenSession(session.sessionId, closed.updatedAt);
  for (let turn = 0; turn < 20; turn += 1) await new Promise(setImmediate);
  assert.deepEqual([endpoint.attachCalls, endpoint.reopenCalls], [0, 0], 'nothing of the reopen reaches the chat yet');
  finish();
  await draining;
  assert.equal((await reopening).status, 'supported');
  assert.deepEqual([endpoint.attachCalls, endpoint.reopenCalls], [1, 1], 'the reopen goes on once the close is done');
  await drainFor(10 * 60_000);

  assert.deepEqual(state.released, [session.sessionId], 'the close reached the chat once, before its reopen');
  assert.deepEqual(state.holds, [session.sessionId, session.sessionId], 'the reopened chat is let go once');
  assert.equal((await database.readSession(session.sessionId))?.state, 'ready');
  assert.equal(await database.pendingQueueCount(), 0);
});
