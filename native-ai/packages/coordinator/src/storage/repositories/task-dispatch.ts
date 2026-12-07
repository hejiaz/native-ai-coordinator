import type {
  AssignmentRecord,
  AttemptRecord,
  EventRecord,
  NativeSessionRecord,
  SessionIdentity,
  TaskRecord,
} from '@native-ai/shared';
import { catalogEntryForTarget, reachesWorkspace } from '@native-ai/policy';
import { FINISHED_GOAL_STATES, PENDING_NATIVE_LOCATOR, parse, sameResolvedTarget } from '@native-ai/shared';

import {
  isRouterTurn,
  isSessionInputTurn,
  isWorkerTurn,
  OpenSessionPayload,
  type AttemptUpdate,
  type BeginAttemptSendResult,
  type BeginSessionOpenResult,
  type DispatchReservation,
  type NativeTurnRecord,
  type QueueItemRecord,
} from '../contracts.ts';
import { ArtifactOutcomeRepository } from './artifact-outcomes.ts';
import {
  ConversationChangedError, ResourceBusyError, RevisionConflictError, TaskNotActiveError, TURN_BUDGET_EXHAUSTED,
} from '../errors.ts';
import { HOLDS_TURN_LEASE, TURN_ORDER } from '../turn-lease.ts';
import {
  clone,
  mergeAttemptState,
  validTimestamp,
  validateId,
} from '../repository-helpers.ts';
import {
  storedRecord,
  type StoredRow,
  validateRecordForWrite,
} from '../validation/persisted-records.ts';

const OPEN_SESSION_HOLDERS = `
  SELECT session.*, task.state AS router_task_state, EXISTS (
    SELECT 1 FROM attempts WHERE attempts.session_id=session.session_id AND ${HOLDS_TURN_LEASE}
  ) AS holds_turn FROM native_sessions AS session
  LEFT JOIN tasks AS task ON task.task_id=json_extract(session.payload_json, '$.routerTaskId')`;
type HolderRow = StoredRow & { router_task_state: string | null; holds_turn: number };

function holderSession(row: HolderRow): NativeSessionRecord {
  return storedRecord<NativeSessionRecord>(row.payload_json, 'native_sessions');
}

/** A router chat serves one task; once that task has ended and no turn holds the chat, its conversation is free. */
function releasableHold(session: NativeSessionRecord, row: HolderRow): boolean {
  return session.purpose === 'router' && !row.holds_turn &&
    (row.router_task_state === null || FINISHED_GOAL_STATES.has(row.router_task_state));
}

export class TaskDispatchRepository extends ArtifactOutcomeRepository {
  async putSession(workspaceId: string, session: NativeSessionRecord): Promise<void> {
    validateRecordForWrite('native_sessions', session);
    return this.write(() => this.insertSessionSync(workspaceId, session));
  }

  /**
   * Records a worker's new native session and binds its assignment to it in one commit, before its create or attach,
   * while the open_session item `queueItemId` is leased. The create or attach checks the task's revisions.
   */
  async beginSessionOpen(
    queueItemId: string,
    workspaceId: string,
    session: NativeSessionRecord,
    assignment: AssignmentRecord,
  ): Promise<void> {
    validateRecordForWrite('native_sessions', session);
    validateRecordForWrite('assignments', assignment);
    return this.write(() => {
      const existing = this.readAssignmentSync(assignment.assignmentId);
      if (!existing || existing.taskId !== assignment.taskId || existing.sessionId !== null ||
          assignment.sessionId !== session.sessionId) {
        throw new Error('assignment is not an unbound native-session open intent');
      }
      const open = this.openItemSync(queueItemId);
      if (open.refused) throw new RevisionConflictError(open.refused);
      const { payload } = open;
      if (payload.purpose !== 'worker' || payload.assignmentId !== assignment.assignmentId ||
          !payload.target || !sameResolvedTarget(payload.target, session.requested)) {
        throw new RevisionConflictError('native-session open intent identity changed');
      }
      // The copy's state records a Merge or Remove under way on it; neither overlaps the opening of its first session,
      // which begins only in a copy in use: never in one merged, or left blocked by a cleanup or a Remove cut short.
      if (existing.worktreeId) {
        const copy = this.database.prepare('SELECT state FROM worktrees WHERE worktree_id=?')
          .get(existing.worktreeId) as { state: string } | undefined;
        if (copy?.state === 'integrating') throw new ResourceBusyError('the working copy is being merged');
        if (copy?.state !== 'active') throw new Error(`worktree is unavailable: ${existing.worktreeId}`);
      }
      this.insertSessionSync(workspaceId, session);
      this.putAssignmentSync(assignment);
    });
  }

  /**
   * Commits the irreversible create or attach of `sessionId`, for the leased open_session item `queueItemId`, only
   * while the authority that item carries is still current. A create marker (`PENDING_NATIVE_LOCATOR`) is
   * deliberately not retryable; an exact attach locator may be reattached on recovery.
   */
  async beginSessionOpenSideEffect(
    queueItemId: string,
    sessionId: string,
    operation: 'create' | 'attach',
    nativeLocator: string,
    startedAt: string,
  ): Promise<BeginSessionOpenResult> {
    validTimestamp(startedAt, 'session open startedAt');
    return this.write(() => {
      const session = this.readSessionSync(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);
      const open = this.openItemSync(queueItemId);
      const rejection = this.sessionOpenRejection(
        open.payload, open.task, session, operation, nativeLocator, startedAt,
      ) ?? open.refused;
      session.nativeLocator = nativeLocator;
      session.updatedAt = startedAt;
      const claim = rejection ? { refused: rejection } : this.claimNativeConversationSync(session, startedAt);
      if (claim.refused) {
        this.rejectOpenQueueSync(queueItemId, open.payload, open.task, claim.refused, startedAt);
        return { status: 'rejected', reason: claim.refused, session: clone(this.readSessionSync(sessionId)!) };
      }
      this.updateSessionSync(session);
      return { status: 'started', session: clone(session) };
    });
  }

