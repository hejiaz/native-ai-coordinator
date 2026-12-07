import { FINISHED_GOAL_STATES } from '@native-ai/shared/browser';

import type { ReadResults, TaskSummary } from '../shared/contracts.ts';

export interface RailRow {
  taskId: string;
  goal: string;
  /** Paused or Stopping…; a task that waits on its owner also shows a dot, and a working one nothing. */
  word?: string;
}

export interface RailGroups {
  needs: RailRow[];
  working: RailRow[];
  finished: RailRow[];
  /** Approvals waiting across the tasks grouped. */
  decisions: number;
}

/**
 * The workspace's tasks for the rail, in bootstrap's order: what waits on its owner, what runs, pauses or is still
 * stopping, and what has ended.
 */
export function railGroups(bootstrap: ReadResults['bootstrap']): RailGroups {
  return taskGroups(bootstrap.tasks.filter(({ workspaceId }) => workspaceId === bootstrap.workspaceId));
}

/** Tasks grouped as the rail groups them, in their own order; the phone groups every workspace's tasks this way. */
export function taskGroups(tasks: readonly TaskSummary[]): RailGroups {
  const groups: RailGroups = { needs: [], working: [], finished: [], decisions: 0 };
  for (const task of tasks) {
    const row = { taskId: task.taskId, goal: task.goal };
    groups.decisions += task.attention.find(({ kind }) => kind === 'approval')?.count ?? 0;
    if (task.attention.length > 0) groups.needs.push(withWord(row, task));
    else if (task.stopping) groups.working.push({ ...row, word: 'Stopping…' });
    else if (FINISHED_GOAL_STATES.has(task.status)) groups.finished.push(withWord(row, task));
    else groups.working.push(withWord(row, task));
  }
  return groups;
}

/**
 * The tasks the rail marks new, as a bootstrap read (`after`) follows the one before it (`before`): those `marked`
 * that are still over, and each that has ended since, unless it is the task `open` on screen. A task that ended before
 * the first read is never new.
 */
export function newlyFinished(before: readonly TaskSummary[], after: readonly TaskSummary[],
  marked: ReadonlySet<string> = new Set(), open?: string): ReadonlySet<string> {
  const was = new Map(before.map(({ taskId, status }) => [taskId, status]));
  return new Set(after.filter(({ taskId, status }) => FINISHED_GOAL_STATES.has(status) && (marked.has(taskId)
    || (!FINISHED_GOAL_STATES.has(was.get(taskId) ?? '') && taskId !== open))).map(({ taskId }) => taskId));
}

function withWord(row: RailRow, task: TaskSummary): RailRow {
  if (task.status === 'paused') return { ...row, word: 'Paused' };
  return row;
}
