import type { ApprovalSummary, ReadResults } from '../shared/contracts.ts';
import { TURN_UNDER_WAY } from '../shared/contracts/team.ts';
import { connectionTitle } from './accounts-model.ts';
import { openWorkspace } from './app-shell-model.ts';
import type { DesktopAppState } from './controller.ts';
import { plural } from './format.ts';

/** What a confirm dialog says before an irreversible or wide action: what will happen, including side effects. */
export interface Confirmation {
  title: string;
  body: string;
  confirmLabel: string;
}

type Connection = NonNullable<DesktopAppState['connections']>['connections'][number];

function list(names: readonly string[]): string {
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * Stopping a task asks every seat with a turn under way to stop it, withdraws the task's pending approvals and cancels
 * its queued steps and questions, as main's stop does; the task cannot be resumed.
 */
export function stopTaskConfirmation(task: ReadResults['task'], approvals: readonly ApprovalSummary[]): Confirmation {
  const names = [...new Set(task.team.members
    .filter(({ activity }) => TURN_UNDER_WAY.has(activity) || activity === 'stopping')
    .map(({ identity }) => identity.displayName))].sort();
  const asked = names.length === 0 ? 'No turn is running.'
    : `${list(names)} will be asked to stop ${names.length === 1 ? 'its turn' : 'their turns'}.`;
  const pending = approvals.filter(({ taskId, decision }) => taskId === task.taskId && decision === 'pending').length;
  const questions = task.conversation.filter((item) => item.kind === 'side_question' && item.state === 'queued').length;
  const queued = [
    ...task.team.waiting.length ? [plural(task.team.waiting.length, 'queued step')] : [],
    ...questions ? [plural(questions, 'queued question')] : [],
  ];
  const effects = [
    ...pending ? [`withdraws ${plural(pending, 'pending approval')}`] : [],
    ...queued.length ? [`cancels ${list(queued)}`] : [],
  ];
  return {
    title: 'Stop this task?',
    body: `${asked}${effects.length ? ` It also ${effects.join(' and ')}.` : ''} Files made so far are kept. `
      + 'The task cannot be resumed.',
    confirmLabel: 'Stop task',
  };
}

/** Disconnecting an account takes it out of this workspace and stops its file bridge, where one runs. */
export function disconnectConfirmation(connection: Connection, state: DesktopAppState): Confirmation {
  const workspace = openWorkspace(state);
  const participates = state.workspaceParticipation?.accountParticipation.some(({ accountBindingId }) =>
    accountBindingId === connection.connectionId) ?? false;
  const bridge = state.workspaceAuthority?.workspaceBridges?.some(({ connectionId }) =>
    connectionId === connection.connectionId) ?? false;
  const effects = [
    ...(participates && workspace ? [`leaves ${workspace.displayName}`] : []),
    ...(bridge ? ['stops its file bridge'] : []),
  ];
  return {
    title: `Disconnect ${connectionTitle(state, connection)}?`,
    body: `${connection.accountName ?? 'This account'} will no longer be used${
      effects.length ? `; it also ${list(effects)}` : ''}. `
      + 'You can connect it again later.',
    confirmLabel: 'Disconnect',
  };
}

/** Cancelling one turn asks the product to stop it; what it made so far is kept. */
export function cancelTurnConfirmation(product: string): Confirmation {
  return {
    title: `Cancel ${product}'s turn?`,
    body: `${product} will be asked to stop its turn. If it cannot, the app stops waiting on it, and the turn may ` +
      `still finish in ${product}. Files it made so far are kept.`,
    confirmLabel: 'Cancel turn',
  };
}

/** Detaching a session stops the app from using it; the conversation stays in the product. */
export function detachConfirmation(product: string): Confirmation {
  return {
    title: `Detach ${product}?`,
    body: `The app stops using this ${product} session. The conversation stays in ${product}.`,
    confirmLabel: 'Detach',
  };
}

/** Replacing a session starts a new one from the files made so far, with the continuation as its first turn. */
export function replaceConfirmation(product: string): Confirmation {
  return {
    title: `Replace this ${product} session?`,
    body: `A new ${product} session starts from the files this one made, with your continuation as its first turn. `
      + 'This session is no longer used.',
    confirmLabel: 'Replace session',
  };
}

/** Revoking a phone ends its access; it can be paired again. */
export function revokeDeviceConfirmation(label: string): Confirmation {
  return {
    title: `Revoke ${label}?`,
    body: `${label} can no longer drive tasks. Pair it again to restore access.`,
    confirmLabel: 'Revoke',
  };
}

/** Discarding a working copy deletes its folder, with whatever in it was never merged. */
export function discardWorktreeConfirmation(): Confirmation {
  return {
    title: 'Discard this working copy?',
    body: 'Its files and any work not merged are deleted. This cannot be undone.',
    confirmLabel: 'Discard',
  };
}