  /**
   * Refuses the leased open_session item `queueItemId` with `reason` after its create or attach began, as its start
   * refuses an open (rejectOpenQueueSync): the account's own answer ends an open there, as it ends a send, and so does
   * a page still busy past the turn-time limit since the open's chat was asked for, as it ends a turn unsent, and an
   * open that failed setup (`chatSpent`), whose router chat is given up as a lost one is (spentPlannerChats).
   */
  async refuseSessionOpen(
    queueItemId: string, reason: string, refusedAt: string, { chatSpent = false } = {},
  ): Promise<void> {
    validTimestamp(refusedAt, 'session open refusal');
    return this.write(() => {
      const open = this.openItemSync(queueItemId);
      this.rejectOpenQueueSync(queueItemId, open.payload, open.task, reason, refusedAt, chatSpent);
    });
  }

  async readSession(sessionId: string): Promise<NativeSessionRecord | null> {
    return this.readPayload<NativeSessionRecord>('native_sessions', 'session_id', sessionId);
  }

  /** Returns a pending create that made nothing to never-created, so the same session may create again. */
  async abandonUnmadeCreate(sessionId: string, expectedUpdatedAt: string, updatedAt: string): Promise<void> {
    validTimestamp(updatedAt, 'session create abandon updatedAt');
    return this.write(() => {
      const session = this.readSessionSync(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);
      if (session.updatedAt !== expectedUpdatedAt || session.state !== 'disconnected' ||
          session.nativeLocator !== PENDING_NATIVE_LOCATOR) {
        throw new RevisionConflictError('session changed before its unmade create was abandoned');
      }
      session.nativeLocator = null;
      session.updatedAt = updatedAt;
      this.updateSessionSync(session);
    });
  }

  /** Detaches one exact durable session only when no delivery or queued turn can still affect it. */
  async closeSession(
    sessionId: string,
    expectedUpdatedAt: string,
    updatedAt: string,
  ): Promise<NativeSessionRecord> {
    validTimestamp(expectedUpdatedAt, 'session expectedUpdatedAt');
    validTimestamp(updatedAt, 'session close updatedAt');
    return this.write(() => {
      const session = this.readSessionSync(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);
      if (session.updatedAt !== expectedUpdatedAt) {
        throw new RevisionConflictError('session revision conflict before close');
      }
      if (session.state === 'closed') return clone(session);
      this.closeSessionSync(session, updatedAt);
      return clone(session);
    });
  }

  /**
   * Open sessions that hold their exact native conversation. A finished or stopped task's idle router chat does
   * not: the next session that needs its conversation releases it.
   */
  async listNativeConversationHolders(): Promise<NativeSessionRecord[]> {
    this.assertOpen();
    const rows = this.database.prepare(`${OPEN_SESSION_HOLDERS}
      WHERE session.state != 'closed' AND session.native_locator IS NOT NULL AND session.native_locator != ?
      ORDER BY session.session_id
    `).all(PENDING_NATIVE_LOCATOR) as HolderRow[];
    return rows.flatMap((row) => {
      const session = holderSession(row);
      return releasableHold(session, row) ? [] : [session];
    });
  }

  /**
   * Makes `session` the one open holder of its exact native conversation, closing a finished task's idle router
   * chat that still holds it, whose close releases its surface. Returns why it cannot (`refused`), instead of letting
   * the exact-identity index fail the write.
   */
  private claimNativeConversationSync(session: NativeSessionRecord, at: string): { refused?: string } {
    const locator = session.nativeLocator;
    if (!locator || locator === PENDING_NATIVE_LOCATOR) return {};
    const row = this.database.prepare(`${OPEN_SESSION_HOLDERS}
      WHERE session.provider_id=? AND session.account_binding_id=? AND session.native_locator=?
        AND session.state != 'closed' AND session.session_id != ?
    `).get(session.requested.key.providerId, session.requested.key.accountBindingId, locator, session.sessionId) as
      HolderRow | undefined;
    if (!row) return {};
    const holder = holderSession(row);
    if (!releasableHold(holder, row)) {
      return { refused: `native conversation is held by open session ${holder.sessionId}` };
    }
    try {
      this.closeSessionSync(holder, at);
    } catch (error) {
      if (error instanceof RevisionConflictError) return { refused: error.message };
      throw error;
    }
    return {};
  }

  private closeSessionSync(session: NativeSessionRecord, updatedAt: string): void {
    const refusal = this.closeRefusalSync(session.sessionId);
    if (refusal) throw new RevisionConflictError(refusal);
    this.closeSessionRecordSync(session, updatedAt);
  }

  /** Why each of `sessionIds` could not be closed now (closeRefusalSync), for those that could not. */
  async readSessionCloseRefusals(sessionIds: readonly string[]): Promise<Record<string, string>> {
    this.assertOpen();
    return Object.fromEntries(sessionIds.flatMap((sessionId) => {
      const refusal = this.closeRefusalSync(sessionId);
      return refusal ? [[sessionId, refusal]] : [];
    }));
  }

