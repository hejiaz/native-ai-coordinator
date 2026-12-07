import assert from 'node:assert/strict';

import type { EventRecord } from '@native-ai/shared';
import type { CoordinatorDatabase } from '../src/index.ts';

/**
 * Asserts that task `taskId` is paused for `reason`, and that the commit that paused it recorded one event saying so:
 * received when the task paused, with that reason as its detail. Returns the event.
 */
export async function assertPausedFor(
  database: CoordinatorDatabase,
  taskId: string,
  reason: string,
): Promise<EventRecord> {
  const task = await database.readTask(taskId);
  assert.equal(task?.state, 'paused');
  assert.equal(task.pauseReason, reason);
  const events = (await database.listEvents(taskId)).filter((event) =>
    event.receivedAt === task.updatedAt && (event.payload as { detail?: unknown } | null)?.detail === reason);
  assert.equal(events.length, 1, `the pause records why in an event: ${reason}`);
  return events[0]!;
}

/**
 * Asserts that `event` is not among the pending events the next route of its task is handed to act on, as a route
 * beginning now snapshots them. Leaves that route running.
 */
export async function assertKeptFromRouter(database: CoordinatorDatabase, event: EventRecord): Promise<void> {
  const task = await database.readTask(event.taskId);
  assert.ok(task);
  const route = await database.beginRouting({
    routingRunId: `next-route:${event.eventId}`, taskId: task.taskId, inputRevision: task.instructionRevision,
    policyRevision: task.policyRevision, payload: {}, at: task.updatedAt,
  });
  assert.ok(route, 'no other route of the task is running');
  assert.ok(Array.isArray(route.payload.triggerEventIds));
  assert.equal(route.payload.triggerEventIds.includes(event.eventId), false,
    `${event.type} is kept for the owner, not handed to the router`);
}
