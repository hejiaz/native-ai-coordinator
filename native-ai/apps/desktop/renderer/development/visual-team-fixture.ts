import type {
  ReadResults,
  SeatIdentity,
  SessionSummary,
  TaskTeamProjection,
  TeamActivity,
  TeamEvent,
  TeamHandoff,
  TeamMember,
} from '../../shared/contracts.ts';
import { PROVIDER_CONTRACTS } from '@native-ai/native-bridge/provider-contracts';
import type { AccountGroup } from '@native-ai/shared/browser';

/** Synthetic read data uses the provider's declared groups; these fixtures never decide real eligibility. */
export function visualAccountGroup(providerId: string, nativeModeId: string): AccountGroup {
  const contract = PROVIDER_CONTRACTS.find((provider) => provider.providerId === providerId)?.contract;
  const mode = nativeModeId === 'coding_agent' ? providerId === 'openai' ? 'work' : 'cowork' : nativeModeId;
  return contract?.modes[mode]?.metadata.accountGroup ?? { id: 'account', label: 'Account' };
}
/** What the provider's package says to expect of a mode, read from its declaration. */
function visualExpectation(providerId: string, nativeModeId: string): { expectation?: string } {
  const contract = PROVIDER_CONTRACTS.find((provider) => provider.providerId === providerId)?.contract;
  const expectation = contract?.modes[nativeModeId]?.metadata.expectation;
  return expectation ? { expectation } : {};
}
export function visualModes(providerId: string, modes: string[]) {
  return modes.map((nativeModeId) => ({ nativeModeId, accountGroup: visualAccountGroup(providerId, nativeModeId) }));
}

/** The page's load, read once: two reads of one record name the same instant, as main's stored records do. */
const LOADED = Date.now();
/** Relative to the real clock, the only clock a countdown reads, so captures always show the same countdown. */
export const fromNow = (minutes: number) => new Date(LOADED + minutes * 60_000).toISOString();

/**
 * One cross-vendor run, shaped exactly like the utility's team projection: a ChatGPT planner, Claude Cowork drafting,
 * Gemini Deep Research checking the audience evidence, and Codex reviewing an exact brief revision. Development only.
 */
export const T = (minute: number) => `2026-09-20T16:${String(minute).padStart(2, '0')}:00.000Z`;
export const BRIEF_REVISION = 'sha256:51af…9c2e';
const EARLIER_BRIEF_REVISION = 'sha256:0c3b…77e1';
const AUDIENCE_REVISION = 'sha256:9d07…a311';

export const VISUAL_TARGETS = {
  planner: target('openai/chat/gpt-6#high', 'openai', 'openai-personal', 'chat', 'gpt-6', 'high'),
  cowork: target('anthropic/cowork/claude-opus#high', 'anthropic', 'anthropic-team', 'cowork', 'claude-opus', 'high'),
  research: target('google/deep_research/gemini-pro#provider_default', 'google', 'google-work', 'deep_research',
    'gemini-pro', 'provider_default'),
  codex: target('openai/coding_agent/gpt-6-codex#high', 'openai', 'openai-client', 'coding_agent', 'gpt-6-codex', 'high'),
  claudeCode: target('anthropic/coding_agent/claude-opus#high', 'anthropic', 'anthropic-team', 'coding_agent',
    'claude-opus', 'high'),
  deepseek: target('deepseek/chat/deepseek-v4#provider_default', 'deepseek', 'deepseek-home', 'chat', 'deepseek-v4',
    'provider_default'),
};

type Variant = 'parallel' | 'review' | 'recovery' | 'team';

export function teamVariant(fixture: string): Variant {
  return fixture === 'build-review' ? 'review' : fixture === 'recovery' ? 'recovery' : fixture === 'team' ? 'team' : 'parallel';
}