  /**
   * Why `sessionId` cannot be closed now, or undefined where it can: the one rule a close obeys and the owner's Detach
   * is offered by. A turn holding it, or work queued for it, still can affect it.
   */
  private closeRefusalSync(sessionId: string): string | undefined {
    // A turn the coordinator stopped waiting on (completed or failed) no longer holds its session, even when what
    // reached the product stays unknown: that delivery remains recorded as evidence.
    const unsettledAttempt = this.database.prepare(`
      SELECT attempt_id FROM attempts WHERE session_id=? AND ${HOLDS_TURN_LEASE} LIMIT 1
    `).get(sessionId) as { attempt_id: string } | undefined;
    if (unsettledAttempt) return `session has unsettled delivery ${unsettledAttempt.attempt_id} and cannot be closed`;
    // A release of the session's surface waiting still is no work of the session's: it reads the session as closed.
    const queuedTurn = this.database.prepare(`
      SELECT queue_item_id FROM queue_items
      WHERE state IN ('ready','leased') AND kind != 'release_surface' AND json_extract(payload_json, '$.sessionId')=?
      LIMIT 1
    `).get(sessionId) as { queue_item_id: string } | undefined;
    if (queuedTurn) return `session has queued work ${queuedTurn.queue_item_id} and cannot be closed`;
    return undefined;
  }

  async bindSessionObservation(
    sessionId: string,
    attemptId: string,
    observation: { locator?: string; permissionMode?: string; observedModel?: string; controllerInstanceId?: string },
    updatedAt: string,
  ): Promise<void> {
    if (!observation.locator && !observation.permissionMode && !observation.observedModel) {
      throw new Error('session binding observation is empty');
    }
    if (observation.locator) validateId(observation.locator, 'native locator');
    if (observation.permissionMode) validateId(observation.permissionMode, 'native permission mode');
    if (observation.observedModel) validateId(observation.observedModel, 'observed native model');
    if (observation.controllerInstanceId) validateId(observation.controllerInstanceId, 'session controllerInstanceId');
    validTimestamp(updatedAt, 'session locator updatedAt');
    return this.write(() => {
      const session = this.readSessionSync(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);
      if (this.activeTurnSync(sessionId)?.attemptId !== attemptId) {
        throw new Error('session locator update is not owned by the active turn');
      }
      if (observation.locator && session.nativeLocator && session.nativeLocator !== PENDING_NATIVE_LOCATOR &&
          session.nativeLocator !== observation.locator) {
        throw new ConversationChangedError();
      }
      if (observation.locator) session.nativeLocator = observation.locator;
      if (observation.permissionMode) session.permissionMode = observation.permissionMode;
      if (observation.observedModel) session.observedModel = observation.observedModel;
      if (observation.controllerInstanceId) session.controllerInstanceId = observation.controllerInstanceId;
      session.updatedAt = updatedAt;
      this.updateSessionSync(session);
    });
  }

  async recordSessionController(
    sessionId: string,
    expectedUpdatedAt: string,
    controllerInstanceId: string,
    updatedAt: string,
  ): Promise<NativeSessionRecord> {
    validateId(controllerInstanceId, 'session controllerInstanceId');
    validTimestamp(updatedAt, 'session controller updatedAt');
    return this.write(() => {
      const session = this.readSessionSync(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);
      if (session.updatedAt !== expectedUpdatedAt) {
        throw new RevisionConflictError('session changed before controller reattachment was recorded');
      }
      session.controllerInstanceId = controllerInstanceId;
      session.updatedAt = updatedAt;
      this.updateSessionSync(session);
      return clone(session);
    });
  }

  async recordSessionReattachment(
    sessionId: string,
    expectedUpdatedAt: string,
    controllerInstanceId: string,
    identity: SessionIdentity,
    updatedAt: string,
  ): Promise<NativeSessionRecord> {
    validateId(controllerInstanceId, 'session controllerInstanceId');
    validTimestamp(updatedAt, 'session reattachment updatedAt');
    return this.write(() => {
      const session = this.readSessionSync(sessionId);
      if (!session) throw new Error(`unknown session: ${sessionId}`);
      if (session.updatedAt !== expectedUpdatedAt) {
        throw new RevisionConflictError('session changed before controller reattachment was recorded');
      }
      session.observedAccountAlias = identity.observed.accountAlias;
      // A surface that shows no model now, such as an official client, leaves the model the session's turn reported.
      session.observedModel = identity.observed.modelId ?? session.observedModel;
      session.observedEffort = identity.observed.effortId;
      session.evidence = identity.evidence;
      session.nativeVersion = identity.nativeVersion;
      session.controllerInstanceId = controllerInstanceId;
      session.updatedAt = updatedAt;
      this.updateSessionSync(session);
      return clone(session);
    });
  }

