import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { defineAdapterCapabilities, type NativeAdapter } from '@native-ai/endpoint/sdk';
import { PROVIDER_MANIFEST } from '@native-ai/endpoint/manifest';
import { BRIDGE_HOST_UNREACHABLE, bridgeSocketPath, browserProfileSocketPath } from '@native-ai/native-bridge';
import { offeredModelId } from '@native-ai/native-bridge/protocol-contract';
import { createDefaultPolicy, updatePolicyToggle } from '@native-ai/policy';
import {
  bindingIdOf, catalogTargetId, createWorkerTurnRequest, type ModelNotes, type ResolvedTarget,
} from '@native-ai/shared';

import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import type { ReadResults } from '../shared/contracts.ts';
import { assignmentAuthority, taskAuthority, testProviders } from './canonical-fixtures.ts';
import { launchHarness, type PageAnswer } from './launch-harness.ts';

// The routing package's real-size catalog, loaded by URL: this app's type check covers only its own folder.
const { REAL_SIZE_PROVIDERS, realSizeCatalog } = await import(
  new URL('../../../packages/routing/tests/real-size-catalog.ts', import.meta.url).href) as {
  REAL_SIZE_PROVIDERS: Record<string, Record<string, Record<string, string[]>>>;
  realSizeCatalog(accounts: number): { notes: ModelNotes };
};

const ORIGINS = Object.fromEntries(Object.values(PROVIDER_MANIFEST).flatMap(({ providerId, browserSurface }) =>
  browserSurface ? [[browserSurface.providerOrigin, providerId]] : [])) as Record<string, string>;

/** The account of `owner` a page at `origin` shows signed in. */
const account = (owner: string, origin: string) => ({ accountId: `${owner}@${ORIGINS[origin]}.test` });
const signedIn = (owner: string) => (origin: string): PageAnswer => account(owner, origin);
const SIGNED_OUT: PageAnswer = { accountId: null, reason: 'the page asks to sign in' };

/** The last detection's browser rows, as `provider:outcome`, the Chrome extension's own row as `extension:…`. */
const rows = (state: { detectedAccounts?: Array<{ method: string; providerId?: string; outcome: string }> }) =>
  (state.detectedAccounts ?? []).filter(({ method }) => method === 'browser')
    .map(({ providerId, outcome }) => `${providerId ?? 'extension'}:${outcome}`).sort();

test('a launch before any browser host serves defers the browser half, and five seconds after a host serves, each of '
  + 'its accounts is connected and nothing runs again', async (t) => {
  const machine = await launchHarness(t);
  const desktop = await machine.desktop();
  await desktop.launch();
  assert.deepEqual(desktop.controller.getState().detectedAccounts?.filter(({ method }) => method === 'browser'),
    [{ method: 'browser', outcome: 'deferred', detail: BRIDGE_HOST_UNREACHABLE }]);
  assert.deepEqual(desktop.clock.pending(), [5_000]);

  // Five seconds with no host change nothing and ask again.
  assert.equal(await desktop.retryPasses(), 1);
  assert.deepEqual(desktop.clock.pending(), [5_000]);

  await machine.browserProfile('profile-1', (origin) =>
    ['https://chatgpt.com', 'https://claude.ai'].includes(origin) ? signedIn('owner')(origin) : SIGNED_OUT);
  await desktop.retryPasses();
  assert.deepEqual(rows(desktop.controller.getState()), ['anthropic:connected', 'openai:connected']);
  assert.deepEqual(desktop.clock.pending(), [], 'a complete detection schedules nothing');
  assert.deepEqual(desktop.controller.getState().connections?.connections.map(({ providerId, status }) =>
    `${providerId}:${status}`).sort(), ['anthropic:connected', 'openai:connected']);
});

