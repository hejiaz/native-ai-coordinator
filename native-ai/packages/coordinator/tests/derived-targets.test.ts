import { manifestAccountGroup } from '@native-ai/endpoint';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { defineAdapterCapabilities, NativeAccountUnusableError, type NativeAdapter } from '@native-ai/endpoint';
import { createNativeBridgeEndpointComposition } from '@native-ai/endpoint/native-bridge';
import { deriveTargets } from '@native-ai/endpoint/targets';
import { SEED_MODEL_NOTES, taskPlanningPreferencesFromPolicy, validatePolicy } from '@native-ai/policy';
import { renderDelta, renderFullBrief, type RouterInput } from '@native-ai/routing';
import {
  catalogTargetId, everyOperation, PENDING_NATIVE_LOCATOR, type AccountBindingRecord, type AccountObservationRecord, type AttemptRecord,
  type ResolvedTarget, type SurfaceKey,
} from '@native-ai/shared';

import { CoordinatorDatabase, CoordinatorService, type AccountObserver } from '../src/index.ts';
import { browserBinding, clientBinding } from './account-observer-support.ts';
import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { policy as basePolicy } from './database-test-support.ts';
import {
  askUserDecision, sendDecision, FakeClock, FakeEndpoint, finishDecision, SequentialIds,
} from './service-test-support.ts';

const AT = '2026-10-13T00:00:00.000Z';
const CHECKED_AT = '2026-10-13T00:01:00.000Z';
const binding = browserBinding();
const signedIn: AccountObservationRecord = {
  bindingId: binding.bindingId, observedAt: CHECKED_AT, state: 'signed_in', models: {},
};
/** A browser account of another provider. */
const other = browserBinding('d@e.f', AT, 'google');

async function openDatabase(t: TestContext): Promise<{ database: CoordinatorDatabase; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-derived-targets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  return { database, root };
}

/** A saved browser account's chat mode at `modelId` (its default model by default) and its default effort. */
async function chatTarget(
  database: CoordinatorDatabase, account = binding, modelId = 'provider_default',
): Promise<ResolvedTarget> {
  const { entry } = (await database.readTargets()).find(({ entry: candidate }) =>
    candidate.accountBindingId === account.bindingId && candidate.nativeModeId === 'chat' &&
    candidate.modelId === modelId)!;
  return {
    targetId: catalogTargetId(entry.surfaceId, 'provider_default'), surfaceId: entry.surfaceId,
    key: {
      providerId: entry.providerId, accountBindingId: entry.accountBindingId, nativeModeId: entry.nativeModeId,
      modelId: entry.modelId, effortId: 'provider_default',
    },
  };
}

/**
 * A policy that permits exactly the chat mode at its defaults of each of `accounts`, each of its own provider, with the
 * first account's chat as the planner.
 */
function chatPolicy(...accounts: AccountBindingRecord[]) {
  const chat = { enabled: true, modes: { chat: { enabled: true, models: {
    provider_default: { enabled: true, efforts: { provider_default: true } },
  } } } };
  const permitted = accounts.length > 0 ? accounts : [binding];
  return validatePolicy({
    ...basePolicy(),
    providers: Object.fromEntries(permitted.map(({ providerId, bindingId }) =>
      [providerId, { accounts: { [bindingId]: chat } }])),
    router: { planner: chatKey(permitted[0]), reuse_session: true },
  });
}

/** Saves `account` with its latest check finding it signed in, or signed out. */
async function saveChecked(
  database: CoordinatorDatabase, account: AccountBindingRecord, state: 'signed_in' | 'signed_out' = 'signed_in',
): Promise<void> {
  await database.saveAccountBinding(account);
  await database.saveAccountObservation({ ...signedIn, bindingId: account.bindingId,
    ...state === 'signed_out' ? { state, reason: 'the page asks to log in' } : {} });
}

/**
 * Plans one task in a workspace that lets exactly `listed` participate, with `planner` as the task's own planner when
 * given; returns each input the router was asked with and each reason routing was blocked.
 */