  /** Records the opened session, closing the idle router chat that held its conversation, if one did. */
  async completeSessionOpen(session: NativeSessionRecord): Promise<void> {
    validateRecordForWrite('native_sessions', session);
    return this.write(() => {
      const stored = this.readSessionSync(session.sessionId);
      const locatorMatches = stored?.nativeLocator === null || stored?.nativeLocator === PENDING_NATIVE_LOCATOR ||
        stored?.nativeLocator === session.nativeLocator;
      if (!stored || stored.state !== 'disconnected' || !locatorMatches ||
          !sameResolvedTarget(stored.requested, session.requested) ||
          JSON.stringify(stored.workspaceBindingIds) !== JSON.stringify(session.workspaceBindingIds)) {
        throw new Error('native session open intent is missing or changed');
      }
      if (!session.nativeLocator || session.state !== 'ready') {
        throw new Error('native session open result is incomplete');
      }
      const claim = this.claimNativeConversationSync(session, session.updatedAt);
      if (claim.refused) throw new RevisionConflictError(claim.refused);
      this.updateSessionSync(session);
    });
  }

  /**
   * Persists newly observed metadata only after the adapter has reopened and re-identified this exact locator, closing
   * the idle router chat that held its conversation, if one did.
   */
  async recordSessionReopen(session: NativeSessionRecord, expectedUpdatedAt: string): Promise<void> {
    validateRecordForWrite('native_sessions', session);
    return this.write(() => {
      const stored = this.readSessionSync(session.sessionId);
      if (!stored || stored.updatedAt !== expectedUpdatedAt || stored.purpose !== session.purpose ||
          !sameResolvedTarget(stored.requested, session.requested) ||
          stored.nativeLocator !== session.nativeLocator ||
          JSON.stringify(stored.workspaceBindingIds) !== JSON.stringify(session.workspaceBindingIds)) {
        throw new Error('reopened session no longer matches its durable exact identity');
      }
      const validStateTransition = session.state === stored.state ||
        (session.state === 'ready' && ['disconnected', 'closed'].includes(stored.state));
      if (!session.nativeLocator || !validStateTransition ||
          Date.parse(session.updatedAt) < Date.parse(stored.updatedAt)) {
        throw new Error('reopened session observation is invalid or stale');
      }
      const claim = stored.state === 'closed' ? this.claimNativeConversationSync(session, session.updatedAt) : {};
      if (claim.refused) throw new RevisionConflictError(claim.refused);
      this.updateSessionSync(session);
    });
  }

  /** Whether the session's native surface is held, which a release reads before it acts (SURFACE_HELD). */
  async surfaceHeld(sessionId: string): Promise<boolean> {
    this.assertOpen();
    return this.surfaceHeldSync(sessionId);
  }

  /**
   * Queues the release of the session's native surface unless storage holds it (SURFACE_HELD) or a release of it waits
   * already (queueSurfaceReleaseSync): after an attach or a reopen, which a surface holds until it is let go whether or
   * not storage still holds the session.
   */
  async releaseUnheldSurface(sessionId: string, at: string): Promise<void> {
    validTimestamp(at, 'surface release at');
    return this.write(() => this.queueSurfaceReleaseSync(sessionId, at));
  }

  async listSessions(workspaceId?: string): Promise<NativeSessionRecord[]> {
    this.assertOpen();
    const rows = workspaceId
      ? this.database.prepare('SELECT * FROM native_sessions WHERE workspace_id=? ORDER BY session_id').all(workspaceId)
      : this.database.prepare('SELECT * FROM native_sessions ORDER BY session_id').all();
    return (rows as StoredRow[]).map((row) => storedRecord<NativeSessionRecord>(row.payload_json, 'native_sessions'));
  }

  /** The turn holding `sessionId`'s lease now, of any kind, or null. */
  async readActiveTurn(sessionId: string): Promise<NativeTurnRecord | null> {
    this.assertOpen();
    return this.activeTurnSync(sessionId);
  }

  /** The turns holding their sessions' leases now, of any kind and task: one per busy session. */
  async listActiveTurns(): Promise<NativeTurnRecord[]> {
    this.assertOpen();
    return (this.database.prepare(`SELECT * FROM attempts WHERE ${HOLDS_TURN_LEASE} ORDER BY session_id`)
      .all() as StoredRow[]).map((row) => storedRecord<NativeTurnRecord>(row.payload_json, 'attempts'));
  }

  async putAssignment(assignment: AssignmentRecord): Promise<void> {
    validateRecordForWrite('assignments', assignment);
    return this.write(() => this.putAssignmentSync(assignment));
  }

  async readAssignment(assignmentId: string): Promise<AssignmentRecord | null> {
    return this.readPayload<AssignmentRecord>('assignments', 'assignment_id', assignmentId);
  }

