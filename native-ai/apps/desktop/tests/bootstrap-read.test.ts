import assert from 'node:assert/strict';
import test from 'node:test';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { TaskRecord } from '@native-ai/shared';

import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { taskAuthority } from './canonical-fixtures.ts';

const at = (minute: number) => `2026-10-15T09:${String(minute).padStart(2, '0')}:00.000Z`;

function task(taskId: string, workspaceId: string, state: TaskRecord['state'], created: number, updated: number) {
  return {
    ...taskAuthority(4),
    taskId, workspaceId, goal: taskId, controlRevision: 1, instructionRevision: 1, policyRevision: 1, state,
    ...(state === 'paused' ? { pauseReason: 'you paused it' } : {}), remainingTurnBudget: 4,
    createdAt: at(created), updatedAt: at(updated),
  } as TaskRecord;
}

async function bootstrap(tasks: TaskRecord[]) {
  const database = {
    // The store lists tasks oldest first.
    listTasks: async () => tasks,
    listWorkspaces: async () => [
      { workspaceId: 'workspace:one', displayName: 'One' }, { workspaceId: 'workspace:two', displayName: 'Two' },
    ],
    listSessions: async () => [],
    listDispatchConfirmations: async () => [],
    listAttempts: async () => [],
    listRoutingRuns: async () => [],
  } as unknown as CoordinatorDatabase;
  return executeDesktopRead(
    { requestId: 'read:bootstrap', read: 'bootstrap', params: {} },
    undefined as never, database, undefined as never, false,
    undefined as never,
  );
}

test('bootstrap opens the open task changed last, in its own folder', async () => {
  const read = await bootstrap([
    task('task:older', 'workspace:one', 'active', 0, 5),
    task('task:last', 'workspace:two', 'paused', 10, 20),
    // A finished task changed later still is not open.
    task('task:finished', 'workspace:one', 'completed', 15, 40),
  ]);
  assert.deepEqual([read.activeTaskId, read.workspaceId], ['task:last', 'workspace:two']);
  const tie = await bootstrap([
    task('task:first', 'workspace:one', 'active', 0, 30), task('task:second', 'workspace:two', 'active', 10, 30),
  ]);
  assert.equal(tie.activeTaskId, 'task:second', 'of two changed at once, the one created later');
});

test("the task list names each task's own folder for its files, from its creation day and id", async () => {
  const read = await bootstrap([task('task:one', 'workspace:one', 'active', 0, 5)]);
  assert.match(read.tasks[0]!.folder, /^\.native-ai\/tasks\/2026-10-15-[0-9a-f]{8}$/);
});