async function planIn(
  database: CoordinatorDatabase, root: string, listed: readonly AccountBindingRecord[], checkFirst?: AccountObserver,
  planner?: SurfaceKey,
) {
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const routed: RouterInput[] = [];
  const blocked: string[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => { routed.push(structuredClone(input)); return askUserDecision('which?'); } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'derived-targets',
    ...checkFirst && { accountObserver: checkFirst },
  });
  service.subscribe((event) => { if (event.type === 'routing_blocked') blocked.push(event.detail ?? ''); });
  await service.start();
  if (checkFirst) await service.checkAccounts();
  await service.addWorkspace({
    workspaceId: 'workspace', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: listed.map(binding => ({ accountBindingId: binding.bindingId, accountGroupId:
      manifestAccountGroup(binding.providerId, binding.method === 'browser' ? 'chat' : 'coding_agent').id })),
  });
  const saved = (await database.readPolicy())!.policy;
  const { taskId } = await service.createTask({
    workspaceId: 'workspace', goal: 'plan over derived targets', agentFolder: '.',
    ...planner && { planningPreferences: { ...taskPlanningPreferencesFromPolicy(saved), planner } } });
  await service.runUntilIdle();
  return { routed, blocked, service, taskId };
}

/** The exact key of `account`'s chat mode at its defaults. */
const chatKey = (account = binding): SurfaceKey => ({
  providerId: account.providerId, accountBindingId: account.bindingId, nativeModeId: 'chat',
  modelId: 'provider_default', effortId: 'provider_default',
});

/** `chatPolicy(...accounts)` with `planner` as the planner the user set in Settings. */
function withPlanner(planner: SurfaceKey | null, ...accounts: AccountBindingRecord[]) {
  return validatePolicy({ ...chatPolicy(...accounts), router: { planner, reuse_session: true } });
}

const NO_PLANNER = 'No planner is chosen for this task. Choose one in its Plan dialog.';

test('a task plans only once a planner is chosen: with none, it pauses saying where to choose, asking no router',
  async (t) => {
    const { database, root } = await openDatabase(t);
    await saveChecked(database, binding);
    await database.savePolicy(withPlanner(null), 0);

    const { routed, blocked } = await planIn(database, root, [binding]);
    assert.deepEqual(routed, []);
    assert.deepEqual(blocked, [NO_PLANNER]);
  });

test('a task started with no planner keeps none once Settings sets one, so its pause names only its Plan dialog',
  async (t) => {
    const { database, root } = await openDatabase(t);
    await saveChecked(database, binding);
    await database.savePolicy(withPlanner(null), 0);
    const { routed, blocked, service, taskId } = await planIn(database, root, [binding]);

    await database.savePolicy(withPlanner(chatKey()), 1);
    await service.resumeTask(taskId);
    await service.runUntilIdle();
    assert.deepEqual(routed, [], 'the planner set in Settings is the one new tasks start with');
    assert.deepEqual(blocked, [NO_PLANNER, NO_PLANNER]);
  });

test('the router is told the user\'s preference for continuing a session that holds the context', async (t) => {
  for (const prefer of [true, false]) {
    const { database, root } = await openDatabase(t);
    await saveChecked(database, binding);
    const saved = structuredClone(chatPolicy());
    saved.efficiency.prefer_suitable_existing_session = prefer;
    await database.savePolicy(validatePolicy(saved), 0);

    const { routed } = await planIn(database, root, [binding]);
    assert.equal(routed[0]?.preferExistingSession, prefer);
  }
});

test('the planner a task sets for itself plans it, in place of the one in Settings', async (t) => {
  const { database, root } = await openDatabase(t);
  await saveChecked(database, binding);
  await database.savePolicy(withPlanner(null), 0);

  const { routed, blocked } = await planIn(database, root, [binding], undefined, chatKey());
  assert.deepEqual(blocked, []);
  assert.equal(routed.length, 1);
});

test('a chosen planner that cannot plan pauses the task saying so, and no other chat plans in its place', async (t) => {
  const { database, root } = await openDatabase(t);
  await saveChecked(database, binding);
  // The account's Work mode, allowed beside its chat: no Work mode plans.
  const permitted = structuredClone(withPlanner({ ...chatKey(binding), nativeModeId: 'work' }));
  permitted.providers.openai!.accounts[binding.bindingId]!.modes.work = { enabled: true,
    models: { provider_default: { enabled: true, efforts: { provider_default: true } } } };
  await database.savePolicy(validatePolicy(permitted), 0);

  const { routed, blocked } = await planIn(database, root, [binding]);
  assert.deepEqual(routed, [], 'the signed-in chat does not stand in');
  assert.deepEqual(blocked, ['The planner openai/work/provider_default/provider_default is not a chat or official ' +
    'client that can plan.']);
});