  async listAssignments(taskId: string): Promise<AssignmentRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM assignments WHERE task_id=? ORDER BY created_at, assignment_id',
    ).all(taskId) as StoredRow[]).map((row) => storedRecord<AssignmentRecord>(row.payload_json, 'assignments'));
  }

  async listAssignmentsBySession(sessionId: string): Promise<AssignmentRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM assignments WHERE session_id=? ORDER BY created_at, assignment_id',
    ).all(sessionId) as StoredRow[]).map((row) => storedRecord<AssignmentRecord>(row.payload_json, 'assignments'));
  }

  /** Revalidates a running native turn before reserving a correlated local side effect. */
  protected assertOngoingAttemptAuthoritySync(attemptId: string, at: string): AttemptRecord {
    validTimestamp(at, 'local side effect observedAt');
    const attempt = this.readAttemptSync(attemptId);
    if (!attempt) throw new Error(`unknown attempt: ${attemptId}`);
    const rejection = this.sendAuthorityRejectionSync(attempt, at);
    if (rejection) throw new RevisionConflictError(rejection);
    // A local side effect reaches the workspace itself: only a turn whose target does may make one, by the one rule the
    // workspace bridge is offered by; a chat that takes its files inline makes none.
    const { requested } = this.readSessionSync(attempt.sessionId)!;
    const entry = catalogEntryForTarget(this.currentTargetsSync().map(({ entry }) => entry), requested);
    if (!entry || !reachesWorkspace(entry)) {
      throw new RevisionConflictError('local side effect requires a target that reaches the workspace itself');
    }
    if (attempt.cancellation || attempt.state.turn !== 'running' || attempt.state.delivery === 'failed' ||
        !['queued', 'running'].includes(this.readAssignmentSync(attempt.request.assignmentId)!.state)) {
      throw new RevisionConflictError('local side effect requires the uncancelled active native turn');
    }
    return attempt;
  }

  /** Receiver-side recheck for an attempt-scoped local tool call. */
  async requireOngoingAttemptAuthority(attemptId: string, at: string): Promise<AttemptRecord> {
    this.assertOpen();
    return clone(this.assertOngoingAttemptAuthoritySync(attemptId, at));
  }

  /**
   * Persists the turn with its lease and queued send as one commit, once its task is active and its session and
   * assignment allow it. The turn is bound here, once, to its assignment: its task, session, delivery and the
   * instruction revision it was composed under; its send start checks that revision is still current and its session's
   * target, once, as for every turn. A task that is not active takes no turn (TaskNotActiveError).
   */
  async reserveDispatch(input: DispatchReservation): Promise<AttemptRecord> {
    validateRecordForWrite('attempts', input.attempt);
    return this.write(() => {
      const { attempt } = input;
      const task = this.readTaskSync(attempt.taskId);
      if (!task) throw new Error(`unknown task: ${attempt.taskId}`);
      const session = this.readSessionSync(attempt.sessionId);
      if (!session) throw new Error(`unknown session: ${attempt.sessionId}`);
      const assignment = this.readAssignmentSync(attempt.request.assignmentId);
      if (!assignment || assignment.taskId !== attempt.taskId || assignment.sessionId !== attempt.sessionId ||
          assignment.instructionRevision !== attempt.request.instructionRevision ||
          assignment.deliveryFingerprint !== attempt.deliveryFingerprint) {
        throw new Error('assignment is not bound to this turn');
      }
      if (task.state !== 'active') throw new TaskNotActiveError(task.state);
      this.acquireTurnLeaseSync(task, session, {
        kind: 'worker', capacityPoolId: attempt.capacityPoolId, seat: true,
      });
      this.insertTurnSync(attempt);
      this.insertQueueItem(input.queueItem);
      return clone(attempt);
    });
  }

  /** A worker turn; use readTurn for any kind. */
  async readAttempt(attemptId: string): Promise<AttemptRecord | null> {
    this.assertOpen();
    return this.readAttemptSync(attemptId);
  }

  /** Worker turns, of one task when named. */
  async listAttempts(taskId?: string): Promise<AttemptRecord[]> {
    this.assertOpen();
    const rows = taskId
      ? this.database.prepare(
        `SELECT * FROM attempts WHERE kind='worker' AND task_id=? ORDER BY ${TURN_ORDER}`,
      ).all(taskId)
      : this.database.prepare(`SELECT * FROM attempts WHERE kind='worker' ORDER BY ${TURN_ORDER}`).all();
    return (rows as StoredRow[]).map((row) => storedRecord<AttemptRecord>(row.payload_json, 'attempts'));
  }

  async listAttemptsBySession(sessionId: string): Promise<AttemptRecord[]> {
    return (await this.listTurnsBySession(sessionId)).filter(isWorkerTurn);
  }

  /** All native turns in one exact session; delivery history is not specific to workers. */
  async listTurnsBySession(sessionId: string): Promise<NativeTurnRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      `SELECT * FROM attempts WHERE session_id=? ORDER BY ${TURN_ORDER}`,
    ).all(sessionId) as StoredRow[]).map((row) => storedRecord<NativeTurnRecord>(row.payload_json, 'attempts'));
  }

  async beginAttemptSend(
    attemptId: string,
    queueItemId: string,
    startedAt: string,
  ): Promise<BeginAttemptSendResult> {
    validTimestamp(startedAt, 'send startedAt');
    return this.write(() => {
      const attempt = this.readTurnSync(attemptId);
      if (!attempt) throw new Error(`unknown attempt: ${attemptId}`);
      if (attempt.sendStartedAt) throw new Error('send already started; observe instead of resending');
      const task = this.readTaskSync(attempt.taskId);
      const queue = this.leasedQueueItemSync(queueItemId, 'send');
      if (queue.taskId !== attempt.taskId || queue.payload.attemptId !== attempt.attemptId) {
        throw new Error('send queue payload identity changed');
      }
      // Each kind checks its own authority. A turn of any kind is sent only while it is still prepared (a newer
      // instruction or policy fails an unsent turn whose send was already taken up), and never once a cancel was asked.
      const rejection = (isRouterTurn(attempt) ? this.routerSendRejectionSync(attempt, startedAt)
        : isSessionInputTurn(attempt) ? this.sessionInputTurnRejectionSync(attempt)
        : this.workerSendRejection(attempt, startedAt)
      ) ?? (attempt.state.delivery === 'prepared' ? null : `attempt delivery is ${attempt.state.delivery}`) ??
        (attempt.cancellation ? 'dispatch cancellation was requested before send start' : null) ??
        queue.refused ??
        (task!.remainingTurnBudget < 1 ? TURN_BUDGET_EXHAUSTED : null);
      if (rejection) {
        this.rejectAttemptSendSync(attempt, task, queueItemId, rejection, startedAt);
        return { status: 'rejected', reason: rejection, attempt: clone(attempt) };
      }
      attempt.sendStartedAt = startedAt;
      attempt.state.delivery = 'unknown';
      attempt.updatedAt = startedAt;
      this.updateAttemptSync(attempt);
      // The one charge of every kind of turn: a turn spends its task's budget when its send starts, and only then.
      task!.remainingTurnBudget -= 1;
      task!.updatedAt = startedAt;
      this.updateTaskSync(task!);
      return { status: 'started', attempt: clone(attempt) };
    });
  }

  /**
   * Ends turn `attemptId`, whose send or reading its surface proved made nothing, as unsent and no result of its step
   * or routing run, and passes its lease to its successor `successor.attemptId` in the same write: the same request and
   * pins, prepared in the same session, one more try on its count (retryCount), which is now the step's or run's turn
   * (each holds at most one turn that may have reached the product). `successor.send` is the successor's send, queued
   * in that write, and `successor.event` the handled event that tells the owner the try is made; a worker's step is
   * queued again for that send. The charge its send start made stays spent. A turn whose cancel was asked, as a stop
   * asks, is not passed on, and this returns false.
   */
  async passUnsentTurn(
    attemptId: string,
    reason: string,
    at: string,
    { attemptId: successorId, send, event }: { attemptId: string; send: QueueItemRecord; event: EventRecord },
  ): Promise<boolean> {
    validTimestamp(at, 'unsent turn end');
    return this.write(() => {
      const turn = this.readTurnSync(attemptId);
      if (!turn) throw new Error(`unknown attempt: ${attemptId}`);
      if (turn.cancellation) return false;
      const successor = unsentSuccessor(turn, successorId, at);
      validateRecordForWrite('attempts', successor);
      if (send.kind !== 'send' || send.payload.attemptId !== successorId) {
        throw new Error('an unsent turn\'s successor is queued by its own send');
      }
      this.updateAttemptSync({
        ...turn, state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' }, ambiguityReason: reason,
        updatedAt: at,
      }, { passesLease: true });
      this.insertTurnSync(successor);
      this.insertQueueItem(send);
      this.insertEvent(event);
      const assignment = isWorkerTurn(turn) ? this.readAssignmentSync(turn.request.assignmentId) : null;
      if (assignment?.state === 'running') {
        assignment.state = 'queued';
        assignment.updatedAt = at;
        this.putAssignmentSync(assignment);
      }
      return true;
    });
  }

  /** Why worker turn `attempt` may not be sent now, or null: its send authority, and that its assignment is queued. */
  private workerSendRejection(attempt: AttemptRecord, startedAt: string): string | null {
    const rejection = this.sendAuthorityRejectionSync(attempt, startedAt);
    if (rejection) return rejection;
    const assignment = this.readAssignmentSync(attempt.request.assignmentId)!;
    if (assignment.state !== 'queued') return 'dispatch assignment is not queued';
    return null;
  }

  /**
   * Why open_session `payload` of `task` may not create or attach `session` now, or null: its task is still on its
   * planned revisions, the session is still the one it opens (its queued worker assignment's, or the router chat its
   * run named), the locator is the exact one for the operation, and the target still allows it.
   */
  private sessionOpenRejection(
    payload: OpenSessionPayload,
    task: TaskRecord | null,
    session: NativeSessionRecord,
    operation: 'create' | 'attach',
    nativeLocator: string,
    startedAt: string,
  ): string | null {
    const stale = this.openRevisionRejectionSync(payload, task);
    if (stale || !task) return stale ?? 'dispatch task is missing';
    const assignment = payload.purpose === 'worker' ? this.readAssignmentSync(payload.assignmentId) : null;
    if (payload.purpose === 'router' ? payload.sessionId !== session.sessionId
      : assignment?.sessionId !== session.sessionId || assignment.state !== 'queued') {
      return 'native-session open authority changed before open start';
    }
    const locator = sessionOpenLocatorRejection(session, operation, nativeLocator);
    if (locator) return locator;
    return this.targetRejectionSync(
      task, session.requested, operation === 'create' ? ['create', 'attach'] : ['attach'], payload.purpose, startedAt,
    );
  }

  /**
   * Fails a turn its send authority refused, before anything reached the product: it fails as not sent. A refused
   * worker turn of its task's current instruction records why as its blocked outcome and routes its task again, where
   * routing decides what follows; a refused router turn settles, which wakes its run to report it; a refused Ask reads
   * as cancelled.
   */
  private rejectAttemptSendSync(
    attempt: NativeTurnRecord,
    task: TaskRecord | null,
    queueItemId: string,
    reason: string,
    updatedAt: string,
  ): void {
    const stillCurrent = isWorkerTurn(attempt) && task?.state === 'active' &&
      task.instructionRevision === attempt.request.instructionRevision;
    const unsent = !attempt.sendStartedAt && attempt.state.delivery === 'prepared';
    if (unsent) this.failPreparedAttemptSync(attempt, reason, stillCurrent ? 'blocked' : 'cancelled', updatedAt);
    this.settleRejectedQueueSync(queueItemId, updatedAt);
    if (!unsent || !stillCurrent) return;
    const assignment = this.readAssignmentSync(attempt.request.assignmentId)!;
    this.recordOutcomeSync({
      outcomeId: `outcome:send-refused:${attempt.attemptId}`, assignmentId: assignment.assignmentId,
      attemptId: attempt.attemptId, instructionRevision: attempt.request.instructionRevision,
      reportedStatus: 'blocked', conciseFinding: reason, artifactIds: [], observedAt: updatedAt,
    }, assignment, {
      queueItemId: `route:send-refused:${queueItemId}`, taskId: task.taskId, kind: 'route', urgency: 70,
      availableAt: updatedAt, leaseOwner: null, leaseExpiresAt: null, state: 'ready',
      payload: { reason: 'worker_blocked' }, createdAt: updatedAt, updatedAt,
    });
  }

  /**
   * Settles an open its start refused, or one whose create or attach met its account's own answer or a page still busy
   * past the turn-time limit (settleOpenSync, which routes its task again). An open has no turn to record a blocked
   * outcome on, so, for a task still on what the open was planned under, an event carries why, and a worker's which
   * assignment, to its planner's next brief.
   */
  private rejectOpenQueueSync(
    queueItemId: string,
    payload: OpenSessionPayload,
    task: TaskRecord | null,
    reason: string,
    updatedAt: string,
    chatSpent = false,
  ): void {
    this.settleRejectedQueueSync(queueItemId, updatedAt);
    if (!this.settleOpenSync(queueItemId, payload, task, reason, updatedAt, false, chatSpent)) return;
    const eventId = `open-refused:${queueItemId}`;
    this.insertEvent({
      eventId, taskId: task!.taskId, source: 'coordinator', correlationId: eventId, type: 'open_refused',
      payload: { reason, ...payload.purpose === 'worker' ? { assignmentId: payload.assignmentId } : {} },
      receivedAt: updatedAt,
    });
  }

  /**
   * Settles open `queueItemId`, which ended. A router's routing run fails with `reason`. A task still active on the
   * open's instruction routes again, where routing decides what follows, as for a refused send: after a refused open,
   * and after one that failed in a pause of its task when its run's policy is no longer the current one, whose route's
   * policy check then pauses the task for the owner's explicit resume; a current task the failure paused waits for
   * Resume instead. A chat whose create began and was never confirmed may hold a conversation nothing can name, so it
   * closes and is never created again; its close releases a tab its create may have opened. When the open failed in a
   * pause of its task (`pauses`), a worker's queued assignment waits while its chat may still open, and Resume's
   * recovery queues that open again (recoverSync); otherwise it is blocked, or cancelled once its task moved on. A
   * router chat whose open failed setup (`chatSpent`) is given up: it closes unless it opened, and its run records so,
   * which counts toward the planner chats a task spends in a row (spentPlannerChats). Returns whether the task is still
   * the active one on what the open was planned under, its policy included.
   */
  protected settleOpenSync(
    queueItemId: string, payload: OpenSessionPayload, task: TaskRecord | null, reason: string, at: string,
    pauses = false, chatSpent = false,
  ): boolean {
    const stillCurrent = task?.state === 'active' && this.openRevisionRejectionSync(payload, task) === null;
    const assignment = payload.purpose === 'worker' ? this.readAssignmentSync(payload.assignmentId) : null;
    const spent = chatSpent && payload.purpose === 'router';
    const run = payload.purpose === 'router'
      ? this.endRoutingRunSync(payload.routingRunId, 'failed', { error: reason, ...spent ? { chatSpent } : {} }, at)
      : undefined;
    const onInstruction = stillCurrent ||
      (run !== undefined && task?.state === 'active' && task.instructionRevision === run.input_revision);
    if (onInstruction && !(pauses && stillCurrent)) {
      this.insertQueueItem({
        queueItemId: `route:open-refused:${queueItemId}`, taskId: task!.taskId, kind: 'route', urgency: 70,
        availableAt: at, leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { reason: 'open_refused' },
        createdAt: at, updatedAt: at,
      });
    }
    const sessionId = payload.sessionId ?? assignment?.sessionId;
    const session = sessionId ? this.readSessionSync(sessionId) : null;
    if (session?.state === 'disconnected' && (spent || session.nativeLocator === PENDING_NATIVE_LOCATOR)) {
      this.closeSessionRecordSync(session, at);
    }
    if (assignment?.state === 'queued' && !(pauses && session?.state !== 'closed')) {
      assignment.state = stillCurrent ? 'blocked' : 'cancelled';
      assignment.updatedAt = at;
      this.putAssignmentSync(assignment);
    }
    return stillCurrent;
  }

  private settleRejectedQueueSync(queueItemId: string, updatedAt: string): void {
    const result = this.database.prepare(`
      UPDATE queue_items SET state='done', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
      WHERE queue_item_id=? AND state IN ('leased','done')
    `).run(updatedAt, queueItemId);
    if (Number(result.changes) !== 1) throw new Error(`queue item is not leased: ${queueItemId}`);
  }

  /** The open_session item `queueItemId`, the open its payload describes, its task, and why it is not leased. */
  private openItemSync(queueItemId: string): {
    refused: string | null; payload: OpenSessionPayload; task: TaskRecord | null;
  } {
    const { taskId, refused, payload } = this.leasedQueueItemSync(queueItemId, 'open_session');
    return {
      refused,
      payload: parse(OpenSessionPayload, payload, 'open_session payload'),
      task: taskId === null ? null : this.readTaskSync(taskId),
    };
  }

  /**
   * Why `task` may not go on with open_session `payload`, or null: it is the active task on the revisions the open
   * was planned under: its worker assignment's instruction, or its running routing run's instruction and policy. A
   * router chat's refusal ends its routing run and reaches no planner brief, so it says a policy change as the run's.
   */
  private openRevisionRejectionSync(payload: OpenSessionPayload, task: TaskRecord | null): string | null {
    if (!task) return 'dispatch task is missing';
    if (payload.purpose === 'router') {
      const run = this.runningRoutingRunSync(payload.routingRunId);
      if (!run || run.task_id !== task.taskId) return 'routing run is not active for this task';
      return this.taskRevisionRejectionSync(task, {
        taskId: run.task_id, instructionRevision: run.input_revision, policyRevision: run.policy_revision,
      }, 'the policy changed before the planner was asked');
    }
    const assignment = this.readAssignmentSync(payload.assignmentId);
    if (!assignment || assignment.taskId !== task.taskId) {
      return 'native-session open authority changed before open start';
    }
    return this.taskRevisionRejectionSync(task, {
      taskId: task.taskId, instructionRevision: assignment.instructionRevision,
    });
  }

  /** Records a reading of a turn of any kind; a worker turn also moves its queued assignment to running. */
  async updateAttempt<T extends NativeTurnRecord = AttemptRecord>(attemptId: string, update: AttemptUpdate): Promise<T> {
    validTimestamp(update.updatedAt, 'attempt updatedAt');
    return this.write(() => {
      const attempt = this.readTurnSync(attemptId);
      if (!attempt) throw new Error(`unknown attempt: ${attemptId}`);
      attempt.state = mergeAttemptState(attempt.state, update.state);
      // When the turn was first read acknowledged: the write that first makes its delivery so, by whichever reading.
      if (attempt.state.delivery === 'acknowledged') attempt.acknowledgedAt ??= update.updatedAt;
      for (const key of ['submittedAt', 'nativeTurnId', 'nativeAttemptAnchor', 'attemptStartedAtMs', 'ambiguityReason'] as const) {
        const value = update[key];
        if (value !== undefined) (attempt as unknown as Record<string, unknown>)[key] = value;
      }
      if (update.cancellation) attempt.cancellation = { ...update.cancellation };
      if (isRouterTurn(attempt)) {
        if (update.reply !== undefined) attempt.reply = update.reply;
        if (update.lost) attempt.lost = true;
        if (update.usageLimit) attempt.usageLimit = true;
        if (update.briefing) attempt.briefing = structuredClone(update.briefing);
      } else if (isSessionInputTurn(attempt)) {
        if (update.reply !== undefined) attempt.reply = update.reply;
      } else {
        if (update.resultArtifactIds) {
          attempt.resultArtifactIds = [...new Set([...attempt.resultArtifactIds, ...update.resultArtifactIds])];
        }
      }
      attempt.updatedAt = update.updatedAt;
      this.updateAttemptSync(attempt);
      const assignment = isWorkerTurn(attempt) ? this.readAssignmentSync(attempt.request.assignmentId) : null;
      if (assignment?.state === 'queued' &&
          ['running', 'unknown'].includes(attempt.state.turn)) {
        assignment.state = 'running';
        assignment.updatedAt = update.updatedAt;
        this.putAssignmentSync(assignment);
      }
      return clone(attempt);
    }) as Promise<T>;
  }

}

