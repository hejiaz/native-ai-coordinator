import type { ExecutableAction } from '@native-ai/routing';

/**
 * Renderer-safe summary for one exact canonical planner action, in the owner's words: the step or the instruction as
 * the planner wrote it. The approval's target names where it goes; its action and digest keep the exact identity.
 */
export function actionSummary(action: ExecutableAction): string {
  if (action.kind === 'create_assignment') return action.objective;
  if (action.kind === 'continue_session') return action.instruction;
  return 'Stop this session\'s turn';
}
