import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { defineAdapterCapabilities } from '@native-ai/endpoint';
import type {
  AttemptSnapshot,
  CollectResult,
  NativeAdapter,
  SubmissionHandle,
  RecordedTurn,
} from '@native-ai/endpoint';
import { validatePolicy, type DerivedTarget, type UserPolicy } from '@native-ai/policy';
import { everyOperation, PENDING_NATIVE_LOCATOR } from '@native-ai/shared';
import {
  CoordinatorService,
  type Clock,
  type CoordinatorRouter,
  type IdGenerator,
} from '../src/index.ts';
import { sendDecision } from './service-test-support.ts';
import { asTargets, offerTargets, openCoordinatorDatabase, signedOut } from './target-support.ts';

const TARGET = {
  targetId: 'race-surface#provider_default',
  surfaceId: 'race-surface',
  key: {
    providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work',
    modelId: 'model', effortId: 'provider_default',
  },
};

function policy(): UserPolicy {
  return structuredClone(validatePolicy({
    schema_version: 1,
    providers: {
      fake: { accounts: { 'fake-account': {
        enabled: true,
        modes: { work: { enabled: true, models: {
          model: { enabled: true, efforts: { provider_default: true } },
        } } },
      } } },
    },
    router: {
      planner: {
        providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work',
        modelId: 'model', effortId: 'provider_default',
      },
      reuse_session: true,
    },
    model_notes: { refresh_target: null },
    planning_defaults: {
      max_concurrent_workers: 1,
      allowance: { unknown_behavior: 'allow_with_local_budget', reserve_percent: 10 },
    },
    autonomy: {
      dispatch_without_per_step_confirmation: true,
      max_parallel_native_turns: 1,
      max_new_assignments_per_task: 1,
      max_autonomous_native_turns_per_task: 4,
      max_retries_per_attempt: 0,
      keep_awake_while_working: true,
      max_native_turn_minutes: 120,
    },
    efficiency: {
      prefer_suitable_existing_session: true,
      avoid_unchanged_uploads: true,
    },
    permissions: {
      external_mutations: 'ask',
    },
  }));
}

function targets(createSupported = true): DerivedTarget[] {
  return asTargets([{
    surfaceId: TARGET.surfaceId,
    providerId: TARGET.key.providerId,
    accountBindingId: TARGET.key.accountBindingId,
    nativeModeId: TARGET.key.nativeModeId,
    modelId: TARGET.key.modelId,
    effortIds: [TARGET.key.effortId],
    operations: everyOperation((operation) => ({
      support: (operation === 'create' ? createSupported :
        ['attach', 'submit', 'observe', 'collect', 'workspace_write'].includes(operation))
        ? 'supported' : 'unsupported',
      evidence: 'policy_assessment',
    })),
    planner: true,
    source: 'maintainer_experiment',
    confidence: 'medium',
    timestamp: '2026-09-19T00:00:00.000Z',
  }]);
}

class Gate {
  private releaseGate!: () => void;
  private enteredGate!: () => void;
  readonly entered = new Promise<void>((resolve) => { this.enteredGate = resolve; });
  private readonly released = new Promise<void>((resolve) => { this.releaseGate = resolve; });
  async wait(): Promise<void> { this.enteredGate(); await this.released; }
  release(): void { this.releaseGate(); }
}

async function waitForGate(gate: Gate, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate.entered,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} was not reached`)), 2_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class RaceClock implements Clock {
  private tick = Date.parse('2026-09-19T00:01:00.000Z');
  now(): string { const value = new Date(this.tick).toISOString(); this.tick += 1_000; return value; }
  after(milliseconds: number): string { return new Date(this.tick + milliseconds).toISOString(); }
  advanceTo(timestamp: string): void { this.tick = Date.parse(timestamp); }
}

class RaceIds implements IdGenerator {
  private value = 0;
  next(prefix: string): string { return `${prefix}-${++this.value}`; }
}

class RaceEndpoint implements NativeAdapter {
  readonly target = TARGET;
  readonly transportId = 'race-transport';
  readonly capacityPoolId = 'race-capacity';
  createCalls = 0;
  attachCalls = 0;
  submissions = 0;
  createGate?: Gate;
  preflightGate?: Gate;
  preflightAnchor?: string;
  identifyGate?: Gate;
  submitGate?: Gate;

  capabilities() { return defineAdapterCapabilities({}); }
  async identify() {
    await this.identifyGate?.wait();
    return {
      observed: { nativeModeId: 'work', accountAlias: 'Fake', modelId: 'model', effortId: 'provider_default' },
      nativeLocator: 'race-session',
      evidence: 'control_observed' as const,
    };
  }
  async create() {
    this.createCalls++;
    await this.createGate?.wait();
    return { locator: 'race-session' };
  }
  async attach() { this.attachCalls++; }
  async preflight() {
    await this.preflightGate?.wait();
    return this.preflightAnchor ? { nativeAttemptAnchor: this.preflightAnchor } : undefined;
  }
  async submit(_locator: string, { attemptId }: RecordedTurn): Promise<SubmissionHandle> {
    this.submissions++;
    await this.submitGate?.wait();
    return {
      attemptId,
      state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
      attemptStartedAtMs: Date.now(),
    };
  }
  async observe(_locator: string, { attemptId }: RecordedTurn): Promise<AttemptSnapshot> {
    return {
      attemptId,
      state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
      attemptStartedAtMs: Date.now(),
    };
  }
  async collect(): Promise<CollectResult> { throw new Error('collect is not expected in a boundary race'); }
  async cancel() { return { status: 'acknowledged' as const, detail: 'cancelled' }; }
}

type Scenario = Awaited<ReturnType<typeof scenario>>;

async function scenario(t: TestContext, suffix: string, createSupported = true) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-boundary-${suffix}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets(createSupported));
  const endpoint = new RaceEndpoint();
  const clock = new RaceClock();
  const router: CoordinatorRouter = {
    decide: async (routed) => sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'race worker',
      artifactIds: [],
    }, routed),
  };
  let resolutionGate: Gate | undefined;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => { await resolutionGate?.wait(); return endpoint; } },
    router,
    clock, ids: new RaceIds(), instanceId: `race-${suffix}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Race',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'race the dispatch boundary', agentFolder: '.',
  });
  return {
    clock, database, endpoint, service, task,
    setResolutionGate(gate: Gate) { resolutionGate = gate; },
  };
}