export function visualTeam(fixture: string): TaskTeamProjection {
  const variant = teamVariant(fixture);
  const review = variant === 'review';
  const members: TeamMember[] = [
    member('session:planner', 'planner', 'ChatGPT', VISUAL_TARGETS.planner, variant === 'team' ? 'planning' : 'idle', T(20), {
      accountAlias: 'Personal Plus', ...variant === 'team' ? { turnStartedAt: T(28) } : {},
    }),
    member('session:cowork', 'worker', 'Claude Cowork', VISUAL_TARGETS.cowork,
      variant === 'team' ? 'working' : 'done', T(21), {
        accountAlias: 'Team',
        current: variant === 'team'
          ? current('assignment:revise', 'Tighten the brief around the strongest claim', 'running', T(27))
          : current('assignment:draft', 'Draft the launch brief from the notes', 'completed', T(21)),
        assignments: variant === 'team' ? { total: 2, active: 1, completed: 1 } : { total: 1, active: 0, completed: 1 },
      }),
    member('session:research', 'worker', 'Gemini Deep Research', VISUAL_TARGETS.research,
      review ? 'done' : variant === 'recovery' ? 'uncertain' : 'working', T(27), {
        current: current('assignment:audience', 'Test the audience narrative against current evidence',
          review ? 'completed' : 'running', T(27)),
        assignments: review ? { total: 1, active: 0, completed: 1 } : { total: 1, active: 1, completed: 0 },
      }),
  ];
  if (review || variant === 'team') {
    members.push(member('session:codex', 'worker', 'Codex', VISUAL_TARGETS.codex, 'working', T(24), {
      accountAlias: 'Personal Plus', turnStartedAt: fromNow(-6),
      current: current('assignment:review', 'Review the brief revision against the acceptance criteria',
        'running', review ? T(30) : T(24)),
    }));
  }
  const outputs: TaskTeamProjection['outputs'] = [
    { artifactId: 'artifact:notes', label: 'notes/launch-notes.md', revisionHash: 'sha256:a41e…0b52', readiness: 'ready',
      producerSessionId: null, producerAssignmentId: null, userSupplied: true, at: null },
    { artifactId: 'artifact:brief', label: 'working/launch-brief.md', revisionHash: BRIEF_REVISION, readiness: 'ready',
      producerSessionId: 'session:cowork', producerAssignmentId: 'assignment:draft', userSupplied: false, at: T(26) },
    { artifactId: 'artifact:audience', label: 'working/audience-evidence.md',
      revisionHash: review ? AUDIENCE_REVISION : null, readiness: review ? 'ready' : 'writing',
      producerSessionId: 'session:research', producerAssignmentId: 'assignment:audience', userSupplied: false,
      at: review ? T(29) : null },
  ];
  const handoffs: TeamHandoff[] = [
    handoff('artifact:notes', 'notes/launch-notes.md', 'sha256:a41e…0b52', null, 'session:cowork', 'assignment:draft',
      'execute', 'current', T(21)),
    handoff('artifact:brief', 'working/launch-brief.md', BRIEF_REVISION, 'session:cowork', 'session:research',
      'assignment:audience', 'verify', 'current', T(27)),
  ];
  if (review) {
    handoffs.push(
      handoff('artifact:brief', 'working/launch-brief.md', BRIEF_REVISION, 'session:cowork', 'session:codex',
        'assignment:review', 'review', 'current', T(30)),
      handoff('artifact:audience', 'working/audience-evidence.md', AUDIENCE_REVISION, 'session:research', 'session:codex',
        'assignment:review', 'review', 'current', T(30)),
    );
  }
  if (variant === 'team') {
    handoffs.push({ ...handoff('artifact:brief', 'working/launch-brief.md', EARLIER_BRIEF_REVISION, 'session:cowork',
      'session:codex', 'assignment:review', 'review', 'stale', T(24)), newerRecordedAt: T(26) });
  }
  const waiting = review ? [] : [{
    assignmentId: 'assignment:positioning', objective: 'Develop positioning alternatives',  since: T(27),
  }];
  return {
    members, waiting, outputs, handoffs, timeline: timeline(variant, handoffs), timelineTruncated: false,
    roster: [
      roster(VISUAL_TARGETS.cowork, 'Claude Cowork', 'seated'),
      roster(VISUAL_TARGETS.research, 'Gemini Deep Research', 'seated'),
      roster(VISUAL_TARGETS.codex, 'Codex', review || variant === 'team' ? 'seated' : 'offered'),
      roster(VISUAL_TARGETS.claudeCode, 'Claude Code', 'offered'),
      { identity: shownIdentity(VISUAL_TARGETS.deepseek, 'DeepSeek'),
        // Relative to the real clock, the only clock the countdown reads, as the allowance fixture does.
        status: 'unavailable', reason: 'reported exhausted', until: fromNow(35) },
    ],
  };
}

