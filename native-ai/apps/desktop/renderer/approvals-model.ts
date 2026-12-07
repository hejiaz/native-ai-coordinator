import type { ApprovalSummary, TaskSummary } from '../shared/contracts.ts';

export interface ApprovalsInView {
  /** The approvals of the tasks given, in the task list's order. */
  approvals: ApprovalSummary[];
  /** Each of those tasks' goal, which names the task an approval belongs to. */
  goals: Map<string, string>;
}

/**
 * The approvals of the given tasks, ordered as the task list orders them: the desktop's Approvals panel passes the
 * open workspace's tasks, as its rail counts them, and the phone every task it lists.
 */
export function approvalsInView(items: readonly ApprovalSummary[], tasks: readonly TaskSummary[]): ApprovalsInView {
  const order = new Map(tasks.map(({ taskId }, index) => [taskId, index]));
  // A stable sort keeps each task's approvals in the order the read gave them.
  const approvals = items.filter(({ taskId }) => order.has(taskId))
    .sort((left, right) => order.get(left.taskId)! - order.get(right.taskId)!);
  return { approvals, goals: new Map(tasks.map(({ taskId, goal }) => [taskId, goal])) };
}