test('one provider page that never answers leaves every other origin identified within the host\'s wait, and the '
  + 'detection runs again until it answers', async (t) => {
  const machine = await launchHarness(t);
  let geminiAnswers = false;
  const profile = await machine.browserProfile('profile-1', (origin) =>
    origin === 'https://gemini.google.com' && !geminiAnswers ? 'silent' : signedIn('owner')(origin));
  const desktop = await machine.desktop();
  const started = Date.now();
  await desktop.launch();
  const elapsed = Date.now() - started;

  const state = desktop.controller.getState();
  assert.equal(rows(state).filter((row) => row.endsWith(':connected')).length, 6, rows(state).join(' '));
  const partial = state.detectedAccounts?.find(({ outcome }) => outcome === 'partial');
  assert.match(partial?.detail ?? '', /^Some provider pages did not answer: https:\/\/gemini\.google\.com: /);
  assert.ok(elapsed < 10_000, `the silent origin costs one host wait (${elapsed} ms)`);
  assert.deepEqual(desktop.clock.pending(), [60_000]);
  assert.equal(profile.asked.length, 7, 'each origin is asked once; no saved account is identified again');

  geminiAnswers = true;
  await desktop.retryPasses();
  assert.deepEqual(profile.asked.slice(7), ['https://gemini.google.com'], 'a minute later only the silent origin');
  assert.equal(rows(desktop.controller.getState()).filter((row) => row.endsWith(':connected')).length, 7);
  assert.deepEqual(desktop.clock.pending(), []);
});

test('a serving profile none of whose pages answer is asked each origin once, and none of its saved accounts again',
  async (t) => {
    const machine = await launchHarness(t);
    let answers = true;
    const profile = await machine.browserProfile('profile-1', (origin) => !answers ? 'silent'
      : ['https://chatgpt.com', 'https://claude.ai'].includes(origin) ? signedIn('owner')(origin) : SIGNED_OUT);
    const desktop = await machine.desktop();
    await desktop.launch();
    assert.deepEqual(rows(desktop.controller.getState()), ['anthropic:connected', 'openai:connected']);
    profile.asked.length = 0;

    answers = false;
    await desktop.controller.connectDetectedAccounts();
    assert.equal(profile.asked.length, 7, profile.asked.join(' '));
    const state = desktop.controller.getState();
    assert.match(state.detectedAccounts?.find(({ outcome }) => outcome === 'partial')?.detail ?? '',
      /^Some provider pages did not answer: /);
    assert.deepEqual(rows(state), ['anthropic:needs_attention', 'extension:partial', 'openai:needs_attention'],
      'each saved account is observed from the answer its page gave this detection: none');
    assert.deepEqual(desktop.clock.pending(), [60_000]);
  });

test('a stale socket beside a serving profile is passed over, and an extension that goes away during identify '
  + 'leaves the page it was reading unread until its host serves again', async (t) => {
  const machine = await launchHarness(t);
  // A host that died without removing its socket leaves a socket file that accepts no connection.
  const stale = browserProfileSocketPath(bridgeSocketPath(machine.userDataDir), 'profile-0');
  await mkdir(dirname(stale), { recursive: true, mode: 0o700 });
  const dead = spawn(process.execPath, ['-e',
    'require("node:net").createServer().listen(process.argv[1], () => console.log("listening"))', stale]);
  await new Promise((resolve) => dead.stdout.once('data', resolve));
  dead.kill('SIGKILL');
  await new Promise((resolve) => dead.once('exit', resolve));

  await machine.browserProfile('profile-1', signedIn('one'));
  let disconnects = true;
  const answerTwo = (origin: string): PageAnswer =>
    origin === 'https://claude.ai' && disconnects ? 'disconnect' : signedIn('two')(origin);
  await machine.browserProfile('profile-2', answerTwo);
  const desktop = await machine.desktop();
  await desktop.launch();

  const state = desktop.controller.getState();
  const connected = state.connections?.connections.filter(({ status }) => status === 'connected') ?? [];
  assert.ok(connected.length >= 7, 'every account of the serving profile is connected');
  const partial = state.detectedAccounts?.find(({ outcome }) => outcome === 'partial');
  assert.match(partial?.detail ?? '', /^Some provider pages did not answer: https:\/\/claude\.ai: /);
  assert.deepEqual(desktop.clock.pending(), [60_000]);

  // Chrome starts the profile's host again once its extension is back.
  disconnects = false;
  await machine.browserProfile('profile-2', answerTwo);
  await desktop.retryPasses();
  assert.equal(desktop.controller.getState().connections?.connections
    .filter(({ status }) => status === 'connected').length, 14);
  assert.deepEqual(desktop.clock.pending(), []);
});

