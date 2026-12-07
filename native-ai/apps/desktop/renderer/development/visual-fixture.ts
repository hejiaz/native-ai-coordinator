import { createDefaultPolicy } from '@native-ai/policy/policy';
import type {
  AnyCommandEnvelope,
  AnyReadEnvelope,
  CommandResults,
  NativeAIAPI,
  ReadResults,
  SeatIdentity,
} from '../../shared/contracts.ts';
import type { DesktopViewId } from '../navigation.ts';
import { DesktopRefused, DesktopUnreachable } from '../remote/http-transport.ts';
import {
  BRIEF_REVISION,
  connectionTarget,
  fromNow,
  observedIdentity,
  shownIdentity,
  teamVariant,
  VISUAL_TARGETS,
  visualSessions,
  visualTeam,
  visualWorkItems,
  visualModes,
} from './visual-team-fixture.ts';
import {
  isWorldFixture,
  WORLD_ACCOUNT_FIXTURES,
  WORLD_POLICY_TARGETS,
  WORLD_TASK_FIXTURES,
  worldApprovals,
  worldBootstrap,
  worldConnections,
  worldDetection,
  worldResources,
} from './visual-world-fixture.ts';
import { worldTask } from './visual-world-scenes.ts';

const NOW = '2026-09-20T16:30:00.000Z';
const TARGETS = [
  VISUAL_TARGETS.planner, VISUAL_TARGETS.cowork, VISUAL_TARGETS.research, VISUAL_TARGETS.codex, VISUAL_TARGETS.claudeCode,
];
const PRODUCTS = ['ChatGPT', 'Claude Cowork', 'Gemini Deep Research', 'Codex', 'Claude Code'];

export function createVisualFixture(search: string): { api: NativeAIAPI; initialView: DesktopViewId } {
  const fixture = new URLSearchParams(search).get('fixture') ?? 'parallel';
  // First run, with no folder, opens where launch would: getting started.
  const initialView = fixture.startsWith('get-started') || fixture === 'empty' ? 'get_started'
    : fixture === 'onboarding' || isAccountFixture(fixture) ? 'accounts'
    : fixture === 'settings' || fixture === 'models' ? 'planner'
    : fixture === 'activity' ? 'advanced'
    : 'task';
  const api = {
    command: async <K extends keyof CommandResults>(request: AnyCommandEnvelope): Promise<CommandResults[K]> =>
      commandResult(request, fixture) as CommandResults[K],
    read: async <K extends keyof ReadResults>(request: AnyReadEnvelope): Promise<ReadResults[K]> => {
      if (fixture === 'loading' && request.read === 'bootstrap') {
        return new Promise<ReadResults[K]>(() => {});
      }
      if (fixture === 'error' && request.read === 'connection_status') {
        throw new Error('The local coordinator is unavailable. Reconnect to restore observation before dispatch.');
      }
      // The phone's own transport failure when the desktop is asleep or off the tailnet.
      if (fixture === 'unreachable') throw new DesktopUnreachable('Failed to fetch');
      // The desktop's 403 to a phone at an address it does not accept.
      if (fixture === 'refused') throw new DesktopRefused();
      return (isWorldFixture(fixture) ? readWorld(request, fixture) : readFixture(request, fixture)) as ReadResults[K];
    },
    subscribe: () => () => {},
  } as NativeAIAPI;
  return { api, initialView };
}

/** A command's answer, in the shape the coordinator replies with: an accepted revision and what the command adds. */
function commandResult(request: AnyCommandEnvelope, fixture: string): unknown {
  const accepted = { acceptedRevision: 2 };
  switch (request.command) {
    case 'connect_detected_accounts':
      return isAccountFixture(fixture) ? { results: worldDetection(fixture) } : accepted;
    case 'create_task': return { ...accepted, taskId: 'task:launch' };
    case 'pick_agent_folder': return { agentFolder: 'site/docs' };
    case 'refresh_subscription_resource':
      return { status: 'supported', ...accepted, detail: 'Read the allowance again.' };
    default: return accepted;
  }
}

