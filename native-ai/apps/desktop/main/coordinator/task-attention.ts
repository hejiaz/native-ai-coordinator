import {
  pausedByOwner, type CoordinatorDatabase, type DispatchConfirmationRecord, type RoutingRunRecord,
} from '@native-ai/coordinator';
import type { PlannerDecision } from '@native-ai/routing';
import { FINISHED_GOAL_STATES, isOutcomeUnknown, type AttemptRecord, type TaskRecord } from '@native-ai/shared';

import type { TaskSummary } from '../../shared/contracts.ts';
import { latestPlanningRun } from './planning-projection.ts';
import { cancellationPending } from './task-progress-projection.ts';

/** The records a task's attention is read from. */
export interface TaskAttentionInput {
  task: TaskRecord;
  confirmations: readonly Pick<DispatchConfirmationRecord, 'decision'>[];
  attempts: readonly Pick<AttemptRecord, 'state'>[];
  runs: readonly RoutingRunRecord[];
}

/**
 * What a running or paused task waits on its owner for, the one reading the task list and the open task share; a
 * finished or stopped task waits on nothing. Each pending dispatch confirmation counts; so does the planner's
 * question while its latest decision carried out for the current instruction asks one (a refused one asks nothing),
 * and each turn whose outcome is unknown. A pause counts only when it is not the owner's own and nothing else explains
 * it, since each of those kinds pauses the task too.
 */
export function taskAttention(input: TaskAttentionInput): TaskSummary['attention'] {
  const { task } = input;
  if (FINISHED_GOAL_STATES.has(task.state)) return [];
  const decision = latestPlanningRun(task, input.runs)?.payload.decision as PlannerDecision | undefined;
  const counts: Array<[TaskSummary['attention'][number]['kind'], number]> = [
    ['approval', input.confirmations.filter(({ decision: state }) => state === 'pending').length],
    ['question', decision?.kind === 'ask' ? 1 : 0],
    ['outcome_unknown', input.attempts.filter(({ state }) => isOutcomeUnknown(state)).length],
  ];
  const waiting = counts.filter(([, count]) => count > 0).map(([kind, count]) => ({ kind, count }));
  const ownerless = task.state === 'paused' && !pausedByOwner(task);
  return waiting.length === 0 && ownerless ? [{ kind: 'paused', count: 1 }] : waiting;
}

/**
 * Each task's attention and whether it is stopping, read from its own records: a running or paused task's attention,
 * and whether a running, paused or stopped task still waits on a product to acknowledge a stop. A finished task reads
 * neither.
 */
export async function tasksAttention(
  database: CoordinatorDatabase,
  tasks: readonly TaskRecord[],
): Promise<Map<string, Pick<TaskSummary, 'attention' | 'stopping'>>> {
  const read = await Promise.all(tasks.map(async (task) => {
    if (task.state === 'stopped') {
      return [task.taskId, { attention: [], stopping: cancellationPending(await database.listAttempts(task.taskId)) }];
    }
    if (FINISHED_GOAL_STATES.has(task.state)) return [task.taskId, { attention: [], stopping: false }];
    const [confirmations, attempts, runs] = await Promise.all([
      database.listDispatchConfirmations(task.taskId),
      database.listAttempts(task.taskId),
      database.listRoutingRuns(task.taskId),
    ]);
    return [task.taskId, { attention: taskAttention({ task, confirmations, attempts, runs }),
      stopping: cancellationPending(attempts) }];
  }));
  return new Map(read as Array<[string, Pick<TaskSummary, 'attention' | 'stopping'>]>);
}
