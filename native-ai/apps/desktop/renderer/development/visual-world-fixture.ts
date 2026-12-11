import type {
  ApprovalSummary,
  CommandResults,
  Lifecycle,
  ReadResults,
  SeatIdentity,
  SessionSummary,
  TaskSummary,
  TeamActivity,
  TeamEvent,
  TeamHandoff,
  TeamMember,
  TeamOutput,
} from '../../shared/contracts.ts';
import {
  connectionTarget as enabledTarget, fromNow, observedIdentity, shownIdentity, target, VISUAL_TARGETS, visualModes,
} from './visual-team-fixture.ts';

/**
 * One example world for every state the screens draw: a studio's tasks, from the running launch brief to a stopped
 * comparison, each opened in its own fixture with the same task list, accounts and allowance. Development only.
 */
export const WORLD_TASK_FIXTURES = [
  'running', 'many-seats', 'outcome-unknown', 'failed', 'dispatch', 'stopping', 'stopped', 'discussion',
  'planner-question', 'finished', 'task-failed', 'long-timeline',
] as const;
export const WORLD_ACCOUNT_FIXTURES = [
  'accounts', 'accounts-no-workspace', 'get-started', 'get-started-accounts', 'get-started-none',
] as const;

export function isWorldFixture(fixture: string): boolean {
  return ([...WORLD_TASK_FIXTURES, ...WORLD_ACCOUNT_FIXTURES] as readonly string[]).includes(fixture);
}

/** The fixtures' timezone, in which their recorded instants read as the local morning times they were written as. */
export const FIXTURE_TIME_ZONE = 'America/Los_Angeles';