test('the targets are those every saved account offers by its package and its latest observation', async (t) => {
  const { database } = await openDatabase(t);
  assert.deepEqual(await database.readTargets(), []);
  await database.saveAccountBinding(binding);

  const unchecked = await database.readTargets();
  assert.deepEqual(unchecked, deriveTargets(binding, null, { modelNotes: SEED_MODEL_NOTES }));
  assert.ok(unchecked.length > 0 && unchecked.every(({ unavailable }) => unavailable !== undefined),
    'not available until checked');

  const observation = { ...signedIn, models: { chat: [{ model: 'GPT-5.6 Sol' }] } };
  await database.saveAccountObservation(observation);
  const checked = await database.readTargets();
  assert.deepEqual(checked, deriveTargets(binding, observation, { modelNotes: SEED_MODEL_NOTES }));
  assert.ok(checked.every(({ unavailable }) => unavailable === undefined));
  const work = checked.find(({ entry }) => entry.nativeModeId === 'work');
  assert.ok(work, 'the native Work identity remains offered');
  assert.ok(checked.some(({ entry }) => entry.modelId === 'gpt-5-6-sol'), 'the observed model is offered');

  await database.removeAccountBinding(binding.bindingId);
  assert.deepEqual(await database.readTargets(), []);
});

test('readTargets still offers chat/gpt-5-6-sol after an unread check', async (t) => {
  const { database } = await openDatabase(t);
  await database.saveAccountBinding(binding);
  await database.saveAccountObservation({ ...signedIn, models: { chat: [{ model: 'GPT-5.6 Sol' }] } });
  await database.saveAccountObservation({ ...signedIn, models: { chat: { unread: 'the model menu did not open' } } });

  assert.ok((await database.readTargets()).some(({ entry, unavailable }) =>
    unavailable === undefined && entry.nativeModeId === 'chat' && entry.modelId === 'gpt-5-6-sol'));
});

test('every target an account offers names that account first', async (t) => {
  const { database } = await openDatabase(t);
  await saveChecked(database, binding);
  await database.saveAccountBinding(clientBinding());
  const targets = await database.readTargets();
  assert.deepEqual([...new Set(targets.map(({ entry }) => entry.accountBindingId))].sort(),
    [binding.bindingId, clientBinding().bindingId].sort());
  for (const { entry } of targets) {
    for (const effortId of entry.effortIds) {
      assert.ok(catalogTargetId(entry.surfaceId, effortId).startsWith(`${entry.accountBindingId}/`), entry.surfaceId);
    }
  }
});

test('each target carries its provider package\'s integration maturity, never a stored one', () => {
  const client = deriveTargets(clientBinding(), null, { modelNotes: SEED_MODEL_NOTES });
  assert.ok(client.length > 0);
  assert.deepEqual([...new Set(client.map(({ entry }) => entry.maturity))], ['experimental'],
    'an official client integration is experimental');
  const browser = deriveTargets(binding, null, { modelNotes: SEED_MODEL_NOTES });
  assert.ok(browser.length > 0);
  assert.deepEqual([...new Set(browser.map(({ entry }) => entry.maturity))], [undefined],
    'a browser integration declares none');
});

