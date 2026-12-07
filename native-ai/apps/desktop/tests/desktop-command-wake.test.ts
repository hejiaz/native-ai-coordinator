import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { defineAdapterCapabilities, type NativeAdapter } from '@native-ai/endpoint/sdk';
import { createDefaultPolicy, updatePolicyToggle } from '@native-ai/policy';
import { bindingIdOf, catalogTargetId, type ResolvedTarget } from '@native-ai/shared';
import { createDesktopCoordinatorRuntime, rerunningDrain } from '../main/coordinator/service.ts';
import { testProviders } from './canonical-fixtures.ts';

/** An active task whose first route was taken off the queue, so only a later command can leave work ready. */
async function idleActiveTask(userDataDir: string, workspaceRoot: string): Promise<string> {
  const seeding = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: false });
  await seeding.internal({
    kind: 'register_workspace', workspaceId: 'workspace:wake', absolutePath: workspaceRoot,
    displayName: 'Wake', expectedRevision: 0,
  });
  await seeding.internal({ kind: 'pause_runtime_for_interruption' });
  const bootstrap = await seeding.facade.read({ requestId: 'request:seed:bootstrap', read: 'bootstrap', params: {} });
  const { taskId } = await seeding.facade.command({
    requestId: 'request:seed:create', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:wake', goal: 'Summarize the notes.', agentFolder: '.' },
  });
  await seeding.close();
  const database = await CoordinatorDatabase.open({ userDataDir });
  try {
    const at = new Date().toISOString();
    for (let item = await database.claimNextQueue('seed', at, at); item;
      item = await database.claimNextQueue('seed', at, at)) {
      await database.finishQueue(item.queueItemId, 'done', at);
    }
  } finally {
    database.close();
  }
  return taskId;
}

test('every command that leaves ready work has it processed without another trigger', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-command-wake-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-command-wake-workspace-'));
  const taskId = await idleActiveTask(userDataDir, workspaceRoot);
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: false });
  // The runtime's last drain ends and the runtime closes before its folders go, so nothing writes into them then.
  t.after(async () => {
    await runtime.internal({ kind: 'run_until_idle' });
    await runtime.close();
    await Promise.all([
      rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
    ]);
  });
  const readTask = (id: string) =>
    runtime.facade.read({ requestId: `request:task:${id}`, read: 'task', params: { taskId } });
  const before = await readTask('before');
  assert.equal(before.status, 'active');

  // Changing the task's planning preferences queues a route; nothing else wakes the coordinator here.
  await runtime.facade.command({
    requestId: 'request:preferences', command: 'update_task_planning_preferences',
    expectedRevision: before.planning.preferenceRevision,
    payload: { taskId, preferences: before.planning.preferences },
  });
  // With no router to ask, the route pauses the task for its owner; it runs without another trigger.
  let status = before.status;
  for (const deadline = Date.now() + 5_000; status !== 'paused' && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A read that overlaps the drain's writes is refused; the next one reads the settled task.
    status = await readTask(`poll:${Date.now()}`).then((task) => task.status, () => status);
  }
  assert.equal(status, 'paused');
});

test('a drain requested while one runs is run again once it ends, and both callers see the later pass', async () => {
  let passes = 0;
  let release: () => void = () => {};
  const drain = rerunningDrain(async () => {
    passes += 1;
    if (passes === 1) await new Promise<void>((resolve) => { release = resolve; });
    return passes;
  });
  const first = drain();
  const second = drain();
  release();
  assert.deepEqual(await Promise.all([first, second]), [2, 2]);
  assert.equal(passes, 2);
  assert.equal(await drain(), 3, 'a request after the drain ended starts a new one');
});

test('once a drain is closed no pass starts, and its close resolves when the pass running then ends', async () => {
  let passes = 0;
  let release: () => void = () => {};
  const drain = rerunningDrain(async () => {
    passes += 1;
    if (passes === 1) await new Promise<void>((resolve) => { release = resolve; });
    return passes;
  });
  const running = drain();
  void drain(); // Asks the running pass to run once more.
  let closed = false;
  const closing = drain.close().then(() => { closed = true; });
  const refused = drain().then(() => 'ran', (error: Error) => error.message);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false, 'close waits for the running pass');
  release();
  await closing;
  assert.equal(await refused, 'the coordinator runtime is closed', 'a request once close began starts nothing');
  assert.equal(await running, 1, 'the pass running as close began is not run again');
  assert.equal(passes, 1);
});