test('across two restarts each saved account stays saved once, and each launch observes it from that launch\'s '
  + 'identify alone', async (t) => {
  const machine = await launchHarness(t);
  const profile = await machine.browserProfile('profile-1', (origin) =>
    origin === 'https://chatgpt.com' ? signedIn('owner')(origin) : SIGNED_OUT);
  const desktop = await machine.desktop();
  await desktop.launch();
  const first = desktop.controller.getState().connections?.connections.map(({ connectionId }) => connectionId);
  assert.equal(first?.length, 1);

  for (const restart of [1, 2]) {
    await desktop.restart();
    await desktop.launch();
    const connections = desktop.controller.getState().connections?.connections ?? [];
    assert.deepEqual(connections.map(({ connectionId, status }) => [connectionId, status]),
      [[first![0], 'connected']], `restart ${restart}`);
  }
  assert.equal(profile.asked.length, 3 * 7, 'each launch asks each origin once and nothing more');
});

test('a detection at real size, two profiles of seven providers with every model menu, crosses every process '
  + 'boundary whole, and so do model notes at real size', async (t) => {
  const machine = await launchHarness(t);
  // Identify reads the model menu of the mode the page shows: the first of the provider's modes that has one.
  const shownMenu = (providerId: string) => Object.entries(REAL_SIZE_PROVIDERS[providerId] ?? {})
    .map(([mode, models]) => ({ mode, names: Object.keys(models).filter((model) => model !== 'provider_default') }))
    .find(({ mode, names }) => PROVIDER_MANIFEST[providerId]?.browserSurface?.modes[mode] && names.length > 0);
  for (const owner of ['one', 'two']) {
    await machine.browserProfile(`profile-${owner}`, (origin) => {
      const menu = shownMenu(ORIGINS[origin]!);
      return { ...account(owner, origin), models: menu ? { [menu.mode]: menu.names } : {} };
    }, { responseTimeoutMs: 5_000 });
  }
  const desktop = await machine.desktop();
  await desktop.launch();

  const state = desktop.controller.getState();
  assert.equal(rows(state).filter((row) => row.endsWith(':connected')).length, 14, rows(state).join(' '));
  const shown = state.connections!;
  const direct = await desktop.runtime().facade.read({
    requestId: 'request:direct', read: 'connection_status', params: {},
  }) as ReadResults['connection_status'];
  assert.equal(shown.targets.length, direct.targets.length, 'the renderer received every target');
  for (const connection of shown.connections) {
    const modes = new Set(shown.targets.map(({ identity }) => identity)
      .filter(({ accountBindingId }) => accountBindingId === connection.connectionId)
      .map(({ nativeModeId }) => nativeModeId));
    assert.deepEqual([...modes].sort(),
      Object.keys(PROVIDER_MANIFEST[connection.providerId]!.browserSurface!.modes).sort(), connection.providerId);
    const menu = shownMenu(connection.providerId);
    if (!menu || !PROVIDER_MANIFEST[connection.providerId]!.browserSurface!.selection.model) continue;
    const offered = new Set(shown.targets.map(({ identity }) => identity).filter(({ accountBindingId, nativeModeId }) =>
      accountBindingId === connection.connectionId && nativeModeId === menu.mode).map(({ modelId }) => modelId));
    for (const name of menu.names) {
      assert.ok(offered.has(offeredModelId(name)), `${connection.providerId} ${menu.mode} offers ${name}`);
    }
  }

  const { notes } = realSizeCatalog(2);
  await desktop.controller.editModelNotes(notes);
  await desktop.controller.saveModelNotes();
  assert.equal(desktop.controller.getState().error, undefined);
  assert.deepEqual(desktop.controller.getState().modelNotes?.notes, notes);
});