/** A worker turn reserved in a saved, signed-in browser account's chat session, its send queued. */
async function reservedWorkerTurn(t: TestContext, models: AccountObservationRecord['models'] = {}) {
  const { database } = await openDatabase(t);
  await database.saveAccountBinding(binding);
  await database.saveAccountObservation({ ...signedIn, models });
  await database.savePolicy(chatPolicy(), 0, AT);
  const target = await chatTarget(database);
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Test',
    accountParticipation: [{ accountBindingId: binding.bindingId, accountGroupId: 'openai-chat' }],
  }, AT);
  await database.createTask(
    { ...taskAuthority(2), taskId: 'task', workspaceId: 'workspace', goal: 'task', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 2, createdAt: AT, updatedAt: AT },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'task', createdAt: AT },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction',
      payload: {}, receivedAt: AT },
    { queueItemId: 'route', taskId: 'task', kind: 'route', urgency: 1, availableAt: AT, leaseOwner: null,
      leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT },
  );
  await database.putSession('workspace', {
    sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target,
    nativeLocator: 'session', observedModel: null, observedEffort: null, evidence: 'control_observed',
    workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: 'controller',
    updatedAt: AT,
  });
  await database.putAssignment({
    ...assignmentAuthority('a'), assignmentId: 'assignment', taskId: 'task', sessionId: 'session', objective: 'a',
    instructionRevision: 1, deliveryFingerprint: 'fingerprint', state: 'queued',
    createdAt: AT, updatedAt: AT,
  });
  const attempt: AttemptRecord = {
    attemptId: 'attempt', taskId: 'task', sessionId: 'session',
    request: workerRequest({
      attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'a',
    }),
    transport: 'browser', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'fingerprint',
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
    preparedAt: AT, updatedAt: AT, resultArtifactIds: [],
  };
  await database.reserveDispatch({
    attempt, queueItem: { queueItemId: 'send', taskId: 'task', kind: 'send', urgency: 1, availableAt: AT, leaseOwner: null,
      leaseExpiresAt: null, state: 'ready', payload: { attemptId: 'attempt' }, createdAt: AT, updatedAt: AT },
  });
  return { database, target };
}

test('a worker turn is sent only while its account\'s latest check finds it signed in', async (t) => {
  for (const [state, expected] of [['signed_in', 'started'], ['signed_out', 'rejected']] as const) {
    await t.test(state, async (t) => {
      const { database } = await reservedWorkerTurn(t);
      await database.claimNextQueue('test', AT, '2999-01-01T00:00:00.000Z');
      await database.saveAccountObservation(state === 'signed_in' ? signedIn
        : { ...signedIn, state: 'signed_out', reason: 'the page asks to log in' });

      const result = await database.beginAttemptSend('attempt', 'send', CHECKED_AT);
      assert.equal(result.status, expected);
      if (result.status === 'rejected') assert.match(result.reason, /not available now/);
    });
  }
});

const ANOTHER = { state: 'signed_out', reason: 'Another account is signed in at chatgpt.com.' } as const;
const OPERATIONS = ['create', 'preflight', 'submit', 'observe', 'collect'] as const;

/**
 * An adapter for `target` whose `finding` operation finds another account signed in; each operation before it
 * succeeds, and a turn reads as completed when observed.
 */
function anotherAccountAt(
  target: ResolvedTarget, finding: typeof OPERATIONS[number] | 'none',
  failure: () => Error = () => new NativeAccountUnusableError(ANOTHER, 'account_changed'),
): NativeAdapter {
  const step = async <T>(operation: typeof OPERATIONS[number], value: T): Promise<T> => {
    if (operation === finding) throw failure();
    assert.ok(finding === 'none' || OPERATIONS.indexOf(operation) < OPERATIONS.indexOf(finding),
      `${operation} runs only before ${finding}`);
    return value;
  };
  const state = { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' } as const;
  return {
    target, transportId: 'browser', capacityPoolId: 'pool',
    capabilities: () => defineAdapterCapabilities({}),
    identify: async (locator) => ({
      nativeLocator: locator ?? null, evidence: 'control_observed',
      observed: { nativeModeId: target.key.nativeModeId, accountAlias: null, modelId: null, effortId: null },
    }),
    create: async () => step('create', { locator: PENDING_NATIVE_LOCATOR }),
    attach: async () => {},
    preflight: async () => step('preflight', undefined),
    submit: async (_locator, { attemptId }) => step('submit', {
      attemptId, state: { ...state, turn: 'running' as const }, attemptStartedAtMs: 1,
    }),
    observe: async (_locator, { attemptId }) => step('observe', { attemptId, state, attemptStartedAtMs: 1 }),
    collect: async () => step('collect', { provenance: 'native_export_to_local' as const, reply: 'done' }),
    cancel: async () => ({ status: 'unsupported', detail: 'no cancel' }),
  };
}

test('a turn that finds another account signed in makes that its account\'s latest observation, with its models',
  async (t) => {
    for (const finding of OPERATIONS.slice(1)) {
      await t.test(finding, async (t) => {
        const models = { chat: [{ model: 'GPT-5.6 Sol' }] };
        const { database, target } = await reservedWorkerTurn(t, models);
        const service = new CoordinatorService({
          database, endpointResolver: { resolve: async () => anotherAccountAt(target, finding) },
          router: { decide: async () => finishDecision() },
          clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'another-account',
        });
        await service.start();
        await service.runUntilIdle();

        const observation = await database.readAccountObservation(binding.bindingId);
        assert.deepEqual({ ...observation, observedAt: undefined },
          { bindingId: binding.bindingId, ...ANOTHER, models, observedAt: undefined });
        assert.ok((await database.readTargets()).every(({ unavailable }) => unavailable !== undefined),
          'planning stops offering the account until a check finds it again');
        assert.equal((await database.readAttempt('attempt'))?.state.delivery === 'failed',
          finding === 'preflight' || finding === 'submit', 'only a turn that was never sent fails as unsent');
      });
    }
  });

test('a turn its client failed at a sign-in gate leaves its account\'s signed-in observation, is classified, and its ' +
  'task routes again', async (t) => {
  const models = { chat: [{ model: 'GPT-5.6 Sol' }] };
  const { database, target } = await reservedWorkerTurn(t, models);
  const gate = { state: 'signed_out', reason: 'The client asks to sign in again.' } as const;
  const adapter = anotherAccountAt(target, 'observe');
  // Whatever else a failed turn carries, its text answers nothing about the account: only the check does.
  const failed = {
    state: { delivery: 'failed', turn: 'failed', artifact: 'not_expected' } as const,
    detail: gate.reason, accountAnswer: gate, classification: 'authentication' as const,
  };
  adapter.observe = async (_locator, { attemptId }) => ({ attemptId, attemptStartedAtMs: 1, ...failed });
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => adapter },
    router: { decide: async () => finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'sign-in-gate',
  });
  await service.start();
  await service.runUntilIdle();

  assert.deepEqual(await database.readAccountObservation(binding.bindingId), { ...signedIn, models });
  assert.deepEqual((await database.listOutcomes('task')).map(({ conciseFinding, failureClassification }) =>
    [conciseFinding, failureClassification]), [[gate.reason, 'authentication']]);
  assert.equal((await database.listRoutingRuns('task')).length, 1, 'the task routes again');
});

