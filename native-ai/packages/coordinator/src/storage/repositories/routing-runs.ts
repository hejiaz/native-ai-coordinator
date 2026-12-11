import type { EventRecord, TaskRecord } from '@native-ai/shared';
import { canonicalJson, clearPause, parse, sha256 } from '@native-ai/shared';
import { TargetEvidence, type ExecutableAction } from '@native-ai/routing';

import type {
  QueueItemRecord,
  DispatchConfirmationRecord,
  RoutingRunRecord,
} from '../contracts.ts';
import { RevisionConflictError } from '../errors.ts';
import { clone, terminalRoutingPayload, validTimestamp } from '../repository-helpers.ts';
import { TaskDispatchRepository } from './task-dispatch.ts';
import { actionSummary } from '../dispatch-confirmations.ts';
import {
  parseStoredJson,
  storedObject,
  storedRecord,
  type StoredRow,
  validateRecordForWrite,
} from '../validation/persisted-records.ts';

/** Task events, dispatch confirmations, and routing runs bound to the event snapshot that authorized them. */
export class RoutingRunRepository extends TaskDispatchRepository {
  async listEvents(taskId: string): Promise<EventRecord[]> {
    this.assertOpen();
    return this.listEventsSync(taskId);
  }

  async listEventPage(
    taskId: string,
    options: { before?: string; limit: number },
  ): Promise<{ events: EventRecord[]; hasMore: boolean; nextCursor?: string }> {
    this.assertOpen();
    const before = options.before ? this.database.prepare(
      'SELECT received_at, event_id FROM events WHERE task_id=? AND event_id=?',
    ).get(taskId, options.before) as { received_at: string; event_id: string } | undefined : undefined;
    if (options.before && !before) throw new Error(`unknown activity cursor: ${options.before}`);
    const rows = this.database.prepare(`
      SELECT event_id, task_id, source, correlation_id, type, payload_json, received_at, handled_at
      FROM events
      WHERE task_id=? AND (? IS NULL OR received_at < ? OR (received_at = ? AND event_id < ?))
      ORDER BY received_at DESC, event_id DESC
      LIMIT ?
    `).all(
      taskId,
      before?.received_at ?? null,
      before?.received_at ?? null,
      before?.received_at ?? null,
      before?.event_id ?? null,
      options.limit + 1,
    ) as EventRow[];
    const hasMore = rows.length > options.limit;
    const page = rows.slice(0, options.limit);
    return {
      events: page.map(eventFromRow),
      hasMore,
      ...(hasMore && page.length ? { nextCursor: page.at(-1)!.event_id } : {}),
    };
  }

  private listEventsSync(taskId: string): EventRecord[] {
    return (this.database.prepare(`
      SELECT event_id, task_id, source, correlation_id, type, payload_json, received_at, handled_at
      FROM events WHERE task_id=? ORDER BY received_at, event_id
    `).all(taskId) as EventRow[]).map(eventFromRow);
  }

  /** True when the task's unhandled events are exactly the sorted snapshot that authorized a router decision. */
  protected pendingEventsMatchSync(taskId: string, expected: readonly string[]): boolean {
    const pending = (this.database.prepare(`
      SELECT event_id FROM events WHERE task_id=? AND handled_at IS NULL ORDER BY event_id
    `).all(taskId) as Array<{ event_id: string }>).map(({ event_id: eventId }) => eventId);
    return JSON.stringify(pending) === JSON.stringify(expected);
  }

  protected completeRoutingRunSync(
    routingRunId: string,
    storedPayload: string,
    terminalPayload: Record<string, unknown>,
    taskId: string,
    handledEventIds: readonly string[],
    at: string,
  ): void {
    this.database.prepare(`
      UPDATE routing_runs SET state='completed', payload_json=?, updated_at=?
      WHERE routing_run_id=? AND state='running'
    `).run(JSON.stringify(terminalRoutingPayload(storedPayload, terminalPayload)), at, routingRunId);
    const markHandled = this.database.prepare('UPDATE events SET handled_at=? WHERE event_id=? AND task_id=?');
    for (const eventId of handledEventIds) markHandled.run(at, eventId, taskId);
  }

  async appendEvent(event: EventRecord): Promise<void> {
    return this.write(() => this.insertEvent(event));
  }