/** A local morning time in the fixtures' Pacific timezone (daylight time on their day), as the recorded UTC instant. */
export const at = (time: string) => {
  const [hour, minute] = time.split(':').map(Number);
  return `2026-09-20T${String(hour! + 7).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
};
const WORKSPACE = 'workspace:studio';

const W = {
  planner: VISUAL_TARGETS.planner,
  cowork: VISUAL_TARGETS.cowork,
  research: VISUAL_TARGETS.research,
  codex: VISUAL_TARGETS.codex,
  claudeCode: VISUAL_TARGETS.claudeCode,
  deepseek: VISUAL_TARGETS.deepseek,
  claudeResearch: target('anthropic/research/claude-opus#provider_default', 'anthropic', 'anthropic-team', 'research',
    'claude-opus', 'provider_default'),
  gemini: target('google/chat/gemini-pro#provider_default', 'google', 'google-work', 'chat', 'gemini-pro',
    'provider_default'),
  kimi: target('moonshot/chat/kimi-k3#provider_default', 'moonshot', 'moonshot-home', 'chat', 'kimi-k3',
    'provider_default'),
};
export type Product = keyof typeof W;
const NAMES: Record<Product, string> = {
  planner: 'ChatGPT', cowork: 'Claude Cowork', research: 'Gemini Deep Research', codex: 'Codex',
  claudeCode: 'Claude Code', deepseek: 'DeepSeek', claudeResearch: 'Claude Research', gemini: 'Gemini', kimi: 'Kimi',
};
const ALIASES: Partial<Record<Product, string>> = {
  planner: 'Personal Plus', cowork: 'Team', codex: 'Personal Plus', claudeCode: 'Team', claudeResearch: 'Team',
};
export const seen = (product: Product): SeatIdentity => observedIdentity(W[product], NAMES[product], ALIASES[product]);
const shown = (product: Product): SeatIdentity => shownIdentity(W[product], NAMES[product]);

// ── The task list ─────────────────────────────────────────────────────────────────────────────────────────────────

interface WorldTask { taskId: string; goal: string; status: string; attention: TaskSummary['attention'] }

const TASKS: WorldTask[] = [
  { taskId: 'task:launch', goal: 'Design and validate the launch brief', status: 'active', attention: [] },
  { taskId: 'task:webinar', goal: 'Plan the Studio launch webinar', status: 'paused',
    attention: [{ kind: 'question', count: 1 }] },
  { taskId: 'task:narrative', goal: 'Choose the launch narrative', status: 'paused',
    attention: [{ kind: 'question', count: 1 }] },
  { taskId: 'task:signup', goal: 'Add inline validation to the signup form', status: 'active',
    attention: [{ kind: 'approval', count: 1 }] },
  { taskId: 'task:emails', goal: 'Ship the onboarding emails in three languages', status: 'active', attention: [] },
  { taskId: 'task:notes', goal: 'Compare the top five note apps on pricing and sync', status: 'active', attention: [] },
  { taskId: 'task:beta', goal: 'Summarise the beta feedback', status: 'paused', attention: [] },
  { taskId: 'task:faq', goal: 'Rewrite the pricing page FAQ', status: 'completed', attention: [] },
  { taskId: 'task:retro', goal: 'Summarise last quarter\'s launch retro', status: 'completed', attention: [] },
  { taskId: 'task:press', goal: 'Prepare a press kit outline', status: 'stopped', attention: [] },
  { taskId: 'task:deck', goal: 'Turn the brief into a ten-slide update', status: 'stopped', attention: [] },
];

/** The task each task fixture opens. */
const OPENS: Record<(typeof WORLD_TASK_FIXTURES)[number], string> = {
  running: 'task:launch', 'many-seats': 'task:emails', 'outcome-unknown': 'task:launch', failed: 'task:signup',
  dispatch: 'task:signup', stopping: 'task:notes', stopped: 'task:notes', discussion: 'task:narrative',
  'planner-question': 'task:webinar', finished: 'task:faq', 'task-failed': 'task:deck', 'long-timeline': 'task:launch',
};

export function worldBootstrap(fixture: string): ReadResults['bootstrap'] {
  const opens = (OPENS as Record<string, string | undefined>)[fixture];
  const noWorkspace = fixture === 'accounts-no-workspace' || fixture === 'get-started';
  // Accounts sits beside the task list; getting started and a folderless app have no tasks yet.
  const tasks = opens || fixture === 'accounts' ? TASKS.map((task) => ({ ...task, ...statusIn(fixture, task) })) : [];
  return {
    revision: 7,
    ...(noWorkspace ? {} : { workspaceId: WORKSPACE }),
    ...(opens ? { activeTaskId: opens } : {}),
    developmentMode: 'VISUAL FIXTURE — DEVELOPMENT ONLY',
    workspaces: noWorkspace ? [] : [{ workspaceId: WORKSPACE, displayName: 'Studio launch' }],
    tasks: tasks.map(({ taskId, goal, status, attention }) => ({ taskId, workspaceId: WORKSPACE, goal, status,
      instructionRevision: 1, folder: `.native-ai/tasks/2026-10-16-${taskId.slice(5, 13).padEnd(8, '0')}`,
      attention, stopping: taskId === 'task:notes' && fixture === 'stopping' })),
    sessions: [],
  };
}

/** What `taskId` waits on its owner for in `fixture`: the same in the task list and in the task's own read. */
export function worldAttention(fixture: string, taskId: string): TaskSummary['attention'] {
  const task = TASKS.find((item) => item.taskId === taskId)!;
  return { ...task, ...statusIn(fixture, task) }.attention;
}

/** A fixture whose task is in another state than the list's usual one says so in the list too. */
function statusIn(fixture: string, task: WorldTask): Partial<WorldTask> {
  if (task.taskId === 'task:launch' && fixture === 'outcome-unknown') {
    return { status: 'paused', attention: [{ kind: 'outcome_unknown', count: 1 }] };
  }
  if (task.taskId === 'task:signup' && fixture === 'failed') return { status: 'active', attention: [] };
  if (task.taskId === 'task:notes' && (fixture === 'stopping' || fixture === 'stopped')) return { status: 'stopped' };
  return {};
}

// ── A task, built from a scene ────────────────────────────────────────────────────────────────────────────────────

export interface Seat {
  product: Product;
  activity: TeamActivity;
  assignment?: { id: string; objective: string; state: string; since: string };
  lifecycle?: Partial<Lifecycle>;
  /** When its turn's send started, relative to the real clock, the only clock a turn's time reads. */
  turnStartedAt?: string;
  totals?: TeamMember['assignments'];
  /** Steps it finished before its current one, each with when it finished, as the timeline records them. */
  earlier?: Array<{ id: string; objective: string; since: string; done: string }>;
}

export interface Scene {
  taskId: string;
  status: string;
  /** What the stop recorded, on a stopped task. */
  stop?: { at: string; queuedStepsCancelled: number };
  phase: ReadResults['task']['progress']['summary']['phase'];
  /** Why a paused task paused. */
  pauseText?: string;
  budget?: { remaining: number; limit: number };
  planner: TeamActivity;
  /** When the planner's turn began, while it plans. */
  plannerSince?: string;
  seats: Seat[];
  waiting?: ReadResults['task']['team']['waiting'];
  /** Each dated as main dates it: a ready file by its version, any other a seat makes by its turn's last update. */
  outputs: Array<Omit<TeamOutput, 'producerSessionId' | 'producerAssignmentId'> & {
    by?: Product;
    assignment?: string;
  }>;
  handoffs?: Array<Omit<TeamHandoff, 'fromSessionId' | 'toSessionId'> & { from?: Product; to: Product }>;
  conversation: ReadResults['task']['conversation'];
  /** The planner's latest decision; a task the harness holds waiting for a step has none. */
  decision?: { kind: 'send' | 'ask' | 'finish' };
  events?: TeamEvent[];
  timelineTruncated?: boolean;
}

export const session = (product: Product) => `session:${product}`;
const LIFECYCLE: Record<string, Lifecycle> = {
  running: { delivery: 'acknowledged', turn: 'running', artifact: 'pending', assignment: 'running',
    cancellation: 'not_requested' },
  completed: { delivery: 'acknowledged', turn: 'completed', artifact: 'ready', assignment: 'completed',
    cancellation: 'not_requested' },
  failed: { delivery: 'acknowledged', turn: 'failed', artifact: 'unavailable', assignment: 'failed',
    cancellation: 'not_requested' },
};
const SESSION_STATUS: Record<TeamActivity, SessionSummary['status']> = {
  planning: 'running', working: 'running', uncertain: 'running', idle: 'ready', disconnected: 'disconnected',
  closed: 'closed', waiting: 'ready', stopping: 'running', stopped: 'ready', done: 'ready', failed: 'ready',
};

/** Where a session opens: Claude Code in the terminal by its resume command, every other product in its app. */
function opening(product: Product): { nativeUrl: string } | { resumeCommand: string } {
  return product === 'claudeCode' ? { resumeCommand: `claude --resume ${product}-7f3a` }
    : { nativeUrl: `https://example.com/${product}/7f3a` };
}

