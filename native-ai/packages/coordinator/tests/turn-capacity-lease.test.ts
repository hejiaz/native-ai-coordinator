// Whether a step may start now is the turn lease's alone: a step the planner sent, or the harness released, that finds
// its option's capacity pool, its session or its task's seats taken waits under the lease; nothing refuses it for
// capacity, so no planner turn is spent and the task does not pause.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { manifestAccountGroup } from '@native-ai/endpoint';
import type { PlannerDecision, RouterInput } from '@native-ai/routing';

import { CoordinatorService, holdsTurnLease } from '../src/index.ts';
import { askUserDecision, FakeClock, FakeEndpoint, policy, SequentialIds, TARGET, targets } from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

/** DeepSeek's chat, whose provider package names its capacity pool, as the fake provider's does not. */
const DEEPSEEK = {
  targetId: 'opaque-surface:deepseek#provider_default', surfaceId: 'opaque-surface:deepseek',
  key: { providerId: 'deepseek', accountBindingId: 'deepseek-account', nativeModeId: 'chat', modelId: 'model',
    effortId: 'provider_default' },
};
/** A second fake account, in its own pool. */
const SECOND = {
  targetId: 'opaque-surface:second#provider_default', surfaceId: 'opaque-surface:second',
  key: { ...TARGET.key, providerId: 'fake-b', accountBindingId: 'fake-account-b' },
};

class DeepSeekEndpoint extends FakeEndpoint {
  override readonly target = DEEPSEEK;
  override readonly capacityPoolId = 'deepseek-chat';
  override async identify() {
    const identity = await super.identify();
    return { ...identity, observed: { ...identity.observed, nativeModeId: 'chat' } };
  }
}

class SecondEndpoint extends FakeEndpoint {
  override readonly target = SECOND;
  override readonly capacityPoolId = 'fake-capacity-b';
}

/** A task on the fake, second and DeepSeek accounts whose planner makes `first`, then asks the user. */
async function planned(t: TestContext, first: PlannerDecision, options: { maxConcurrentWorkers?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-turn-capacity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const configured = policy();
  configured.autonomy.max_parallel_native_turns = 6;
  configured.autonomy.max_autonomous_native_turns_per_task = 20;
  // What a new task takes from the owner's planning defaults: its seats working at once and the allowance posture.
  configured.planning_defaults = {
    max_concurrent_workers: options.maxConcurrentWorkers ?? 4, allowance: configured.planning_defaults.allowance,
  };
  const account = structuredClone(configured.providers.fake!.accounts['fake-account']!);
  configured.providers['fake-b'] = { accounts: { 'fake-account-b': structuredClone(account) } };
  configured.providers.deepseek = { accounts: { 'deepseek-account': { enabled: true, modes: {
    chat: { enabled: true, models: { model: { enabled: true, efforts: { provider_default: true } } } },
  } } } };
  await database.savePolicy(configured, 0);
  const catalog = targets();
  const entry = catalog[0]!.entry;
  catalog.push(
    { entry: { ...structuredClone(entry), surfaceId: SECOND.surfaceId, providerId: 'fake-b',
      accountBindingId: 'fake-account-b' } },
    { entry: { ...structuredClone(entry), surfaceId: DEEPSEEK.surfaceId, providerId: 'deepseek',
      accountBindingId: 'deepseek-account', nativeModeId: 'chat' } },
  );
  offerTargets(database, catalog);
  const fake = new FakeEndpoint();
  fake.uniqueCreateLocators = true;
  const second = new SecondEndpoint();
  second.uniqueCreateLocators = true;
  second.createLocator = 'second-session';
  second.identityLocator = 'second-session';
  second.identityAccountAlias = 'Fake B';
  const deepseek = new DeepSeekEndpoint();
  deepseek.uniqueCreateLocators = true;
  deepseek.createLocator = 'deepseek-session';
  deepseek.identityLocator = 'deepseek-session';
  const asked: RouterInput[] = [];
  const refused: string[] = [];
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async (target) => target.key.providerId === 'deepseek' ? deepseek
      : target.key.providerId === 'fake-b' ? second : fake },
    router: { decide: async (input) => {
      asked.push(input);
      return asked.length === 1 ? first : askUserDecision('Is that enough?');
    } },
    clock, ids: new SequentialIds(), instanceId: 'turn-capacity',
  });
  service.subscribe(({ type, detail }) => { if (type === 'routing_rejected') refused.push(detail ?? ''); });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [
      { accountBindingId: 'fake-account', accountGroupId: 'account' },
      { accountBindingId: 'fake-account-b', accountGroupId: 'account' },
      { accountBindingId: 'deepseek-account', accountGroupId: manifestAccountGroup('deepseek', 'chat').id },
    ],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'research', agentFolder: '.' });
  const objectives = async () => (await database.listAssignments(task.taskId)).map(({ objective }) => objective);
  const leased = async () => (await database.listAttempts(task.taskId))
    .filter(({ state }) => holdsTurnLease(state)).length;
  const rejectedRuns = async () => (await database.listRoutingRuns(task.taskId))
    .flatMap(({ payload }) => payload.rejected === undefined ? [] : [String(payload.rejected)]);
  /** Runs every operation due, then each one that comes due later, until nothing is left. */
  const settle = async () => {
    for (let round = 0; round < 50; round++) {
      const { nextWakeAt } = await service.runUntilIdle({ maxOperations: 300 });
      if (!nextWakeAt) return;
      clock.advanceTo(nextWakeAt);
    }
    assert.fail('the task never settled');
  };
  return { service, database, task, asked, refused, fake, second, deepseek, objectives, leased, rejectedRuns, settle };
}

