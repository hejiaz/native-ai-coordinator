import type { NativeSessionRecord, UsageRecord } from '@native-ai/shared';

import type { NativeTurnRecord, QueueItemRecord, RouterTurnRecord } from '../contracts.ts';
import { TaskNotActiveError } from '../errors.ts';
import { RoutingRunRepository } from './routing-runs.ts';
import { NEWEST_TURN_FIRST } from '../turn-lease.ts';
import { storedRecord, type StoredRow, validateRecordForWrite } from '../validation/persisted-records.ts';

/** Router turns within an active routing run, and immutable usage evidence. */
export class RoutingEvidenceRepository extends RoutingRunRepository {
  /**
   * Queues the open_session item that opens or continues routing run `routingRunId`'s router chat, recording the chat
   * first when it is new (`chat`), in one commit. A run whose open is already queued keeps that one.
   */
  async queueRouterOpen(
    routingRunId: string,
    item: QueueItemRecord,
    chat?: { workspaceId: string; session: NativeSessionRecord },
  ): Promise<void> {
    if (chat) validateRecordForWrite('native_sessions', chat.session);
    return this.write(() => {
      const run = this.runningRoutingRunSync(routingRunId);
      if (!run || run.task_id !== item.taskId) throw new Error('routing run is not active for this task');
      if (this.routerOpenQueuedSync(routingRunId)) return;
      if (chat) {
        if (chat.session.purpose !== 'router' || chat.session.routerTaskId !== run.task_id) {
          throw new Error('router session belongs to another task');
        }
        this.insertSessionSync(chat.workspaceId, chat.session);
      }
      this.insertQueueItem(item);
    });
  }

  /**
   * Prepares the run's router turn and queues its send in one commit, once its chat is open and its task is active
   * (TaskNotActiveError): the turn takes its lease here, and the queued turn lifecycle sends, observes and collects it
   * like any other turn. Its send checks that the run's task is still on the revisions the run was composed under.
   */
  async reserveRouterTurn(
    turn: RouterTurnRecord,
    session: NativeSessionRecord,
    sendItem: QueueItemRecord,
  ): Promise<void> {
    validateRecordForWrite('attempts', turn);
    if (sendItem.kind !== 'send' || sendItem.taskId !== turn.taskId || sendItem.payload.attemptId !== turn.attemptId) {
      throw new Error('router send item is not bound to its turn');
    }
    return this.write(() => {
      // The task is read first: a Stop ends the run that waits on this open, and the open then ends as a worker's does.
      const task = this.readTaskSync(turn.taskId);
      if (!task) throw new Error(`unknown task: ${turn.taskId}`);
      if (task.state !== 'active') throw new TaskNotActiveError(task.state);
      const run = this.runningRoutingRunSync(turn.routingRunId);
      if (!run || run.task_id !== turn.taskId) throw new Error('routing run is not active for this task');
      const storedSession = this.readSessionSync(session.sessionId);
      if (!storedSession || storedSession.purpose !== 'router') throw new Error('router turn needs a router chat');
      if (storedSession.routerTaskId !== turn.taskId) throw new Error('router session belongs to another task');
      this.acquireTurnLeaseSync(task, storedSession, {
        kind: 'router', capacityPoolId: turn.capacityPoolId,
      });
      this.insertTurnSync(turn);
      this.insertQueueItem(sendItem);
    });
  }

  /** A native turn of any kind. */
  async readTurn(attemptId: string): Promise<NativeTurnRecord | null> {
    this.assertOpen();
    return this.readTurnSync(attemptId);
  }

  async readRouterTurn(routingRunId: string): Promise<RouterTurnRecord | null> {
    this.assertOpen();
    return this.readRouterTurnSync(routingRunId);
  }

  /**
   * The task's current planner: the id of the router chat its latest router turn went to, or null before its first. The
   * one rule for which chat or official client plans the task, read by its router's next turn and by the task read.
   */
  async readPlannerSessionId(taskId: string): Promise<string | null> {
    this.assertOpen();
    return this.plannerTurnSync(taskId)?.sessionId ?? null;
  }

  /** The task's latest router turn, whatever its state: the turn readPlannerSessionId names the planner by. */
  async readPlannerTurn(taskId: string): Promise<RouterTurnRecord | null> {
    this.assertOpen();
    return this.plannerTurnSync(taskId);
  }

  /** The newest router turn this task made in this router session, whatever its state. */
  async latestRouterTurn(taskId: string, sessionId: string): Promise<RouterTurnRecord | null> {
    this.assertOpen();
    const row = this.database.prepare(`
      SELECT * FROM attempts WHERE kind='router' AND task_id=? AND session_id=? ORDER BY ${NEWEST_TURN_FIRST} LIMIT 1
    `).get(taskId, sessionId) as StoredRow | undefined;
    return row ? storedRecord<RouterTurnRecord>(row.payload_json, 'attempts') : null;
  }

  async putUsage(usage: UsageRecord): Promise<void> {
    validateRecordForWrite('usage_records', usage);
    return this.write(() => {
      const existing = this.readPayload<UsageRecord>('usage_records', 'usage_id', usage.usageId);
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(usage)) {
          throw new Error('usage evidence is immutable');
        }
        return;
      }
      this.database.prepare(`
        INSERT INTO usage_records(usage_id, task_id, attempt_id, source, scope, confidence, payload_json, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        usage.usageId, usage.taskId, usage.attemptId ?? null, usage.providerMeasurement,
        usage.scope, usage.confidence, JSON.stringify(usage), usage.observedAt,
      );
    });
  }

  async readUsage(usageId: string): Promise<UsageRecord | null> {
    return this.readPayload<UsageRecord>('usage_records', 'usage_id', usageId);
  }

  async listUsage(taskId: string): Promise<UsageRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM usage_records WHERE task_id=? ORDER BY observed_at, usage_id',
    ).all(taskId) as StoredRow[]).map((row) => storedRecord<UsageRecord>(row.payload_json, 'usage_records'));
  }
}
