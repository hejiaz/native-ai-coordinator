import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { defineAdapterCapabilities } from '@native-ai/endpoint';
import type { NativeAdapter, RecordedTurn } from '@native-ai/endpoint';
import { everyOperation, type ResolvedTarget, type RouterTurnRequest } from '@native-ai/shared';
import { validatePolicy, type DerivedTarget, type UserPolicy } from '@native-ai/policy';
import type { PlannerDecision, RouterInput } from '@native-ai/routing';
import { CoordinatorDatabase, CoordinatorService, DurableNativeRouter, RouterTurnPendingError } from '../src/index.ts';
import type { NativeSessionRecord } from '@native-ai/shared';
import type { QueueItemRecord, RouterTurnRecord } from '../src/index.ts';
import type { Clock, EndpointResolver, RouterDecisionContext } from '../src/runtime/contracts.ts';
import { NativeSessionRuntime } from '../src/runtime/native-session-runtime.ts';
import { createProcessorState } from '../src/runtime/processor-base.ts';
import { SessionOpenProcessor } from '../src/runtime/session-open-processor.ts';
import { TurnProcessor } from '../src/runtime/turn-processor.ts';
import { taskAuthority } from './canonical-fixtures.ts';
import { ManualClock } from './service-test-support.ts';
import { asTargets, offerTargets, openCoordinatorDatabase } from './target-support.ts';