function lifecycleOf(seat: Seat): Lifecycle {
  const base = LIFECYCLE[seat.assignment?.state === 'completed' ? 'completed'
    : seat.assignment?.state === 'failed' ? 'failed' : 'running']!;
  return { ...base, ...seat.lifecycle };
}

function member(seat: Seat, role: TeamMember['role'] = 'worker'): TeamMember {
  const { assignment } = seat;
  return {
    sessionId: session(seat.product), identity: seen(seat.product), role, activity: seat.activity,
    ...(seat.turnStartedAt ? { turnStartedAt: seat.turnStartedAt } : {}),
    ...(assignment ? { current: { assignmentId: assignment.id, objective: assignment.objective,
      state: assignment.state, since: assignment.since } } : {}),
    assignments: seat.totals ?? (assignment ? {
      total: 1, active: assignment.state === 'running' ? 1 : 0, completed: assignment.state === 'completed' ? 1 : 0,
    } : { total: 0, active: 0, completed: 0 }),
    // As main dates it: the seat's earliest step.
    joinedAt: seat.earlier?.[0]?.since ?? assignment?.since ?? at('09:20'),
  };
}

function sceneEvents(scene: Scene): TeamEvent[] {
  const events: TeamEvent[] = [];
  for (const seat of scene.seats) {
    for (const step of seat.earlier ?? []) {
      const base = { sessionId: session(seat.product), assignmentId: step.id,
        summary: step.objective };
      events.push({ ...base, at: step.since, kind: 'assigned' }, { ...base, at: step.done, kind: 'finished' });
    }
    const { assignment } = seat;
    if (!assignment) continue;
    const base = { sessionId: session(seat.product), assignmentId: assignment.id };
    events.push({ ...base, at: assignment.since, kind: 'assigned', summary: assignment.objective });
    if (assignment.state === 'completed' || assignment.state === 'failed' || assignment.state === 'cancelled') {
      events.push({ ...base, at: assignment.since, kind: assignment.state === 'completed' ? 'finished'
        : assignment.state, summary: assignment.objective });
    }
  }
  // As main projects them: an event for each hand-off, and a produced event only for a ready file a seat made.
  for (const handoff of scene.handoffs ?? []) {
    events.push({ at: handoff.at, kind: 'handed_off', sessionId: session(handoff.to),
      assignmentId: handoff.toAssignmentId, artifactId: handoff.artifactId, summary: handoff.label });
  }
  for (const output of scene.outputs) {
    if (!output.at || output.userSupplied || !output.by || output.readiness !== 'ready') continue;
    events.push({ at: output.at, kind: 'produced', sessionId: session(output.by), artifactId: output.artifactId,
      summary: output.label });
  }
  const order: Record<TeamEvent['kind'], number> = {
    assigned: 0, handed_off: 1, produced: 2, finished: 3, failed: 3, cancelled: 3,
  };
  return events.sort((left, right) => left.at.localeCompare(right.at) || order[left.kind] - order[right.kind]);
}

