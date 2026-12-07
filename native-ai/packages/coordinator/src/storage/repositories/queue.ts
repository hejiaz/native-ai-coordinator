import { clearPause, v } from '@native-ai/shared';

import { OpenSessionPayload, type QueueItemRecord, type QueueKind, type QueueState } from '../contracts.ts';
import { HOLDS_TURN_LEASE, holdsTurnLease, type TurnLeaseKind, type TurnLeaseUsage } from '../turn-lease.ts';
import {
  queueFromRow,
  scalarNumber,
  type QueueRow,
  validTimestamp,
} from '../repository-helpers.ts';
import { LocalExecutionRepository } from './local-execution.ts';
import type { PauseEvent } from './task-state.ts';

/**
 * Whether a ready queue item may be claimed now: the claim and the drain's wake time read this one rule. A task's
 * route, open or send waits while its task is not active, except a route that wakes a running routing run and the send
 * of an Ask, which may be put to a paused or finished task's session and checks its own authority. Nothing waits on
 * another task's recovery: recovery's reads come first by their urgency, and a task's own router is not asked while
 * work it sent is under way (the routing run waits on it), so a recovered turn holds back only its own task.
 */
const CLAIMABLE_QUEUE_ITEM = `(
  task_id IS NULL OR kind NOT IN ('route','open_session','send') OR
  EXISTS (SELECT 1 FROM tasks WHERE tasks.task_id=queue_items.task_id AND tasks.state='active') OR
  (kind='route' AND json_type(payload_json, '$.routingRunId')='text') OR
  (kind='send' AND EXISTS (SELECT 1 FROM attempts WHERE kind='session_input'
    AND attempt_id=json_extract(queue_items.payload_json, '$.attemptId')))
)`;

export class QueueRepository extends LocalExecutionRepository {
  /**
   * Persist the actions a routing run sends, one route intent each, with what the run records beside them (the
   * planner's decision, or the deferred steps it released), in one transaction. A planner's decision passes
   * `shownEventIds`, the pending events its planner was shown: it commits only while they are still the task's pending
   * events, and marks them handled. A release asks no planner and reads no event, so it passes none and marks none:
   * its events wait for the planner's next brief.
   */
  async commitPlanningFrontier(
    routingRunId: string,
    taskId: string,
    recorded: Record<string, unknown>,
    routeItems: readonly QueueItemRecord[],
    shownEventIds: readonly string[] | null,
    updatedAt: string,
  ): Promise<boolean> {
    validTimestamp(updatedAt, 'planning frontier time');
    if (routeItems.length === 0) {
      throw new Error('planning frontier must have a route intent');
    }
    if (routeItems.some((item) => item.taskId !== taskId || item.kind !== 'route')) {
      throw new Error('planning frontier contains an invalid route intent');
    }
    return this.write(() => {
      const run = this.runningRoutingRunSync(routingRunId);
      const task = this.readTaskSync(taskId);
      if (!run || !task || run.task_id !== taskId || task.state !== 'active') return false;
      const shown = [...new Set(shownEventIds ?? [])].sort();
      if (shownEventIds && !this.pendingEventsMatchSync(taskId, shown)) return false;
      this.completeRoutingRunSync(routingRunId, run.payload_json, recorded, taskId, shown, updatedAt);
      for (const item of routeItems) this.insertQueueItem(item);
      return true;
    });
  }

  async enqueue(item: QueueItemRecord): Promise<void> {
    return this.write(() => this.insertQueueItem(item));
  }