function timeline(variant: Variant, handoffs: readonly TeamHandoff[]): TeamEvent[] {
  const events: TeamEvent[] = [
    event(T(21), 'assigned', 'session:cowork', 'Draft the launch brief from the notes', 'assignment:draft'),
    event(T(26), 'produced', 'session:cowork', 'working/launch-brief.md', 'assignment:draft', 'artifact:brief'),
    event(T(26), 'finished', 'session:cowork', 'Draft the launch brief from the notes', 'assignment:draft'),
    event(T(27), 'assigned', 'session:research', 'Test the audience narrative against current evidence',
      'assignment:audience'),
    event(T(27), 'assigned', null, 'Develop positioning alternatives', 'assignment:positioning'),
  ];
  for (const item of handoffs) {
    events.push(event(item.at, 'handed_off', item.toSessionId, item.label, item.toAssignmentId, item.artifactId));
  }
  if (variant === 'review') {
    events.push(
      event(T(29), 'produced', 'session:research', 'working/audience-evidence.md', 'assignment:audience',
        'artifact:audience'),
      event(T(29), 'finished', 'session:research', 'Test the audience narrative against current evidence',
        'assignment:audience'),
      event(T(30), 'assigned', 'session:codex', 'Review the brief revision against the acceptance criteria',
        'assignment:review'),
    );
  }
  if (variant === 'team') {
    events.push(
      event(T(24), 'assigned', 'session:codex', 'Review the brief revision against the acceptance criteria',
        'assignment:review'),
      event(T(27), 'assigned', 'session:cowork', 'Tighten the brief around the strongest claim', 'assignment:revise'),
    );
  }
  const order: Record<TeamEvent['kind'], number> = {
    assigned: 0, handed_off: 1, produced: 2, finished: 3, failed: 3, cancelled: 3,
  };
  return events.sort((left, right) => left.at.localeCompare(right.at) || order[left.kind] - order[right.kind]);
}

export function visualSessions(fixture: string): ReadResults['task']['sessions'] {
  const variant = teamVariant(fixture);
  const sessions = [
    session('session:cowork', VISUAL_TARGETS.cowork, 'Claude Cowork', 'Team', 'ready', {
      nativeUrl: 'https://claude.ai/cowork/3f9c2a',
    }),
    session('session:research', VISUAL_TARGETS.research, 'Gemini Deep Research', undefined,
      variant === 'review' ? 'ready' : 'running', { nativeUrl: 'https://gemini.google.com/app/8b1d47' }),
  ];
  if (variant === 'review' || variant === 'team') {
    sessions.push(session('session:codex', VISUAL_TARGETS.codex, 'Codex', 'Personal Plus', 'running', {
      resumeCommand: 'codex resume 0199a4c2-5e7b',
    }));
  }
  // Each session keeps its assignments with their lifecycles, as the utility's session summary does.
  const work = visualWorkItems(fixture);
  return sessions.map((item) => ({
    ...item,
    assignments: work.filter(({ sessionId }) => sessionId === item.sessionId)
      .map(({ assignmentId, objective, lifecycle }) =>
        ({ assignmentId, objective, lifecycle, artifactIds: [], artifacts: [] })),
  }));
}

export function visualWorkItems(fixture: string): ReadResults['task']['progress']['workItems'] {
  const variant = teamVariant(fixture);
  const running = { delivery: 'acknowledged', turn: 'running', artifact: 'pending', assignment: 'running',
    cancellation: 'not_requested' };
  const items: ReadResults['task']['progress']['workItems'] = [];
  if (variant !== 'review') {
    items.push({
      assignmentId: 'assignment:audience', sessionId: 'session:research',
      objective: 'Test the audience narrative against current evidence', updatedAt: T(28),
      lifecycle: variant === 'recovery' ? { ...running, delivery: 'unknown', turn: 'unknown' } : running,
    });
  }
  if (variant === 'review' || variant === 'team') {
    items.push({ assignmentId: 'assignment:review', sessionId: 'session:codex',
      objective: 'Review the brief revision against the acceptance criteria', updatedAt: T(30), lifecycle: running });
  }
  if (variant === 'team') {
    items.push({ assignmentId: 'assignment:revise', sessionId: 'session:cowork',
      objective: 'Tighten the brief around the strongest claim', updatedAt: T(29), lifecycle: running });
  }
  return items;
}

type VisualTarget = ReturnType<typeof target>;