export const TARGET: ResolvedTarget = {
  targetId: 'fake/work/model#provider_default', surfaceId: 'fake/work/model',
  key: { providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work', modelId: 'model', effortId: 'provider_default' },
};

export function policy(): UserPolicy {
  return structuredClone(validatePolicy({
    schema_version: 1,
    providers: { fake: { accounts: { 'fake-account': {
      enabled: true, modes: { work: { enabled: true, models: { model: { enabled: true, efforts: { provider_default: true } } } } },
    } } } },
    router: { planner: {
      providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work',
      modelId: 'model', effortId: 'provider_default',
    }, reuse_session: true },
    model_notes: { refresh_target: null },
    planning_defaults: {
      max_concurrent_workers: 1,
      allowance: { unknown_behavior: 'allow_with_local_budget', reserve_percent: 10 },
    },
    autonomy: { dispatch_without_per_step_confirmation: true, max_parallel_native_turns: 1, max_new_assignments_per_task: 2, max_autonomous_native_turns_per_task: 4, max_retries_per_attempt: 1, keep_awake_while_working: true, max_native_turn_minutes: 120 },
    efficiency: { prefer_suitable_existing_session: true, avoid_unchanged_uploads: true },
    permissions: { external_mutations: 'ask' },
  }));
}

/** The router's one target, signed in; it can create a chat when `createSupported`, and attach one in any case. */
export function targets(createSupported = true): DerivedTarget[] {
  return asTargets([{
    surfaceId: TARGET.surfaceId, providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work',
    modelId: 'model', effortIds: ['provider_default'],
    operations: everyOperation((operation) => ({
      support: [
        'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', ...(createSupported ? ['create'] : []),
      ].includes(operation)
        ? 'supported' : 'unknown',
      evidence: 'policy_assessment',
    })),
    planner: true,
    source: 'maintainer_experiment', confidence: 'medium', timestamp: '2026-09-19T00:00:00.000Z',
  }]);
}

export class RouterAdapter implements NativeAdapter {
  readonly target = TARGET;
  readonly transportId = 'fake-router';
  readonly capacityPoolId = 'fake';
  submissions = 0;
  createCalls = 0;
  attachCalls = 0;
  attachedLocators: string[] = [];
  cancellations = 0;
  observations = 0;
  preflights = 0;
  preflightError?: string;
  throwAfterAccept = false;
  cancelAcknowledged = false;
  replyProvenance: 'native_write' | 'unknown' = 'native_write';
  identityLocator = 'router-session';
  submittedBoundLocator?: string;
  capabilities() { return defineAdapterCapabilities({}); }
  async identify(): ReturnType<NativeAdapter['identify']> {
    const { nativeModeId, modelId, effortId } = TARGET.key;
    return {
      observed: { nativeModeId, modelId, effortId, accountAlias: 'Fake' },
      nativeLocator: this.identityLocator, evidence: 'control_observed' as const,
    };
  }
  async create() { this.createCalls++; return { locator: 'router-session' }; }
  async attach(locator: string) { this.attachCalls++; this.attachedLocators.push(locator); }
  async preflight() {
    this.preflights++;
    if (this.preflightError) throw new Error(this.preflightError);
  }
  async submit(_locator: string, { attemptId }: RecordedTurn): ReturnType<NativeAdapter['submit']> {
    this.submissions++;
    if (this.throwAfterAccept) throw new Error('lost acknowledgement');
    return {
      attemptId,
      state: { delivery: 'acknowledged' as const, turn: 'completed' as const, artifact: 'not_expected' as const },
      attemptStartedAtMs: 1,
      boundLocator: this.submittedBoundLocator,
    };
  }
  async observe(_locator: string, { attemptId }: RecordedTurn): ReturnType<NativeAdapter['observe']> {
    this.observations++;
    return {
      attemptId, attemptStartedAtMs: 1,
      state: { delivery: 'acknowledged' as const, turn: 'completed' as const, artifact: 'not_expected' as const },
    };
  }
  async collect() { return { provenance: this.replyProvenance, reply: '{"version":1,"kind":"finish","answer":"done","artifactIds":[],"limitations":[],"explanation":"enough"}' }; }
  async cancel() {
    this.cancellations++;
    return this.cancelAcknowledged
      ? { status: 'acknowledged' as const, detail: 'cancelled' }
      : { status: 'unsupported' as const, detail: 'test' };
  }
}

export function input(): RouterInput {
  return {
    workspaceId: 'workspace',
    instructions: [{ revision: 1, text: 'route me', createdAt: '2026-09-19T00:00:00.000Z' }],
    eligible: [TARGET], activeSessions: [], steps: [], outcomeContext: [], artifacts: [],
    operationSupportByTarget: { [TARGET.targetId]: ['attach'] },
    targetContextById: { [TARGET.targetId]: { reachesWorkspace: false, allowance: 'unknown' } },
    capacityNow: { now: '2026-09-19T00:00:00.000Z' },
  };
}

/** The task's folder list, where planning names it for a task created on 2026-09-19. */
export const FOLDER_LIST = '.native-ai/tasks/2026-09-19-0ebb429f/folder-files.md';

/** A planning input's folder list path, as planning names it for the fixture task. */
export const FOLDER: Pick<RouterInput, 'folderListFile'> = { folderListFile: FOLDER_LIST };

export function routerRequest(attemptId: string): RouterTurnRequest {
  return {
    agentFolder: '.',
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
    version: 1,
    requestKind: 'router',
    attemptId,
    taskId: 'task',
    assignmentId: 'router:route',
    objective: 'Choose the next action.',
    inputArtifactIds: [],
    inputArtifactRevisions: {},
    inputHeadings: {},
  };
}


export function routerContext(): RouterDecisionContext {
  return { routingRunId: 'route', taskId: 'task', workspaceId: 'workspace', routerEligible: [TARGET] };
}

export async function setup(
  t: TestContext, withTask = true, createSupported = true,
) {
  const root = await mkdtemp(join(tmpdir(), 'native-router-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0, '2026-09-19T00:00:00.000Z');
  offerTargets(database, targets(createSupported));
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  }, '2026-09-19T00:00:00.000Z');
  if (withTask) await createRoutedTask(database, 1);
  return { database, workspaceRoot };
}

export async function createRoutedTask(database: CoordinatorDatabase, revision: number) {
  await database.createTask(
    { ...taskAuthority(10), taskId: 'task', workspaceId: 'workspace', goal: 'route me', instructionRevision: 1, policyRevision: revision, state: 'active', remainingTurnBudget: 10, createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z' },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'route me', createdAt: '2026-09-19T00:00:00.000Z' },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: '2026-09-19T00:00:00.000Z' },
    { queueItemId: 'unused', taskId: 'task', kind: 'route', urgency: 1, availableAt: '2026-09-19T00:00:00.000Z', leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z' },
  );
  await database.beginRouting({ routingRunId: 'route', taskId: 'task', inputRevision: 1, policyRevision: revision, payload: {}, at: '2026-09-19T00:00:00.000Z' });
}

const TURN_ITEM_KINDS = new Set(['open_session', 'send', 'observe', 'reconcile', 'collect', 'cancel']);

/**
 * A router and the queued lifecycle that opens its chat and sends, observes and collects its turns, sharing one
 * adapter cache as the service does. Route items (the run's wake) are acknowledged, since the test calls decide itself.
 */
export class RouterHarness {
  readonly adapters = new Map<string, NativeAdapter>();
  readonly router: DurableNativeRouter;
  readonly turns: TurnProcessor;
  readonly opens: SessionOpenProcessor;
  private readonly database: CoordinatorDatabase;
  private readonly clock: Clock;

  constructor(
    database: CoordinatorDatabase,
    endpointResolver: EndpointResolver,
    instanceId = 'controller',
    clock: Clock = { now: () => new Date().toISOString(), after: (ms) => new Date(Date.now() + ms).toISOString() },
  ) {
    this.database = database;
    this.clock = clock;
    this.router = new DurableNativeRouter({ database, instanceId, now: () => clock.now() });
    const runtime = {
      ...createProcessorState({
        database, endpointResolver, router: this.router, instanceId: `${instanceId}:turns`, clock,
      }),
      adapters: this.adapters,
    };
    const sessions = new NativeSessionRuntime(runtime);
    this.turns = new TurnProcessor(runtime, sessions);
    this.opens = new SessionOpenProcessor(runtime, sessions);
  }

  /** Runs due turn items until none is left, or only `steps` of them; returns the kinds processed, in order. */
  async settle(steps?: number): Promise<string[]> {
    const processed: string[] = [];
    while (processed.length < (steps ?? 50)) {
      const item = await this.database.claimNextQueue('harness', this.clock.now(), '2999-01-01T00:00:00.000Z');
      if (!item) return processed;
      if (!TURN_ITEM_KINDS.has(item.kind)) {
        await this.database.finishQueue(item.queueItemId, 'done', this.clock.now());
        continue;
      }
      processed.push(item.kind);
      let requeued: boolean;
      try {
        requeued = await this.process(item);
      } catch (error) {
        // The service retries a failed operation; the item stays queued for the next settle.
        await this.database.requeue(item.queueItemId, this.clock.now(), this.clock.now());
        throw error;
      }
      if (!requeued) await this.database.finishQueue(item.queueItemId, 'done', this.clock.now());
    }
    if (steps === undefined) throw new Error('turn items did not settle');
    return processed;
  }

  /**
   * Reserves the run's router turn, without settling it: the run queues its chat's open, which reserves the turn.
   * Then runs `steps` of its turn items.
   */
  async reserve(
    input: RouterInput,
    context: RouterDecisionContext,
    steps = 0,
  ): Promise<string[]> {
    await assert.rejects(() => this.router.decide(input, context), RouterTurnPendingError);
    assert.deepEqual(await this.settle(1), ['open_session']);
    return steps ? this.settle(steps) : [];
  }

  /** Decides; a pending router turn is settled through the queued lifecycle and the run decided again. */
  async decide(
    input: RouterInput,
    context: RouterDecisionContext,
  ): Promise<PlannerDecision> {
    try {
      return await this.router.decide(input, context);
    } catch (error) {
      if (!(error instanceof RouterTurnPendingError)) throw error;
    }
    await this.settle();
    return this.router.decide(input, context);
  }

  private process(item: QueueItemRecord): Promise<boolean> {
    switch (item.kind) {
      case 'open_session': return this.opens.process(item);
      case 'send': return this.turns.processSend(item);
      case 'collect': return this.turns.processCollect(item);
      case 'cancel': return this.turns.processCancel(item);
      default: return this.turns.processObserve(item);
    }
  }
}

/** A prepared router turn of run `route` in `sessionId`. */
export function routerTurn(attemptId: string, sessionId: string, at: string, overrides: Partial<RouterTurnRecord> = {}): RouterTurnRecord {
  return {
    routingRunId: 'route', attemptId, taskId: 'task', sessionId, request: routerRequest(attemptId),
    transport: 'fake-router', capacityPoolId: 'fake',
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
    preparedAt: at, updatedAt: at, ...overrides,
  };
}

/** Reserves a router turn with its queued send, as the router does. */
export async function reserveRouterTurn(
  database: CoordinatorDatabase, turn: RouterTurnRecord, session: NativeSessionRecord,
): Promise<void> {
  await database.reserveRouterTurn(turn, session, {
    queueItemId: `send:${turn.attemptId}`, taskId: turn.taskId, kind: 'send', urgency: 60,
    availableAt: turn.preparedAt, leaseOwner: null, leaseExpiresAt: null, state: 'ready',
    payload: { attemptId: turn.attemptId }, createdAt: turn.preparedAt, updatedAt: turn.preparedAt,
  });
}

/** Marks a reserved turn's send as started, as a crash right after the send marker would leave it. */
export async function beginSendOf(database: CoordinatorDatabase, attemptId: string, at: string): Promise<void> {
  const item = await database.claimNextQueue('before-crash', at, '2999-01-01T00:00:00.000Z');
  if (item?.kind !== 'send' || item.payload.attemptId !== attemptId) throw new Error('send item is not next');
  const begun = await database.beginAttemptSend(attemptId, item.queueItemId, at);
  if (begun.status !== 'started') throw new Error(begun.reason);
  await database.finishQueue(item.queueItemId, 'done', at);
}

/**
 * A coordinator routed by the durable native router through `endpointResolver`, on a manual `clock`, and a drain that
 * runs its queue until idle, moving the clock to each wake, at most eight times.
 */
export function routedService(database: CoordinatorDatabase, endpointResolver: EndpointResolver) {
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database, endpointResolver, clock, instanceId: 'coordinator',
    router: new DurableNativeRouter({ database, instanceId: 'router', now: () => clock.now() }),
  });
  const drain = async () => {
    for (let round = 0; round < 8; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) return;
      clock.advanceTo(wake);
    }
  };
  return { service, drain, clock };
}

export function nativeRouter(options: {
  database: CoordinatorDatabase; endpointResolver: EndpointResolver; instanceId: string; now?: () => string;
}): RouterHarness {
  const { now } = options;
  return new RouterHarness(options.database, options.endpointResolver, options.instanceId, now
    ? { now, after: (milliseconds) => new Date(Date.parse(now()) + milliseconds).toISOString() }
    : undefined);
}