export function sceneTask(scene: Scene, attention: TaskSummary['attention']): ReadResults['task'] {
  const seated = new Set(scene.seats.filter(({ activity }) => activity !== 'closed').map(({ product }) => product));
  const workers = (Object.keys(W) as Product[]).filter((product) => product !== 'planner');
  // DeepSeek is out of usage unless the scene seats it.
  const out = (product: Product) => product === 'deepseek' && !seated.has(product);
  const roster = workers.map((product) => out(product)
    ? { identity: shown(product), status: 'unavailable' as const, reason: 'reported exhausted', until: fromNow(35) }
    : { identity: shown(product), surfaceId: W[product].surfaceId,
      status: seated.has(product) ? 'seated' as const : 'offered' as const });
  const workItems = scene.seats.filter(({ assignment }) => assignment).map((seat) => ({
    assignmentId: seat.assignment!.id, sessionId: session(seat.product), objective: seat.assignment!.objective,
    lifecycle: lifecycleOf(seat), updatedAt: seat.assignment!.since,
  }));
  const active = scene.seats.filter(({ assignment }) => assignment?.state === 'running').length;
  const offered = workers.filter((product) => !out(product)).map((product) =>
    ({ identity: shown(product), surfaceId: W[product].surfaceId, chosen: seated.has(product) }));
  return {
    revision: 4, taskId: scene.taskId, workspaceId: WORKSPACE, agentFolder: '.',
    goal: TASKS.find(({ taskId }) => taskId === scene.taskId)!.goal, status: scene.status,
    ...scene.stop ? { stoppedAt: scene.stop.at, queuedStepsCancelled: scene.stop.queuedStepsCancelled } : {},
    progress: {
      taskId: scene.taskId,
      nativeTurnBudget: scene.budget ?? { remaining: 8, limit: 12 },
      summary: {
        phase: scene.phase, ...scene.pauseText ? { pauseText: scene.pauseText } : {}, activeAssignments: active,
        queuedAssignments: scene.waiting?.length ?? 0,
        connectivity: 'current', updatedAt: at('09:30'),
      },
      milestones: [], attention, workItems, lateOutcomes: scene.conversation.flatMap((item) =>
        item.kind === 'native_outcome' && (item.relevance === 'late' || item.relevance === 'superseded')
          ? [{ outcomeId: item.id, relevance: item.relevance }] : []),
    },
    planning: {
      preferenceRevision: 2,
      preferences: {
        planner: { providerId: 'openai', accountBindingId: 'openai-personal', nativeModeId: 'chat',
          modelId: 'gpt-6', effortId: 'high' },
        maxConcurrentWorkers: 4, preferredTargetIds: [], excludedTargetIds: [], maxNativeTurns: 12,
        allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 15 },
      },
      planner: { sessionId: session('planner'), revision: 3, ...opening('planner'),
        identity: seen('planner'),
        selectionExplanation: 'Chosen for this task.',
        pinnedUnavailable: false },
      ...(scene.decision ? { latestDecision: { kind: scene.decision.kind, reconsiderWhen: [],
        targets: { offered, unavailable: workers.filter(out).map((product) =>
          ({ identity: shown(product), reason: 'reported exhausted', until: fromNow(35) })) } } } : {}),
    },
    conversation: scene.conversation,
    efficiency: {
      sessionReuseCount: 0,
      uploadBytesAvoided: { value: null, confidence: 'unknown' },
      setupMaintenanceMs: { value: null, confidence: 'unknown' },
    },
    sessions: scene.seats.map((seat) => ({
      sessionId: session(seat.product), revision: 3, identity: seen(seat.product), ...opening(seat.product),
      status: SESSION_STATUS[seat.activity], replacementSupported: true, revalidateSupport: 'supported',
      nextTurnSupport: 'supported',
      ...(seat.activity === 'working' ? { currentTurnId: `turn:${seat.product}` } : {}),
      // A session's summary keeps every step it took: the ones it finished, then its current one.
      assignments: [...(seat.earlier ?? []).map(({ id, objective }) => ({ assignmentId: id, objective,
        lifecycle: LIFECYCLE.completed!, artifactIds: [], artifacts: [] })),
      ...seat.assignment ? [{ assignmentId: seat.assignment.id, objective: seat.assignment.objective,
        lifecycle: lifecycleOf(seat), artifactIds: [], artifacts: [] }] : []],
    })),
    team: {
      members: [{ ...member({ product: 'planner', activity: scene.planner }, 'planner'),
        ...scene.plannerSince ? { turnStartedAt: scene.plannerSince } : {} },
        ...scene.seats.map((seat) => member(seat))],
      waiting: scene.waiting ?? [],
      outputs: scene.outputs.map(({ by, assignment, ...output }) => ({
        ...output, producerSessionId: by ? session(by) : null, producerAssignmentId: assignment ?? null,
      })),
      handoffs: (scene.handoffs ?? []).map(({ from, to, ...handoff }) => ({
        ...handoff, fromSessionId: from ? session(from) : null, toSessionId: session(to),
      })),
      timeline: scene.events ?? sceneEvents(scene),
      timelineTruncated: scene.timelineTruncated ?? false,
      roster,
    },
  };
}

