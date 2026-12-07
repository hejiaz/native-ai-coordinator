// Planner acceptance scenarios: each walks subscription usage through the availability filter, renders the router's
// full brief with the shipped model notes, and runs the structural guards on the router's choice. The only
// deterministic judgment is availability; which available option suits the work is the router's call, informed by the
// notes the brief carries.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  modelProfiles,
  offeredTarget,
  optionName,
  optionNames,
  PlannerDecisionError,
  renderFullBrief,
  resolveSend,
  validateFrontier,
  type ActiveSession,
  type ExecutableAction,
  type RouterInput,
  type WaitableDependency,
} from '@native-ai/routing';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import {
  modelNoteFor,
  sha256,
  type ArtifactRef,
  NOTE_FACTS,
  type ModelNotes,
  type ResolvedTarget,
  type SubscriptionResourceRecord,
  type TaskPlanningPreferences,
} from '@native-ai/shared';
import { availableOptions } from '../src/routing/availability.ts';

const NOW = '2026-09-23T12:00:00.000Z';
const RESET = '2026-09-23T14:00:00.000Z';

function target(id: string, providerId: string, nativeModeId: string, modelId: string, effortId = 'provider_default'): ResolvedTarget {
  return { targetId: id, surfaceId: `surface:${id}`, key: { providerId, accountBindingId: `account:${providerId}`, nativeModeId, modelId, effortId } };
}

const FABLE = target('claude-fable', 'anthropic', 'coding_agent', 'fable');
const OPUS = target('claude-opus', 'anthropic', 'coding_agent', 'opus-5');
const SONNET = target('claude-sonnet', 'anthropic', 'coding_agent', 'sonnet-5');
const HAIKU = target('claude-haiku', 'anthropic', 'coding_agent', 'haiku-4.5');
const TERRA = target('codex-terra', 'openai', 'coding_agent', 'gpt-5.6-terra', 'medium');
const GPT55 = target('chatgpt-5.5', 'openai', 'chat', 'gpt-5.5');
const PRO_LOW = target('gemini-pro-low', 'google', 'chat', 'pro', 'low');
const RESEARCH = target('gemini-research', 'google', 'deep_research', 'provider_default');
const GROK = target('grok-chat', 'xai', 'chat', 'grok');

function usage(subject: ResolvedTarget, usedPercent: number, resetsAt: string | null = RESET): SubscriptionResourceRecord {
  return {
    resourceId: `resource:${subject.targetId}`, providerId: subject.key.providerId, accountBindingId: subject.key.accountBindingId,
    quotaScopeId: subject.key.accountBindingId, quotaPoolId: `pool:${subject.targetId}`, surfaceIds: [subject.surfaceId], revision: 1, state: 'fresh',
    ordinaryUsageAllowed: true, planLabel: 'plus', windows: [{ windowId: 'five-hour', usedPercent, resetsAt }],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: NOW, expiresAt: '2026-09-23T12:05:00.000Z',
  };
}

function exhausted(subject: ResolvedTarget, expiresAt: string): SubscriptionResourceRecord {
  return { ...usage(subject, 0), ordinaryUsageAllowed: false, windows: [], expiresAt };
}

interface Scenario {
  goal: string;
  /** Options the user enabled and connected; the availability filter runs on these. */
  targets: ResolvedTarget[];
  resources?: SubscriptionResourceRecord[];
  files?: string[];
  preferences?: Partial<TaskPlanningPreferences>;
  activeSessions?: ActiveSession[];
  outputs?: ArtifactRef[];
  waitableDependencies?: WaitableDependency[];
  notes?: ModelNotes;
}

function file(name: string): ArtifactRef {
  return {
    artifactId: `artifact:${name}`, workspaceId: 'workspace:one', relativePath: name,
    revisionHash: sha256(name),
    readiness: 'ready', provenance: 'user_supplied', accessMethod: 'controller', sourceTimestamp: NOW,
  };
}

