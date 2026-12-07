import type { DesktopAppState } from './controller/types.ts';
import type { DesktopViewId } from './navigation.ts';

/** The workspace open now, with its name; none before a folder is chosen. */
export function openWorkspace(
  state: Pick<DesktopAppState, 'bootstrap'>,
): NonNullable<DesktopAppState['bootstrap']>['workspaces'][number] | undefined {
  return state.bootstrap?.workspaces.find(({ workspaceId }) => workspaceId === state.bootstrap?.workspaceId);
}

/** The rail's count beside Accounts: every account its latest check found not connected. */
export function accountsNeedingAttention(state: Pick<DesktopAppState, 'connections'>): number {
  return state.connections?.connections.filter(({ status }) => status !== 'connected').length ?? 0;
}

/**
 * Where launch opens: the last task (bootstrap names the open task changed last), else a new task once a folder and
 * an account exist, else getting started.
 * An account counts whether or not it is signed in now; its state is shown where it is named.
 */
export function launchView(state: Pick<DesktopAppState, 'bootstrap' | 'connections'>): DesktopViewId {
  if (state.bootstrap?.activeTaskId) return 'task';
  return state.bootstrap?.workspaceId && state.connections?.connections.length ? 'task' : 'get_started';
}

/** Where choosing a folder leaves the window: getting started goes on to its accounts step; elsewhere, a new task. */
export function viewAfterFolder(view: DesktopViewId): DesktopViewId {
  return view === 'get_started' ? 'get_started' : 'task';
}