test('a prepare or submit that finds another account pressed nothing: its turn fails unsent, classified, and routes ' +
  'again', async (t) => {
  for (const finding of ['preflight', 'submit'] as const) {
    await t.test(finding, async (t) => {
      const { database, target } = await reservedWorkerTurn(t, { chat: [{ model: 'GPT-5.6 Sol' }] });
      const service = new CoordinatorService({
        database, endpointResolver: { resolve: async () => anotherAccountAt(target, finding) },
        router: { decide: async () => finishDecision() },
        clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'another-account-send',
      });
      await service.start();
      await service.runUntilIdle();

      const attempt = await database.readAttempt('attempt');
      assert.deepEqual([attempt?.state.delivery, attempt?.state.turn], ['failed', 'failed'], 'it reached nothing');
      assert.deepEqual((await database.listOutcomes('task')).map(({ conciseFinding, failureClassification }) =>
        [conciseFinding, failureClassification]), [[ANOTHER.reason, 'account_changed']]);
      assert.equal((await database.listRoutingRuns('task')).length, 1, 'the task routes again, without the account');
      assert.deepEqual((await database.listEvents('task')).filter(({ type }) => type === 'operation_failed'), []);
    });
  }
});

test('an open or a send that finds another account ends its step the same way: the answer is the account\'s latest ' +
  'observation, the step is blocked with it as its line, and the task routes again without a pause', async (t) => {
  for (const finding of ['create', 'preflight'] as const) {
    await t.test(finding, async (t) => {
      const { database, root } = await openDatabase(t);
      await saveChecked(database, binding);
      await saveChecked(database, other);
      // The planner is the other provider's chat, so the task can route again once this account is not offered.
      const chat = chatPolicy(other, binding);
      await database.savePolicy(
        validatePolicy({ ...chat, autonomy: { ...chat.autonomy, max_retries_per_attempt: 2 } }), 0);
      const target = await chatTarget(database);
      const workspaceDir = join(root, 'workspace');
      await mkdir(workspaceDir);
      let creates = 0;
      const routed: RouterInput[] = [];
      const service = new CoordinatorService({
        database, endpointResolver: { resolve: async () => {
          const adapter = anotherAccountAt(target, finding);
          const create = adapter.create.bind(adapter);
          return { ...adapter, create: () => { creates++; return create(); } };
        } },
        router: { decide: async (input) => {
          routed.push(structuredClone(input));
          return routed.length === 1
            ? sendDecision({
              kind: 'create_assignment', targetId: target.targetId, objective: 'a', artifactIds: [],
            }, input)
            : finishDecision();
        } },
        clock: new FakeClock(), ids: new SequentialIds(), instanceId: `another-account-${finding}`,
      });
      await service.start();
      await service.addWorkspace({
        workspaceId: 'workspace', rootPath: workspaceDir, displayName: 'Test',
        accountParticipation: [binding, other].map(({ bindingId, providerId }) =>
          ({ accountBindingId: bindingId, accountGroupId: manifestAccountGroup(providerId, 'chat').id })),
      });
      const retried: string[] = [];
      const changed: string[] = [];
      service.subscribe(({ type, detail }) => {
        if (type === 'operation_retrying') retried.push(detail ?? '');
        if (type === 'configuration_changed') changed.push(detail ?? '');
      });
      const task = await service.createTask({ workspaceId: 'workspace', goal: 'open a chat', agentFolder: '.' });
      await service.runUntilIdle();

      assert.deepEqual({ ...await database.readAccountObservation(binding.bindingId), observedAt: undefined },
        { bindingId: binding.bindingId, ...ANOTHER, models: {}, observedAt: undefined });
      assert.deepEqual([creates, retried], [1, []], 'an account answer is not retried, whatever retries the policy allows');
      if (finding === 'create') {
        const [opened] = await database.listSessions('workspace');
        assert.deepEqual([opened?.state, opened?.nativeLocator], ['disconnected', null], 'the create made nothing');
        assert.deepEqual(changed, [ANOTHER.reason], 'the app is told the account the open was planned on changed');
      }
      assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), [],
        'nothing pauses the task for the owner');
      assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked'],
        'no step waits for Resume');
      assert.equal(routed.length, 2, 'the task routes again');
      assert.ok(!routed[1]!.eligible.some(({ targetId }) => targetId === target.targetId),
        'the account is no longer offered');
      const lines = renderFullBrief(routed[1]!, SEED_MODEL_NOTES).text.split('\n');
      assert.ok(lines.some((line) => line.includes('step-1') && line.includes(ANOTHER.reason)), lines.join('\n'));
      assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    });
  }
});