function member(sessionId: string, role: TeamMember['role'], displayName: string, requested: VisualTarget,
  activity: TeamActivity, joinedAt: string, extra: Partial<TeamMember> & { accountAlias?: string } = {}): TeamMember {
  const { accountAlias, ...rest } = extra;
  return {
    sessionId, role, identity: observedIdentity(requested, displayName, accountAlias), activity,
    assignments: { total: 1, active: 1, completed: 0 }, joinedAt, ...rest,
  };
}

/** A target as the router was shown it: nothing observed. */
export function shownIdentity(requested: VisualTarget, displayName: string): SeatIdentity {
  return {
    targetId: requested.targetId, displayName, providerId: requested.providerId,
    accountGroup: visualAccountGroup(requested.providerId, requested.nativeModeId),
    accountBindingId: requested.accountBindingId, nativeModeId: requested.nativeModeId, modelId: requested.modelId,
    effortId: requested.effortId, observedModel: null, observedEffort: null,
  };
}

/**
 * A seated target whose session observed exactly what it requested; a request left to the product's default observes
 * nothing for it.
 */
export function observedIdentity(requested: VisualTarget, displayName: string, accountAlias?: string): SeatIdentity {
  const observed = (id: string) => id === 'provider_default' ? null : id;
  return {
    ...shownIdentity(requested, displayName), ...(accountAlias ? { accountAlias } : {}),
    observedModel: observed(requested.modelId), observedEffort: observed(requested.effortId),
  };
}

function current(assignmentId: string, objective: string, state: string, since: string) {
  return { assignmentId, objective, state, since };
}

function handoff(artifactId: string, label: string, revisionHash: string, fromSessionId: string | null,
  toSessionId: string, toAssignmentId: string, purpose: string, state: TeamHandoff['state'], at: string): TeamHandoff {
  return { artifactId, label, revisionHash, fromSessionId, toSessionId, toAssignmentId, purpose, state, at };
}

function event(at: string, kind: TeamEvent['kind'], sessionId: string | null, summary: string, assignmentId?: string,
  artifactId?: string): TeamEvent {
  return {
    at, kind, sessionId, summary, ...(assignmentId ? { assignmentId } : {}),
    ...(artifactId ? { artifactId } : {}),
  };
}

function roster(requested: VisualTarget, displayName: string, status: 'seated' | 'offered') {
  return { identity: shownIdentity(requested, displayName), surfaceId: requested.surfaceId, status };
}

function session(sessionId: string, requested: VisualTarget, displayName: string, accountAlias: string | undefined,
  status: SessionSummary['status'], extra: { nativeUrl?: string; resumeCommand?: string },
): ReadResults['task']['sessions'][number] {
  return {
    sessionId, revision: 3, identity: observedIdentity(requested, displayName, accountAlias), status,
    replacementSupported: true, revalidateSupport: 'supported', nextTurnSupport: 'supported',
    assignments: [], ...extra,
  };
}

export function target(targetId: string, providerId: string, accountBindingId: string, nativeModeId: string,
  modelId: string, effortId: string) {
  return {
    targetId, surfaceId: targetId.split('#')[0]!, providerId, accountBindingId, nativeModeId, modelId, effortId,
  };
}

/** The fixture's modes that search the web, as their provider packages declare. */
export const SEARCHING_MODES = ['openai/chat', 'xai/chat', 'moonshot/chat', 'deepseek/search'];

/** The fixture's modes that may plan, as their provider packages declare: the plain chats and the coding clients. */
export const PLANNING_MODES = ['chat', 'cowork', 'coding_agent'];

/** A target as the connection status lists it: available, enabled, and reporting the ordinary operations. */
export function connectionTarget(requested: VisualTarget, displayName: string):
  ReadResults['connection_status']['targets'][number] {
  return {
    identity: shownIdentity(requested, displayName), surfaceId: requested.surfaceId,
    availability: 'available' as const, policyStatus: 'enabled' as const,
    plans: PLANNING_MODES.includes(requested.nativeModeId),
    searchesWeb: SEARCHING_MODES.includes(`${requested.providerId}/${requested.nativeModeId}`),
    ...visualExpectation(requested.providerId, requested.nativeModeId),
    reachesWorkspace: false,
    supportedOperations: ['create', 'attach', 'submit', 'observe', 'collect'],
    settingEvidence: 'maintainer_experiment' as const, confidence: 'high' as const,
  };
}
