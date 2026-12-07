import type { AnyCommandEnvelope, AnyReadEnvelope, NativeAIAPI } from '../shared/contracts.ts';

export function fakeApi(
  command: (request: AnyCommandEnvelope) => Promise<unknown>,
  read: (request: AnyReadEnvelope) => Promise<unknown>,
): NativeAIAPI {
  const invokeCommand = (request: AnyCommandEnvelope): Promise<unknown> => command(request);
  const invokeRead = (request: AnyReadEnvelope): Promise<unknown> => read(request);
  return {
    command: invokeCommand as NativeAIAPI['command'],
    read: invokeRead as NativeAIAPI['read'],
    subscribe: () => () => {},
  };
}

export function emptyRead(request: AnyReadEnvelope): unknown {
  switch (request.read) {
    case 'provider_setup': return { revision: 0, methods: [] };
    case 'workspace_participation': return { revision: 0, workspaceId: request.params.workspaceId, accountParticipation: [] };
    case 'workspace_authority': return { revision: 0, workspaceId: request.params.workspaceId };
    case 'connection_status': return { revision: 0, connections: [], targets: [], subscriptionAccounts: [] };
    case 'quit_impact': return { revision: 0, localJobIds: [], unobservedSessionIds: [] };
    case 'update_status': return { revision: 0, state: 'idle' };
    case 'keep_awake': return { revision: 0, keepingAwake: false };
    case 'chrome': return { revision: 0, canOpen: false };
    case 'detected_accounts': return { revision: 0, results: [] };
    case 'files': return { revision: 0, workspaceId: request.params.workspaceId, artifacts: [] };
    case 'activity': return { revision: 0, taskId: request.params.taskId, entries: [], hasMore: false };
    case 'usage': return { revision: 0, taskId: request.params.taskId, items: [] };
    case 'subscription_resources': return {
      revision: 0, workspaceId: request.params.workspaceId, items: [], accountChecks: [],
    };
    case 'approvals': return { revision: 0, items: [] };
    case 'model_notes': return { revision: 0, notes: { version: 3, plannerInstructions: '', plans: {}, modes: [], vendors: [], models: [] } };
    case 'jobs': return { revision: 0, worktreeRevision: 0, items: [], availableExecutables: [], worktrees: [] };
    default: throw new Error(`unexpected read ${request.read}`);
  }
}

export function sequentialIds(): () => string {
  let id = 0;
  return () => `request:${++id}`;
}
