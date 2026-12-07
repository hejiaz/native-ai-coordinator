// Browser turns lease as official-client turns do. Each held browser tab keeps drawing its page while another tab is
// worked, so a browser turn generates beside another browser session's turn. What bounds every turn bounds them: the
// native-turn cap, the capacity pools and the task's seats.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import type { NativeAdapter } from '@native-ai/endpoint';
import type { DerivedTarget, UserPolicy } from '@native-ai/policy';
import type { PlannerDecision } from '@native-ai/routing';
import {
  bindingIdOf, type AccountBindingRecord, type AttemptRecord, type NativeSessionRecord, type ResolvedTarget,
} from '@native-ai/shared';

import {
  CoordinatorService, DurableNativeRouter, ResourceBusyError, type CoordinatorDatabase,
} from '../src/index.ts';
import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { beginSendOf, RouterAdapter, reserveRouterTurn, routerTurn } from './native-router-support.ts';
import {
  FakeEndpoint, finishDecision, ManualClock, policy, SequentialIds, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const AT = '2026-09-19T00:00:00.000Z';

function browserAccount(providerId: string): AccountBindingRecord {
  const identity = { method: 'browser', providerId, browserProfileId: 'profile-1', accountId: `${providerId}@b.c` } as const;
  return { ...identity, bindingId: bindingIdOf(identity), createdAt: AT };
}

/** Two accounts signed in to their providers' pages, and one reached through its provider's official client. */
const BROWSER_A = browserAccount('browser-a');
const BROWSER_B = browserAccount('browser-b');
const CLIENT: AccountBindingRecord = {
  method: 'official_client', providerId: 'client', accountId: 'client@b.c',
  bindingId: bindingIdOf({ method: 'official_client', providerId: 'client', accountId: 'client@b.c' }),
  executable: { path: '/usr/local/bin/client', sha256: 'a'.repeat(64) }, createdAt: AT,
};
const ACCOUNTS = [BROWSER_A, BROWSER_B, CLIENT];

/** The account's one target, in the mode, model and effort the fake endpoints report. */
function targetOf({ providerId, bindingId }: AccountBindingRecord): ResolvedTarget {
  const surfaceId = `${providerId}/work/model`;
  return {
    targetId: `${surfaceId}#provider_default`, surfaceId,
    key: { providerId, accountBindingId: bindingId, nativeModeId: 'work', modelId: 'model', effortId: 'provider_default' },
  };
}

/** Each account's target, signed in, with what the fake account's target can do. */
function offered(): DerivedTarget[] {
  const [{ entry }] = targets() as [DerivedTarget];
  return ACCOUNTS.map((account) => ({ entry: {
    ...structuredClone(entry), surfaceId: targetOf(account).surfaceId, providerId: account.providerId,
    accountBindingId: account.bindingId,
  } }));
}

/** The test policy over the three accounts, planned on browser account A, by default with room under the cap for every turn. */
function accountsPolicy(maxParallelNativeTurns: number): UserPolicy {
  const configured = policy();
  const account = configured.providers.fake!.accounts['fake-account']!;
  configured.providers = Object.fromEntries(ACCOUNTS.map(({ providerId, bindingId }) =>
    [providerId, { accounts: { [bindingId]: structuredClone(account) } }]));
  configured.router.planner = targetOf(BROWSER_A).key;
  configured.autonomy.max_parallel_native_turns = maxParallelNativeTurns;
  return configured;
}

async function openDatabase(
  t: TestContext, name: string, maxParallelNativeTurns = 6,
): Promise<{ database: CoordinatorDatabase; root: string }> {
  const root = await mkdtemp(join(tmpdir(), `native-ai-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  for (const account of ACCOUNTS) await database.saveAccountBinding(account);
  await database.savePolicy(accountsPolicy(maxParallelNativeTurns), 0, AT);
  offerTargets(database, offered());
  return { database, root };
}

/**
 * Takes worker turn `name`'s lease for `taskId` straight in storage, in a session of its own on `account`'s target,
 * with its own capacity pool, as a step's open reserves it.
 */
async function reserveWorker(
  database: CoordinatorDatabase, taskId: string, name: string, account: AccountBindingRecord,
): Promise<AttemptRecord> {
  const requested = targetOf(account);
  const sessionId = `session-${name}`;
  const assignmentId = `assignment-${name}`;
  const attemptId = `attempt-${name}`;
  if (!(await database.readSession(sessionId))) {
    await database.putSession('workspace', {
      sessionId, controlRevision: 1, purpose: 'worker', requested, nativeLocator: sessionId, observedModel: 'model',
      observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
    });
    await database.putAssignment({
      ...assignmentAuthority(name), assignmentId, taskId, sessionId, objective: name, instructionRevision: 1,
      deliveryFingerprint: `fingerprint-${name}`, state: 'queued', createdAt: AT, updatedAt: AT,
    });
  }
  return database.reserveDispatch({
    attempt: {
      attemptId, taskId, sessionId, transport: 'fake', capacityPoolId: `pool-${name}`, policyRevision: 1,
      request: workerRequest({ attemptId, taskId, assignmentId, instructionRevision: 1, objective: name }),
      deliveryFingerprint: `fingerprint-${name}`, resultArtifactIds: [],
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' }, preparedAt: AT, updatedAt: AT,
    },
    queueItem: {
      queueItemId: `send-${name}`, taskId, kind: 'send', urgency: 1, availableAt: AT, leaseOwner: null,
      leaseExpiresAt: null, state: 'ready', payload: { attemptId }, createdAt: AT, updatedAt: AT,
    },
  });
}

/** Creates active task `taskId` straight in storage, with four seats; its route is already done. */
async function createTask(database: CoordinatorDatabase, taskId: string): Promise<void> {
  await database.createTask(
    {
      ...taskAuthority(20, 4), taskId, workspaceId: 'workspace', goal: 'work', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 20, createdAt: AT, updatedAt: AT,
    },
    { instructionId: `instruction-${taskId}`, taskId, revision: 1, text: 'work', createdAt: AT },
    {
      eventId: `event-${taskId}`, taskId, source: 'user', correlationId: `event-${taskId}`, type: 'instruction',
      payload: {}, receivedAt: AT,
    },
    {
      queueItemId: `route-${taskId}`, taskId, kind: 'route', urgency: 1, availableAt: AT, leaseOwner: null,
      leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT,
    },
  );
}

const CAP_BUSY = (error: unknown) => error instanceof ResourceBusyError && /native-turn capacity/.test(error.message);

test('while a browser turn generates, a turn in another browser session is leased beside it, a worker\'s of another '
  + 'task or a router\'s, and the native-turn cap bounds them as it bounds an official client\'s turn', async (t) => {
  const { database } = await openDatabase(t, 'browser-lease', 3);
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Test',
    accountParticipation: ACCOUNTS.map(({ bindingId }) => ({ accountBindingId: bindingId, accountGroupId: 'account' })),
  }, AT);
  await createTask(database, 'task');
  await createTask(database, 'other');
  await database.beginRouting({ routingRunId: 'route', taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at: AT });
  const plannerChat: NativeSessionRecord = {
    sessionId: 'router-b', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: targetOf(BROWSER_B),
    nativeLocator: 'router-b', observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
    workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
  };
  await database.putSession('workspace', plannerChat);
  const leased = async () => (await database.listActiveTurns()).map(({ attemptId }) => attemptId).sort();

  await reserveWorker(database, 'task', 'a', BROWSER_A);
  await beginSendOf(database, 'attempt-a', AT);
  await reserveWorker(database, 'other', 'b', BROWSER_B);
  await beginSendOf(database, 'attempt-b', AT);
  assert.deepEqual(await leased(), ['attempt-a', 'attempt-b'], 'two browser workers of different tasks generate at once');
  await reserveRouterTurn(
    database, routerTurn('attempt-router-b', plannerChat.sessionId, AT, { capacityPoolId: 'pool-router-b' }), plannerChat,
  );
  assert.deepEqual(await leased(), ['attempt-a', 'attempt-b', 'attempt-router-b'],
    'and a router turn in another browser chat is leased beside them');

  await assert.rejects(() => reserveWorker(database, 'other', 'client', CLIENT), CAP_BUSY,
    'the cap, now full, refuses an official client\'s turn');
  await assert.rejects(() => reserveWorker(database, 'other', 'a-again', BROWSER_A), CAP_BUSY,
    'and a browser turn alike');
});

/**
 * The planner's chats on browser account A: each new chat is a conversation of its own, answering `replies` in turn,
 * each naming its option as the brief's OPTIONS do.
 */
class PlannerEndpoint extends RouterAdapter {
  override readonly target = targetOf(BROWSER_A);
  readonly replies: PlannerDecision[] = [];
  override async create() {
    this.createCalls++;
    this.identityLocator = `planner-chat:${this.createCalls}`;
    return { locator: this.identityLocator };
  }
  override async collect() {
    return { provenance: 'native_write' as const, reply: JSON.stringify(this.replies.shift() ?? finishDecision()) };
  }
}

/** A worker account's chats, each turn running until the test lets it finish. */
class WorkerEndpoint extends FakeEndpoint {
  override readonly target: ResolvedTarget;
  override readonly capacityPoolId: string;
  constructor(account: AccountBindingRecord) {
    super();
    this.target = targetOf(account);
    this.capacityPoolId = `pool-${account.providerId}`;
    this.uniqueCreateLocators = true;
    this.createLocator = `${account.providerId}-chat`;
    this.submitAsRunning = true;
    this.observeAsRunning = true;
  }
}

/** A coordinator planned by the durable native router on browser account A, its workers on B and the client. */
async function coordinator(t: TestContext, maxParallelNativeTurns = 6) {
  const { database, root } = await openDatabase(t, 'browser-route', maxParallelNativeTurns);
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const planner = new PlannerEndpoint();
  const browser = new WorkerEndpoint(BROWSER_B);
  const client = new WorkerEndpoint(CLIENT);
  const endpoints = new Map<string, NativeAdapter>([
    [BROWSER_A.providerId, planner], [BROWSER_B.providerId, browser], [CLIENT.providerId, client],
  ]);
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async (target) => endpoints.get(target.key.providerId)! },
    router: new DurableNativeRouter({ database, instanceId: 'router', now: () => clock.now() }),
    clock, ids: new SequentialIds(), instanceId: 'browser-route',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: ACCOUNTS.map(({ bindingId }) => ({ accountBindingId: bindingId, accountGroupId: 'account' })),
  });
  /** Runs one due operation at a time, moving the clock to the next wake when none is due, until `reached`. */
  const runUntil = async (reached: () => Promise<boolean>, operations = 300): Promise<boolean> => {
    for (let operation = 0; operation < operations; operation++) {
      if (await reached()) return true;
      const { processed, nextWakeAt } = await service.runUntilIdle({ maxOperations: 1 });
      if (processed === 0) {
        if (!nextWakeAt) return reached();
        clock.advanceTo(nextWakeAt);
      }
    }
    return reached();
  };
  /** Whether `taskId`'s turn on `account` holds its lease now. */
  const generating = async (taskId: string, account: AccountBindingRecord) => {
    const sessions = new Map((await database.listSessions('workspace')).map((session) => [session.sessionId, session]));
    return (await database.listActiveTurns()).some((turn) => turn.taskId === taskId &&
      sessions.get(turn.sessionId)?.requested.key.accountBindingId === account.bindingId);
  };
  const queued = (taskId: string, kind: string) => {
    const raw = new DatabaseSync(database.databasePath, { readOnly: true });
    try {
      return raw.prepare('SELECT payload_json FROM queue_items WHERE task_id=? AND kind=?').all(taskId, kind)
        .map(({ payload_json }) => JSON.parse(String(payload_json)) as Record<string, unknown>);
    } finally {
      raw.close();
    }
  };
  return { database, service, planner, browser, client, runUntil, generating, queued };
}

test('a browser planner writes its brief and takes its turn while another task\'s browser chat generates', async (t) => {
  const { database, service, planner, runUntil, generating } = await coordinator(t);
  planner.replies.push({ kind: 'send', steps: [{ to: 'browser-b/work/model', instruction: 'Draft the summary.' }] });
  const first = await service.createTask({ workspaceId: 'workspace', goal: 'first', agentFolder: '.' });
  assert.equal(await runUntil(() => generating(first.taskId, BROWSER_B)), true, 'the first task\'s browser step runs');

  const second = await service.createTask({ workspaceId: 'workspace', goal: 'second', agentFolder: '.' });
  assert.equal(await runUntil(async () => (await database.readTask(second.taskId))?.state === 'completed'), true,
    'the second task\'s browser planner is briefed, answers and finishes its task');
  assert.equal(await generating(first.taskId, BROWSER_B), true, 'while the first task\'s browser step still generates');
  const [run] = await database.listRoutingRuns(second.taskId);
  const brief = await database.readRouterTurn(run!.routingRunId);
  assert.equal(brief?.state.turn, 'completed', 'its planner turn ran to its end beside the browser step');
});

test('a browser planner\'s decided step on an official client starts beside a browser turn of another task', async (t) => {
  const { database, service, planner, runUntil, generating, queued } = await coordinator(t);
  planner.replies.push({ kind: 'send', steps: [{ to: 'client/work/model', instruction: 'Check the numbers.' }] });
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'check', agentFolder: '.' });
  const decided = () => Promise.resolve(queued(task.taskId, 'route').some((payload) => payload.plannedAction !== undefined));
  assert.equal(await runUntil(decided), true, 'the planner decided the step');
  // Another task's browser turn takes its lease before the decided step starts.
  await createTask(database, 'other');
  await reserveWorker(database, 'other', 'other', BROWSER_B);

  assert.equal(await runUntil(() => generating(task.taskId, CLIENT)), true, 'the official client\'s step starts');
  assert.equal(await generating('other', BROWSER_B), true, 'beside the browser turn, which still generates');
});

test('a decided step\'s route acts on it at a full cap without asking its planner\'s lease, and the step waits at its '
  + 'own lease until the turn holding the cap ends', async (t) => {
  const { database, service, planner, browser, runUntil, generating, queued } = await coordinator(t, 1);
  planner.replies.push({ kind: 'send', steps: [{ to: 'client/work/model', instruction: 'Check the numbers.' }] });
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'check', agentFolder: '.' });
  const decided = () => Promise.resolve(queued(task.taskId, 'route').some((payload) => payload.plannedAction !== undefined));
  assert.equal(await runUntil(decided), true, 'the planner decided the step');
  // Another task's browser turn takes the cap's one lease before the decided step's route runs.
  await createTask(database, 'other');
  await reserveWorker(database, 'other', 'other', BROWSER_B);

  const committed = async () => (await database.listAssignments(task.taskId)).length === 1;
  assert.equal(await runUntil(committed, 20), true, 'the route acts on the decided step while the cap is full');
  assert.equal(await generating('other', BROWSER_B), true, 'the turn holding the cap still generates');
  assert.equal(await generating(task.taskId, CLIENT), false, 'and the step waits at its own lease');

  browser.observeAsRunning = false;
  assert.equal(await runUntil(() => generating(task.taskId, CLIENT)), true, 'which it takes once that turn ends');
});

test('a browser step\'s chat is opened and its turn leased while another browser session\'s turn generates',
  async (t) => {
    const { database, service, planner, browser, runUntil, generating, queued } = await coordinator(t);
    planner.replies.push({ kind: 'send', steps: [{ to: 'browser-b/work/model', instruction: 'Draft the summary.' }] });
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'draft', agentFolder: '.' });
    const decided = () => Promise.resolve(queued(task.taskId, 'route').some((payload) => payload.plannedAction !== undefined));
    assert.equal(await runUntil(decided), true, 'the planner decided the step');
    // Another task's browser turn takes its lease and sends before the decided step's chat opens.
    await createTask(database, 'other');
    await reserveWorker(database, 'other', 'other', BROWSER_A);
    await beginSendOf(database, 'attempt-other', AT);

    assert.equal(await runUntil(() => generating(task.taskId, BROWSER_B)), true, 'the step runs');
    assert.deepEqual([browser.createCalls, browser.attachCalls], [1, 0], 'in the chat its open created');
    assert.equal(await generating('other', BROWSER_A), true, 'beside the other browser turn, which still generates');
  });
