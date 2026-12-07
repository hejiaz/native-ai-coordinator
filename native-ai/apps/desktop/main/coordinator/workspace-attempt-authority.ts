import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { AttemptRecord, TaskRecord, WorkspaceRecord, WorktreeRecord } from '@native-ai/shared';

export interface WorkspaceAttemptAuthority {
  attempt: AttemptRecord;
  task: TaskRecord;
  workspace: WorkspaceRecord;
  worktree?: WorktreeRecord;
}

/**
 * Resolve one running native attempt of the connection's account to its assignment working root. The attempt's
 * authority holds that account to the workspace and to its latest observation.
 */
export async function requireWorkspaceAttemptAuthority(
  database: CoordinatorDatabase,
  workspaceId: string,
  connectionId: string,
  attemptId: string,
  sessionId: string,
): Promise<WorkspaceAttemptAuthority> {
  const [workspace, attempt] = await Promise.all([
    database.readWorkspace(workspaceId),
    database.requireOngoingAttemptAuthority(attemptId, new Date().toISOString()),
  ]);
  if (!workspace) throw new Error('workspace tools require an exact workspace');
  if (attempt.sessionId !== sessionId || attempt.request.workspaceToolSessionId !== sessionId) {
    throw new Error('workspace tool selectors are not bound to this exact attempt and session');
  }
  const [task, assignment, session] = await Promise.all([
    database.readTask(attempt.taskId),
    database.readAssignment(attempt.request.assignmentId),
    database.readSession(attempt.sessionId),
  ]);
  if (!task || task.workspaceId !== workspaceId || !assignment || assignment.taskId !== task.taskId ||
      assignment.sessionId !== attempt.sessionId || !session ||
      session.requested.key.accountBindingId !== connectionId ||
      !session.workspaceBindingIds.includes(workspaceId)) {
    throw new Error('workspace tool attempt is not bound to this exact workspace and provider connection');
  }
  const worktree = assignment.worktreeId
    ? (await database.listWorktrees(workspaceId)).find((candidate) =>
        candidate.worktreeId === assignment.worktreeId && candidate.assignmentId === assignment.assignmentId)
    : undefined;
  if (assignment.worktreeId && (!worktree || worktree.state !== 'active')) {
    throw new Error('workspace tool assignment worktree is unavailable');
  }
  return { attempt, task, workspace, ...(worktree ? { worktree } : {}) };
}
