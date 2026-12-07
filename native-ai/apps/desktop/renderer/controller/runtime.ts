import type {
  CommandName,
  CommandPayloads,
  CommandResults,
  ReadName,
  ReadParams,
  ReadResults,
} from '../../shared/contracts.ts';
import type { DesktopAppState } from './types.ts';

export interface WorkspaceState {
  workspaceParticipation: ReadResults['workspace_participation'] | undefined;
  workspaceAuthority: ReadResults['workspace_authority'] | undefined;
  subscriptionResources: ReadResults['subscription_resources'] | undefined;
}

export interface ControllerRuntime {
  state(): DesktopAppState;
  update(patch: Partial<DesktopAppState>): void;
  operation(work: () => Promise<void>): Promise<void>;
  read<K extends ReadName>(name: K, params: ReadParams[K]): Promise<ReadResults[K]>;
  command<K extends CommandName>(
    name: K,
    expectedRevision: number,
    payload: CommandPayloads[K],
  ): Promise<CommandResults[K]>;
  refreshBootstrap(): Promise<ReadResults['bootstrap']>;
  refreshTask(taskId: string): Promise<void>;
  readWorkspaceState(workspaceId: string | undefined): Promise<WorkspaceState>;
  reportResult(result: unknown, success: string): void;
}

export function requireWorkspace(state: DesktopAppState): string {
  if (!state.bootstrap?.workspaceId) throw new Error('Choose a workspace first.');
  return state.bootstrap.workspaceId;
}

/**
 * An error's own words, as every banner and inline error shows them. Electron's ipcRenderer.invoke rejects with
 * "Error invoking remote method '<channel>': Error: " before the message main threw; that part is dropped here.
 */
export function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^']*': (?:Error: )?/u, '');
}

export function failureDetail(value: unknown): value is {
  status: 'unsupported' | 'stale' | 'blocked' | 'failed'; detail: string;
} {
  return Boolean(value && typeof value === 'object' &&
    ['unsupported', 'stale', 'blocked', 'failed'].includes(String((value as { status?: unknown }).status)) &&
    typeof (value as { detail?: unknown }).detail === 'string');
}

export function unsupported(value: unknown): value is { status: 'unsupported'; detail: string } {
  return hasDetailStatus(value, 'unsupported');
}

export function blocked(value: unknown): value is { status: 'blocked'; detail: string } {
  return hasDetailStatus(value, 'blocked');
}

function hasDetailStatus(value: unknown, status: string): boolean {
  return Boolean(value && typeof value === 'object' &&
    (value as { status?: unknown }).status === status &&
    typeof (value as { detail?: unknown }).detail === 'string');
}