/** A fixture of the example world that draws accounts or getting started rather than a task. */
function isAccountFixture(fixture: string): boolean {
  return (WORLD_ACCOUNT_FIXTURES as readonly string[]).includes(fixture);
}

/** What the launch task waits on its owner for, the same in the task list and in its own read, as main reads both. */
function visualAttention(fixture: string): ReadResults['task']['progress']['attention'] {
  return fixture === 'recovery' ? [{ kind: 'outcome_unknown', count: 1 }]
    : fixture === 'approval' ? [{ kind: 'approval', count: 1 }] : [];
}

function readFixture(request: AnyReadEnvelope, fixture: string): unknown {
  const hasTask = fixture !== 'onboarding' && fixture !== 'new-task' && fixture !== 'empty';
  switch (request.read) {
    case 'bootstrap': return {
      revision: 7, ...(fixture === 'empty' ? {} : { workspaceId: 'workspace:studio' }),
      ...(hasTask ? { activeTaskId: 'task:launch' } : {}),
      developmentMode: 'VISUAL FIXTURE — DEVELOPMENT ONLY',
      workspaces: fixture === 'empty' ? [] : [{ workspaceId: 'workspace:studio', displayName: 'Studio launch' }],
      tasks: hasTask ? [{
        taskId: 'task:launch', workspaceId: 'workspace:studio', goal: 'Design and validate the launch brief',
        status: fixture === 'recovery' ? 'paused' : 'active', instructionRevision: 4,
        attention: visualAttention(fixture),
        stopping: false,
        folder: '.native-ai/tasks/2026-10-16-0a1b2c3d',
      }] : [],
      sessions: [],
    };
    case 'task': return taskFixture(fixture);
    case 'files': return {
      revision: 3, workspaceId: 'workspace:studio',
      tree: { roots: [{ rootId: 'primary', label: 'Studio launch', entries: [
        { relativePath: 'brief.md', kind: 'file' }, { relativePath: 'research', kind: 'directory' },
        { relativePath: 'research/audience.md', kind: 'file' },
      ], omissions: { skippedSymlinks: 0, unreadableDirectories: 0, traversalLimitReached: false } }] },
      artifacts: [{
        artifactId: 'artifact:brief', relativePath: 'working/launch-brief.md', readiness: 'ready', revision: 2,
        revisionHash: BRIEF_REVISION, producerAssignmentId: 'assignment:draft', provenance: 'native_write',
      }, {
        artifactId: 'artifact:notes', relativePath: 'notes/launch-notes.md', readiness: 'ready', revision: 1,
        revisionHash: 'sha256:a41e…0b52', provenance: 'user_supplied',
      }],
    };
    case 'activity': return { revision: 3, taskId: 'task:launch', hasMore: false, entries: [
      { eventId: 'event:3', source: 'native', type: 'artifact_ready', receivedAt: NOW },
      { eventId: 'event:2', source: 'coordinator', type: 'frontier_committed', receivedAt: '2026-09-20T16:27:00.000Z' },
      { eventId: 'event:1', source: 'user', type: 'instruction_recorded', receivedAt: '2026-09-20T16:20:00.000Z' },
    ] };
    case 'usage': return { revision: 2, taskId: 'task:launch', items: [{
      usageId: 'usage:1', providerMeasurement: 'openai/codex', units: 'tokens', value: 18_420,
      scope: 'attempt', observedAt: NOW, confidence: 'reported',
    }] };
    case 'subscription_resources': return resourceFixture(fixture);
    case 'policy': return { revision: 2, policyJson: JSON.stringify(policyFixture(), null, 2) };
    case 'model_notes': return { revision: 4, notes: {
      version: 3, plannerInstructions: 'Keep research in the browser chat; send code changes to Codex.',
      plans: { openai: 'Plus' },
      modes: [{ modeKind: 'chat', strengths: 'Web search and long-form research with citations.',
        weaknesses: 'Cannot edit workspace files.', updatedAt: '2026-09-20T16:00:00.000Z', locked: false,
        origin: 'refresh' }],
      vendors: [{ providerId: 'anthropic', strengths: 'Careful multi-file edits and test runs.',
        updatedAt: '2026-09-01T00:00:00.000Z', locked: false, origin: 'seed' }],
      models: [{ providerId: 'openai', modelId: 'gpt-x', strengths: 'Repository-wide refactors.',
        weaknesses: 'Slow on very large diffs.', cliModelId: 'gpt-x', efforts: ['low', 'medium', 'high'],
        updatedAt: '2026-09-18T09:00:00.000Z', locked: true, origin: 'user' }],
    }, refresh: {
      taskId: 'task:refresh', startedAt: '2026-09-20T15:58:00.000Z', state: 'applied', appliedRevision: 4,
      sources: [{ modeKind: 'chat', fact: 'strengths', url: 'https://help.openai.com/' }],
      finishedAt: '2026-09-20T16:00:00.000Z',
    } };
    case 'provider_setup': return { revision: 1, methods: [
      {
        providerId: 'openai', method: 'official_client', label: 'Codex app', origin: 'local application',
        credentialNotice: 'Credentials remain provider-owned.',
      },
      {
        providerId: 'anthropic', method: 'browser', label: 'Claude browser', origin: 'https://claude.ai',
        credentialNotice: 'Provider sign-in stays in the provider browser.',
      },
      {
        providerId: 'anthropic', method: 'official_client', label: 'Claude Code client', origin: 'local application',
        credentialNotice: 'Credentials remain provider-owned.',
      },
    ], termsDisclosures: [
      {
        providerId: 'anthropic', nativeModeId: 'cowork', displayName: 'Claude Cowork',
        label: 'incompatible', clauseRef: 'Anthropic Consumer Terms',
        personalUseRationale: 'Cowork consumer UI is the highest-tension route: the Anthropic Consumer Terms broadly bar automated access; disclosed as highest-tension and left enabled for the informed account-holder, never presented as provider-endorsed.',
      },
      {
        providerId: 'openai', nativeModeId: 'work', displayName: 'ChatGPT Work',
        label: 'incompatible', clauseRef: 'OpenAI Terms of Use',
        personalUseRationale: 'A single account-holder automating their own ChatGPT subscription for noncommercial use; the OpenAI Terms of Use bar programmatic Output extraction on their face with no personal-use carve-out.',
      },
      {
        providerId: 'openai', nativeModeId: 'coding_agent', displayName: 'Codex',
        label: 'ambiguous', clauseRef: 'Codex CLI reference',
        personalUseRationale: 'Official Codex client on the account-holder’s own login; the Codex CLI reference documents non-interactive results while the OpenAI Terms of Use bar programmatic extraction, so the personal-use route is unresolved, not cleared.',
      },
      {
        providerId: 'anthropic', nativeModeId: 'coding_agent', displayName: 'Claude Code',
        label: 'compatible', clauseRef: 'Claude Code legal and compliance',
        personalUseRationale: 'Own-subscriber OAuth in the unmodified official Claude Code binary for the account-holder’s own use, with no credential intermediation or resale.',
        documentedPermission: 'Claude Code’s legal and compliance terms preserve end-user sign-in for the official client without credential intermediation or resale.',
      },
    ], candidates: [{
      providerId: 'google', nativeModeId: 'spark', displayName: 'Gemini Spark',
      reason: 'The app cannot identify a Spark thread exactly, tell when it has finished, cancel it or reopen it.',
    }] };
    case 'connection_status': return {
      revision: 8,
      subscriptionAccounts: [{ subscriptionAccountId: 'subscription:visual-openai', providerId: 'openai',
        accountBindingIds: ['openai-personal', 'openai-client'] }],
      connections: [
        { connectionId: 'openai-personal', revision: 3, providerId: 'openai', method: 'browser',
          modes: visualModes('openai', ['chat', 'work', 'deep_research']), label: 'ChatGPT browser',
          accountName: 'Owner Name', status: 'connected', billing: 'subscription', checkedAt: NOW },
        {
          connectionId: 'openai-client', revision: 3, providerId: 'openai', method: 'official_client',
          modes: visualModes('openai', ['coding_agent']),
          label: 'OpenAI Codex client', accountName: 'owner@example.com', status: 'connected', billing: 'subscription',
          checkedAt: NOW,
        },
        {
          connectionId: 'anthropic-team', revision: 2, providerId: 'anthropic', method: 'browser',
          modes: visualModes('anthropic', ['cowork', 'research', 'coding_agent']),
          label: 'Claude browser', accountName: 'team@example.com', status: 'connected', billing: 'subscription',
          checkedAt: NOW,
        },
        {
          connectionId: 'google-work', revision: 2, providerId: 'google', method: 'browser',
          modes: visualModes('google', ['chat', 'deep_research']),
          label: 'Gemini browser', accountName: 'work@example.com', status: 'connected', billing: 'subscription',
          checkedAt: NOW,
        },
      ],
      targets: TARGETS.map((item, index) => connectionTarget(item, PRODUCTS[index]!)),
    };
    case 'workspace_participation': return {
      revision: 2, workspaceId: 'workspace:studio', accountParticipation: [
        { accountBindingId: 'openai-personal', accountGroupId: 'openai-chat' },
        { accountBindingId: 'openai-personal', accountGroupId: 'openai-codex-work' },
        { accountBindingId: 'openai-client', accountGroupId: 'openai-codex-work' },
        { accountBindingId: 'anthropic-team', accountGroupId: 'anthropic' },
        { accountBindingId: 'google-work', accountGroupId: 'google' },
      ],
    };
    case 'workspace_authority': return { revision: 2, workspaceId: 'workspace:studio' };
    // The planner asks before it sends a step: the one approval there is.
    case 'approvals': return { revision: 1, items: fixture === 'approval' ? [{
      approvalId: 'dispatch-approval:publish', taskId: 'task:launch',
      asker: observedIdentity(VISUAL_TARGETS.planner, 'ChatGPT', 'Personal Plus'),
      target: shownIdentity(VISUAL_TARGETS.cowork, 'Claude Cowork'),
      summary: 'Publish the approved launch brief', decision: 'pending', revision: 1, actionDigest: 'a'.repeat(64),
      display: { operation: 'dispatch:create_assignment', targetLabel: VISUAL_TARGETS.cowork.targetId },
    }] : [] };
    case 'jobs': return { revision: 0, worktreeRevision: 0, items: [], availableExecutables: [], worktrees: [] };
    case 'quit_impact': return { revision: 1, localJobIds: [], unobservedSessionIds: ['session:openai'] };
    case 'update_status': return { revision: 1, state: 'idle', runningVersion: '0.1.0' };
    case 'keep_awake': return { revision: hasTask ? 1 : 0, keepingAwake: hasTask };
    // A packaged app on a Mac: it opens Chrome and installs the extension.
    case 'chrome': return { revision: 0, canOpen: true,
      extensionFolder: '/Users/you/Library/Application Support/Native AI Coordinator/extension' };
    // Main's launch detection has not ended yet; a Check answers with what it finds.
    case 'detected_accounts': return { revision: 0, results: [] };
    case 'session': return { revision: 1, session: sessionFixture() };
    case 'remote_control': return {
      revision: 3, enabled: true, port: 47_615, ownerLogin: 'owner@example.com',
      tailnetHost: 'studio-mac.tail1234.ts.net', state: 'running', serveCommand: 'tailscale serve --bg 47615',
      devices: [
        { deviceId: 'device:iphone', label: 'iPhone', pairedAt: '2026-09-18T09:12:00.000Z' },
        { deviceId: 'device:ipad', label: 'iPad', pairedAt: '2026-09-19T21:40:00.000Z' },
      ],
    };
    case 'export_preview': return {
      revision: 1, previewId: 'export:1', ordinaryFileCount: 2,
      entries: [
        { artifactId: 'artifact:brief', relativePath: 'working/launch-brief.md', revisionHash: BRIEF_REVISION },
        { artifactId: 'artifact:notes', relativePath: 'notes/launch-notes.md', revisionHash: 'sha256:a41e…0b52' },
      ],
      excludedSensitiveEntries: ['credentials', 'diagnostic content', 'absolute paths'],
    };
    case 'file_preview': return { revision: 1, artifactId: request.params.artifactId,
      ...request.params.artifactId === 'artifact:brief' ? { mediaType: 'markdown', content: BRIEF_MARKDOWN }
        : { mediaType: 'unsupported' } };
    default: throw new Error(`visual fixture does not implement ${request.read}`);
  }
}

