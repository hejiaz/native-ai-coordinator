import { decidedUnderCurrentPolicy, notSentAfterPolicyChange } from '../routing/refusal.ts';
import { resourceCoverage, subscriptionQuotaScope } from '../routing/resource-scope.ts';
import type { DatabaseSync } from 'node:sqlite';

import { deriveTargets } from '@native-ai/endpoint/targets';
import type {
  AccountBindingRecord,
  AssignmentRecord,
  AttemptRecord,
  EventRecord,
  InstructionRecord,
  JobState,
  NativeOperation,
  NativeSessionRecord,
  NativeTurnState,
  ResolvedTarget,
  SubscriptionResourceRecord,
  SubscriptionResourceEvidence,
  SubscriptionAccountRecord,
  TaskRecord,
  WorkspaceRecord,
} from '@native-ai/shared';
import {
  FINISHED_GOAL_STATES,
  isTurnTerminal,
  ModelNotes,
  parse,
  PENDING_NATIVE_LOCATOR,
  requiredOperationsForWorkerDispatch,
  ROUTER_DISPATCH_OPERATIONS,
  sha256,
  UNRESOLVED_JOB_STATES,
} from '@native-ai/shared';
import {
  catalogEntryForTarget,
  SEED_MODEL_NOTES,
  validatePolicy,
  type CatalogEntry,
  type DerivedTarget,
} from '@native-ai/policy';

import { targetRejection } from '../authority/target-eligibility.ts';

import {
  isRouterTurn,
  isWorkerTurn,
  QUEUE_URGENCY,
  type DispatchConfirmationRecord,
  type NativeTurnRecord,
  type QueueItemRecord,
  type RouterTurnRecord,
  type VersionedModelNotes,
  type VersionedPolicy,
  type WorkspaceDeletionPreview,
} from './contracts.ts';
import { ResourceBusyError, RevisionConflictError, TurnBudgetExhaustedError } from './errors.ts';
import { releaseCoordinatorLock } from './lifecycle.ts';
import { mergeAttemptState, scalarNumber, scalarString, terminalRoutingPayload } from './repository-helpers.ts';
import {
  capRefusal,
  HOLDS_TURN_LEASE,
  holdsTurnLease,
  NEWEST_TURN_FIRST,
  poolRefusal,
  seatRefusal,
  type TurnLeaseKind,
  type TurnLeaseUsage,
  WAITS_FOR_TURN,
} from './turn-lease.ts';
import { deletionScope } from './workspace-owned-records.ts';
import {
  parseStoredJson,
  storedObservation,
  storedRecord,
  type StoredObservationRow,
  type StoredRow,
  validateRecordForWrite,
} from './validation/persisted-records.ts';

/** A value that is not a promise: what a synchronous transaction may return. */
type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

type RunningRoutingRunRow = {
  task_id: string; input_revision: number; policy_revision: number; payload_json: string;
};

/**
 * Whether a session's native surface (such as its tab) is kept: while the session is open and a task it serves has not
 * ended, or one of its turns holds the turn lease. Its release is queued once when this stops
 * (queueSurfaceReleaseSync).
 */
const SURFACE_HELD = `session.state != 'closed' AND (
  EXISTS (SELECT 1 FROM attempts WHERE attempts.session_id=session.session_id AND ${HOLDS_TURN_LEASE}) OR
  EXISTS (SELECT 1 FROM tasks
    WHERE tasks.state NOT IN (${[...FINISHED_GOAL_STATES].map((state) => `'${state}'`).join(', ')})
    AND (tasks.task_id=json_extract(session.payload_json, '$.routerTaskId')
      OR tasks.task_id IN (SELECT task_id FROM assignments WHERE assignments.session_id=session.session_id))))`;

export abstract class CoordinatorDatabaseOwner {
  readonly databasePath: string;
  protected readonly database: DatabaseSync;
  private readonly lockPath: string;
  private readonly lockFd: number;
  private closed = false;
  protected readonly currentTargetsSync: () => readonly DerivedTarget[];

  protected constructor(
    databasePath: string,
    lockPath: string,
    lockFd: number,
    database: DatabaseSync,
    targets: (() => readonly DerivedTarget[]) | undefined,
  ) {
    this.databasePath = databasePath;
    this.lockPath = lockPath;
    this.lockFd = lockFd;
    this.database = database;
    this.currentTargetsSync = targets ?? (() => this.savedAccountTargetsSync());
  }

  health(): { journalMode: string; foreignKeys: boolean; busyTimeoutMs: number } {
    this.assertOpen();
    const journalMode = scalarString(this.database.prepare('PRAGMA journal_mode').get(), 'journal_mode');
    const foreignKeys = scalarNumber(this.database.prepare('PRAGMA foreign_keys').get(), 'foreign_keys') === 1;
    const busyTimeoutMs = scalarNumber(this.database.prepare('PRAGMA busy_timeout').get(), 'timeout');
    return { journalMode, foreignKeys, busyTimeoutMs };
  }

