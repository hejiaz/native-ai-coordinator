import assert from 'node:assert/strict';

import { AdapterOperationError, defineAdapterCapabilities } from '@native-ai/endpoint';
import type {
  CollectResult,
  NativeAdapter,
  RecordedTurn,
  SubmissionHandle,
  TurnRequest,
} from '@native-ai/endpoint';
import { everyOperation } from '@native-ai/shared';
import type { ResolvedTarget, SessionIdentity } from '@native-ai/shared';
import type { AttemptSnapshot, CancellationResult, OptionalOperationResult } from '@native-ai/endpoint';
import { validatePolicy, type DerivedTarget, type UserPolicy } from '@native-ai/policy';
import { optionName, optionNames, sessionName, type PlannerDecision, type RouterInput } from '@native-ai/routing';
import type { Clock, CoordinatorDatabase, IdGenerator } from '../src/index.ts';
import { sessionInputRequest } from '../src/runtime/session-input-request.ts';
import { asTargets } from './target-support.ts';

/** One step a test planner sends: a new assignment on a target, or another turn in a session. */
export type TestStep =
  | { kind: 'create_assignment'; targetId: string; objective: string; artifactIds: string[] }
  | { kind: 'continue_session'; sessionId: string; instruction: string; artifactIds: string[] };

/** The name the brief `input` is written from gives the option `targetId`, which a planner's step names it by. */
export function optionTo(input: RouterInput, targetId: string): string {
  return optionName(optionNames(input), targetId);
}

/**
 * The planner's send of one step, written as the planner writes it, by the names the brief gave in `input`: an option
 * by its option name (optionTo), a session by the step that ran in it (or its id when it ran none), and each input
 * file by its path among `input`'s artifacts.
 */
export function sendDecision(step: TestStep, input?: RouterInput): PlannerDecision {
  const path = (artifactId: string) => {
    const file = input?.artifacts.find((artifact) => artifact.artifactId === artifactId);
    if (!file) throw new Error(`a planner names ${artifactId} by its path: pass the input that lists it`);
    return file.relativePath;
  };
  const option = (targetId: string) => {
    if (!input) throw new Error(`a planner names ${targetId} by its option name: pass the input that offers it`);
    return optionTo(input, targetId);
  };
  return { kind: 'send', steps: [{
    to: step.kind === 'create_assignment' ? option(step.targetId)
      : input ? sessionName(input.steps, step.sessionId).name : step.sessionId,
    instruction: step.kind === 'create_assignment' ? step.objective : step.instruction,
    ...(step.artifactIds.length > 0 ? { inputs: step.artifactIds.map(path) } : {}),
  }] };
}

export function finishDecision(options: { answer?: string } = {}): PlannerDecision {
  return { kind: 'finish', ...(options.answer === undefined ? {} : { answer: options.answer }) };
}

export function askUserDecision(question: string): PlannerDecision {
  return { kind: 'ask', question };
}

export const TARGET = {
  targetId: 'opaque-surface:catalog-owned#provider_default',
  surfaceId: 'opaque-surface:catalog-owned',
  key: {
    providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work',
    modelId: 'model', effortId: 'provider_default',
  },
};

export function policy(): UserPolicy {
  return structuredClone(validatePolicy({
    schema_version: 1,
    providers: { fake: { accounts: { 'fake-account': {
      enabled: true, modes: { work: { enabled: true, models: { model: { enabled: true, efforts: { provider_default: true } } } } },
    } } } },
    router: {
      planner: {
        providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work',
        modelId: 'model', effortId: 'provider_default',
      },
      reuse_session: true,
    },
    model_notes: { refresh_target: null },
    planning_defaults: {
      max_concurrent_workers: 2,
      allowance: { unknown_behavior: 'allow_with_local_budget', reserve_percent: 10 },
    },
    autonomy: { dispatch_without_per_step_confirmation: true, max_parallel_native_turns: 2, max_new_assignments_per_task: 4, max_autonomous_native_turns_per_task: 8, max_retries_per_attempt: 1, keep_awake_while_working: true, max_native_turn_minutes: 120 },
    efficiency: { prefer_suitable_existing_session: true, avoid_unchanged_uploads: true },
    permissions: { external_mutations: 'ask' },
  }));
}

/** The fake account's one target, signed in. */
export function targets(): DerivedTarget[] {
  return asTargets([{
    surfaceId: TARGET.surfaceId,
    providerId: TARGET.key.providerId,
    accountBindingId: TARGET.key.accountBindingId,
    nativeModeId: TARGET.key.nativeModeId,
    modelId: TARGET.key.modelId,
    effortIds: ['provider_default'],
    operations: everyOperation((operation) => ({
      support: [
        'create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', 'workspace_write',
        'workspace_read', 'reopen_closed_session',
      ].includes(operation)
        ? 'supported' : 'unknown',
      evidence: 'policy_assessment',
    })),
    liveWorkspace: true, planner: true,
    source: 'maintainer_experiment', confidence: 'medium', timestamp: '2026-09-19T00:00:00.000Z',
  }]);
}