// ── Workspace reads ───────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The workspace's approvals, each the planner's request to send a step: the signup step, which the failed moment
 * precedes, and an earlier one you denied.
 */
export function worldApprovals(taskId: string | undefined, fixture?: string): ReadResults['approvals'] {
  const common = { revision: 1, actionDigest: 'b'.repeat(64), asker: seen('planner'), target: shown('codex'),
    display: { operation: 'dispatch:create_assignment', targetLabel: W.codex.targetId } };
  const items: ApprovalSummary[] = [
    { ...common, approvalId: 'dispatch-approval:signup', taskId: 'task:signup',
      summary: 'Add inline validation to the email and password fields', decision: 'pending' },
    { ...common, approvalId: 'dispatch-approval:emails', taskId: 'task:emails',
      summary: 'Translate the onboarding emails into German', decision: 'denied' },
  ];
  return { revision: 2, items: items.filter((item) => (taskId === undefined || item.taskId === taskId)
    && !(fixture === 'failed' && item.decision === 'pending')) };
}

/** The workspace's allowance: fresh pools, one out of date, one exhausted, and an account nobody has checked. */
export function worldResources(): ReadResults['subscription_resources'] {
  const pool = (resourceId: string, products: Product[], quotaPoolId: string, remainingPercent: number | null,
    extra: Partial<ReadResults['subscription_resources']['items'][number]> = {}) => {
    const { providerId, accountBindingId } = W[products[0]!];
    return {
      resourceId: `resource:${resourceId}`, providerId, accountBindingId, quotaPoolId,
      quotaScopeId: providerId === 'openai' ? 'subscription:visual-openai' : accountBindingId,
      surfaceIds: products.map((product) => W[product].surfaceId), targets: products.map(shown),
      refreshTargetId: W[products[0]!].targetId, state: 'fresh' as const, ordinaryUsageAllowed: true,
      planLabel: ALIASES[products[0]!] ?? null, remainingPercent, spent: false, source: 'native_control_protocol',
      confidence: 'reported' as const, observedAt: fromNow(-2), ...extra,
    };
  };
  const resets = (days: number) => ({ windowId: 'weekly', kind: 'weekly' as const, resetsAt: fromNow(days * 1440) });
  return {
    revision: 5, workspaceId: WORKSPACE,
    items: [
      pool('cowork', ['cowork', 'claudeResearch'], 'anthropic-cowork', 41,
        { state: 'stale', observedAt: fromNow(-14), binding: resets(3) }),
      pool('claude-code', ['claudeCode'], 'anthropic-coding', 41, { binding: resets(3) }),
      pool('codex', ['codex'], 'openai-codex-work', 68, { binding: resets(2) }),
      pool('chatgpt', ['planner'], 'openai-chat', 80),
      pool('research', ['research', 'gemini'], 'google-research', 75),
      pool('deepseek', ['deepseek'], 'deepseek-chat', 0, { ordinaryUsageAllowed: false, spent: true,
        source: 'native_page', binding: { windowId: 'daily', kind: 'daily', resetsAt: fromNow(35) } }),
    ],
    accountChecks: [shown('kimi')],
  };
}