test('two steps the planner sends to one option both run, one after the other in its pool, with nothing refused',
  async (t) => {
    const { database, task, asked, refused, objectives, rejectedRuns, settle } = await planned(t, {
      kind: 'send', steps: [
        { to: 'deepseek/chat/model', instruction: 'Research part A.' },
        { to: 'deepseek/chat/model', instruction: 'Research part B independently.' },
      ],
    });
    await settle();

    assert.deepEqual(refused, [], 'no capacity refusal reaches the planner');
    assert.deepEqual(await rejectedRuns(), []);
    assert.deepEqual(await objectives(), ['Research part A.', 'Research part B independently.']);
    assert.deepEqual((await database.listAttempts(task.taskId)).map(({ capacityPoolId }) => capacityPoolId),
      ['deepseek-chat', 'deepseek-chat'], 'both ran in the option\'s one pool');
    assert.equal(asked.length, 2, 'the planner is asked again only once both steps are done');
    assert.equal(asked[1]!.outcomeContext?.length, 2);
    assert.equal((await database.readTask(task.taskId))?.pauseReason, 'Is that enough?');
  });

test('a deferred step whose option\'s pool the task\'s own running step holds waits for it, and is not refused',
  async (t) => {
    const harness = await planned(t, { kind: 'send', steps: [
      { to: 'deepseek/chat/model', instruction: 'Long research A.' },
      { to: 'fake/work/model', instruction: 'Quick draft B.' },
      { to: 'deepseek/chat/model', instruction: 'Review the draft.', inputs: ['#2'] },
    ] });
    const { service, database, task, asked, refused, deepseek, objectives, rejectedRuns, settle } = harness;
    deepseek.submitAsRunning = true;
    deepseek.observeAsRunning = true;
    await service.runUntilIdle({ maxOperations: 300 });

    assert.deepEqual(refused, []);
    assert.deepEqual(await rejectedRuns(), [], 'the released review is not refused while research A holds the pool');
    assert.deepEqual(await objectives(), ['Long research A.', 'Quick draft B.', 'Review the draft.']);
    assert.equal((await database.readTask(task.taskId))?.state, 'active', 'the task waits, not paused');
    assert.equal(asked.length, 1);

    deepseek.submitAsRunning = false;
    deepseek.observeAsRunning = false;
    await settle();
    assert.equal((await database.listAttempts(task.taskId)).length, 3, 'the review ran once research A was done');
    assert.equal(asked.length, 2);
  });

test('a task with one seat working at once runs one step at a time: the next waits under the lease, and none is '
  + 'refused', async (t) => {
  const { service, database, task, asked, refused, fake, second, objectives, leased, rejectedRuns, settle } =
    await planned(t, { kind: 'send', steps: [
      { to: 'fake/work/model', instruction: 'Draft A.' },
      { to: 'fake-b/work/model', instruction: 'Draft B independently.' },
    ] }, { maxConcurrentWorkers: 1 });
  for (const endpoint of [fake, second]) {
    endpoint.submitAsRunning = true;
    endpoint.observeAsRunning = true;
  }
  await service.runUntilIdle({ maxOperations: 300 });

  assert.deepEqual(refused, []);
  assert.deepEqual(await rejectedRuns(), []);
  assert.deepEqual(await objectives(), ['Draft A.', 'Draft B independently.'], 'both steps were accepted');
  assert.equal(await leased(), 1, 'one step runs at a time');
  assert.equal((await database.readTask(task.taskId))?.state, 'active');
  assert.equal(asked.length, 1);

  for (const endpoint of [fake, second]) endpoint.observeAsRunning = false;
  await settle();
  assert.equal((await database.listAttempts(task.taskId)).length, 2, 'the second step ran once the first was done');
  assert.equal(asked.length, 2);
});

test('a task with two seats working at once runs two steps at once', async (t) => {
  const { service, refused, fake, second, objectives, leased, rejectedRuns } =
    await planned(t, { kind: 'send', steps: [
      { to: 'fake/work/model', instruction: 'Draft A.' },
      { to: 'fake-b/work/model', instruction: 'Draft B independently.' },
    ] }, { maxConcurrentWorkers: 2 });
  for (const endpoint of [fake, second]) {
    endpoint.submitAsRunning = true;
    endpoint.observeAsRunning = true;
  }
  await service.runUntilIdle({ maxOperations: 300 });

  assert.deepEqual(refused, []);
  assert.deepEqual(await rejectedRuns(), []);
  assert.deepEqual(await objectives(), ['Draft A.', 'Draft B independently.']);
  assert.equal(await leased(), 2, 'both steps run at once');
});