/** The launch brief's text, as its safe preview shows it. */
const BRIEF_MARKDOWN = [
  '# Launch brief', '', '**Positioning:** control without complexity.', '',
  '## Audience', '', '- Independent professionals who already pay for two or more AI subscriptions.',
  '- They want one place to see what each product is doing, without giving up the products themselves.', '',
  '## Strongest claim', '', 'Your subscriptions work as one team, and every hand-off is a file you can open.', '',
  '## Open risks', '', '1. The audience evidence for the strongest claim is still being checked.',
  '2. The tone of the opening was too abstract in version 1 (resolved in version 2).',
].join('\n');

/** The example world: its own task list, accounts and allowance; every other read as the stock one. */
function readWorld(request: AnyReadEnvelope, fixture: string): unknown {
  const opensTask = (WORLD_TASK_FIXTURES as readonly string[]).includes(fixture);
  switch (request.read) {
    case 'bootstrap': return worldBootstrap(fixture);
    case 'task': return worldTask(fixture);
    case 'approvals': return opensTask ? worldApprovals(request.params.taskId, fixture) : { revision: 0, items: [] };
    case 'subscription_resources': return worldResources();
    case 'connection_status': return worldConnections(fixture);
    case 'workspace_participation': return {
      revision: 3, workspaceId: request.params.workspaceId,
      // Found at a cold start: no account is on for the folder yet.
      accountParticipation: fixture === 'get-started-accounts' ? [] : worldConnections(fixture).connections.flatMap(({ connectionId, modes }) =>
        [...new Set(modes.map(({ accountGroup }) => accountGroup.id))].map((accountGroupId) =>
          ({ accountBindingId: connectionId, accountGroupId }))),
    };
    case 'policy': return { revision: 3, policyJson: JSON.stringify(policyFixture(WORLD_POLICY_TARGETS), null, 2) };
    case 'keep_awake': return { revision: opensTask ? 1 : 0, keepingAwake: opensTask };
    default: return readFixture(request, fixture);
  }
}