/**
 * What the browser adapter for `target` throws when its bridge answers a prepare that a pinned model is no longer
 * offered, its menu listing `offeredModels`: the real adapter, reading the answer's checked failure field.
 */
async function modelGoneThroughBridge(
  target: ResolvedTarget, offeredModels: Record<string, string[]>,
): Promise<Error> {
  const surface = {
    target, capacityPoolId: 'pool', source: 'maintainer_experiment' as const,
    grant: { surfaceKey: target.key, providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1',
      accountId: 'a@b.c' },
    operations: everyOperation(() => ({ support: 'supported' as const, evidence: 'maintainer_experiment' as const })),
  };
  const answer = {
    status: 'unknown', stage: 'model_gone', sent: false, offeredModels,
    detail: 'browser operation could not be verified: model selection could not be verified (menu step: model ' +
      '"GPT-5.5" is no longer offered: its menu lists "GPT-5.6 Sol", "GPT-5.6 Pro")',
  } as const;
  // The bridge's answer reaches the adapter as the page gave it.
  const { endpointResolver } = createNativeBridgeEndpointComposition(async () => surface,
    () => ({ invoke: async () => answer as never }));
  const adapter = await endpointResolver.resolve(target,
    { workspaceRoot: '/tmp/workspace', additionalWorkspaceRoots: [], sessionId: 'session-bridge' }) as NativeAdapter;
  const request = workerRequest({ attemptId: 'a', taskId: 't', assignmentId: 's', instructionRevision: 1,
    objective: 'a' });
  return adapter.preflight!('https://chatgpt.com/c/conversation-1', request).then(
    () => assert.fail('the prepare answered'), (error: Error) => error);
}