  async appendLifecycleWake(event: EventRecord, item: QueueItemRecord): Promise<boolean> {
    return this.write(() => {
      const replayed = this.database.prepare(
        'SELECT event_id FROM events WHERE event_id=? OR (source=? AND correlation_id=?)',
      ).get(event.eventId, event.source, event.correlationId) !== undefined;
      this.insertEvent(event);
      if (replayed) return false;
      this.insertQueueItem(item);
      return true;
    });
  }

  async listDispatchConfirmations(taskId: string): Promise<DispatchConfirmationRecord[]> {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM approvals
      WHERE task_id=? AND json_extract(payload_json, '$.kind')='dispatch'
      ORDER BY approval_id
    `).all(taskId) as StoredRow[]).map((row) =>
      storedRecord<DispatchConfirmationRecord>(row.payload_json, 'approvals'));
  }

  /**
   * Stores the proposal of planned step `action`, decided by run `parentDecisionId`, for the owner to decide and pauses
   * its task, while run `routingRunId` still runs and its task is active. The run asked no planner and reads no event, so it neither compares nor marks
   * the task's pending events: they wait for the planner's next brief.
   */
  async requireDispatchConfirmation(
    routingRunId: string,
    task: TaskRecord,
    action: ExecutableAction,
    at: string,
    parentDecisionId: string,
  ): Promise<DispatchConfirmationRecord> {
    validTimestamp(at, 'dispatch confirmation time');
    return this.write(() => {
      const run = this.runningRoutingRunSync(routingRunId);
      const current = this.readTaskSync(task.taskId);
      if (!run || current?.state !== 'active' || run.task_id !== task.taskId) {
        throw new RevisionConflictError('dispatch confirmation authority changed before proposal persistence');
      }
      const approvalId = `dispatch-approval:${routingRunId}`;
      const actionDigest = sha256(JSON.stringify({
        taskId: task.taskId, routingRunId, parentDecisionId, action,
      }));
      const confirmation: DispatchConfirmationRecord = {
        version: 1,
        kind: 'dispatch',
        approvalId,
        revision: 1,
        taskId: task.taskId,
        routingRunId,
        parentDecisionId,
        action,
        actionDigest,
        summary: actionSummary(action),
        display: {
          operation: `dispatch:${action.kind}`,
          targetLabel: action.kind === 'create_assignment' ? action.targetId : action.sessionId,
        },
        decision: 'pending',
        createdAt: at,
      };
      validateRecordForWrite('approvals', confirmation);
      this.database.prepare(`
        INSERT INTO approvals(approval_id, payload_json, updated_at) VALUES (?, ?, ?)
      `).run(approvalId, JSON.stringify(confirmation), at);
      this.pauseForOwnerSync(current, {
        eventId: approvalId,
        taskId: task.taskId,
        source: 'coordinator',
        correlationId: approvalId,
        type: 'dispatch_confirmation_required',
        payload: { approvalId, detail: 'a proposed dispatch needed your confirmation' },
        receivedAt: at,
      });
      this.completeRoutingRunSync(routingRunId, run.payload_json, { action, approvalId }, task.taskId, [], at);
      return clone(confirmation);
    });
  }

  async decideDispatchConfirmation(
    taskId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
    expectedRevision: number,
    actionDigest: string,
    at: string,
    routeItem?: QueueItemRecord,
  ): Promise<DispatchConfirmationRecord> {
    validTimestamp(at, 'dispatch confirmation decision time');
    return this.write(() => {
      const row = this.database.prepare(
        `SELECT * FROM approvals WHERE approval_id=? AND task_id=? AND json_extract(payload_json, '$.kind')='dispatch'`,
      ).get(approvalId, taskId) as StoredRow | undefined;
      const confirmation = row
        ? storedRecord<DispatchConfirmationRecord>(row.payload_json, 'approvals')
        : null;
      if (!confirmation) throw new Error(`unknown dispatch approval: ${approvalId}`);
      if (confirmation.revision !== expectedRevision || confirmation.actionDigest !== actionDigest) {
        throw new RevisionConflictError('dispatch approval revision or action digest changed');
      }
      if (confirmation.decision !== 'pending') throw new RevisionConflictError('dispatch confirmation was already decided');
      // A pending proposal is current: a newer instruction or policy expires it.
      const task = this.readTaskSync(taskId);
      if (task?.state !== 'paused') throw new RevisionConflictError('dispatch approval authority is stale');
      const updated: DispatchConfirmationRecord = {
        ...confirmation,
        revision: confirmation.revision + 1,
        decision,
        decidedAt: at,
      };
      validateRecordForWrite('approvals', updated);
      const changed = this.database.prepare(`
        UPDATE approvals SET payload_json=?, updated_at=?
        WHERE approval_id=? AND task_id=? AND decision='pending'
      `).run(JSON.stringify(updated), at, approvalId, taskId);
      if (Number(changed.changes) !== 1) throw new RevisionConflictError('dispatch approval changed before decision');
      const decisionEvent: EventRecord = {
        eventId: `dispatch-confirmation-decision:${approvalId}`,
        taskId,
        source: 'user',
        correlationId: `dispatch-confirmation-decision:${approvalId}`,
        type: 'dispatch_confirmation_decision',
        payload: { approvalId, decision: updated.decision },
        receivedAt: at,
      };
      this.insertEvent(decisionEvent);
      if (updated.decision === 'approved') {
        if (!routeItem || routeItem.taskId !== taskId || routeItem.kind !== 'route' ||
            routeItem.payload.confirmedDispatchId !== approvalId) {
          throw new Error('approved dispatch confirmation requires its exact route item');
        }
        task.state = 'active';
        clearPause(task);
        task.updatedAt = at;
        this.updateTaskSync(task);
        this.insertQueueItem({
          ...routeItem,
          payload: { ...routeItem.payload, parentDecisionId: confirmation.parentDecisionId },
        });
      }
      return clone(updated);
    });
  }

  async beginRouting(input: {
    routingRunId: string;
    taskId: string;
    inputRevision: number;
    policyRevision: number;
    payload: Record<string, unknown>;
    at: string;
  }): Promise<RoutingRunRecord | null> {
    return this.write(() => {
      const active = this.database.prepare(
        "SELECT 1 AS present FROM routing_runs WHERE task_id=? AND state='running'",
      ).get(input.taskId);
      if (active) return null;
      const triggerEventIds = (this.database.prepare(`
        SELECT event_id FROM events WHERE task_id=? AND handled_at IS NULL ORDER BY received_at, event_id
      `).all(input.taskId) as Array<{ event_id: string }>).map(({ event_id: eventId }) => eventId);
      const payload = { ...input.payload, triggerEventIds };
      this.database.prepare(`
        INSERT INTO routing_runs(routing_run_id, task_id, state, input_revision, policy_revision,
          payload_json, created_at, updated_at)
        VALUES (?, ?, 'running', ?, ?, ?, ?, ?)
      `).run(
        input.routingRunId, input.taskId, input.inputRevision, input.policyRevision,
        JSON.stringify(payload), input.at, input.at,
      );
      return {
        routingRunId: input.routingRunId,
        taskId: input.taskId,
        state: 'running',
        inputRevision: input.inputRevision,
        policyRevision: input.policyRevision,
        payload,
        createdAt: input.at,
        updatedAt: input.at,
      };
    });
  }

  /**
   * Records what the router is about to be shown, so the terminal run can explain its target choice. Runs shown the
   * same targets share one stored snapshot; the run names it by hash.
   */
  async recordRoutingTargets(routingRunId: string, targets: TargetEvidence): Promise<void> {
    const targetsJson = canonicalJson(targets);
    const targetsHash = sha256(targetsJson);
    return this.write(() => {
      const result = this.database.prepare(`
        UPDATE routing_runs SET payload_json=json_set(payload_json, '$.targetsHash', ?)
        WHERE routing_run_id=? AND state='running'
      `).run(targetsHash, routingRunId);
      if (Number(result.changes) !== 1) throw new Error(`routing run is not active: ${routingRunId}`);
      this.database.prepare(`
        INSERT OR IGNORE INTO routing_target_snapshots(snapshot_hash, targets_json) VALUES (?, ?)
      `).run(targetsHash, targetsJson);
    });
  }

  /** What the router of routing run `routingRunId` was shown, or undefined if it ended before it was shown any. */
  async readRoutingTargets(routingRunId: string): Promise<TargetEvidence | undefined> {
    this.assertOpen();
    const row = this.database.prepare(`
      SELECT s.targets_json FROM routing_runs r
      JOIN routing_target_snapshots s ON s.snapshot_hash=json_extract(r.payload_json, '$.targetsHash')
      WHERE r.routing_run_id=?
    `).get(routingRunId) as { targets_json: string } | undefined;
    return row ? parse(TargetEvidence, parseStoredJson(row.targets_json), 'routing run targets') : undefined;
  }

  async finishRouting(
    routingRunId: string,
    state: 'completed' | 'stale' | 'failed',
    payload: Record<string, unknown>,
    at: string,
    handledEventIds: readonly string[] = [],
  ): Promise<void> {
    return this.write(() => {
      const run = this.endRoutingRunSync(routingRunId, state, payload, at);
      if (!run) throw new Error(`routing run is not active: ${routingRunId}`);
      const readEvent = this.database.prepare('SELECT task_id FROM events WHERE event_id=?');
      const markHandled = this.database.prepare('UPDATE events SET handled_at=COALESCE(handled_at, ?) WHERE event_id=?');
      for (const eventId of [...new Set(handledEventIds)]) {
        const event = readEvent.get(eventId) as { task_id: string } | undefined;
        if (!event || event.task_id !== run.task_id) {
          throw new Error(`routing event does not belong to the routed task: ${eventId}`);
        }
        markHandled.run(at, eventId);
      }
    });
  }

  /** Atomically commits terminal router effects with the exact event snapshot that authorized them. */
  async completeRoutingTask(
    routingRunId: string,
    task: TaskRecord,
    event: EventRecord,
    payload: Record<string, unknown>,
    at: string,
    handledEventIds: readonly string[],
  ): Promise<boolean> {
    validTimestamp(at, 'routing completion at');
    return this.write(() => {
      const run = this.runningRoutingRunSync(routingRunId);
      if (!run || run.task_id !== task.taskId || this.readTaskSync(task.taskId)?.state !== 'active') return false;
      const expected = [...new Set(handledEventIds)].sort();
      if (!this.pendingEventsMatchSync(task.taskId, expected)) return false;
      if (event.taskId !== task.taskId) throw new Error('routing completion event is not bound to the task');
      task.state = 'completed';
      task.updatedAt = at;
      this.insertEvent(event);
      this.updateTaskSync(task);
      this.completeRoutingRunSync(routingRunId, run.payload_json, payload, task.taskId, expected, at);
      return true;
    });
  }

  async readRoutingRun(routingRunId: string): Promise<RoutingRunRecord | null> {
    this.assertOpen();
    const row = this.database.prepare('SELECT * FROM routing_runs WHERE routing_run_id=?')
      .get(routingRunId) as RoutingRunRow | undefined;
    return row ? routingRunFromRow(row) : null;
  }

  async listRoutingRuns(taskId: string): Promise<RoutingRunRecord[]> {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM routing_runs WHERE task_id=? ORDER BY created_at, routing_run_id
    `).all(taskId) as RoutingRunRow[]).map(routingRunFromRow);
  }
}

type EventRow = {
  event_id: string; task_id: string; source: string; correlation_id: string; type: string;
  payload_json: string; received_at: string; handled_at: string | null;
};

function eventFromRow(row: EventRow): EventRecord {
  return {
    eventId: row.event_id,
    taskId: row.task_id,
    source: row.source,
    correlationId: row.correlation_id,
    type: row.type,
    payload: parseStoredJson(row.payload_json),
    receivedAt: row.received_at,
    ...(row.handled_at ? { handledAt: row.handled_at } : {}),
  };
}


type RoutingRunRow = {
  routing_run_id: string; task_id: string; state: RoutingRunRecord['state']; input_revision: number;
  policy_revision: number;
  payload_json: string; created_at: string; updated_at: string;
};

function routingRunFromRow(row: RoutingRunRow): RoutingRunRecord {
  return {
    routingRunId: row.routing_run_id,
    taskId: row.task_id,
    state: row.state,
    inputRevision: row.input_revision,
    policyRevision: row.policy_revision,
    payload: storedObject(row.payload_json, 'routing run'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