  currentChangeCursor(): number {
    this.assertOpen();
    const row = this.database.prepare(
      "SELECT revision FROM state_revisions WHERE name='desktop_changes'",
    ).get() as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
    releaseCoordinatorLock(this.lockFd, this.lockPath);
  }

  /** The targets to plan and send over now; read where they are needed and never kept. */
  async readTargets(): Promise<DerivedTarget[]> {
    this.assertOpen();
    return [...this.currentTargetsSync()];
  }

  /** What a saved account offers now for exactly `target`, or undefined when none offers it. */
  async readTargetEntry(target: ResolvedTarget): Promise<CatalogEntry | undefined> {
    this.assertOpen();
    return catalogEntryForTarget(this.currentTargetsSync().map(({ entry }) => entry), target);
  }

  /** The targets every saved account offers: its provider package with its latest observation and the model notes. */
  private savedAccountTargetsSync(): DerivedTarget[] {
    const { notes } = this.readModelNotesRevision();
    const rows = this.database.prepare(
      'SELECT * FROM account_bindings ORDER BY created_at, binding_id',
    ).all() as Array<StoredRow & StoredObservationRow>;
    return rows.flatMap((row) => deriveTargets(
      storedRecord<AccountBindingRecord>(row.payload_json, 'account_bindings'),
      row.observation_json === null ? null : storedObservation(row),
      { modelNotes: notes },
    ));
  }

  /** Model notes `revision`, or the latest; revision 0 is the shipped seed. */
  protected readModelNotesRevision(revision?: number): VersionedModelNotes {
    if (revision === 0) return { revision: 0, notes: SEED_MODEL_NOTES, createdAt: null };
    const columns = 'SELECT revision, payload_json, created_at FROM model_notes_revisions';
    const row = (revision === undefined
      ? this.database.prepare(`${columns} ORDER BY revision DESC LIMIT 1`).get()
      : this.database.prepare(`${columns} WHERE revision=?`).get(revision)
    ) as { revision: number; payload_json: string; created_at: string } | undefined;
    if (!row && revision !== undefined) throw new Error(`model notes revision ${revision} is missing`);
    if (!row) return { revision: 0, notes: SEED_MODEL_NOTES, createdAt: null };
    const notes = parse(ModelNotes, parseStoredJson(row.payload_json), 'model notes');
    return { revision: row.revision, notes, createdAt: row.created_at };
  }

  protected readPayload<T>(table: string, idColumn: string, id: string): T | null {
    this.assertOpen();
    const row = this.database.prepare(`SELECT * FROM ${table} WHERE ${idColumn}=?`).get(id) as StoredRow | undefined;
    if (!row) return null;
    return storedRecord<T>(row.payload_json, table);
  }