const CONNECTIONS = [
  { connectionId: 'google-work', revision: 4, providerId: 'google', method: 'browser' as const, label: 'Gemini browser',
    modes: visualModes('google', ['chat', 'deep_research']),
    accountName: 'work@example.com', status: 'not_connected' as const, billing: 'subscription',
    detail: 'Signed out of gemini.google.com in Chrome at 09:12, at the last check. Sign in there, then check again.',
    checkedAt: at('09:12') },
  { connectionId: 'anthropic-team', revision: 3, providerId: 'anthropic', method: 'browser' as const,
    modes: visualModes('anthropic', ['cowork', 'research', 'coding_agent']),
    label: 'Claude browser', accountName: 'team@example.com', status: 'connected' as const, billing: 'subscription',
    checkedAt: fromNow(-14) },
  { connectionId: 'openai-personal', revision: 3, providerId: 'openai', method: 'browser' as const,
    modes: visualModes('openai', ['chat', 'work', 'deep_research']),
    label: 'ChatGPT browser', accountName: 'Owner Name', status: 'connected' as const,
    billing: 'subscription', checkedAt: fromNow(-1) },
  { connectionId: 'deepseek-home', revision: 2, providerId: 'deepseek', method: 'browser' as const,
    modes: visualModes('deepseek', ['chat']),
    label: 'DeepSeek browser', status: 'connected' as const, billing: 'subscription',
    checkedAt: fromNow(-3) },
  { connectionId: 'moonshot-home', revision: 2, providerId: 'moonshot', method: 'browser' as const,
    modes: visualModes('moonshot', ['chat']),
    label: 'Kimi browser', accountName: 'home@example.com', status: 'connected' as const, billing: 'subscription',
    checkedAt: fromNow(-3) },
  { connectionId: 'openai-client', revision: 3, providerId: 'openai', method: 'official_client' as const,
    modes: visualModes('openai', ['coding_agent']), label: 'OpenAI Codex client', accountName: 'owner@example.com',
    status: 'connected' as const, billing: 'subscription', checkedAt: fromNow(-1) },
];