  async claimNextQueue(owner: string, now: string, leaseExpiresAt: string): Promise<QueueItemRecord | null> {
    validTimestamp(now, 'queue now');
    validTimestamp(leaseExpiresAt, 'queue leaseExpiresAt');
    return this.write(() => {
      this.database.prepare(`
        UPDATE queue_items SET state='ready', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE state='leased' AND lease_expires_at<=?
      `).run(now, now);
      const row = this.database.prepare(`
        WITH ready_queue AS (
          -- Ageing counts the time an item has waited ready, not since it was created: a requeued poll restarts its
          -- wait. It lifts ordinary work across the result and recovery classes, never into cancel or ask.
          SELECT *,
            MIN(9000, MAX(0, CAST((julianday(?1) - julianday(available_at)) * 86400 / 30 AS INTEGER))) AS age_steps
          FROM queue_items
          WHERE state='ready' AND available_at<=?1 AND ${CLAIMABLE_QUEUE_ITEM}
        )
        SELECT * FROM ready_queue
        ORDER BY CASE
          WHEN urgency >= 90 THEN 10000 + urgency
          WHEN kind = 'reconcile' THEN 400 + urgency + age_steps
          WHEN kind = 'collect' THEN 300 + urgency + age_steps
          ELSE 200 + urgency + age_steps
        END DESC, created_at ASC, queue_item_id ASC
        LIMIT 1
      `).get(now) as QueueRow | undefined;
      if (!row) return null;
      this.database.prepare(`
        UPDATE queue_items SET state='leased', lease_owner=?, lease_expires_at=?, updated_at=?
        WHERE queue_item_id=? AND state='ready'
      `).run(owner, leaseExpiresAt, now, row.queue_item_id);
      return queueFromRow({ ...row, state: 'leased', lease_owner: owner, lease_expires_at: leaseExpiresAt, updated_at: now });
    });
  }

  async finishQueue(queueItemId: string, state: Extract<QueueState, 'done' | 'failed'>, updatedAt: string): Promise<void> {
    validTimestamp(updatedAt, 'queue finish updatedAt');
    return this.write(() => {
      const result = this.database.prepare(`
        UPDATE queue_items SET state=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE queue_item_id=? AND state='leased'
      `).run(state, updatedAt, queueItemId);
      if (Number(result.changes) !== 1) throw new Error(`queue item is not leased: ${queueItemId}`);
    });
  }

  async requeue(
    queueItemId: string,
    availableAt: string,
    updatedAt: string,
    payload?: Record<string, unknown>,
  ): Promise<void> {
    validTimestamp(availableAt, 'queue availableAt');
    validTimestamp(updatedAt, 'queue updatedAt');
    return this.write(() => {
      const result = payload
        ? this.database.prepare(`
            UPDATE queue_items SET state='ready', available_at=?, lease_owner=NULL, lease_expires_at=NULL,
              payload_json=?, updated_at=?
            WHERE queue_item_id=? AND state='leased'
          `).run(availableAt, JSON.stringify(payload), updatedAt, queueItemId)
        : this.database.prepare(`
            UPDATE queue_items SET state='ready', available_at=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
            WHERE queue_item_id=? AND state='leased'
          `).run(availableAt, updatedAt, queueItemId);
      if (Number(result.changes) !== 1) throw new Error(`queue item is not leased: ${queueItemId}`);
    });
  }

  /**
   * Pauses the task `event` names for the owner, when it is active, and records `event`, whose payload says why in
   * `detail`, in one commit (pauseForOwnerSync).
   * `failed` names the leased queue item that paused it, which fails in the same commit; an open_session item also
   * settles what it opened for, and pauses its task only while it is still on what the open was planned under, where
   * a worker step whose chat may still open waits for Resume (settleOpenSync).
   */
  async pauseForOwner(
    event: PauseEvent,
    { failed }: { failed?: string } = {},
  ): Promise<void> {
    validTimestamp(event.receivedAt, 'pause time');
    return this.write(() => {
      const task = this.readTaskSync(event.taskId);
      if (!task) throw new Error(`unknown task: ${event.taskId}`);
      if (failed === undefined) return this.pauseForOwnerSync(task, event);
      const item = this.leasedQueueItemSync(failed);
      if (item.refused) throw new Error(item.refused);
      this.database.prepare(`
        UPDATE queue_items SET state='failed', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE queue_item_id=?
      `).run(event.receivedAt, failed);
      const parsed = item.kind === 'open_session' ? v.safeParse(OpenSessionPayload, item.payload) : null;
      this.pauseForOwnerSync(task, event, (detail) =>
        !parsed?.success || this.settleOpenSync(failed, parsed.output, task, detail, event.receivedAt, true));
    });
  }

  /** The one recovery (recoverSync) of every task, at start and after an interruption. */
  async recover(now: string, instanceId: string): Promise<void> {
    validTimestamp(now, 'queue recovery now');
    return this.write(() => { this.recoverSync(now, instanceId, null); });
  }