test('six minutes, then twenty-five hours, then sixty identical checks leave the same targets available and the '
  + 'policy where it was', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-14T09:00:00.000Z') });
  const machine = await launchHarness(t);
  await machine.browserProfile('profile-1', (origin) =>
    origin === 'https://claude.ai' ? signedIn('owner')(origin) : SIGNED_OUT);
  const desktop = await machine.desktop();
  await desktop.launch();
  const read = async () => {
    const status = await desktop.runtime().facade.read({
      requestId: `request:status:${Date.now()}:${Math.random()}`, read: 'connection_status', params: {},
    }) as ReadResults['connection_status'];
    const policy = await desktop.runtime().facade.read({
      requestId: `request:policy:${Date.now()}:${Math.random()}`, read: 'policy', params: {},
    });
    return {
      available: status.targets.filter(({ availability }) => availability === 'available')
        .map(({ identity }) => identity.targetId).sort(),
      policyRevision: policy.revision,
    };
  };
  const before = await read();
  assert.ok(before.available.length > 0);
  const [connection] = desktop.controller.getState().connections!.connections;

  t.mock.timers.setTime(Date.parse('2026-10-14T09:06:00.000Z'));
  assert.deepEqual(await read(), before, 'six minutes later');
  t.mock.timers.setTime(Date.parse('2026-10-15T10:06:00.000Z'));
  assert.deepEqual(await read(), before, 'twenty-five hours later');
  for (let check = 0; check < 60; check += 1) {
    t.mock.timers.setTime(Date.parse('2026-10-15T10:06:00.000Z') + (check + 1) * 60_000);
    const current = desktop.controller.getState().connections!.connections[0]!;
    await desktop.controller.checkConnection(current.connectionId);
    assert.equal(desktop.controller.getState().error, undefined, `check ${check + 1}`);
  }
  assert.deepEqual(await read(), before, 'after sixty identical checks');
  assert.equal(desktop.controller.getState().connections!.connections[0]!.connectionId, connection!.connectionId);
});

test('a task the app pauses for its owner says why in the headline the renderer reads', async (t) => {
  const machine = await launchHarness(t);
  const desktop = await machine.desktop();
  await desktop.launch();
  await desktop.controller.chooseWorkspace();
  await desktop.controller.createTask('Summarize the notes.', '.');
  const taskId = desktop.controller.getState().task!.taskId;
  // No planner is chosen, so the route pauses the task for its owner.
  for (let poll = 0; poll < 200 && desktop.controller.getState().task?.status !== 'paused'; poll += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await desktop.controller.selectTask(taskId);
  }
  const { headline } = desktop.controller.getState().task!.progress.summary;
  assert.equal(desktop.controller.getState().task!.progress.summary.phase, 'paused');
  assert.equal(headline, 'Task is paused: No planner is chosen for this task. Choose one in its Plan dialog.');
  // Pressing Pause on the paused task changes nothing about why it paused.
  await desktop.controller.changeTaskState('pause_task');
  await desktop.controller.selectTask(taskId);
  assert.equal(desktop.controller.getState().task!.progress.summary.headline, headline);
});

/**
 * `accountId`'s ChatGPT account in profile-1, saved signed in as the app saves it, with a policy that allows its chat
 * target and a workspace it takes part in. Returns that target and the policy.
 */
async function chatgptAccount(database: CoordinatorDatabase, workspaceRoot: string, accountId: string, at: string) {
  const identity = { method: 'browser', providerId: 'openai', browserProfileId: 'profile-1', accountId } as const;
  const bindingId = bindingIdOf(identity);
  await database.saveAccountBinding({ ...identity, bindingId, createdAt: at });
  await database.saveAccountObservation({ bindingId, observedAt: at, state: 'signed_in', models: {} });
  const { entry } = (await database.readTargets()).find(({ entry: { nativeModeId, modelId } }) =>
    nativeModeId === 'chat' && modelId === 'provider_default')!;
  const target: ResolvedTarget = {
    targetId: catalogTargetId(entry.surfaceId, 'provider_default'), surfaceId: entry.surfaceId,
    key: { providerId: 'openai', accountBindingId: bindingId, nativeModeId: 'chat', modelId: 'provider_default',
      effortId: 'provider_default' },
  };
  const policy = updatePolicyToggle(createDefaultPolicy(), target.key, true);
  await database.savePolicy(policy, 0, at);
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'ChatGPT',
    accountParticipation: [{ accountBindingId: bindingId, accountGroupId: 'openai-chat' }],
  }, at);
  return { target, policy };
}