/** Why `session` may not take `operation` at `nativeLocator` now, or null: it is the still-unopened exact intent. */
function sessionOpenLocatorRejection(
  session: NativeSessionRecord,
  operation: 'create' | 'attach',
  nativeLocator: string,
): string | null {
  if (session.state !== 'disconnected') return 'native-session open intent changed before open start';
  if (operation === 'create') {
    if (nativeLocator !== PENDING_NATIVE_LOCATOR || session.nativeLocator !== null) {
      return session.nativeLocator === PENDING_NATIVE_LOCATOR
        ? 'native session creation outcome is unknown; refusing duplicate create'
        : 'native-session create marker is invalid';
    }
  } else if (!nativeLocator.trim() || nativeLocator === PENDING_NATIVE_LOCATOR ||
      (session.nativeLocator !== null && session.nativeLocator !== nativeLocator)) {
    return 'native-session attach locator changed before open start';
  }
  return null;
}

/**
 * The turn that takes `turn`'s request once its send made nothing: the same request and pins as `attemptId`, prepared
 * at `at` in the same session, for its step or routing run, one try more. An Ask is never passed on (its kind's
 * onMadeNothing).
 */
function unsentSuccessor(turn: NativeTurnRecord, attemptId: string, at: string): NativeTurnRecord {
  const { taskId, sessionId, transport, capacityPoolId } = turn;
  const fresh = {
    attemptId, taskId, sessionId, transport, capacityPoolId, preparedAt: at, updatedAt: at,
    retryCount: (turn.retryCount ?? 0) + 1,
  };
  if (isWorkerTurn(turn)) {
    const { request, policyRevision, deliveryFingerprint } = turn;
    return {
      ...fresh, request: { ...request, attemptId }, policyRevision, deliveryFingerprint, resultArtifactIds: [],
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' },
    };
  }
  if (!isRouterTurn(turn)) throw new Error('an Ask is not passed on');
  const { request, routingRunId, briefing } = turn;
  return {
    ...fresh, request: { ...request, attemptId }, routingRunId, ...(briefing ? { briefing } : {}),
    state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
  };
}