function taskFixture(fixture: string): ReadResults['task'] {
  const review = fixture === 'build-review';
  const variant = teamVariant(fixture);
  const preferences = {
    planner: { providerId: 'openai', accountBindingId: 'openai-personal', nativeModeId: 'chat', modelId: 'gpt-6',
      effortId: 'high' },
    maxConcurrentWorkers: 3,
    preferredTargetIds: [TARGETS[1]!.targetId], excludedTargetIds: [], maxNativeTurns: 12,
    allowance: { unknownBehavior: 'allow_with_local_budget' as const, reservePercent: 15 },
  };
  return {
    revision: 4, taskId: 'task:launch', workspaceId: 'workspace:studio', agentFolder: '.',
    goal: 'Design and validate the launch brief', status: fixture === 'recovery' ? 'paused' : 'active',
    team: visualTeam(fixture),
    progress: {
      taskId: 'task:launch',
      nativeTurnBudget: { remaining: 8, limit: 12 },
      summary: {
        phase: fixture === 'recovery' ? 'paused' : 'working',
        headline: headline(fixture),
        activeAssignments: review ? 1 : variant === 'team' ? 3 : 1, queuedAssignments: review ? 0 : 1,
        connectivity: fixture === 'recovery' ? 'disconnected' : 'current',
        updatedAt: '2026-09-20T12:00:00.000Z',
      },
      frontierDecisionId: 'routing:4', milestones: [],
      attention: visualAttention(fixture),
      workItems: visualWorkItems(fixture), lateOutcomes: [],
    },
    planning: {
      preferenceRevision: 2, preferences,
      planner: {
        sessionId: 'session:planner', revision: 3, nativeUrl: 'https://chatgpt.com/c/5e7d21',
        identity: observedIdentity(VISUAL_TARGETS.planner, 'ChatGPT', 'Personal Plus'),
        selectionExplanation: 'Chosen for this task.',
        pinnedUnavailable: false,
      },
      latestDecision: { kind: 'send',
        reconsiderWhen: ['attempt_terminal:attempt:audience'],
        targets: {
          offered: TARGETS.map((item, index) => ({
            identity: shownIdentity(item, PRODUCTS[index]!), surfaceId: item.surfaceId,
            chosen: index === (review ? 3 : 2),
          })),
          unavailable: [{ identity: shownIdentity(VISUAL_TARGETS.deepseek, 'DeepSeek'), reason: 'reported exhausted',
            until: '2026-09-20T16:35:00.000Z' }],
        } },
      frontier: { decisionId: 'routing:4',
        reconsiderWhen: ['attempt_terminal:attempt:audience', 'instruction_revision_changed', 'task_stopped'],
        actions: review ? [
          visualAction('action:review', 'review', 'Review the current brief revision', 'assignment:review', 'running',
            observedIdentity(VISUAL_TARGETS.codex, 'Codex')),
        ] : [
          visualAction('action:audience', 'verify', 'Test the audience narrative', 'assignment:audience',
            fixture === 'recovery' ? 'delivery_unknown' : 'running',
            observedIdentity(VISUAL_TARGETS.research, 'Gemini Deep Research')),
          visualAction('action:positioning', 'explore', 'Develop positioning alternatives', 'assignment:positioning', 'queued',
            observedIdentity(VISUAL_TARGETS.cowork, 'Claude Cowork')),
        ] },
    },
    conversation: [
      { kind: 'user_instruction', id: 'instruction:1', timestamp: '2026-09-20T16:20:00.000Z', revision: 1,
        text: 'Create a concise launch brief, pressure-test the positioning, and preserve dissent that matters.', delivery: 'used_for_routing', sessionIds: ['session:planner'] },
      // The brief's maker answers with it, as the stage draws Claude Cowork making launch-brief.md.
      { kind: 'native_outcome', id: 'outcome:brief', timestamp: '2026-09-20T16:26:00.000Z',
        producer: observedIdentity(VISUAL_TARGETS.cowork, 'Claude Cowork', 'Team'),
        producerSessionId: 'session:cowork', attemptId: 'attempt:draft', assignmentId: 'assignment:draft',
        reportedStatus: 'candidate_ready',
        conciseFinding: 'Drafted the brief from your notes. The strongest angle is control without complexity; '
          + 'open risks are listed at the end.',
        attribution: 'native_answer', artifactIds: ['artifact:brief'], instructionRevision: 1, relevance: 'current' },
    ],
    efficiency: {
      sessionReuseCount: 2,
      uploadBytesAvoided: { value: 84_120, confidence: 'measured' },
      setupMaintenanceMs: { value: 9_400, confidence: 'measured' },
    },
    sessions: visualSessions(fixture),
  };
}

