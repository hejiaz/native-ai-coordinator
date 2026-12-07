import type { DesktopAppState } from './controller.ts';

type WorkItem = NonNullable<DesktopAppState['task']>['progress']['workItems'][number];
type Worktree = NonNullable<DesktopAppState['jobs']>['worktrees'][number];
type Executable = NonNullable<DesktopAppState['jobs']>['availableExecutables'][number];

/**
 * Pre-session assignments that may still be isolated into their own Git worktree, matching the
 * `create_worktree` precondition: an exact
 * queued assignment with NO native session, not already bound to a live worktree. Isolation cannot
 * be retrofitted onto running work, so anything already dispatched (a session exists) or already
 * worktree-backed (a non-removed worktree references it) must NOT be offered.
 *
 * The source is the task-progress work items, not `session.assignments`: per-session assignments by
 * construction always carry a session, so they can never be pre-session isolation candidates.
 */
export function isolatableAssignments(
  task: DesktopAppState['task'],
  worktrees: readonly Worktree[],
): WorkItem[] {
  const bound = new Set(
    worktrees.filter((worktree) => worktree.state !== 'removed').map((worktree) => worktree.assignmentId),
  );
  return (task?.progress.workItems ?? []).filter((item) =>
    item.lifecycle.assignment === 'queued' && item.sessionId === undefined && !bound.has(item.assignmentId));
}

/**
 * Arguments passed to a job launch. Only executables that explicitly allow user arguments receive
 * any; blank lines are dropped. A non-arg-taking executable always launches with an empty list,
 * regardless of what the field holds.
 */
export function parseJobArguments(executable: Executable | undefined, argumentsText: string): string[] {
  if (!executable?.allowUserArgs) return [];
  return argumentsText.split('\n').filter(Boolean);
}

/** A local job can be cancelled only while it is still starting or running. */
export function jobCancelable(status: string): boolean {
  return ['starting', 'running'].includes(status);
}

/** A worktree result may be integrated serially only while the worktree is active. */
export function worktreeIntegratable(state: string): boolean {
  return state === 'active';
}

/**
 * A working copy may be removed while it is on disk and not being merged: a merged one at once, any other discarded
 * after asking. The coordinator refuses either while a session still works in it.
 */
export function worktreeRemovable(state: string): boolean {
  return ['active', 'integrated', 'cleanup_blocked'].includes(state);
}
