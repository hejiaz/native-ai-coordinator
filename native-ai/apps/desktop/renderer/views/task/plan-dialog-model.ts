import type { NativeOperation, TaskPlanningPreferences } from '@native-ai/shared';

import type { SeatIdentity } from '../../../shared/contracts.ts';
import { allowanceView } from '../../allowance.ts';
import type { DesktopAppState } from '../../controller.ts';
import { ACCOUNT_WORDS } from '../../format.ts';
import type { TargetNote } from '../../target-display.ts';

// The Plan dialog's Apply is gated on whether the working draft differs from the persisted planning preferences.
// Structural JSON equality detects any field-level edit to the draft (the editor produces the same field order as
// the persisted record, so a stringify comparison is exact).
export function isDraftChanged(
  draft: TaskPlanningPreferences,
  preferences: TaskPlanningPreferences,
): boolean {
  return JSON.stringify(draft) !== JSON.stringify(preferences);
}

/**
 * What a target row in the Plan dialog says beside the target, only when it is not as usual: its account needs sign-in
 * (amber), else its allowance in Accounts' words when it is not fresh and usable, such as Out of usage (neutral).
 */
export function planTargetNote(
  identity: SeatIdentity,
  state: Pick<DesktopAppState, 'connections' | 'subscriptionResources'>,
  now: string,
): TargetNote | undefined {
  const connection = state.connections?.connections.find(({ connectionId }) =>
    connectionId === identity.accountBindingId);
  if (connection?.status === 'not_connected') return { text: ACCOUNT_WORDS.not_connected, attention: true };
  const resource = state.subscriptionResources?.items.find(({ targets }) =>
    targets.some(({ targetId }) => targetId === identity.targetId));
  const word = resource ? allowanceView(resource, now).state : undefined;
  return word ? { text: word, attention: false } : undefined;
}

/**
 * What a new task may be required to do, among what some option can. Reading workspace files is no choice: a step's
 * file inputs need it, and a chat meets that by taking them inline without reaching the folder. Writing in the folder is
 * offered where an option reaches it, whatever an operation map lists.
 */
export function requirableOperations(
  targets: readonly { supportedOperations: readonly string[]; reachesWorkspace: boolean }[],
): NativeOperation[] {
  const offered = targets.flatMap(({ supportedOperations }) => supportedOperations)
    .filter((operation) => operation !== 'workspace_read' && operation !== 'workspace_write');
  if (targets.some(({ reachesWorkspace }) => reachesWorkspace)) offered.push('workspace_write');
  return [...new Set(offered)].sort() as NativeOperation[];
}