/**
 * A task whose worker turn runs on `accountId`'s ChatGPT target in profile-1 (chatgptAccount), in a session of its own,
 * saved as the app saves it; with `ended`, the turn then failed and the task stopped, so nothing holds its session.
 * Returns the target and the policy.
 */
async function heldTurn(userDataDir: string, workspaceRoot: string, { accountId = 'owner', ended = false } = {}) {
  const at = new Date().toISOString();
  const database = await CoordinatorDatabase.open({ userDataDir });
  try {
    const { target, policy } = await chatgptAccount(database, workspaceRoot, accountId, at);
    const item = (queueItemId: string, kind: 'route' | 'send', state: 'done' | 'ready',
      payload: Record<string, unknown>) => ({
      queueItemId, taskId: 'task', kind, urgency: 1, availableAt: at, leaseOwner: null, leaseExpiresAt: null, state,
      payload, createdAt: at, updatedAt: at,
    });
    await database.createTask({
      ...taskAuthority(4), taskId: 'task', workspaceId: 'workspace', goal: 'Hold a turn', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 4, createdAt: at, updatedAt: at,
    }, { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'Hold a turn', createdAt: at }, {
      eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {},
      receivedAt: at,
    }, item('route', 'route', 'done', {}));
    await database.putSession('workspace', {
      sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: 'held-chat',
      observedModel: null, observedEffort: null, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: null, updatedAt: at,
    });
    await database.putAssignment({
      ...assignmentAuthority('held'), assignmentId: 'assignment', taskId: 'task', sessionId: 'session',
      objective: 'Hold', instructionRevision: 1, deliveryFingerprint: 'held',
      state: 'queued', createdAt: at, updatedAt: at,
    });
    await database.reserveDispatch({
      attempt: {
        attemptId: 'attempt', taskId: 'task', sessionId: 'session', transport: 'held', capacityPoolId: 'pool',
        policyRevision: 1, deliveryFingerprint: 'held', preparedAt: at, updatedAt: at, resultArtifactIds: [],
        state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
        request: createWorkerTurnRequest({
          agentFolder: '.',
          attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'Hold',
          instructions: [{ instructionId: 'instruction', revision: 1, text: 'Hold a turn',
            createdAt: '2026-11-04T00:00:00.000Z' }],
          inputArtifactIds: [], inputArtifactRevisions: {},
          taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
        }),
      },
      queueItem: item('send', 'send', 'ready', { attemptId: 'attempt' }),
    });
    const send = await database.claimNextQueue('seed', at, '2999-01-01T00:00:00.000Z');
    assert.equal(send?.kind, 'send');
    assert.equal((await database.beginAttemptSend('attempt', send!.queueItemId, at)).status, 'started');
    await database.updateAttempt('attempt', {
      state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' }, updatedAt: at,
    });
    await database.finishQueue(send!.queueItemId, 'done', at);
    if (ended) {
      await database.updateAttempt('attempt', {
        state: { delivery: 'acknowledged', turn: 'failed', artifact: 'not_expected' }, updatedAt: at,
      });
      const assignment = (await database.readAssignment('assignment'))!;
      await database.putAssignment({ ...assignment, state: 'failed', updatedAt: at });
      assert.equal(await database.stopTask({ ...(await database.readTask('task'))!, state: 'stopped', updatedAt: at }),
        true);
    }
    return { target, policy };
  } finally {
    database.close();
  }
}