async function mutateAuthority(kind: string, value: Scenario): Promise<void> {
  if (kind === 'Stop') {
    await value.service.stopTask(value.task.taskId);
  } else if (kind === 'instruction') {
    await value.service.addInstruction(value.task.taskId, 'newer instruction', 1);
  } else if (kind === 'policy') {
    await value.database.savePolicy(policy(), 1, '2026-09-19T00:02:00.000Z');
  } else if (kind === 'targets') {
    offerTargets(value.database, targets().map((target) => ({
      ...target, entry: { ...target.entry, confidence: 'high', timestamp: '2026-09-19T00:02:00.000Z' },
    })));
  } else if (kind === 'signed out') {
    offerTargets(value.database, signedOut(targets()));
  } else if (kind === 'participation') {
    const { revision } = await value.database.readWorkspaceParticipation('workspace-1');
    await value.database.setWorkspaceAccountParticipation('workspace-1', [], revision, '2026-09-19T00:02:00.000Z');
  } else if (kind === 'planning' || kind === 'excluded') {
    const task = await value.database.readTask(value.task.taskId);
    assert.ok(task?.planningPreferences);
    await value.service.updateTaskPlanningPreferences(
      value.task.taskId,
      kind === 'planning'
        ? { ...task.planningPreferences, maxConcurrentWorkers: task.planningPreferences.maxConcurrentWorkers + 1 }
        : { ...task.planningPreferences, excludedTargetIds: [TARGET.targetId] },
      task.planningPreferenceRevision,
    );
  } else {
    await value.database.saveSubscriptionResource({
      resourceId: 'resource:race', providerId: 'fake', accountBindingId: 'fake-account',
      quotaScopeId: 'fake-account', quotaPoolId: 'fake/work', revision: 1,
      state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'Test',
      windows: kind === 'reserve'
        ? [{ windowId: 'five-hour', usedPercent: 95, resetsAt: '2026-09-19T05:00:00.000Z' }]
        : [],
      source: 'local_ledger', confidence: 'derived', interactionImpact: 'out_of_band',
      observedAt: '2026-09-19T00:02:00.000Z', expiresAt: '2026-09-19T00:07:00.000Z',
    }, 0);
  }
}

/** Changes that leave the exact target eligible: a catalog relabel, a preference edit, a usage reading. */
const ELIGIBLE_DRIFT = ['targets', 'planning', 'resource'];
/** Changes that make the exact target ineligible, with the reason a refused send or open names. */
const INELIGIBLE_DRIFT: Record<string, RegExp> = {
  'signed out': /not eligible: its account is not available now/,
  participation: /not eligible: account group does not participate in this workspace/,
  excluded: /excluded by the task/,
  reserve: /5% left, below the 10% reserve/,
};

async function preparedSendScenario(t: TestContext, suffix: string): Promise<Scenario> {
  const value = await scenario(t, suffix);
  await value.service.runUntilIdle({ maxOperations: 3 });
  const preparedAttempts = await value.database.listAttempts(value.task.taskId);
  assert.equal(preparedAttempts.length, 1, JSON.stringify({
    task: await value.database.readTask(value.task.taskId),
    assignments: await value.database.listAssignments(value.task.taskId),
    sessions: await value.database.listSessions('workspace-1'),
  }));
  return value;
}

/** Commits the `kind` change while the prepared turn's adapter preflight is pending, then lets the send go on. */
async function driftDuringPreflight(value: Scenario, kind: string): Promise<void> {
  const gate = new Gate();
  value.endpoint.preflightGate = gate;
  const running = value.service.runUntilIdle({ maxOperations: 1 });
  await waitForGate(gate, 'adapter preflight');
  await mutateAuthority(kind, value);
  gate.release();
  await running;
}