/** DeepSeek Search on its own account: a mode its provider package says searches the web, as a refresh needs. */
export const SEARCH = {
  targetId: 'deepseek-search#provider_default',
  surfaceId: 'deepseek-search',
  key: {
    providerId: 'deepseek', accountBindingId: 'deepseek-account', nativeModeId: 'search',
    modelId: 'provider_default', effortId: 'provider_default',
  },
};

/** The fake account's target and DeepSeek Search, both signed in. */
export function targetsWithSearch(): DerivedTarget[] {
  const [fake] = targets();
  const { surfaceId, key: { providerId, accountBindingId, nativeModeId, modelId } } = SEARCH;
  return [fake!, { entry: { ...fake!.entry, surfaceId, providerId, accountBindingId, nativeModeId, modelId } }];
}

/**
 * `offered` with a surface of the planner's own beside TARGET's, and `configured` planning on it: the fake model at an
 * effort of its own, so the brief names the planner's option apart from TARGET's.
 */
export function plannerOnItsOwnSurface(configured: UserPolicy, offered: DerivedTarget[]): void {
  configured.providers.fake!.accounts['fake-account']!.modes.work!.models.model!.efforts.high = true;
  configured.router.planner = { ...configured.router.planner!, effortId: 'high' };
  const [{ entry }] = targets() as [DerivedTarget];
  offered.push({ entry: { ...entry, surfaceId: 'opaque-surface:router', effortIds: ['high'] } });
}

/** The fake account's policy, permitting DeepSeek Search as well. */
export function policyWithSearch(): UserPolicy {
  const permitted = policy();
  permitted.providers.deepseek = { accounts: { [SEARCH.key.accountBindingId]: { enabled: true, modes: { search: {
    enabled: true, models: { provider_default: { enabled: true, efforts: { provider_default: true } } },
  } } } } };
  return permitted;
}

/** The same target observed again, with what is known of it changed: other targets that leave it eligible. */
export function relabeledTargets(): DerivedTarget[] {
  return targets().map((target) => ({
    ...target, entry: { ...target.entry, confidence: 'high', timestamp: '2026-09-19T06:00:00.000Z' },
  }));
}

export class FakeClock implements Clock {
  private tick = Date.parse('2026-09-19T00:01:00.000Z');
  now(): string { const value = new Date(this.tick).toISOString(); this.tick += 1_000; return value; }
  after(milliseconds: number): string { return new Date(this.tick + milliseconds).toISOString(); }
  advanceTo(timestamp: string): void { this.tick = Date.parse(timestamp); }
}

/** Manual clock for retry tests where reading time must not make delayed work due. */
export class ManualClock implements Clock {
  private tick = Date.parse('2026-09-19T00:01:00.000Z');
  now(): string { return new Date(this.tick).toISOString(); }
  after(milliseconds: number): string { return new Date(this.tick + milliseconds).toISOString(); }
  advanceTo(timestamp: string): void { this.tick = Date.parse(timestamp); }
}

export class SequentialIds implements IdGenerator {
  private value = 0;
  next(prefix: string): string { this.value++; return `${prefix}-${this.value}`; }
}

/** Every cancellation a turn write records on turn `attemptId` from now on, in order. */
export function cancellationWrites(database: CoordinatorDatabase, attemptId: string): unknown[] {
  const written: unknown[] = [];
  const update = database.updateAttempt.bind(database);
  database.updateAttempt = ((id, change) => {
    if (id === attemptId && change.cancellation) written.push(change.cancellation);
    return update(id, change);
  }) as typeof database.updateAttempt;
  return written;
}

/**
 * Prepares queued Ask or queued input `inputId` as its turn for its leased `ask` item, as the Ask processor does:
 * FakeEndpoint's transport and pool, under the test policy's cap.
 */
export async function prepareSessionInputTurn(
  database: CoordinatorDatabase,
  inputId: string,
  queueItemId: string,
  at: string,
  controllerInstanceId = 'preparing-instance',
): Promise<{ status: 'prepared' | 'waiting' | 'cancelled' }> {
  const input = (await database.readSessionInput(inputId))!;
  const task = await database.readTask(input.taskId);
  return database.prepareSessionInputTurn({
    attemptId: inputId, request: sessionInputRequest(task!, input), taskId: input.taskId, sessionId: input.sessionId,
    transport: 'fake-native', capacityPoolId: 'fake-capacity',
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' }, preparedAt: at, updatedAt: at,
  }, queueItemId, {
    queueItemId: `send:${inputId}`, taskId: input.taskId, kind: 'send', urgency: 90, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId: inputId }, createdAt: at, updatedAt: at,
  }, controllerInstanceId);
}