  /**
   * What deleting the workspace's records (or only `taskId`'s) removes, and what blocks it. Tasks are stopped first;
   * the delete takes their turns, sessions and queue, so no surface release follows.
   */
  protected workspaceDeletionPreviewSync(workspaceId: string, taskId?: string): WorkspaceDeletionPreview {
    const snapshot = Object.fromEntries(deletionScope(taskId).map(({ name, table, where, orderBy }) => [
      name,
      this.database.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY ${orderBy}`)
        .all(taskId ?? workspaceId) as Record<string, unknown>[],
    ]));
    const [task] = snapshot.tasks!;
    if (taskId === undefined ? snapshot.workspace!.length !== 1 : task?.workspace_id !== workspaceId) {
      throw new Error(taskId === undefined ? `unknown workspace: ${workspaceId}` : `unknown task: ${taskId}`);
    }
    const running = snapshot.tasks!.filter((row) => !FINISHED_GOAL_STATES.has(String(row.state)));
    const stopFirst = running.length > 1 ? `${running.length} tasks are active or paused; stop them first`
      : `${taskId === undefined ? '1 task' : 'the task'} is ${String(running[0]?.state)}; stop it first`;
    const activeAttempts = snapshot.attempts!
      .filter((row) => !isTurnTerminal(row.turn_state as NativeTurnState)).length;
    const activeJobs = snapshot.jobs!.filter((row) => UNRESOLVED_JOB_STATES.includes(row.state as JobState)).length;
    // A working copy's checkout and its Git entry stay on disk until Remove takes them away, merged or not.
    const copies = snapshot.worktrees!.filter((row) => row.state !== 'removed').length;
    const blockers = [
      ...(running.length > 0 ? [stopFirst] : []),
      ...(activeAttempts > 0 ? [`${activeAttempts} native attempt(s) are active or unresolved`] : []),
      ...(activeJobs > 0 ? [`${activeJobs} local job(s) are active or unresolved`] : []),
      ...(copies === 1 ? ['1 working copy still exists; merge or discard it first'] : []),
      ...(copies > 1 ? [`${copies} working copies still exist; merge or discard them first`] : []),
    ];
    return {
      workspaceId,
      fingerprint: sha256(JSON.stringify(snapshot)),
      counts: Object.fromEntries(Object.entries(snapshot).map(([name, values]) => [name, values.length])),
      blockers,
    };
  }

  protected readTaskSync(taskId: string): TaskRecord | null {
    return this.readPayload<TaskRecord>('tasks', 'task_id', taskId);
  }

  protected writeApprovalSync(approval: DispatchConfirmationRecord, updatedAt: string): void {
    validateRecordForWrite('approvals', approval);
    this.database.prepare(`
      UPDATE approvals SET payload_json=?, updated_at=? WHERE approval_id=?
    `).run(JSON.stringify(approval), updatedAt, approval.approvalId);
  }

  protected readSessionSync(sessionId: string): NativeSessionRecord | null {
    return this.readPayload<NativeSessionRecord>('native_sessions', 'session_id', sessionId);
  }

  protected insertSessionSync(session: NativeSessionRecord): void {
    validateRecordForWrite('native_sessions', session);
    this.database.prepare(`
      INSERT INTO native_sessions(session_id, payload_json) VALUES (?, ?)
    `).run(session.sessionId, JSON.stringify(session));
  }

  protected readAssignmentSync(assignmentId: string): AssignmentRecord | null {
    return this.readPayload<AssignmentRecord>('assignments', 'assignment_id', assignmentId);
  }

  protected putAssignmentSync(assignment: AssignmentRecord): void {
    validateRecordForWrite('assignments', assignment);
    const existing = this.readAssignmentSync(assignment.assignmentId);
    if (existing && (
      existing.taskId !== assignment.taskId || existing.objective !== assignment.objective ||
      existing.instructionRevision !== assignment.instructionRevision ||
      existing.deliveryFingerprint !== assignment.deliveryFingerprint ||
      JSON.stringify(existing.planning ?? null) !== JSON.stringify(assignment.planning ?? null) ||
      existing.createdAt !== assignment.createdAt ||
      (existing.sessionId !== null && existing.sessionId !== assignment.sessionId) ||
      (existing.worktreeId !== undefined && existing.worktreeId !== assignment.worktreeId)
    )) {
      throw new Error('assignment immutable identity changed');
    }
    this.database.prepare(`
      INSERT INTO assignments(assignment_id, payload_json) VALUES (?, ?)
      ON CONFLICT(assignment_id) DO UPDATE SET payload_json=excluded.payload_json
    `).run(assignment.assignmentId, JSON.stringify(assignment));
  }

  /** A native turn of any kind. */
  protected readTurnSync(attemptId: string): NativeTurnRecord | null {
    return this.readPayload<NativeTurnRecord>('attempts', 'attempt_id', attemptId);
  }

  /** A worker turn; any other kind reads as absent. */
  protected readAttemptSync(attemptId: string): AttemptRecord | null {
    const turn = this.readTurnSync(attemptId);
    return turn?.request.requestKind === 'worker' ? turn as AttemptRecord : null;
  }

  /**
   * The router turn of a routing run: its newest, since a turn that made nothing passed the run's request to a
   * successor (passUnsentTurn).
   */
  protected readRouterTurnSync(routingRunId: string): RouterTurnRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM attempts WHERE routing_run_id=? ORDER BY ${NEWEST_TURN_FIRST} LIMIT 1
    `).get(routingRunId) as StoredRow | undefined;
    const turn = row ? storedRecord<NativeTurnRecord>(row.payload_json, 'attempts') : null;
    return turn && isRouterTurn(turn) ? turn : null;
  }

  /**
   * Writes a task record. A change of its state releases the surface of each of its open sessions it no longer holds; a
   * closed session's was released as it closed.
   */
  protected updateTaskSync(task: TaskRecord): void {
    const row = this.database.prepare(
      'SELECT control_revision, state FROM tasks WHERE task_id=?',
    ).get(task.taskId) as { control_revision: number; state: string } | undefined;
    if (!row) throw new Error(`unknown task: ${task.taskId}`);
    task.controlRevision = row.control_revision + 1;
    validateRecordForWrite('tasks', task);
    const result = this.database.prepare(`
      UPDATE tasks SET payload_json=? WHERE task_id=?
    `).run(JSON.stringify(task), task.taskId);
    if (Number(result.changes) !== 1) throw new Error(`unknown task: ${task.taskId}`);
    if (row.state === task.state) return;
    const sessions = this.database.prepare(`
      SELECT session_id FROM native_sessions WHERE state != 'closed' AND (
        json_extract(payload_json, '$.routerTaskId')=?1 OR session_id IN (SELECT session_id FROM assignments WHERE task_id=?1))
    `).all(task.taskId) as Array<{ session_id: string }>;
    for (const { session_id: sessionId } of sessions) this.queueSurfaceReleaseSync(sessionId, task.updatedAt);
  }

  protected updateSessionSync(session: NativeSessionRecord): void {
    const row = this.database.prepare(
      'SELECT control_revision FROM native_sessions WHERE session_id=?',
    ).get(session.sessionId) as { control_revision: number } | undefined;
    if (!row) throw new Error(`unknown session: ${session.sessionId}`);
    session.controlRevision = row.control_revision + 1;
    validateRecordForWrite('native_sessions', session);
    this.database.prepare(`
      UPDATE native_sessions SET payload_json=? WHERE session_id=?
    `).run(JSON.stringify(session), session.sessionId);
  }

  /** Closes `session` and releases its surface, which it no longer holds. */
  protected closeSessionRecordSync(session: NativeSessionRecord, at: string): void {
    session.state = 'closed';
    session.controllerInstanceId = null;
    session.updatedAt = at;
    this.updateSessionSync(session);
    this.queueSurfaceReleaseSync(session.sessionId, at);
  }

  /**
   * The one writer of a turn's state: each axis only moves forward from the stored one, and the first acknowledged
   * write records when. A turn that stops holding its lease releases what it held and wakes its routing run in the same
   * commit, unless it passes the lease (`passesLease`) or a release ends it (`wakesRun` false). A turn that may have
   * reached the product in a chat never named closes that chat, which could otherwise open a second conversation. Only
   * a worker turn produces an artifact.
   */
  protected updateAttemptSync(
    attempt: NativeTurnRecord, { passesLease = false, wakesRun = true } = {},
  ): void {
    const held = this.database.prepare(`
      SELECT ${HOLDS_TURN_LEASE} AS held, delivery_state AS delivery, turn_state AS turn, artifact_state AS artifact
      FROM attempts WHERE attempt_id=?
    `).get(attempt.attemptId) as ({ held: number } & NativeTurnRecord['state']) | undefined;
    if (held) {
      const { delivery, turn, artifact } = held;
      attempt.state = mergeAttemptState({ delivery, turn, artifact }, attempt.state);
    }
    if (!isWorkerTurn(attempt)) attempt.state = { ...attempt.state, artifact: 'not_expected' };
    if (attempt.state.delivery === 'acknowledged') attempt.acknowledgedAt ??= attempt.updatedAt;
    validateRecordForWrite('attempts', attempt);
    const leaves = !passesLease && Boolean(held?.held) && !holdsTurnLease(attempt.state);
    if (leaves) {
      // Whatever waited for this turn checks again now rather than at the end of its wait.
      this.database.prepare(`
        UPDATE queue_items SET available_at=?1 WHERE state='ready' AND available_at>?1 AND ${WAITS_FOR_TURN}
      `).run(attempt.updatedAt);
      if (isRouterTurn(attempt) && wakesRun) this.wakeRoutingRunSync(attempt.taskId, attempt.routingRunId, attempt.updatedAt);
      const session = attempt.state.delivery !== 'failed' ? this.readSessionSync(attempt.sessionId) : null;
      if (session?.nativeLocator === PENDING_NATIVE_LOCATOR && session.state !== 'closed') {
        this.closeSessionRecordSync(session, attempt.updatedAt);
      }
    }
    this.database.prepare(`
      UPDATE attempts SET payload_json=? WHERE attempt_id=?
    `).run(JSON.stringify(attempt), attempt.attemptId);
    if (leaves) this.queueSurfaceReleaseSync(attempt.sessionId, attempt.updatedAt);
  }

  /** Inserts a newly prepared turn of any kind. */
  protected insertTurnSync(turn: NativeTurnRecord): void {
    this.database.prepare('INSERT INTO attempts(attempt_id, payload_json) VALUES (?, ?)')
      .run(turn.attemptId, JSON.stringify(turn));
  }

  /**
   * The task's latest router turn, whatever its state. Its session is the planner's chat: the one rule for which chat
   * plans the task (readPlannerSessionId), whose next route goes there.
   */
  protected plannerTurnSync(taskId: string): RouterTurnRecord | null {
    const row = this.database.prepare(`
      SELECT * FROM attempts WHERE kind='router' AND task_id=? ORDER BY ${NEWEST_TURN_FIRST} LIMIT 1
    `).get(taskId) as StoredRow | undefined;
    return row ? storedRecord<RouterTurnRecord>(row.payload_json, 'attempts') : null;
  }

  /** Whether session `sessionId`'s native surface is held (SURFACE_HELD). */
  protected surfaceHeldSync(sessionId: string): boolean {
    return this.database.prepare(
      `SELECT 1 FROM native_sessions AS session WHERE session.session_id=? AND ${SURFACE_HELD}`,
    ).get(sessionId) !== undefined;
  }

  /**
   * Queues the release of a session's surface once it is no longer held (SURFACE_HELD), unless one already waits. The
   * release belongs to the session, so no task's stop or deletion takes it.
   */
  protected queueSurfaceReleaseSync(sessionId: string, at: string): void {
    if (this.surfaceHeldSync(sessionId)) return;
    const owed = `kind='release_surface' AND json_extract(payload_json, '$.sessionId')=?`;
    if (this.database.prepare(`SELECT 1 FROM queue_items WHERE ${owed} AND state='ready'`).get(sessionId)) return;
    // Numbered past the session's last release still stored: start-up drops finished ones, so a count could repeat one.
    const prefix = `release:${sessionId}:`;
    const { earlier } = this.database.prepare(`
      SELECT COALESCE(MAX(CAST(substr(queue_item_id, length(?2) + 1) AS INTEGER)), 0) AS earlier
      FROM queue_items WHERE ${owed.replace('?', '?1')}
    `).get(sessionId, prefix) as { earlier: number };
    this.database.prepare(`
      INSERT INTO queue_items(queue_item_id, task_id, kind, urgency, available_at, lease_owner,
        lease_expires_at, state, payload_json, created_at, updated_at)
      VALUES (?, NULL, 'release_surface', ?, ?, NULL, NULL, 'ready', ?, ?, ?)
    `).run(
      `${prefix}${earlier + 1}`, QUEUE_URGENCY.release_surface, at, JSON.stringify({ sessionId }), at, at,
    );
  }

  /** Queues the route that reads routing run `routingRunId` once its router turn settled. */
  protected wakeRoutingRunSync(taskId: string, routingRunId: string, at: string): void {
    this.database.prepare(`
      INSERT OR IGNORE INTO queue_items(queue_item_id, task_id, kind, urgency, available_at, lease_owner,
        lease_expires_at, state, payload_json, created_at, updated_at)
      VALUES (?, ?, 'route', 90, ?, NULL, NULL, 'ready', ?, ?, ?)
    `).run(
      `route:settled:${routingRunId}`, taskId, at,
      JSON.stringify({ reason: 'router_turn_settled', routingRunId }), at, at,
    );
  }

  /** Whether routing run `routingRunId` has an open_session item for its router chat that has not run yet. */
  protected routerOpenQueuedSync(routingRunId: string): boolean {
    return this.database.prepare(`
      SELECT 1 AS queued FROM queue_items WHERE kind='open_session' AND state IN ('ready','leased')
        AND json_extract(payload_json, '$.routingRunId')=?
    `).get(routingRunId) !== undefined;
  }

  protected runningRoutingRunSync(routingRunId: string): RunningRoutingRunRow | undefined {
    return this.database.prepare(`
      SELECT task_id, input_revision, policy_revision, payload_json
      FROM routing_runs WHERE routing_run_id=? AND state='running'
    `).get(routingRunId) as RunningRoutingRunRow | undefined;
  }

  /** Ends routing run `routingRunId`, when it is still running, as `state` with `payload`; returns the run it ended. */
  protected endRoutingRunSync(
    routingRunId: string,
    state: 'completed' | 'stale' | 'failed',
    payload: Record<string, unknown>,
    at: string,
  ): RunningRoutingRunRow | undefined {
    const run = this.runningRoutingRunSync(routingRunId);
    if (!run) return undefined;
    this.database.prepare(`
      UPDATE routing_runs SET state=?, payload_json=?, updated_at=? WHERE routing_run_id=? AND state='running'
    `).run(state, JSON.stringify(terminalRoutingPayload(run.payload_json, payload)), at, routingRunId);
    return run;
  }

  /** Why router turn `turn` may not be sent now, or null: its run, task, revisions, and its chat's target. */
  protected routerSendRejectionSync(turn: RouterTurnRecord, now: string): string | null {
    const run = this.runningRoutingRunSync(turn.routingRunId);
    const task = run ? this.readTaskSync(run.task_id) : null;
    if (!run || !task || this.taskRevisionRejectionSync(task, {
      taskId: run.task_id, instructionRevision: run.input_revision, policyRevision: run.policy_revision,
    })) {
      return 'router authority changed before send';
    }
    const { requested } = this.readSessionSync(turn.sessionId)!;
    return this.targetRejectionSync(task, requested, ROUTER_DISPATCH_OPERATIONS, 'router', now);
  }

  /** Turn leases held now. */
  protected turnLeaseUsageSync(): TurnLeaseUsage {
    const row = this.database.prepare(`
      SELECT
        (SELECT COUNT(*) FROM attempts WHERE ${HOLDS_TURN_LEASE} AND kind != 'router') AS worker,
        (SELECT COUNT(*) FROM attempts WHERE ${HOLDS_TURN_LEASE} AND kind = 'router') AS router
    `).get();
    const worker = scalarNumber(row, 'worker');
    return { all: worker + scalarNumber(row, 'router'), worker };
  }

  /**
   * Why a turn of `kind` may not lease now beside the turns holding one, or null: the cap is full. Acquisition applies
   * it, and a route asks it before it briefs its planner.
   */
  protected turnLeaseRefusalSync(kind: TurnLeaseKind): string | null {
    const current = this.readPolicySync();
    if (!current) throw new Error('policy is unavailable');
    return capRefusal(this.turnLeaseUsageSync(), kind, current.policy.autonomy.max_parallel_native_turns);
  }

  /**
   * Why `task` may not lease another turn now, or null. A turn spends one of the task's turns when its send starts, so
   * the task's leased turns not yet sent hold that many of its remaining turns. With none left the budget is exhausted;
   * with every remaining one held the new turn is busy, and waits until a held turn is sent or released.
   */
  protected turnBudgetRefusalSync(task: TaskRecord): TurnBudgetExhaustedError | ResourceBusyError | null {
    if (task.remainingTurnBudget < 1) return new TurnBudgetExhaustedError();
    const unsent = scalarNumber(this.database.prepare(
      `SELECT COUNT(*) AS count FROM attempts WHERE task_id=?1 AND ${HOLDS_TURN_LEASE} AND send_started_at IS NULL`,
    ).get(task.taskId), 'count');
    return task.remainingTurnBudget > unsent ? null
      : new ResourceBusyError('task turn budget is held by its turns not yet sent');
  }

  /**
   * Takes the lease for a turn: the session's one active turn, a turn of budget, a slot in its cap and pool, and a seat
   * for a planner step. A spent budget throws TurnBudgetExhaustedError; anything busy throws ResourceBusyError, so the
   * caller waits. The turn record written in the same transaction is the lease's only record.
   */
  protected acquireTurnLeaseSync(
    task: TaskRecord,
    session: NativeSessionRecord,
    slot: { kind: TurnLeaseKind; capacityPoolId: string; seat?: true },
  ): void {
    if (session.state !== 'ready') throw new Error(`session is ${session.state}, not ready for a turn`);
    if (this.activeTurnSync(session.sessionId)) throw new Error('session already has an active turn');
    const budget = this.turnBudgetRefusalSync(task);
    if (budget) throw budget;
    if (!slot.capacityPoolId.trim()) throw new Error('turn capacity pool is missing');
    const refusal = this.turnLeaseRefusalSync(slot.kind);
    if (refusal) throw new ResourceBusyError(refusal);
    if (slot.seat) {
      const seats = task.planningPreferences.maxConcurrentWorkers;
      if (scalarNumber(this.database.prepare(
        `SELECT COUNT(*) AS count FROM attempts WHERE task_id=?1 AND kind = 'worker' AND ${HOLDS_TURN_LEASE}`,
      ).get(task.taskId), 'count') >= seats) throw new ResourceBusyError(seatRefusal(seats));
    }
    if (scalarNumber(this.database.prepare(slot.kind === 'worker'
      ? `SELECT COUNT(*) AS count FROM attempts WHERE ${HOLDS_TURN_LEASE} AND kind != 'router' AND capacity_pool_id=?1`
      : `SELECT COUNT(*) AS count FROM attempts WHERE ${HOLDS_TURN_LEASE} AND kind = 'router' AND capacity_pool_id=?1`,
    ).get(slot.capacityPoolId), 'count') > 0) {
      throw new ResourceBusyError(poolRefusal(slot.capacityPoolId, slot.kind));
    }
  }

  /** The turn holding `sessionId`'s lease now, of any kind, or null. */
  protected activeTurnSync(sessionId: string): NativeTurnRecord | null {
    const row = this.database.prepare(
      `SELECT * FROM attempts WHERE session_id=? AND ${HOLDS_TURN_LEASE}`,
    ).get(sessionId) as StoredRow | undefined;
    return row ? storedRecord<NativeTurnRecord>(row.payload_json, 'attempts') : null;
  }

  /**
   * Why `task` may not act for a turn or routing run composed under `expected`, or null: it must be active, on that
   * instruction revision and on the policy revision named. Adopting a newer policy is asked only on an explicit resume.
   */
  protected taskRevisionRejectionSync(
    task: TaskRecord | null,
    expected: { taskId: string; instructionRevision: number; policyRevision?: number },
    policyChanged = notSentAfterPolicyChange(),
  ): string | null {
    if (!task || task.taskId !== expected.taskId) return 'dispatch task is missing';
    if (task.state !== 'active') return `dispatch task is ${task.state}`;
    if (task.instructionRevision !== expected.instructionRevision) return 'dispatch instruction revision changed';
    if (expected.policyRevision !== undefined &&
        !decidedUnderCurrentPolicy(expected.policyRevision, this.latestRevision('policy_revisions'))) {
      return policyChanged;
    }
    return null;
  }

  /**
   * The one send authority for a worker turn, asked before its send and its local tool calls: its task's revisions and
   * its session's target check (null when it may act). Callers check the turn's own phase.
   */
  protected sendAuthorityRejectionSync(attempt: AttemptRecord, at: string): string | null {
    const task = this.readTaskSync(attempt.taskId);
    const stale = this.taskRevisionRejectionSync(task, {
      ...attempt, instructionRevision: attempt.request.instructionRevision,
    });
    if (stale || !task) return stale ?? 'dispatch task is missing';
    const { requested } = this.readSessionSync(attempt.sessionId)!;
    const operations = requiredOperationsForWorkerDispatch(task.constraints?.requiredOps,
      attempt.request.inputArtifactIds.length > 0 ? 'files' : 'none');
    return this.targetRejectionSync(task, requested, operations, 'worker', at);
  }

  /**
   * Why `target` may not take a turn of `task` that needs `requiredOps` now, or null: the one target check, by the
   * rules planning offers options with. A worker turn is also held to the task's own narrowing and exclusions, as its
   * options are; a router turn is not. The page re-checks its account itself.
   */
  protected targetRejectionSync(
    task: TaskRecord,
    target: ResolvedTarget,
    requiredOps: readonly NativeOperation[],
    role: 'worker' | 'router',
    now: string,
  ): string | null {
    return targetRejection({
      target,
      targets: this.currentTargetsSync(),
      policy: this.readPolicySync()?.policy ?? null,
      accountParticipation: this.readPayload<WorkspaceRecord>('workspaces', 'workspace_id', task.workspaceId)
        ?.accountParticipation ?? [],
      constraints: role === 'worker'
        ? { ...task.constraints, requiredOps: [...requiredOps] }
        : { requiredOps: [...requiredOps] },
      excludedTargetIds: role === 'worker' ? task.planningPreferences.excludedTargetIds : [],
      resourceRecords: this.listSubscriptionResourcesSync(),
      allowance: task.planningPreferences.allowance,
      now,
    });
  }

  /** The policy at `revision`, by default the latest one. */
  protected readPolicySync(revision?: number): VersionedPolicy | null {
    const row = this.database.prepare(`
      SELECT revision, payload_json, created_at FROM policy_revisions WHERE ?1 IS NULL OR revision=?1
      ORDER BY revision DESC LIMIT 1
    `).get(revision ?? null) as { revision: number; payload_json: string; created_at: string } | undefined;
    return row
      ? { revision: row.revision, policy: validatePolicy(parseStoredJson(row.payload_json)), createdAt: row.created_at }
      : null;
  }

  protected subscriptionAccountsSync(): SubscriptionAccountRecord[] {
    const rows = this.database.prepare('SELECT * FROM subscription_accounts ORDER BY subscription_account_id').all();
    const accounts = (rows as StoredRow[]).map(row =>
      storedRecord<SubscriptionAccountRecord>(row.payload_json, 'subscription_accounts'));
    for (const account of accounts) this.assertSubscriptionMembers(account, accounts);
    return accounts;
  }

  protected assertSubscriptionMembers(record: SubscriptionAccountRecord, accounts: readonly SubscriptionAccountRecord[]): void {
    if (record.accountBindingIds.length !== 2) throw new Error('subscription association requires exactly two members');
    const methods = new Set<string>();
    for (const id of record.accountBindingIds) {
      const binding = this.readPayload<AccountBindingRecord>('account_bindings', 'binding_id', id);
      if (!binding) throw new Error(`unknown subscription member binding: ${id}`);
      methods.add(binding.method);
      if (binding.providerId !== record.providerId) throw new Error('subscription member provider differs');
      if (accounts.some(account => account.subscriptionAccountId !== record.subscriptionAccountId &&
          account.accountBindingIds.includes(id))) throw new Error('binding already belongs to a subscription account');
    }
    if (!methods.has('browser') || !methods.has('official_client')) {
      throw new Error('subscription association requires one browser and one official_client binding');
    }
  }

  /** Coverage is derived here once, from the current catalog and the validated association owner. */
  protected projectSubscriptionResourceSync(evidence: SubscriptionResourceEvidence): SubscriptionResourceRecord {
    const scope = subscriptionQuotaScope(this.subscriptionAccountsSync(), evidence.providerId, evidence.accountBindingId);
    if (scope.quotaScopeId !== evidence.quotaScopeId) throw new Error('resource quota scope differs from its subscription association');
    return { ...evidence, surfaceIds: resourceCoverage(evidence, this.currentTargetsSync().map(({ entry }) => entry), scope) };
  }

  protected listSubscriptionResourcesSync(): SubscriptionResourceRecord[] {
    return (this.database.prepare(`
      SELECT * FROM subscription_resources ORDER BY provider_id, quota_scope_id, quota_pool_id
    `).all() as StoredRow[]).map((row) => this.projectSubscriptionResourceSync(storedRecord<SubscriptionResourceEvidence>(
      row.payload_json, 'subscription_resources')));
  }

  protected insertInstruction(instruction: InstructionRecord): void {
    validateRecordForWrite('instructions', instruction);
    this.database.prepare(`
      INSERT INTO instructions(instruction_id, payload_json) VALUES (?, ?)
    `).run(instruction.instructionId, JSON.stringify(instruction));
  }

  protected insertEvent(event: EventRecord): void {
    const payloadJson = JSON.stringify(event.payload ?? null);
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO events(event_id, task_id, source, correlation_id, type, payload_json, received_at, handled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.eventId, event.taskId, event.source, event.correlationId, event.type,
      payloadJson, event.receivedAt, event.handledAt ?? null,
    );
    if (result.changes !== 0) return;
    const existing = this.database.prepare(`
      SELECT event_id, task_id, source, correlation_id, type, payload_json, received_at, handled_at
      FROM events WHERE event_id=? OR (source=? AND correlation_id=?)
    `).get(event.eventId, event.source, event.correlationId) as {
      event_id: string; task_id: string; source: string; correlation_id: string; type: string;
      payload_json: string; received_at: string; handled_at: string | null;
    } | undefined;
    const identical = existing?.event_id === event.eventId && existing.task_id === event.taskId &&
      existing.source === event.source && existing.correlation_id === event.correlationId &&
      existing.type === event.type && existing.payload_json === payloadJson &&
      existing.received_at === event.receivedAt && existing.handled_at === (event.handledAt ?? null);
    if (!identical) throw new RevisionConflictError('event correlation was replayed with different content');
  }

  protected insertQueueItem(item: QueueItemRecord): void {
    this.database.prepare(`
      INSERT INTO queue_items(queue_item_id, task_id, kind, urgency, available_at, lease_owner,
        lease_expires_at, state, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.queueItemId, item.taskId, item.kind, item.urgency, item.availableAt,
      item.leaseOwner, item.leaseExpiresAt, item.state, JSON.stringify(item.payload), item.createdAt, item.updatedAt,
    );
  }

  protected insertCancellationQueueItem(
    queueItemId: string,
    taskId: string,
    payload: Record<string, unknown>,
    at: string,
  ): void {
    const payloadJson = JSON.stringify(payload);
    const inserted = this.database.prepare(`
      INSERT OR IGNORE INTO queue_items(queue_item_id, task_id, kind, urgency, available_at, lease_owner,
        lease_expires_at, state, payload_json, created_at, updated_at)
      VALUES (?, ?, 'cancel', 100, ?, NULL, NULL, 'ready', ?, ?, ?)
    `).run(queueItemId, taskId, at, payloadJson, at, at);
    if (inserted.changes !== 0) return;
    const existing = this.database.prepare(`
      SELECT task_id, kind, payload_json FROM queue_items WHERE queue_item_id=?
    `).get(queueItemId) as { task_id: string | null; kind: string; payload_json: string } | undefined;
    if (!existing || existing.task_id !== taskId || existing.kind !== 'cancel' ||
        existing.payload_json !== payloadJson) {
      throw new RevisionConflictError('cancellation queue identity was replayed with different content');
    }
  }

  protected latestRevision(table: 'policy_revisions' | 'model_notes_revisions'): number {
    const row = this.database.prepare(`SELECT COALESCE(MAX(revision), 0) AS revision FROM ${table}`).get() as { revision: number };
    return row.revision;
  }

  /** The subscription resource snapshot generation. Schema creation seeds its row, so a missing row is corruption. */
  protected subscriptionResourceRevisionSync(): number {
    const row = this.database.prepare(
      "SELECT revision FROM state_revisions WHERE name='subscription_resources'",
    ).get() as { revision: number } | undefined;
    if (!row) throw new Error('subscription resource revision is unavailable');
    return row.revision;
  }

  /**
   * Runs `operation` as one immediate transaction. The operation is synchronous, so no other write can start before it
   * commits or rolls back; one that returns a promise does not compile, since its awaited part would run uncommitted.
   */
  protected async write<T>(operation: () => Synchronous<T>): Promise<T> {
    this.assertOpen();
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const changesBefore = this.totalChanges();
      const result = operation();
      // Readers retry on cursor movement, so only a transaction that changed rows advances it.
      if (this.totalChanges() !== changesBefore) {
        this.database.prepare("UPDATE state_revisions SET revision=revision+1 WHERE name='desktop_changes'").run();
      }
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private totalChanges(): number {
    return scalarNumber(this.database.prepare('SELECT total_changes() AS changes').get(), 'changes');
  }

  protected assertOpen(): void {
    if (this.closed) throw new Error('coordinator database is closed');
  }
}
