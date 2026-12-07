import type {
  AssignmentRecord,
  EventRecord,
  InstructionRecord,
  NativeSessionRecord,
  TaskRecord,
} from '@native-ai/shared';
import { clearPause, isNativeSessionUsable } from '@native-ai/shared';

import {
  isRouterTurn,
  isSessionInputTurn,
  isWorkerTurn,
  type DispatchConfirmationRecord,
  type NativeTurnRecord,
  type QueueItemRecord,
  type QueueKind,
  type SessionInputRecord,
  type SessionInputTurnRecord,
} from '../contracts.ts';
import { assertRevision, ResourceBusyError, RevisionConflictError } from '../errors.ts';
import { clone, validTimestamp } from '../repository-helpers.ts';
import { HOLDS_TURN_LEASE } from '../turn-lease.ts';
import { storedObject, storedRecord, type StoredRow, validateRecordForWrite } from '../validation/persisted-records.ts';
import { sessionInputView } from '../session-input-view.ts';
import { ConfigurationRepository } from './configuration.ts';

/** An event that pauses a task for its owner: its payload says why in `detail`. */
export type PauseEvent = EventRecord & { payload: { detail: string; [field: string]: unknown } };

/** Durable task/instruction lifecycle, including supersession and Stop cancellation intent. */
export class TaskStateRepository extends ConfigurationRepository {
  async createTask(
    task: TaskRecord,
    instruction: InstructionRecord,
    event: EventRecord,
    routeItem: QueueItemRecord,
  ): Promise<void> {
    validateRecordForWrite('tasks', task);
    return this.write(() => {
      this.database.prepare(`
        INSERT INTO tasks(task_id, workspace_id, state, instruction_revision, policy_revision,
          remaining_turn_budget, planning_preference_revision, control_revision, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.taskId, task.workspaceId, task.state, task.instructionRevision, task.policyRevision,
        task.remainingTurnBudget, task.planningPreferenceRevision, task.controlRevision,
        JSON.stringify(task), task.createdAt, task.updatedAt,
      );
      this.insertInstruction(instruction);
      this.insertEvent(event);
      this.insertQueueItem(routeItem);
    });
  }

  async listInstructions(taskId: string): Promise<InstructionRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM instructions WHERE task_id=? ORDER BY revision',
    ).all(taskId) as Array<{ payload_json: string }>).map((row) =>
      storedRecord<InstructionRecord>(row.payload_json, 'instructions'));
  }

  async readTask(taskId: string): Promise<TaskRecord | null> {
    return this.readPayload<TaskRecord>('tasks', 'task_id', taskId);
  }

  async listTasks(): Promise<TaskRecord[]> {
    this.assertOpen();
    return (this.database.prepare('SELECT * FROM tasks ORDER BY created_at, task_id').all() as StoredRow[])
      .map((row) => storedRecord<TaskRecord>(row.payload_json, 'tasks'));
  }

  /**
   * The one way a task pauses: `event`, whose payload says why in `detail`, is recorded, and `task` pauses for the
   * owner for that reason in the same commit, when it is active and `pauses(detail)` holds; an event from the user is
   * the owner's own Pause. The task keeps that reason, and whose pause it is, until it runs or stops again.
   */
  protected pauseForOwnerSync(
    task: TaskRecord, event: PauseEvent, pauses: (detail: string) => boolean = () => true,
  ): void {
    const { detail } = event.payload;
    if (pauses(detail) && task.state === 'active') {
      task.state = 'paused';
      task.pauseReason = detail;
      if (event.source === 'user') task.ownerPaused = true;
      task.updatedAt = event.receivedAt;
      this.updateTaskSync(task);
      this.releaseUnsentTurnsSync(task.taskId, `released when its task paused: ${detail}`, event.receivedAt);
    }
    this.insertEvent(event);
  }

  /**
   * Releases every turn of task `taskId` that was prepared and never began its send, except an Ask's, whose send may go
   * to a paused task's chat: it reached no product, so it ends failed with `reason`, which frees its lease (its slot,
   * pool place and seat), and its send is dropped. Its step or routing run is left waiting on the open it came from,
   * queued again, so Resume reserves a new turn in the same chat through the one lease rule (acquireTurnLeaseSync). A
   * turn whose send began may have reached the product, keeps its lease and is read on. A pause and a new instruction
   * release by this one rule; the instruction then drops what waits.
   */
  protected releaseUnsentTurnsSync(taskId: string, reason: string, at: string): void {
    const unsent = (this.database.prepare(`
      SELECT payload_json FROM attempts WHERE task_id=? AND kind != 'session_input'
        AND send_started_at IS NULL AND delivery_state='prepared'
    `).all(taskId) as Array<{ payload_json: string }>)
      .map((row) => storedRecord<NativeTurnRecord>(row.payload_json, 'attempts'));
    for (const turn of unsent) {
      // A released router turn wakes no run: the run waits on its open, queued again below.
      this.failPreparedAttemptSync(turn, reason, 'queued', at, { wakesRun: false });
      this.database.prepare(`
        UPDATE queue_items SET state='done', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE kind='send' AND state IN ('ready','leased') AND json_extract(payload_json, '$.attemptId')=?
      `).run(at, turn.attemptId);
      const opener = isWorkerTurn(turn) ? ['$.assignmentId', turn.request.assignmentId] as const
        : isRouterTurn(turn) ? ['$.routingRunId', turn.routingRunId] as const : undefined;
      if (!opener) continue;
      this.database.prepare(`
        UPDATE queue_items SET state='ready', available_at=?, lease_owner=NULL, lease_expires_at=NULL, updated_at=?
        WHERE queue_item_id=(
          SELECT queue_item_id FROM queue_items WHERE task_id=? AND kind='open_session' AND json_extract(payload_json, ?)=?
          ORDER BY created_at DESC, rowid DESC LIMIT 1
        ) AND state='done'
      `).run(at, at, taskId, ...opener);
    }
  }

  /**
   * Pauses `task` for the owner (pauseForOwnerSync) with coordinator event `eventId` of `type`, whose payload says why;
   * the event is kept for the owner, never handed to the router as a pending event.
   */
  protected pauseHandledSync(
    task: TaskRecord, eventId: string, type: string, payload: PauseEvent['payload'], at: string,
  ): void {
    this.pauseForOwnerSync(task, {
      eventId, taskId: task.taskId, source: 'coordinator', correlationId: eventId, type, payload,
      receivedAt: at, handledAt: at,
    });
  }

  async saveTaskPlanningPreferences(
    task: TaskRecord,
    expectedPlanningPreferenceRevision: number,
    event: EventRecord,
    routeItem: QueueItemRecord,
  ): Promise<void> {
    validateRecordForWrite('tasks', task);
    return this.write(() => {
      const current = this.readTaskSync(task.taskId);
      if (!current) throw new Error(`unknown task: ${task.taskId}`);
      assertRevision(
        'planning preference', current.planningPreferenceRevision, expectedPlanningPreferenceRevision,
        task.planningPreferenceRevision,
      );
      if (current.state === 'stopped') {
        throw new RevisionConflictError('stopped task cannot change planning preferences');
      }
      this.updateTaskSync(task);
      this.insertEvent(event);
      this.insertQueueItem(routeItem);
    });
  }

  async appendInstruction(
    task: TaskRecord,
    expectedRevision: number,
    instruction: InstructionRecord,
    event: EventRecord,
    routeItem: QueueItemRecord,
  ): Promise<void> {
    return this.write(() => this.appendInstructionSync(task, expectedRevision, instruction, event, routeItem));
  }

  /**
   * Records the instruction that replaces session `replacedSessionId`, refused once the session is past
   * `expectedSessionRevision`.
   */
  async appendReplacementInstruction(
    task: TaskRecord,
    expectedRevision: number,
    instruction: InstructionRecord,
    event: EventRecord,
    routeItem: QueueItemRecord,
    replacedSessionId: string,
    expectedSessionRevision: number,
  ): Promise<void> {
    return this.write(() => {
      const session = this.readSessionSync(replacedSessionId);
      if (!session) throw new Error(`unknown session: ${replacedSessionId}`);
      assertRevision('session', session.controlRevision, expectedSessionRevision);
      this.appendInstructionSync(task, expectedRevision, instruction, event, routeItem);
    });
  }

  /**
   * Records a session input and queues it, once the command's exact session authority holds: the session revision it
   * names, its task and its controller. An Ask or queued input is a turn of its own: a newer instruction supersedes it,
   * and where its send begins its session must still be its task's. Returns the task, its change recorded.
   */
  async enqueueSessionInput(input: SessionInputRecord, queueItem: QueueItemRecord): Promise<TaskRecord> {
    if (queueItem.kind !== 'ask' || queueItem.taskId !== input.taskId || queueItem.payload.inputId !== input.inputId) {
      throw new Error('session input requires one exact input and matching queue item');
    }
    return this.write(() => {
      const task = this.readTaskSync(input.taskId);
      if (!task) throw new Error(`unknown task: ${input.taskId}`);
      this.assertSessionInputAuthoritySync(task, input);
      task.updatedAt = input.createdAt;
      this.updateTaskSync(task);
      this.insertSessionInputSync(input);
      this.insertQueueItem(queueItem);
      return clone(task);
    });
  }

  /** Refuses `input` unless its task may still give it to the exact session, at the session revision it names. */
  private assertSessionInputAuthoritySync(task: TaskRecord, input: SessionInputRecord): void {
    const session = this.readSessionSync(input.sessionId);
    if (task.state === 'stopped' || !session ||
        this.latestAssignmentTaskIdSync(input.sessionId) !== task.taskId ||
        !session.workspaceBindingIds.includes(task.workspaceId) || !isNativeSessionUsable(session.state) ||
        session.controlRevision !== input.expectedSessionRevision ||
        session.controllerInstanceId !== input.expectedControllerInstanceId) {
      throw new RevisionConflictError('session input requires the exact assigned session authority');
    }
  }

  /** A session input; an Ask or queued input reads its delivery, reply and cancellation from its turn. */
  async readSessionInput(inputId: string): Promise<SessionInputRecord | null> {
    this.assertOpen();
    const input = this.readSessionInputSync(inputId);
    return input && sessionInputView(input, this.readSessionInputTurnSync(inputId));
  }

  async latestAssignmentTaskId(sessionId: string): Promise<string | null> {
    this.assertOpen();
    return this.latestAssignmentTaskIdSync(sessionId);
  }

  /**
   * Prepares a queued Ask or queued input as its own native turn, with the request composed from it, once its exact
   * session is free and it is the session's oldest queued input: the turn takes a worker lease in its session's
   * capacity pool and a turn of its task's budget, and its send is queued, all in one commit. The queued turn lifecycle
   * sends, observes and collects it; its send checks its authority. `controllerInstanceId` is the instance preparing it
   * (see `passInputToHolderSync`).
   */
  async prepareSessionInputTurn(
    turn: SessionInputTurnRecord,
    queueItemId: string,
    sendItem: QueueItemRecord,
    controllerInstanceId: string,
  ): Promise<{ status: 'prepared' | 'waiting' | 'cancelled' }> {
    validateRecordForWrite('attempts', turn);
    if (sendItem.kind !== 'send' || sendItem.taskId !== turn.taskId || sendItem.payload.attemptId !== turn.attemptId) {
      throw new Error('session-input send item is not bound to its turn');
    }
    return this.write(() => {
      const input = this.readSessionInputSync(turn.attemptId);
      if (!input || input.state !== 'queued' || input.sessionId !== turn.sessionId) {
        throw new RevisionConflictError('session turn is not queued');
      }
      if (!this.ownsLeasedInputQueueSync(queueItemId, input.taskId, input.inputId)) {
        throw new RevisionConflictError('session-input queue ownership changed');
      }
      const task = this.readTaskSync(input.taskId)!;
      const session = this.readSessionSync(input.sessionId);
      this.passInputToHolderSync(input, session, controllerInstanceId);
      const older = this.database.prepare(`
        SELECT input_id FROM session_inputs
        WHERE session_id=? AND state='queued' AND mode IN ('ask','queue')
        ORDER BY created_at, input_id LIMIT 1
      `).get(input.sessionId) as { input_id: string } | undefined;
      if (older?.input_id !== input.inputId || this.activeTurnSync(input.sessionId)) return { status: 'waiting' };
      try {
        this.acquireTurnLeaseSync(task, session!, {
          kind: 'worker', capacityPoolId: turn.capacityPoolId,
        });
      } catch (error) {
        // A busy cap or pool waits; a lease refused for good (a spent budget, a session that takes no turn) ends it.
        if (error instanceof ResourceBusyError) throw error;
        this.cancelInputSync(input, error instanceof Error ? error.message : String(error), turn.preparedAt);
        return { status: 'cancelled' };
      }
      this.insertTurnSync(turn);
      this.insertQueueItem(sendItem);
      input.state = 'started';
      input.updatedAt = turn.preparedAt;
      this.writeSessionInputSync(input);
      return { status: 'prepared' };
    });
  }

  /**
   * Ends queued input `inputId`, whose ask queue item `queueItemId` is leased, before any turn of it was prepared, with
   * `detail` saying why: its owner reads it. An input no longer queued is left as it is.
   */
  async refuseSessionInput(inputId: string, queueItemId: string, detail: string, at: string): Promise<void> {
    validTimestamp(at, 'session input updatedAt');
    return this.write(() => {
      const input = this.readSessionInputSync(inputId);
      if (!input || input.state !== 'queued') return;
      if (!this.ownsLeasedInputQueueSync(queueItemId, input.taskId, input.inputId)) {
        throw new RevisionConflictError('session-input queue ownership changed');
      }
      this.cancelInputSync(input, detail, at);
    });
  }

  /** Ends `input`, never prepared as a turn, with `detail` saying why. */
  private cancelInputSync(input: SessionInputRecord, detail: string, at: string): void {
    input.state = 'cancelled';
    input.detail = detail;
    input.updatedAt = at;
    this.writeSessionInputSync(input);
  }

  /**
   * Why the turn of an Ask or queued input may not be sent in its exact session now, or null: its task must not have
   * ended, and the session must still be this task's, usable, and under the controller the input was given to. A
   * session's workspace is fixed when it is made, and checked where its adapter is resolved. A newer instruction fails
   * the turn while it is unsent (appendInstructionSync), and a failed turn is never sent.
   */
  protected sessionInputTurnRejectionSync(turn: SessionInputTurnRecord): string | null {
    // The turn's row references its task and session, so both exist.
    const input = this.readSessionInputSync(turn.attemptId)!;
    const task = this.readTaskSync(turn.taskId)!;
    const session = this.readSessionSync(turn.sessionId)!;
    if (task.state === 'stopped') return 'its task is stopped';
    if (this.latestAssignmentTaskIdSync(input.sessionId) !== input.taskId) return 'its session now serves another task';
    if (session.controllerInstanceId !== input.expectedControllerInstanceId) {
      return 'its session is under another controller than the one the input was given to';
    }
    return isNativeSessionUsable(session.state) ? null : `its session is ${session.state}`;
  }

  /**
   * An input admitted under one launch passes to the instance now delivering it, if that instance holds its exact
   * session: it reattached the session itself, verifying its native identity. A session under any other controller
   * still refuses the input.
   */
  private passInputToHolderSync(
    input: SessionInputRecord,
    session: NativeSessionRecord | null,
    controllerInstanceId: string,
  ): void {
    if (session?.controllerInstanceId === controllerInstanceId) input.expectedControllerInstanceId = controllerInstanceId;
  }

  private ownsLeasedInputQueueSync(queueItemId: string, taskId: string, inputId: string): boolean {
    const queue = this.leasedQueueItemSync(queueItemId, 'ask');
    return !queue.refused && queue.taskId === taskId && queue.payload.inputId === inputId;
  }

  /**
   * Queue item `queueItemId`, which must be of `kind` when one is named, with its task and payload, and why the
   * operation running it may not act on it: it is no longer leased to that operation.
   */
  protected leasedQueueItemSync(
    queueItemId: string,
    kind?: QueueKind,
  ): { kind: QueueKind; taskId: string | null; payload: Record<string, unknown>; refused: string | null } {
    const row = this.database.prepare(
      'SELECT task_id, kind, state, payload_json FROM queue_items WHERE queue_item_id=?',
    ).get(queueItemId) as { task_id: string | null; kind: QueueKind; state: string; payload_json: string } | undefined;
    if (!row || (kind && row.kind !== kind)) {
      throw new Error(`queue item is not the exact ${kind} item: ${queueItemId}`);
    }
    return {
      kind: row.kind, taskId: row.task_id, payload: storedObject(row.payload_json, `${row.kind} queue payload`),
      refused: row.state === 'leased' ? null : `${row.kind} queue item is ${row.state}, not leased`,
    };
  }

  async listSessionInputs(taskId: string): Promise<SessionInputRecord[]> {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT * FROM session_inputs WHERE task_id=? ORDER BY created_at, input_id
    `).all(taskId) as StoredRow[]).map((row) =>
      sessionInputView(
        storedRecord<SessionInputRecord>(row.payload_json, 'session_inputs'),
        this.readSessionInputTurnSync(row.input_id as string),
      ));
  }

  protected appendInstructionSync(
    task: TaskRecord,
    expectedRevision: number,
    instruction: InstructionRecord,
    event: EventRecord,
    routeItem: QueueItemRecord,
  ): void {
    const current = this.readTaskSync(task.taskId);
    if (!current) throw new Error(`unknown task: ${task.taskId}`);
    assertRevision('instruction', current.instructionRevision, expectedRevision);
    if (current.state === 'stopped') throw new RevisionConflictError('stopped task cannot accept a new instruction');
    // Every never-sent turn was prepared under the instruction this one replaces, whatever its kind: it is released by
    // the pause's rule (releaseUnsentTurnsSync), an Ask's too, and what it would wait on is dropped below.
    const reason = 'stale queued dispatch superseded by a newer instruction';
    this.releaseUnsentTurnsSync(task.taskId, reason, task.updatedAt);
    const unsentAsks = (this.database.prepare(`
      SELECT payload_json FROM attempts WHERE task_id=? AND kind='session_input'
        AND send_started_at IS NULL AND delivery_state='prepared'
    `).all(task.taskId) as Array<{ payload_json: string }>)
      .map((row) => storedRecord<NativeTurnRecord>(row.payload_json, 'attempts'));
    for (const ask of unsentAsks) this.failPreparedAttemptSync(ask, reason, 'cancelled', task.updatedAt);
    const unboundAssignments = (this.database.prepare(`
      SELECT payload_json FROM assignments
      WHERE task_id=? AND instruction_revision<=? AND state='queued'
    `).all(task.taskId, expectedRevision) as Array<{ payload_json: string }>)
      .map((row) => storedRecord<AssignmentRecord>(row.payload_json, 'assignments'));
    for (const assignment of unboundAssignments) {
      assignment.state = 'cancelled';
      assignment.updatedAt = task.updatedAt;
      this.putAssignmentSync(assignment);
    }
    this.database.prepare(`
      UPDATE session_inputs SET state='superseded',
        payload_json=json_set(payload_json, '$.state', 'superseded', '$.updatedAt', ?), updated_at=?
      WHERE task_id=? AND state='queued'
    `).run(task.updatedAt, task.updatedAt, task.taskId);
    this.database.prepare(`
      UPDATE queue_items SET state='done', updated_at=?
      WHERE task_id=? AND kind IN ('route','open_session','send') AND state='ready'
    `).run(task.updatedAt, task.taskId);
    this.invalidatePendingApprovalsSync(
      task.taskId, 'superseded by a newer task instruction', task.updatedAt,
    );
    this.updateTaskSync(task);
    this.insertInstruction(instruction);
    this.insertEvent(event);
    this.insertQueueItem(routeItem);
  }

  async stopTask(task: TaskRecord): Promise<boolean> {
    validTimestamp(task.updatedAt, 'task Stop time');
    return this.write(() => {
      const current = this.readTaskSync(task.taskId);
      if (!current) throw new Error(`unknown task: ${task.taskId}`);
      if (current.state === 'stopped') return false;
      const stoppedAt = Date.parse(task.updatedAt) >= Date.parse(current.updatedAt)
        ? task.updatedAt
        : current.updatedAt;
      const queuedAssignments = (this.database.prepare(`
        SELECT payload_json FROM assignments WHERE task_id=? AND state='queued'
      `).all(current.taskId) as Array<{ payload_json: string }>)
        .map((row) => storedRecord<AssignmentRecord>(row.payload_json, 'assignments'));
      // The stop is recorded once, here: when, and how many queued steps it cancels below.
      const stopped: TaskRecord = {
        ...current, state: 'stopped', updatedAt: stoppedAt, stoppedAt, queuedStepsCancelled: queuedAssignments.length,
      };
      clearPause(stopped);
      this.updateTaskSync(stopped);
      this.invalidatePendingApprovalsSync(stopped.taskId, 'task stopped', stoppedAt);
      // A surface release is its session's, not the task's (queueSurfaceReleaseSync), so the stop leaves it.
      this.database.prepare(`
        UPDATE queue_items SET state='done', updated_at=?
        WHERE task_id=? AND state='ready' AND kind != 'cancel'
      `).run(stoppedAt, stopped.taskId);
      // A routing run whose router turn is open ends when the cancel below settles that turn; one whose turn holds no
      // lease (its chat not yet open, or its settled turn's wake just dropped) ends here.
      const waitingRuns = this.database.prepare(`
        SELECT routing_run_id FROM routing_runs AS run WHERE task_id=? AND state='running' AND NOT EXISTS (
          SELECT 1 FROM attempts WHERE routing_run_id=run.routing_run_id AND ${HOLDS_TURN_LEASE}
        )
      `).all(stopped.taskId) as Array<{ routing_run_id: string }>;
      for (const { routing_run_id: routingRunId } of waitingRuns) {
        this.endRoutingRunSync(routingRunId, 'stale', { reason: 'task is stopped' }, stoppedAt);
      }
      this.database.prepare(`
        UPDATE session_inputs SET state='cancelled',
          payload_json=json_set(payload_json, '$.state', 'cancelled', '$.updatedAt', ?), updated_at=?
        WHERE task_id=? AND state='queued'
      `).run(stoppedAt, stoppedAt, stopped.taskId);
      const attempts = this.database.prepare(`
        SELECT payload_json FROM attempts
        WHERE task_id=? AND ${HOLDS_TURN_LEASE}
      `).all(stopped.taskId) as Array<{ payload_json: string }>;
      for (const row of attempts) {
        const attempt = storedRecord<NativeTurnRecord>(row.payload_json, 'attempts');
        attempt.cancellation ??= { requestedAt: stoppedAt, status: 'requested' };
        attempt.updatedAt = stoppedAt;
        this.updateAttemptSync(attempt);
        this.insertCancellationQueueItem(
          `stop:cancel:${attempt.attemptId}`,
          stopped.taskId,
          { attemptId: attempt.attemptId },
          stoppedAt,
        );
      }
      for (const assignment of queuedAssignments) {
        assignment.state = 'cancelled';
        assignment.updatedAt = stoppedAt;
        this.putAssignmentSync(assignment);
      }
      return true;
    });
  }

  /**
   * Fails a never-sent prepared turn, which frees its lease, and settles a worker's still-queued assignment. A router
   * turn wakes its run unless `wakesRun` is false (updateAttemptSync).
   */
  protected failPreparedAttemptSync(
    attempt: NativeTurnRecord,
    reason: string,
    queuedAssignment: 'blocked' | 'cancelled' | 'queued',
    updatedAt: string,
    { wakesRun = true } = {},
  ): void {
    attempt.state = { ...attempt.state, delivery: 'failed', turn: 'failed', artifact: 'unavailable' };
    attempt.ambiguityReason = reason;
    attempt.updatedAt = updatedAt;
    this.updateAttemptSync(attempt, { wakesRun });
    if (!isWorkerTurn(attempt)) return;
    const assignment = this.readAssignmentSync(attempt.request.assignmentId);
    if (assignment?.state === 'queued' && queuedAssignment !== 'queued') {
      assignment.state = queuedAssignment;
      assignment.updatedAt = updatedAt;
      this.putAssignmentSync(assignment);
    }
  }

  private invalidatePendingApprovalsSync(taskId: string, reason: string, at: string): void {
    const confirmations = (this.database.prepare(`
      SELECT payload_json FROM approvals WHERE task_id=?
    `).all(taskId) as Array<{ payload_json: string }>).map((row) =>
      storedRecord<DispatchConfirmationRecord>(row.payload_json, 'approvals'))
      .filter(({ decision }) => decision === 'pending' || decision === 'approved');
    for (const confirmation of confirmations) {
      this.writeApprovalSync({
        ...confirmation,
        decision: 'expired',
        decidedAt: confirmation.decidedAt ?? at,
        invalidation: { reason, at },
      }, at);
    }
  }

  private insertSessionInputSync(input: SessionInputRecord): void {
    if (!input.inputId.trim() || !input.taskId.trim() || !input.sessionId.trim() || !input.content.trim()) {
      throw new Error('session input requires durable identity and nonempty content');
    }
    validateRecordForWrite('session_inputs', input);
    this.database.prepare(`
      INSERT INTO session_inputs(
        input_id, task_id, session_id, mode, expected_session_revision, state, payload_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.inputId, input.taskId, input.sessionId, input.mode, input.expectedSessionRevision, input.state,
      JSON.stringify(input), input.createdAt, input.updatedAt,
    );
  }

  private writeSessionInputSync(input: SessionInputRecord): void {
    validateRecordForWrite('session_inputs', input);
    const result = this.database.prepare(`
      UPDATE session_inputs SET state=?, payload_json=?, updated_at=? WHERE input_id=?
    `).run(input.state, JSON.stringify(input), input.updatedAt, input.inputId);
    if (Number(result.changes) !== 1) throw new Error(`unknown session input: ${input.inputId}`);
  }

  protected readSessionInputSync(inputId: string): SessionInputRecord | null {
    return this.readPayload<SessionInputRecord>('session_inputs', 'input_id', inputId);
  }

  private readSessionInputTurnSync(inputId: string): SessionInputTurnRecord | null {
    const turn = this.readTurnSync(inputId);
    return turn && isSessionInputTurn(turn) ? turn : null;
  }

  private latestAssignmentTaskIdSync(sessionId: string): string | null {
    const row = this.database.prepare(`
      SELECT task_id FROM assignments WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(sessionId) as { task_id: string } | undefined;
    return row?.task_id ?? null;
  }
}