export class FakeEndpoint implements NativeAdapter {
  readonly target: ResolvedTarget = TARGET;
  readonly transportId = 'fake-native';
  readonly capacityPoolId: string = 'fake-capacity';
  submissions = 0;
  submittedRequests: TurnRequest[] = [];
  submittedAttemptIds: string[] = [];
  cancellations = 0;
  throwAfterFirstSend = false;
  collectOverride?: CollectResult;
  collectSequence?: CollectResult[];
  /** Errors the next collects throw, in order, before any result is read. */
  collectFailures: Error[] = [];
  /** The attempt id every submission and observation names, instead of the turn's own. */
  echoedAttemptId?: string;
  submittedBoundLocator?: string;
  submittedPermissionMode?: string;
  observedBoundLocator?: string;
  /** The model observations report the turn ran, as an official client's own messages name it. */
  observedTurnModel?: string;
  attachFailure?: string;
  reopenCalls = 0;
  submitAsRunning = false;
  /** Observations report the turn still running, so it keeps its lease. */
  observeAsRunning = false;
  /** An acknowledged cancel stops the turn, so later observations report it failed instead of finishing it. */
  cancelStopsTurn = false;
  /** The reply an Ask or queued input collects, instead of one echoing its question. */
  sessionInputReply?: string;
  private observeAsStopped = false;
  createLocator = 'fake-session';
  identityLocator: string | null = 'fake-session';
  identityAccountAlias = 'Fake Personal';
  identityNativeVersion?: string;
  createFailures = 0;
  createCalls = 0;
  uniqueCreateLocators = false;
  attachCalls = 0;
  operationLog?: string[];
  preflightFailure?: string;

  capabilities() { return defineAdapterCapabilities({}); }
  async identify(): Promise<SessionIdentity> { return {
    observed: {
      accountAlias: this.identityAccountAlias, nativeModeId: 'work', modelId: 'model', effortId: 'provider_default',
    },
    nativeLocator: this.identityLocator,
    ...(this.identityNativeVersion ? { nativeVersion: this.identityNativeVersion } : {}),
    evidence: 'control_observed' as const,
  }; }
  async create() {
    this.createCalls++;
    this.operationLog?.push('create');
    if (this.createCalls <= this.createFailures) throw new Error('temporary native open failure');
    const locator = this.uniqueCreateLocators ? `${this.createLocator}:${this.createCalls}` : this.createLocator;
    if (this.uniqueCreateLocators) this.identityLocator = locator;
    return { locator };
  }
  async attach(locator: string) {
    this.attachCalls++;
    assert.notEqual(locator, 'pending-first-turn');
    if (this.attachFailure) throw new Error(this.attachFailure);
  }
  async preflight() {
    if (this.preflightFailure) throw new Error(this.preflightFailure);
  }
  async submit(_locator: string, { request }: RecordedTurn): Promise<SubmissionHandle> {
    this.submissions++;
    this.submittedRequests.push(structuredClone(request));
    this.submittedAttemptIds.push(request.attemptId);
    this.operationLog?.push('submit');
    // The bridge's answer is lost after Send, so the failure cannot prove the page pressed nothing.
    if (this.throwAfterFirstSend && this.submissions === 1) {
      throw new AdapterOperationError('submit unknown: connection lost after native accepted send');
    }
    return {
      attemptId: this.echoedAttemptId ?? request.attemptId,
      state: {
        delivery: 'acknowledged' as const,
        turn: this.submitAsRunning ? 'running' as const : 'completed' as const,
        artifact: 'pending' as const,
      },
      attemptStartedAtMs: Date.now(),
      boundLocator: this.submittedBoundLocator,
      ...(this.submittedPermissionMode ? { permissionMode: this.submittedPermissionMode } : {}),
    };
  }
  async observe(_locator: string, { attemptId }: RecordedTurn): Promise<AttemptSnapshot> {
    this.operationLog?.push('observe');
    return {
      attemptId: this.echoedAttemptId ?? attemptId,
      state: {
        delivery: 'acknowledged',
        turn: this.observeAsStopped ? 'failed' : this.observeAsRunning ? 'running' : 'completed',
        artifact: 'pending',
      },
      attemptStartedAtMs: Date.now(),
      boundLocator: this.observedBoundLocator,
      ...(this.observedTurnModel ? { observedModel: this.observedTurnModel } : {}),
    };
  }
  async collect(_locator: string, { request }: RecordedTurn): Promise<CollectResult> {
    this.operationLog?.push('collect');
    const failure = this.collectFailures.shift();
    if (failure) throw failure;
    const sequencedCollect = this.collectSequence?.shift();
    if (request.requestKind === 'session_input') {
      return { provenance: 'native_export_to_local', reply: this.sessionInputReply ?? `Answer: ${request.objective}` };
    }
    if (sequencedCollect) return sequencedCollect;
    if (this.collectOverride) return this.collectOverride;
    return { provenance: 'native_export_to_local', reply: `native result for ${request.objective}\n` };
  }

  async cancel(): Promise<CancellationResult> {
    this.cancellations++;
    if (this.cancelStopsTurn) this.observeAsStopped = true;
    return { status: 'acknowledged', detail: 'cancelled' };
  }
  async reopen(): Promise<OptionalOperationResult<void>> {
    this.reopenCalls++;
    return { status: 'supported', value: undefined };
  }
}