test('send start rejects every authority drift committed while adapter preflight is pending', async (t) => {
  for (const kind of ['Stop', 'instruction', 'policy', ...Object.keys(INELIGIBLE_DRIFT)]) {
    await t.test(kind, async (t) => {
      const value = await preparedSendScenario(t, `send-${kind}`);
      await driftDuringPreflight(value, kind);

      assert.equal(value.endpoint.submissions, 0);
      const [attempt] = await value.database.listAttempts(value.task.taskId);
      assert.equal(attempt?.sendStartedAt, undefined);
      if (INELIGIBLE_DRIFT[kind]) assert.match(attempt?.ambiguityReason ?? '', INELIGIBLE_DRIFT[kind]);
    });
  }
});

test('send start goes on across a change that leaves its exact target eligible', async (t) => {
  for (const kind of ELIGIBLE_DRIFT) {
    await t.test(kind, async (t) => {
      const value = await preparedSendScenario(t, `send-eligible-${kind}`);
      await driftDuringPreflight(value, kind);

      assert.equal(value.endpoint.submissions, 1);
      assert.ok((await value.database.listAttempts(value.task.taskId))[0]?.sendStartedAt);
    });
  }
});

/** Commits the `kind` change while the open's endpoint resolution is pending; returns why the open was refused. */
async function driftDuringResolution(t: TestContext, kind: string): Promise<{ value: Scenario; refusal?: string }> {
  const value = await scenario(t, `open-${kind}`);
  await value.service.runUntilIdle({ maxOperations: 2 });
  let refusal: string | undefined;
  value.service.subscribe((event) => {
    if (event.type === 'configuration_changed') refusal = event.detail;
  });
  const gate = new Gate();
  value.setResolutionGate(gate);

  const running = value.service.runUntilIdle({ maxOperations: 1 });
  await waitForGate(gate, 'endpoint resolution');
  await mutateAuthority(kind, value);
  gate.release();
  await running;
  return { value, ...(refusal ? { refusal } : {}) };
}

test('session open rejects every authority drift committed during endpoint resolution', async (t) => {
  for (const kind of ['Stop', 'instruction', ...Object.keys(INELIGIBLE_DRIFT)]) {
    await t.test(kind, async (t) => {
      const { value, refusal } = await driftDuringResolution(t, kind);

      assert.equal(value.endpoint.createCalls, 0);
      assert.equal(value.endpoint.attachCalls, 0);
      if (INELIGIBLE_DRIFT[kind]) assert.match(refusal ?? '', INELIGIBLE_DRIFT[kind]);
    });
  }
});

test('session open goes on across a change that leaves its exact target eligible', async (t) => {
  // A policy saved meanwhile is caught by the turn's send, which compares the policy its step was decided under.
  for (const kind of [...ELIGIBLE_DRIFT, 'policy']) {
    await t.test(kind, async (t) => {
      const { value, refusal } = await driftDuringResolution(t, kind);

      assert.equal(refusal, undefined);
      assert.equal(value.endpoint.createCalls, 1);
    });
  }
});

test('exact attach is rejected when Stop commits during identity preparation', async (t) => {
  const value = await scenario(t, 'attach-identity', false);
  await value.service.runUntilIdle({ maxOperations: 2 });
  const gate = new Gate();
  value.endpoint.identifyGate = gate;

  const running = value.service.runUntilIdle({ maxOperations: 1 });
  await waitForGate(gate, 'identity preparation');
  await value.service.stopTask(value.task.taskId);
  gate.release();
  await running;

  assert.equal(value.endpoint.createCalls, 0);
  assert.equal(value.endpoint.attachCalls, 0);
});

test('create intent is durably marked unknown before the adapter can create a native session', async (t) => {
  const value = await scenario(t, 'durable-open-marker');
  await value.service.runUntilIdle({ maxOperations: 2 });
  const gate = new Gate();
  value.endpoint.createGate = gate;

  const running = value.service.runUntilIdle({ maxOperations: 1 });
  await waitForGate(gate, 'native create');
  const [session] = await value.database.listSessions('workspace-1');
  assert.equal(session?.state, 'disconnected');
  assert.equal(session?.nativeLocator, PENDING_NATIVE_LOCATOR);
  gate.release();
  await running;
});

test('pre-send recovery evidence is durable before the native mutation starts', async (t) => {
  const value = await scenario(t, 'durable-pre-send-anchor');
  await value.service.runUntilIdle({ maxOperations: 3 });
  value.endpoint.preflightAnchor = 'turn-anchor:none';
  const gate = new Gate();
  value.endpoint.submitGate = gate;

  const running = value.service.runUntilIdle({ maxOperations: 1 });
  await waitForGate(gate, 'native submit');

  const [attempt] = await value.database.listAttempts(value.task.taskId);
  assert.equal(attempt?.nativeAttemptAnchor, 'turn-anchor:none');
  assert.ok(attempt?.sendStartedAt);
  assert.equal(attempt?.state.delivery, 'unknown');

  gate.release();
  await running;
});