/** A connection target the policy enables, unless the scene says otherwise. */
function connectionTarget(requested: ReturnType<typeof target>, displayName: string,
  extra: Partial<ReadResults['connection_status']['targets'][number]> = {}):
  ReadResults['connection_status']['targets'][number] {
  return { ...enabledTarget(requested, displayName), ...extra };
}

export function worldConnections(fixture: string): ReadResults['connection_status'] {
  if (fixture === 'get-started' || fixture === 'get-started-none') return { revision: 0, connections: [], targets: [], subscriptionAccounts: [] };
  if (fixture === 'get-started-accounts') {
    // Found at a cold start: nothing is on until the owner turns it on.
    return { revision: 1, connections: [CONNECTIONS[5]!], targets: [connectionTarget(W.codex, 'Codex',
      { policyStatus: 'disabled' })], subscriptionAccounts: [] };
  }
  const signedOut = { availability: 'unavailable' as const,
    availabilityDetail: 'This account cannot be used now: signed out.' };
  const codexMini = target('openai/coding_agent/gpt-6-codex-mini#high', 'openai', 'openai-client', 'coding_agent',
    'gpt-6-codex-mini', 'high');
  const extended = target('openai/chat/gpt-6#extended', 'openai', 'openai-personal', 'chat', 'gpt-6', 'extended');
  const work = target('openai/work/gpt-6#high', 'openai', 'openai-personal', 'work', 'gpt-6', 'high');
  return {
    revision: 9,
    subscriptionAccounts: [{ subscriptionAccountId: 'subscription:visual-openai', providerId: 'openai',
      accountBindingIds: ['openai-personal', 'openai-client'] }],
    connections: CONNECTIONS,
    targets: [
      connectionTarget(W.planner, 'ChatGPT'),
      connectionTarget(extended, 'ChatGPT'),
      connectionTarget(work, 'ChatGPT Work', { policyStatus: 'disabled' }),
      connectionTarget(W.codex, 'Codex'),
      connectionTarget(codexMini, 'Codex', { policyStatus: 'disabled' }),
      connectionTarget(W.cowork, 'Claude Cowork'),
      connectionTarget(W.claudeResearch, 'Claude Research'),
      connectionTarget(W.claudeCode, 'Claude Code'),
      connectionTarget(W.research, 'Gemini Deep Research', signedOut),
      connectionTarget(W.gemini, 'Gemini', signedOut),
      connectionTarget(W.deepseek, 'DeepSeek', { availability: 'unavailable',
        availabilityDetail: 'This account cannot be used now: usage exhausted until later today.' }),
      connectionTarget(W.kimi, 'Kimi'),
    ],
  };
}

const EXTENSION_DEFERRED = 'The Native AI Coordinator extension is not connected yet. Open Chrome; detection runs '
  + 'again in a minute.';

/**
 * What detecting accounts finds: no extension yet and a client not installed; while getting started also the Codex
 * app, and nothing at all before an account exists.
 */
export function worldDetection(fixture: string): CommandResults['connect_detected_accounts']['results'] {
  if (fixture === 'get-started-none' || fixture === 'get-started') {
    return [{ method: 'browser', outcome: 'deferred',
      detail: EXTENSION_DEFERRED }];
  }
  return [
    { method: 'browser', outcome: 'deferred',
      detail: EXTENSION_DEFERRED },
    ...fixture === 'get-started-accounts' ? [{ providerId: 'openai', method: 'official_client' as const,
      connectionId: 'openai-personal', outcome: 'connected' as const,
      detail: 'Codex app 0.42 is signed in as owner@example.com.' }] : [],
    { providerId: 'anthropic', method: 'official_client', outcome: 'not_detected',
      detail: 'Claude Code is not installed on this Mac.' },
  ];
}

/** Every world target, for the policy that enables them; the disabled mode and model stay off. */
export const WORLD_POLICY_TARGETS = [
  W.planner, W.codex, W.cowork, W.claudeResearch, W.claudeCode, W.research, W.gemini, W.deepseek, W.kimi,
  target('openai/chat/gpt-6#extended', 'openai', 'openai-personal', 'chat', 'gpt-6', 'extended'),
];