test('saving a policy that denies a running turn\'s target, asking to cancel it, has its cancel sent with no other '
  + 'trigger', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-launch-cancel-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-launch-cancel-workspace-'));
  const { target, policy } = await heldTurn(userDataDir, workspaceRoot);
  const cancels: string[] = [];
  // The worker's page keeps its turn running until it is cancelled.
  const held: NativeAdapter = {
    target, transportId: 'held', capacityPoolId: 'pool',
    capabilities: () => defineAdapterCapabilities({}),
    identify: async () => ({
      observed: { accountAlias: null, nativeModeId: 'chat', modelId: 'provider_default', effortId: 'provider_default' },
      nativeLocator: 'held-chat', evidence: 'control_observed',
    }),
    create: async () => { throw new Error('the held chat is never created again'); },
    attach: async () => {},
    submit: async () => { throw new Error('the held turn is never sent again'); },
    observe: async (_locator, { attemptId }) => ({
      attemptId, state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
      attemptStartedAtMs: Date.now(),
    }),
    collect: async () => { throw new Error('the held turn has nothing to collect'); },
    cancel: async (_locator, attemptId) => {
      cancels.push(attemptId);
      return { status: 'acknowledged', detail: 'cancelled' };
    },
  };
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    fakeProviderEnabled: false,
    providers: testProviders({
      endpointResolver: {
        resolve: async (resolved) => resolved.targetId === target.targetId ? held
          : { status: 'unknown', operation: 'open', detail: 'only the held worker is served in this test' },
      },
    }),
  });
  t.after(async () => {
    await runtime.close();
    await Promise.all([
      rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
    ]);
  });
  await runtime.internal({ kind: 'run_until_idle' });
  assert.deepEqual(cancels, [], 'the running turn is held, not cancelled, before the policy changes');

  const denying = JSON.stringify(updatePolicyToggle(policy, target.key, false), null, 2);
  const preview = await runtime.facade.read({
    requestId: 'request:preview', read: 'policy_preview', params: { policyJson: denying },
  });
  assert.deepEqual(preview.affectedActiveSessionIds, ['session']);
  const saved = await runtime.facade.command({
    requestId: 'request:save', command: 'save_policy', expectedRevision: preview.revision,
    payload: { policyJson: denying, cancelAffectedActiveTurns: true },
  });
  assert.deepEqual(saved.cancellationResults, [{ sessionId: 'session', status: 'queued' }]);
  // The held turn's next read is a minute away; only the drain after the command can send the cancel sooner.
  for (const deadline = Date.now() + 5_000; cancels.length === 0 && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(cancels, ['attempt']);
});