test('close lets the operation a running drain holds finish and record before the database closes, and admits no '
  + 'other', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-close-drain-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-close-drain-workspace-'));
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  // One ChatGPT account in the workspace, whose chat plans the task.
  const at = new Date().toISOString();
  const seeding = await CoordinatorDatabase.open({ userDataDir });
  const identity = { method: 'browser', providerId: 'openai', browserProfileId: 'profile-1', accountId: 'owner' } as const;
  const bindingId = bindingIdOf(identity);
  await seeding.saveAccountBinding({ ...identity, bindingId, createdAt: at });
  await seeding.saveAccountObservation({ bindingId, observedAt: at, state: 'signed_in', models: {} });
  const { entry } = (await seeding.readTargets()).find(({ entry: { nativeModeId, modelId } }) =>
    nativeModeId === 'chat' && modelId === 'provider_default')!;
  const target: ResolvedTarget = {
    targetId: catalogTargetId(entry.surfaceId, 'provider_default'), surfaceId: entry.surfaceId,
    key: { providerId: 'openai', accountBindingId: bindingId, nativeModeId: 'chat', modelId: 'provider_default',
      effortId: 'provider_default' },
  };
  const policy = structuredClone(updatePolicyToggle(createDefaultPolicy(), target.key, true));
  policy.router.planner = target.key;
  await seeding.savePolicy(policy, 0, at);
  await seeding.putWorkspace({
    workspaceId: 'workspace', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'ChatGPT',
    accountParticipation: [{ accountBindingId: bindingId, accountGroupId: 'openai-chat' }],
  }, at);
  seeding.close();

  // The planner's chat opens only when the test lets it; its first turn would be the next operation.
  let opening: () => void = () => {};
  const opened = new Promise<void>((resolve) => { opening = resolve; });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let submissions = 0;
  const running = (attemptId: string) => ({ attemptId, attemptStartedAtMs: Date.now(),
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' } as const });
  const router: NativeAdapter = {
    target, transportId: 'router', capacityPoolId: 'pool', capabilities: () => defineAdapterCapabilities({}),
    identify: async (locator) => ({
      observed: { accountAlias: null, nativeModeId: 'chat', modelId: 'provider_default', effortId: 'provider_default' },
      nativeLocator: locator ?? null, evidence: 'control_observed',
    }),
    create: async () => {
      opening();
      await held;
      return { locator: 'planner-chat' };
    },
    attach: async () => {},
    submit: async (_locator, { attemptId }) => { submissions += 1; return running(attemptId); },
    observe: async (_locator, { attemptId }) => running(attemptId),
    collect: async () => { throw new Error('the planner turn never ends in this test'); },
    cancel: async () => ({ status: 'unsupported', detail: 'the planner turn runs on' }),
  };
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    fakeProviderEnabled: false,
    providers: testProviders({ endpointResolver: { resolve: async () => router } }),
  });
  const { revision } = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} });
  await runtime.facade.command({
    requestId: 'request:create', command: 'create_task', expectedRevision: revision,
    payload: { workspaceId: 'workspace', goal: 'Plan me.', agentFolder: '.' },
  });
  // The drain the command started is mid-pass, holding the planner chat's open.
  await opened;

  const closed = runtime.close().then(() => 'closed');
  const waited = new Promise((resolve) => { setTimeout(resolve, 200, 'closing'); });
  assert.equal(await Promise.race([closed, waited]), 'closing', 'close waits for the open the drain holds');
  release();
  assert.equal(await closed, 'closed');

  const database = await CoordinatorDatabase.open({ userDataDir });
  try {
    assert.deepEqual((await database.listSessions('workspace')).map(({ nativeLocator }) => nativeLocator),
      ['planner-chat'], 'the open the drain held is recorded before the database closes');
  } finally {
    database.close();
  }
  assert.equal(submissions, 0, 'no operation is taken once close begins');
});