// A step whose pinned model its page no longer offers made nothing; the models its menu listed are that account mode's
// latest observation, so the next route offers the current names (owner, 2026-11-24). The renamed model is never taken
// for the pinned one: the step is blocked naming model_gone, the turn is never sent, and the task routes again.
test('a pinned model its menu no longer offers makes what the menu listed that mode\'s models; the step is blocked ' +
  'naming model_gone, nothing is sent, and the task routes again over the fresh names', async (t) => {
  for (const finding of ['create', 'preflight'] as const) {
    await t.test(finding, async (t) => {
      const { database, root } = await openDatabase(t);
      await database.saveAccountBinding(binding);
      const work = [{ model: 'GPT-5.5 Thinking' }];
      await database.saveAccountObservation({ ...signedIn,
        models: { chat: [{ model: 'GPT-5.5' }], deep_research: [{ model: 'GPT-5.5' }], work } });
      const chat = { enabled: true, modes: { chat: { enabled: true, models: Object.fromEntries(
        ['provider_default', 'gpt-5-5', 'gpt-5-6-sol', 'gpt-5-6-pro'].map((model) =>
          [model, { enabled: true, efforts: { provider_default: true } }])) } } };
      await database.savePolicy(validatePolicy({
        ...basePolicy(), providers: { openai: { accounts: { [binding.bindingId]: chat } } },
        router: { planner: chatKey(binding), reuse_session: true },
      }), 0);
      const pinned = await chatTarget(database, binding, 'gpt-5-5');
      // The menu's names, for each mode they are offered in, as a check would read that menu.
      const listed = ['GPT-5.6 Sol', 'GPT-5.6 Pro'];
      const gone = await modelGoneThroughBridge(pinned, { chat: listed, deep_research: listed });
      const workspaceDir = join(root, 'workspace');
      await mkdir(workspaceDir);
      const calls = { create: 0, preflight: 0, submit: 0 };
      const routed: RouterInput[] = [];
      const routedWhile: (string | undefined)[] = [];
      let taskId = '';
      const service = new CoordinatorService({
        database, endpointResolver: { resolve: async (target) => {
          // Only the pinned model is gone; any other model of the account works.
          const isPinned = target.targetId === pinned.targetId;
          const adapter = anotherAccountAt(target, isPinned ? finding : 'none', () => gone);
          const counted = <A extends unknown[], R>(name: keyof typeof calls, run: (...args: A) => R) =>
            (...args: A) => {
              if (isPinned) calls[name]++;
              return run(...args);
            };
          return { ...adapter, create: counted('create', adapter.create.bind(adapter)),
            preflight: counted('preflight', adapter.preflight!.bind(adapter)),
            submit: counted('submit', adapter.submit.bind(adapter)) };
        } },
        router: { decide: async (input) => {
          routed.push(structuredClone(input));
          routedWhile.push((await database.readTask(taskId))?.state);
          return routed.length === 1
            ? sendDecision({ kind: 'create_assignment', targetId: pinned.targetId, objective: 'a', artifactIds: [] },
              input)
            : finishDecision();
        } },
        clock: new FakeClock(), ids: new SequentialIds(), instanceId: `model-gone-${finding}`,
      });
      await service.start();
      await service.addWorkspace({
        workspaceId: 'workspace', rootPath: workspaceDir, displayName: 'Test',
        accountParticipation: [{ accountBindingId: binding.bindingId,
          accountGroupId: manifestAccountGroup(binding.providerId, 'chat').id }],
      });
      const task = await service.createTask({ workspaceId: 'workspace', goal: 'write it', agentFolder: '.' });
      taskId = task.taskId;
      await service.runUntilIdle();

      const observation = await database.readAccountObservation(binding.bindingId);
      const fresh = [{ model: 'GPT-5.6 Sol' }, { model: 'GPT-5.6 Pro' }];
      assert.deepEqual({ ...observation, observedAt: undefined }, {
        ...signedIn, observedAt: undefined, models: { chat: fresh, deep_research: fresh, work },
      }, 'exactly the modes the menu was read for are replaced; the account and its other modes stay as they were');
      assert.deepEqual(calls, { create: 1, preflight: finding === 'preflight' ? 1 : 0, submit: 0 },
        'nothing is tried again or sent');
      assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
      assert.deepEqual((await database.listEvents(task.taskId)).filter(({ type }) => type === 'operation_failed'), [],
        'nothing pauses the task for the owner');
      assert.equal(routed.length, 2, 'the task routes again');
      assert.deepEqual(routedWhile, ['active', 'active']);
      const sol = await chatTarget(database, binding, 'gpt-5-6-sol');
      const offered = (input: RouterInput) => input.eligible.map(({ key }) => key.modelId);
      assert.ok(offered(routed[0]!).includes('gpt-5-5') && !offered(routed[0]!).includes('gpt-5-6-sol'));
      assert.ok(routed[1]!.eligible.some(({ targetId }) => targetId === sol.targetId), 'the current name is offered');
      assert.ok(!offered(routed[1]!).includes('gpt-5-5'), 'the old name is offered no more');
      // The planner reads the blocked step whether its chat is new (the full brief) or reused (the update since the
      // brief it last read).
      const delta = renderDelta(routed[1]!, SEED_MODEL_NOTES, renderFullBrief(routed[0]!, SEED_MODEL_NOTES).snapshot);
      for (const text of [renderFullBrief(routed[1]!, SEED_MODEL_NOTES).text, delta.text]) {
        assert.ok(text.split('\n').some((line) => line.includes('step-1') && line.includes('stopped at model_gone')),
          text);
      }
      assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    });
  }
});