function headline(fixture: string): string {
  const variant = teamVariant(fixture);
  return variant === 'recovery' ? 'One delivery is uncertain and will not be retried automatically.'
    : variant === 'review' ? 'Codex is reviewing the exact current brief revision with the audience evidence.'
    : variant === 'team' ? 'Codex is reviewing a superseded brief revision.'
    : 'Gemini Deep Research is checking the brief; positioning waits for a free seat.';
}

function visualAction(
  actionId: string,
  purpose: string,
  label: string,
  assignmentId: string,
  status: string,
  target: SeatIdentity,
): NonNullable<ReadResults['task']['planning']['frontier']>['actions'][number] {
  const recovering = status === 'delivery_unknown';
  return {
    actionId, label, assignmentId, status,

    inputArtifacts: purpose === 'review'
      ? [{ artifactId: 'artifact:brief', revisionHash: BRIEF_REVISION }]
      : [],
    target,
    lifecycle: {
      delivery: recovering ? 'unknown' : status === 'queued' ? 'prepared' : 'acknowledged',
      turn: recovering ? 'unknown' : status === 'queued' ? 'not_started' : 'running',
      artifact: status === 'queued' ? 'pending' : 'pending', assignment: status,
      cancellation: 'not_requested',
    },
  };
}

function sessionFixture(): ReadResults['task']['sessions'][number] {
  return {
    sessionId: 'session:codex', revision: 3, identity: observedIdentity(VISUAL_TARGETS.codex, 'Codex', 'Personal Plus'),
    nativeVersion: '0.42', status: 'running',
    replacementSupported: true, revalidateSupport: 'supported', nextTurnSupport: 'supported',
    assignments: [],
  };
}