  /**
   * Resumes a paused task, decided on the task as this write reads it, under `policyRevision`. A pending dispatch
   * confirmation keeps it paused: the owner approves or denies it. The task resumes together with its recovery, so a
   * crash cannot leave it active with nothing queued; with nothing to recover, the fallback route is queued unless a
   * route, or an open a pause left waiting (releaseUnsentTurnsSync), is already pending.
   */
  async resumeTask(
    taskId: string, policyRevision: number, at: string, instanceId: string, fallbackRoute: QueueItemRecord,
  ): Promise<void> {
    validTimestamp(at, 'resume time');
    return this.write(() => {
      const task = this.readTaskSync(taskId);
      if (!task) throw new Error(`unknown task: ${taskId}`);
      if (task.state !== 'paused') throw new Error(`task is ${task.state}, not paused`);
      if (this.database.prepare(`
        SELECT 1 AS present FROM approvals
        WHERE task_id=? AND decision='pending' AND json_extract(payload_json, '$.kind')='dispatch'
        LIMIT 1
      `).get(taskId)) throw new Error('decide the pending dispatch confirmation before resuming this task');
      task.state = 'active';
      clearPause(task);
      task.policyRevision = policyRevision;
      task.updatedAt = at;
      this.updateTaskSync(task);
      if (this.recoverSync(at, instanceId, taskId) === 0 && !this.database.prepare(`
        SELECT 1 AS present FROM queue_items
        WHERE task_id=? AND kind IN ('route','open_session') AND state IN ('ready','leased')
        LIMIT 1
      `).get(taskId)) this.insertQueueItem(fallbackRoute);
    });
  }