test('planning offers the router the targets its saved, signed-in accounts offer', async (t) => {
  const { database, root } = await openDatabase(t);
  await saveChecked(database, binding);
  await database.savePolicy(chatPolicy(), 0);

  const { routed } = await planIn(database, root, [binding]);
  assert.deepEqual(routed[0]?.eligible.map(({ targetId }) => targetId), [(await chatTarget(database)).targetId]);
});

test('planning offers no target of a saved, signed-in account its workspace does not list', async (t) => {
  const { database, root } = await openDatabase(t);
  await saveChecked(database, binding);
  await saveChecked(database, other);
  await database.savePolicy(chatPolicy(binding, other), 0);

  const { routed } = await planIn(database, root, [binding]);
  assert.deepEqual(routed[0]?.eligible.map(({ targetId }) => targetId), [(await chatTarget(database)).targetId]);
});

test('no router plans when the only signed-in account is not in the workspace, and no router is asked', async (t) => {
  const { database, root } = await openDatabase(t);
  await saveChecked(database, binding);
  await database.savePolicy(chatPolicy(), 0);

  const { routed, blocked } = await planIn(database, root, []);
  assert.deepEqual(routed, []);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]!, 'The planner openai/chat/provider_default/provider_default is unavailable: account ' +
    'group does not participate in this workspace.');
});

const BRIDGE_DOWN = 'The Chrome extension is not connected to the app.';
const bridgeDown: AccountObserver = { observe: async () => { throw new Error(BRIDGE_DOWN); } };

for (const modelId of ['gpt-5-6-sol', 'provider_default']) {
  test(`a check while the bridge is down pauses a task planned in chat ${modelId} naming the unreachable reason, not ` +
    'sign-in or a missing account', async (t) => {
    const { database, root } = await openDatabase(t);
    await database.saveAccountBinding(binding);
    await database.saveAccountObservation({ ...signedIn, models: { chat: [{ model: 'GPT-5.6 Sol' }] } });
    const pinned = structuredClone(chatPolicy());
    pinned.providers.openai!.accounts[binding.bindingId]!.modes.chat!.models[modelId] =
      { enabled: true, efforts: { provider_default: true } };
    pinned.router = { ...pinned.router, planner: { ...chatKey(), modelId } };
    await database.savePolicy(validatePolicy(pinned), 0);

    const { routed, blocked } = await planIn(database, root, [binding], bridgeDown);

    assert.deepEqual(routed, [], 'no router is asked');
    assert.equal(blocked.length, 1);
    const pin = `The planner openai/chat/${modelId}/provider_default `;
    assert.ok(blocked[0]!.startsWith(pin) && blocked[0]!.includes(BRIDGE_DOWN), blocked[0]);
    assert.doesNotMatch(blocked[0]!, /signed in|offered by no saved account/);
  });
}

test('policy preview counts exactly the targets planning offers, none of a signed-out account', async (t) => {
  const { database, root } = await openDatabase(t);
  await saveChecked(database, binding);
  await saveChecked(database, other, 'signed_out');

  const preview = await database.previewPolicy(chatPolicy(binding, other), 0);
  assert.deepEqual(preview.eligibleTargetIds, [(await chatTarget(database)).targetId]);
  await database.savePolicy(preview.policy, 0);
  const { routed } = await planIn(database, root, [binding, other]);
  assert.deepEqual(routed[0]?.eligible.map(({ targetId }) => targetId), preview.eligibleTargetIds);
});