function route(scenario: Scenario) {
  const preferences: TaskPlanningPreferences = {
    planner: null,
    maxConcurrentWorkers: 2,
    preferredTargetIds: [], excludedTargetIds: [],
    maxNativeTurns: 8, allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 10 }, ...scenario.preferences,
  };
  const sessions = scenario.activeSessions ?? [];
  const resources = scenario.resources ?? [];
  const { available, unavailable } = availableOptions(scenario.targets, resources, preferences.allowance, NOW);
  const eligible = available.filter(({ targetId }) => !preferences.excludedTargetIds.includes(targetId));
  const contextTargets = [...scenario.targets, ...sessions.map(({ target: session }) => session)];
  const input: RouterInput = {
    workspaceId: 'workspace:one', instructions: [{ revision: 1, text: scenario.goal }],
    eligible, unavailable,
    operationSupportByTarget: Object.fromEntries(eligible.map(({ targetId }) => [targetId,
      ['create', 'attach', 'submit', 'observe', 'collect', 'workspace_write', 'workspace_read']])),
    targetContextById: Object.fromEntries(contextTargets.map(({ targetId }) => [targetId,
      { reachesWorkspace: true, allowance: 'unknown' }])),
    activeSessions: sessions, steps: [], outcomeContext: [],
    ...(scenario.waitableDependencies ? { waitableDependencies: scenario.waitableDependencies } : {}),
    artifacts: [...(scenario.files ?? []).map(file), ...(scenario.outputs ?? [])],
    planningPreferences: preferences,
    capacityNow: { now: NOW },
  };
  const brief = renderFullBrief(input, scenario.notes ?? SEED_MODEL_NOTES).text;
  return { input, brief, offered: eligible.map(({ targetId }) => targetId), section: (title: string) => section(brief, title) };
}

/** The lines of one brief section, from its title up to the next blank line. */
function section(brief: string, title: string): string {
  const start = brief.indexOf(`\n${title}`);
  assert.notEqual(start, -1, `brief has a ${title} section`);
  const end = brief.indexOf('\n\n', start + 1);
  return brief.slice(start + 1, end === -1 ? undefined : end);
}

const guard = (actions: ExecutableAction[], input: RouterInput) => validateFrontier(actions, input);
const accepted = { ok: true };
/** The name the brief gives `target`, which the router writes for a step on it. */
const nameOf = (target: ResolvedTarget, input: RouterInput) => optionName(optionNames(input), target.targetId);
/** The router's send of one step `to` a choice, as the harness resolves it on the menu the brief showed. */
const send = (to: string, instruction: string, input: RouterInput, inputs?: string[]) =>
  resolveSend({ kind: 'send', steps: [{ to, instruction, ...inputs ? { inputs } : {} }] }, input, []);
const notOnTheMenu = (to: string) => (error: unknown) => error instanceof PlannerDecisionError &&
  error.message.startsWith(`"${to}" is not an option or session the brief offers; send to one of: `);

test('repo refactor: every option is offered, its model\'s notes in the profiles, and the router\'s pick is its own call', () => {
  const { input, offered, section: of } = route({
    goal: 'Refactor the scheduler across the repository and prove the new lock ordering cannot deadlock.',
    targets: [FABLE, OPUS, HAIKU, TERRA],
  });
  assert.deepEqual(offered, [FABLE, OPUS, HAIKU, TERRA].map(({ targetId }) => targetId));
  const profiles = modelProfiles([...input.eligible, ...input.unavailable ?? []], SEED_MODEL_NOTES);
  for (const option of [FABLE, TERRA]) {
    const note = modelNoteFor(SEED_MODEL_NOTES, option.key.providerId, option.key.modelId);
    assert.ok(note, `${option.targetId} has shipped notes`);
    for (const key of NOTE_FACTS) {
      if (!note[key]) continue;
      assert.ok(profiles.includes(`- ${key}: ${note[key]}`), option.targetId);
      assert.ok(!of('OPTIONS').includes(note[key]), 'a model\'s facts are the profiles\', not the brief\'s');
    }
  }
  assert.deepEqual(guard(send(nameOf(FABLE, input), 'Do the work.', input).actions, input), accepted);
  assert.deepEqual(guard(send(nameOf(HAIKU, input), 'Do the work.', input).actions, input), accepted,
    'no capability rule second-guesses the router among available options');
});

test('deep web research: an exhausted chat is listed as unavailable until its reported end and cannot be dispatched', () => {
  const { input, offered, section: of } = route({
    goal: 'Survey what regulators published about battery recycling this year, with sources.',
    targets: [RESEARCH, GROK, GPT55], resources: [exhausted(GPT55, RESET)],
  });
  assert.deepEqual(offered, [RESEARCH.targetId, GROK.targetId]);
  assert.match(of('UNAVAILABLE NOW'), new RegExp(`\n- openai/chat/gpt-5\\.5: reported exhausted; until ${RESET}$`));
  assert.doesNotMatch(of('OPTIONS'), /gpt-5\.5/);
  assert.deepEqual(guard(send(nameOf(RESEARCH, input), 'Do the work.', input).actions, input), accepted);
  assert.throws(() => send(nameOf(GPT55, input), 'Do the work.', input), notOnTheMenu(nameOf(GPT55, input)));
});