function resourceFixture(fixture: string): ReadResults['subscription_resources'] {
  return { revision: 4, workspaceId: 'workspace:studio', items: [{
    resourceId: 'resource:codex', providerId: 'openai', accountBindingId: 'openai-client', quotaScopeId: 'subscription:visual-openai', quotaPoolId: 'openai-codex-work',
    surfaceIds: [VISUAL_TARGETS.codex.surfaceId], targets: [shownIdentity(VISUAL_TARGETS.codex, 'Codex')],
    refreshTargetId: VISUAL_TARGETS.codex.targetId,
    state: fixture === 'allowance' ? 'stale' : 'fresh', ordinaryUsageAllowed: true,
    planLabel: 'Plus', remainingPercent: fixture === 'allowance' ? 14 : 68, spent: false, source: 'native_control_protocol',
    confidence: 'reported',
    observedAt: fixture === 'allowance' ? '2026-09-20T14:00:00.000Z' : NOW, expiresAt: '2026-09-20T16:35:00.000Z',
    // Relative to the real clock, the only clock the countdown reads, so captures always show the same countdown.
    binding: { windowId: 'weekly', kind: 'weekly', resetsAt: fromNow(52 * 60 + 30) },
  }, {
    resourceId: 'resource:claude', providerId: 'anthropic', accountBindingId: 'anthropic-team', quotaScopeId: 'anthropic-team', quotaPoolId: 'anthropic-coding',
    surfaceIds: [VISUAL_TARGETS.claudeCode.surfaceId],
    targets: [shownIdentity(VISUAL_TARGETS.claudeCode, 'Claude Code')],
    refreshTargetId: VISUAL_TARGETS.claudeCode.targetId,
    state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'Team', remainingPercent: 41, spent: false,
    source: 'native_control_protocol',
    confidence: 'reported', observedAt: NOW,
    binding: { windowId: 'five-hour', kind: '5h', resetsAt: fromNow(2 * 60 + 10) },
  }], accountChecks: [] };
}

function policyFixture(targets: ReadonlyArray<typeof TARGETS[number]> = TARGETS) {
  const policy = structuredClone(createDefaultPolicy());
  type Models = Record<string, { enabled: boolean; efforts: Record<string, boolean> }>;
  const providers: Record<string, { accounts: Record<string, {
    enabled: boolean; modes: Record<string, { enabled: boolean; models: Models }>;
  }> }> = {};
  for (const item of targets) {
    const account = (providers[item.providerId] ??= { accounts: {} }).accounts[item.accountBindingId] ??=
      { enabled: true, modes: {} };
    const mode = account.modes[item.nativeModeId] ??= { enabled: true, models: {} };
    (mode.models[item.modelId] ??= { enabled: true, efforts: {} }).efforts[item.effortId] = true;
  }
  policy.providers = providers as typeof policy.providers;
  const { providerId, accountBindingId, nativeModeId, modelId, effortId } = VISUAL_TARGETS.planner;
  policy.router.planner = { providerId, accountBindingId, nativeModeId, modelId, effortId };
  policy.model_notes.refresh_target = { providerId, accountBindingId, nativeModeId, modelId, effortId };
  return policy;
}