test('two tasks on one account, at one native turn and at two, wait for a router turn that runs for minutes without '
  + 'spending a turn, adding a routing run per wait or asking the owner', async (t) => {
  for (const cap of [1, 2]) {
    await t.test(`at most ${cap} native turns`, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-14T09:00:00.000Z') });
      const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-launch-shared-'));
      const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-launch-shared-workspace-'));
      const seeding = await CoordinatorDatabase.open({ userDataDir });
      const { target, policy } = await chatgptAccount(seeding, workspaceRoot, 'owner', new Date().toISOString());
      const capped = structuredClone(policy);
      capped.router.planner = target.key;
      capped.autonomy.max_parallel_native_turns = cap;
      await seeding.savePolicy(capped, 1, new Date().toISOString());
      seeding.close();
      // Each task's router chat is its own conversation; the first router turn runs until `ended`.
      let chats = 0;
      let submissions = 0;
      let ended = false;
      const turn = (attemptId: string, finished: boolean) => ({ attemptId, attemptStartedAtMs: 1, state: {
        delivery: 'acknowledged', turn: finished ? 'completed' : 'running', artifact: 'not_expected',
      } as const });
      const router: NativeAdapter = {
        target, transportId: 'router', capacityPoolId: 'pool', capabilities: () => defineAdapterCapabilities({}),
        identify: async (locator) => ({
          observed: { accountAlias: null, nativeModeId: 'chat', modelId: 'provider_default',
            effortId: 'provider_default' },
          nativeLocator: locator ?? null, evidence: 'control_observed',
        }),
        create: async () => ({ locator: `router-chat-${++chats}` }),
        attach: async () => {},
        submit: async (_locator, { attemptId }) => { submissions += 1; return turn(attemptId, false); },
        observe: async (_locator, { attemptId }) => turn(attemptId, ended || submissions > 1),
        collect: async () => ({ provenance: 'native_write', reply: JSON.stringify({
          version: 1, kind: 'finish', answer: 'done', artifactIds: [], limitations: [],
        }) }),
        cancel: async () => ({ status: 'unsupported', detail: 'the router turn runs on' }),
      };
      let database: CoordinatorDatabase | undefined;
      const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
        fakeProviderEnabled: false,
        providers: (opened) => {
          database = opened;
          return testProviders({ endpointResolver: { resolve: async () => router } })();
        },
      });
      t.after(async () => {
        await runtime.close();
        await Promise.all([
          rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
        ]);
      });
      const create = async (goal: string) => {
        const { revision } = await runtime.facade.read({ requestId: `request:bootstrap:${goal}`, read: 'bootstrap',
          params: {} });
        return (await runtime.facade.command({ requestId: `request:create:${goal}`, command: 'create_task',
          expectedRevision: revision, payload: { workspaceId: 'workspace', goal, agentFolder: '.' } })).taskId;
      };
      const drain = () => runtime.internal({ kind: 'run_until_idle' });
      const first = await create('Route me.');
      await drain();
      const second = await create('Route me too.');
      let drained = await drain();
      const started = Date.now();
      while (drained.nextWakeAt && Date.parse(drained.nextWakeAt) - started < 5 * 60_000) {
        t.mock.timers.setTime(Math.max(Date.now(), Date.parse(drained.nextWakeAt)));
        drained = await drain();
      }
      assert.ok(Date.now() - started > 4 * 60_000, 'the first router turn has run for minutes');

      const waiting = (await database!.readTask(second))!;
      assert.equal(waiting.state, 'active', 'the owner is not asked about capacity');
      assert.equal(waiting.remainingTurnBudget, waiting.planningPreferences.maxNativeTurns, 'waiting spends no turn');
      assert.equal(submissions, 1, 'the second router waits for the first');
      // At one turn the route waits for the cap, before its routing run begins; at two its run begins and its open waits
      // for the router's pool, which the first router turn holds, in that one routing run.
      assert.deepEqual((await database!.listRoutingRuns(second)).map(({ state }) => state),
        cap === 1 ? [] : ['running'], 'no routing run is added per wait');

      ended = true;
      for (let round = 0; round < 20 && drained.nextWakeAt; round += 1) {
        t.mock.timers.setTime(Math.max(Date.now(), Date.parse(drained.nextWakeAt)));
        drained = await drain();
      }
      assert.equal((await database!.readTask(first))?.state, 'completed');
      assert.equal((await database!.readTask(second))?.state, 'completed');
    });
  }
});

test('a session release asked while no browser host serves is delivered once the profile\'s host serves again',
  async (t) => {
    const machine = await launchHarness(t);
    await heldTurn(machine.userDataDir, machine.workspaceRoot, { accountId: 'owner@openai.test', ended: true });
    const desktop = await machine.desktop();
    // The release is asked at once and refused: no host serves the profile.
    const refused = await desktop.runtime().internal({ kind: 'run_until_idle' });
    assert.ok(refused.pending > 0 && refused.nextWakeAt !== null, 'the refused release waits to be asked again');

    const profile = await machine.browserProfile('profile-1', signedIn('owner'));
    for (const deadline = Date.now() + 20_000; profile.released.length === 0 && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(profile.released.length, 1, 'the release is asked again until the host takes it, once');
    assert.match(profile.released[0]!, /^session:/, 'it names the session\'s claim');
    assert.equal((await desktop.runtime().internal({ kind: 'run_until_idle' })).pending, 0, 'nothing is left to ask');
  });