test('best vendor near quota: the reserve is a hard block, and dispatch to it is refused', () => {
  const { input, offered, brief, section: of } = route({
    goal: 'Plan the database sharding rollout in detail.',
    targets: [FABLE, TERRA, PRO_LOW], resources: [usage(FABLE, 92), usage(TERRA, 40), usage(PRO_LOW, 55)],
  });
  assert.deepEqual(offered, [TERRA.targetId, PRO_LOW.targetId]);
  // Its reset is UNAVAILABLE NOW's to say; the harness, not the planner, waits for it.
  assert.match(of('UNAVAILABLE NOW'), new RegExp(`\n- anthropic/coding_agent/fable: 8% left, below the 10% reserve; until ${RESET}$`));
  assert.doesNotMatch(brief, /resource_reset|WAITING ON|UNDER WAY/);
  assert.deepEqual(guard(send(nameOf(TERRA, input), 'Do the work.', input).actions, input), accepted);
  assert.throws(() => send(nameOf(FABLE, input), 'Do the work.', input), notOnTheMenu(nameOf(FABLE, input)));
});

test('an unavailable option\'s open session is not on the menu, and a step planned onto it is refused when it acts', () => {
  const session: ActiveSession = { sessionId: 'session:sonnet', target: SONNET, state: 'ready' };
  const { input } = route({
    goal: 'Continue the migration notes.', targets: [SONNET, TERRA], activeSessions: [session],
    resources: [usage(SONNET, 95)],
  });
  assert.throws(() => send(session.sessionId, 'Continue.', input), notOnTheMenu(session.sessionId));
  // A step planned onto it while its option had usage left, acted on now.
  assert.deepEqual(offeredTarget({
    actionId: 'step-1', kind: 'continue_session', sessionId: session.sessionId,
    instruction: 'Continue.', artifactIds: [], artifactRevisions: {},
  }, input), { ok: false, reason: 'session target is no longer eligible; future turns are denied: claude-sonnet' });
});

test('privacy-bound document: a user-excluded vendor is neither offered nor reachable through its open session', () => {
  const session: ActiveSession = { sessionId: 'session:grok', target: GROK, state: 'ready' };
  const { input, offered, brief } = route({
    goal: 'Summarize the salary review notes for the leadership offsite.',
    targets: [SONNET, PRO_LOW], activeSessions: [session], files: ['salary-review.md'],
    preferences: { excludedTargetIds: [GROK.targetId] },
  });
  assert.deepEqual(offered, [SONNET.targetId, PRO_LOW.targetId]);
  // An excluded option is the harness's to keep off the menu, and the brief names it nowhere.
  assert.doesNotMatch(brief, /grok/);
  assert.deepEqual(guard(send(nameOf(SONNET, input), 'Summarize the notes.', input, ['salary-review.md']).actions, input),
    accepted);
  for (const to of [session.sessionId, nameOf(GROK, input)]) {
    assert.throws(() => send(to, 'Summarize the notes.', input, ['salary-review.md']), notOnTheMenu(to));
  }
});

test('the user\'s notes and planner instructions reach the brief verbatim; an edit changes what the router reads', () => {
  const notes: ModelNotes = {
    version: 3, plannerInstructions: 'Use Gemini for anything involving spreadsheets.', plans: {}, modes: [],
    vendors: [{ providerId: 'google', strengths: 'Spreadsheets and long tables.', weaknesses: 'Terse code review.',
      updatedAt: NOW, locked: true, origin: 'user' }],
    models: [{ providerId: 'google', modelId: 'pro', strengths: 'Fast at low effort.', updatedAt: NOW, locked: true,
      origin: 'user' }],
  };
  const { input, section: of } = route({ goal: 'Reconcile the quarterly budget sheets.', targets: [PRO_LOW, TERRA], notes });
  assert.ok(of('OPTIONS').includes('\n- google: strengths: Spreadsheets and long tables. | weaknesses: Terse code ' +
    'review. (2026-09-23, yours)\n  mode chat, works in the folder: google/chat/pro@low\n'), of('OPTIONS'));
  assert.ok(of('OPTIONS').endsWith('\n- openai\n  mode coding_agent, works in the folder: openai/coding_agent/gpt-5.6-terra@medium'),
    'a vendor the notes do not describe gets no invented line');
  assert.match(modelProfiles([...input.eligible, ...input.unavailable ?? []], notes), /\n### pro\n- strengths: Fast at low effort\.\n- as of 2026-09-23, written by the user\n/);
  assert.match(of('PLANNER INSTRUCTIONS'), /- Use Gemini for anything involving spreadsheets\./);
});