  /**
   * The one recovery, at start for every task (`taskId` null) and for a task that resumes. A queue item leased by an
   * instance other than `instanceId` was left by one that is gone, and is released. Every turn that has not reached its
   * final state is observed again and never resent: its queued read is brought forward, or a reconcile is queued, at
   * the urgency that runs it before new work, and so is a worker turn that ended owing its step's outcome; one that
   * made nothing owes none, its successor being its step's turn (passUnsentTurn). A routing run whose router turn
   * settled is woken; one waiting for its router chat to open keeps waiting on that open; one that stopped before it
   * asked for its turn fails, and its task routes afresh. A step of an active task whose open failed pausing the task,
   * and that still waits (settleOpenSync), has that open queued again, keeping when it was first queued. Returns how
   * many items it queued or brought forward.
   */
  private recoverSync(now: string, instanceId: string, taskId: string | null): number {
    const queue = (queueItemId: string, itemTaskId: string, kind: QueueKind, payload: Record<string, unknown>) => {
      this.database.prepare(`
        INSERT INTO queue_items(queue_item_id, task_id, kind, urgency, available_at, lease_owner,
          lease_expires_at, state, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, 99, ?, NULL, NULL, 'ready', ?, ?, ?)
        ON CONFLICT(queue_item_id) DO UPDATE SET state='ready', urgency=99, available_at=excluded.available_at,
          lease_owner=NULL, lease_expires_at=NULL, payload_json=excluded.payload_json, updated_at=excluded.updated_at
      `).run(queueItemId, itemTaskId, kind, now, JSON.stringify(payload), now, now);
    };
    this.database.prepare(`
      UPDATE queue_items SET state='ready', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
      WHERE state='leased' AND lease_owner != ?
    `).run(now, instanceId);
    let recovered = 0;
    const runs = this.database.prepare(`
      SELECT routing_run_id, task_id FROM routing_runs WHERE state='running' AND (?1 IS NULL OR task_id=?1)
    `).all(taskId) as Array<{ routing_run_id: string; task_id: string }>;
    for (const { routing_run_id: routingRunId, task_id: runTaskId } of runs) {
      const routerTurn = this.readRouterTurnSync(routingRunId);
      // A run whose router turn is still open waits for that turn's recovery, which wakes it once it settles.
      if (routerTurn && holdsTurnLease(routerTurn.state)) continue;
      recovered++;
      // A run waiting for its router chat to open keeps waiting on that open, as one whose unsent turn a pause released.
      if (this.routerOpenQueuedSync(routingRunId)) continue;
      this.database.prepare(`
        UPDATE queue_items SET state='done', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE task_id=? AND kind='route' AND state IN ('ready','leased')
      `).run(now, runTaskId);
      if (routerTurn) {
        queue(`route:settled:${routingRunId}`, runTaskId, 'route', { reason: 'router_turn_settled', routingRunId });
        continue;
      }
      const error = 'the run stopped before it asked for its router turn';
      this.endRoutingRunSync(routingRunId, 'failed', { error }, now);
      queue(`recovery:route:${routingRunId}`, runTaskId, 'route', { reason: 'router_restart' });
    }
    const turns = this.database.prepare(`
      SELECT a.attempt_id, a.task_id FROM attempts a LEFT JOIN outcomes o ON o.attempt_id=a.attempt_id
      WHERE (?1 IS NULL OR a.task_id=?1) AND (${HOLDS_TURN_LEASE} OR (
        a.kind='worker' AND a.turn_state='completed' AND a.artifact_state IN ('pending','ready')
        AND o.attempt_id IS NULL
      ) OR (
        a.kind='worker' AND a.turn_state='failed' AND o.attempt_id IS NULL AND NOT EXISTS (
          SELECT 1 FROM attempts AS successor
          WHERE successor.assignment_id=a.assignment_id AND successor.rowid > a.rowid
        ) AND NOT (a.send_started_at IS NULL AND EXISTS (
          SELECT 1 FROM assignments AS step WHERE step.assignment_id=a.assignment_id AND step.state='queued'
        ))
      ))
    `).all(taskId) as Array<{ attempt_id: string; task_id: string }>;
    for (const { attempt_id: attemptId, task_id: turnTaskId } of turns) {
      recovered++;
      // A turn already queued to be read is read now rather than after its poll delay.
      if (this.database.prepare(`
        UPDATE queue_items SET urgency=99, available_at=MIN(available_at, ?), updated_at=?
        WHERE state IN ('ready','leased') AND kind IN ('send','observe','reconcile','collect')
          AND json_extract(payload_json, '$.attemptId')=?
      `).run(now, now, attemptId).changes > 0) continue;
      queue(`recovery:reconcile:${attemptId}`, turnTaskId, 'reconcile', { attemptId });
    }
    const opens = this.database.prepare(`
      SELECT q.queue_item_id, q.task_id, q.payload_json FROM queue_items q
      JOIN tasks t ON t.task_id=q.task_id AND t.state='active'
      JOIN assignments a ON a.assignment_id=json_extract(q.payload_json, '$.assignmentId') AND a.state='queued'
      WHERE q.kind='open_session' AND q.state='failed' AND (?1 IS NULL OR q.task_id=?1)
    `).all(taskId) as Array<{ queue_item_id: string; task_id: string; payload_json: string }>;
    for (const { queue_item_id: queueItemId, task_id: openTaskId, payload_json: payload } of opens) {
      recovered++;
      queue(queueItemId, openTaskId, 'open_session', JSON.parse(payload) as Record<string, unknown>);
    }
    return recovered;
  }

  async pendingQueueCount(): Promise<number> {
    this.assertOpen();
    return scalarNumber(this.database.prepare(
      "SELECT COUNT(*) AS count FROM queue_items WHERE state IN ('ready','leased')",
    ).get(), 'count');
  }

  async nextQueueWakeAt(): Promise<string | null> {
    this.assertOpen();
    const row = this.database.prepare(`
      SELECT MIN(CASE WHEN state='ready' THEN available_at ELSE lease_expires_at END) AS wake_at
      FROM queue_items
      WHERE state='leased' OR (state='ready' AND ${CLAIMABLE_QUEUE_ITEM})
    `).get() as { wake_at: string | null };
    return row.wake_at;
  }

  /** Turn leases held now. */
  async turnLeaseUsage(): Promise<TurnLeaseUsage> {
    this.assertOpen();
    return this.turnLeaseUsageSync();
  }

  /** Why a lease of `kind` cannot be taken now, or null: the rule acquisition applies. */
  async turnLeaseRefusal(kind: TurnLeaseKind): Promise<string | null> {
    this.assertOpen();
    return this.turnLeaseRefusalSync(kind);
  }
}
