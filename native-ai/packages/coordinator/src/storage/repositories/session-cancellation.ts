import { workspacePermitsTarget, type AccountParticipation } from '@native-ai/shared';
import { manifestAccountGroup } from '@native-ai/endpoint';

import type { SessionCancellationRequestResult } from '../contracts.ts';
import { RevisionConflictError } from '../errors.ts';
import { validTimestamp, validateId } from '../repository-helpers.ts';
import { HOLDS_TURN_LEASE } from '../turn-lease.ts';
import { TaskStateRepository } from './task-state.ts';

/** Durable cancellation intent, and its propagation when an account leaves a workspace. */
export class SessionCancellationRepository extends TaskStateRepository {
  async setWorkspaceAccountParticipationAndRequestCancellations(
    workspaceId: string,
    accountParticipation: AccountParticipation[],
    expectedRevision: number,
    updatedAt: string,
  ): Promise<{
    revision: number;
    accountParticipation: AccountParticipation[];
    cancellationResults: Array<{ sessionId: string; status: SessionCancellationRequestResult['status'] }>;
  }> {
    validateId(workspaceId, 'workspaceId');
    validTimestamp(updatedAt, 'workspace participation updatedAt');
    return this.write(() => {
      const changed = this.setWorkspaceAccountParticipationSync(
        workspaceId, accountParticipation, expectedRevision, updatedAt,
      );
      const sessionIds = this.activeSessionsSync(workspaceId).filter(row => workspacePermitsTarget(changed.removedAccountParticipation, {
        accountBindingId: row.account_binding_id,
        accountGroupId: manifestAccountGroup(row.provider_id, row.native_mode_id).id,
      })).map(row => row.session_id);
      return {
        revision: changed.revision,
        accountParticipation: changed.accountParticipation,
        cancellationResults: this.requestSessionCancellationsSync(sessionIds, updatedAt),
      };
    });
  }

  async revokeAccountWorkspaceAuthorityAndRequestCancellations(
    accountBindingId: string,
    updatedAt: string,
  ): Promise<{
    cancellationResults: Array<{ sessionId: string; status: SessionCancellationRequestResult['status'] }>;
  }> {
    validateId(accountBindingId, 'account binding ID');
    validTimestamp(updatedAt, 'account authority revocation updatedAt');
    return this.write(() => {
      this.revokeAccountWorkspaceAuthoritySync(accountBindingId, updatedAt);
      const sessionIds = this.activeSessionsSync()
        .filter(row => row.account_binding_id === accountBindingId).map(row => row.session_id);
      return { cancellationResults: this.requestSessionCancellationsSync(sessionIds, updatedAt) };
    });
  }

  /**
   * Requests cancellation of the turn holding `sessionId`. `expectedTurnId`, when given, is the turn the requester
   * meant: a session now held by another turn is refused, and one held by none has nothing to cancel.
   */
  async requestSessionCancellation(
    sessionId: string,
    requestedAt: string,
    expectedTurnId?: string,
  ): Promise<SessionCancellationRequestResult> {
    validTimestamp(requestedAt, 'session cancellation requestedAt');
    return this.write(() => this.requestSessionCancellationSync(sessionId, requestedAt, expectedTurnId));
  }

  /** Sessions whose turn holds a lease, optionally within one workspace. */
  private activeSessionsSync(workspaceId?: string) {
    return this.database.prepare(`
      SELECT session.session_id, session.account_binding_id, session.provider_id, session.native_mode_id FROM native_sessions AS session
      JOIN attempts ON attempts.session_id=session.session_id
      WHERE ${HOLDS_TURN_LEASE} AND (?1 IS NULL OR session.workspace_id=?1) ORDER BY session.session_id
    `).all(workspaceId ?? null) as Array<{
      session_id: string; account_binding_id: string; provider_id: string; native_mode_id: string;
    }>;
  }

  private requestSessionCancellationsSync(
    sessionIds: readonly string[],
    requestedAt: string,
  ): Array<{ sessionId: string; status: SessionCancellationRequestResult['status'] }> {
    return [...new Set(sessionIds)].sort().map((sessionId) => ({
      sessionId,
      status: this.requestSessionCancellationSync(sessionId, requestedAt).status,
    }));
  }

  protected requestSessionCancellationSync(
    sessionId: string,
    requestedAt: string,
    expectedTurnId?: string,
  ): SessionCancellationRequestResult {
    if (!this.readSessionSync(sessionId)) throw new Error(`unknown session: ${sessionId}`);
    const attempt = this.activeTurnSync(sessionId);
    if (!attempt) return { status: 'already_terminal' };
    if (expectedTurnId !== undefined && attempt.attemptId !== expectedTurnId) {
      throw new RevisionConflictError('the turn holding the session changed before cancellation was requested');
    }
    if (attempt.cancellation) {
      return { status: 'already_requested', attemptId: attempt.attemptId, taskId: attempt.taskId };
    }
    attempt.cancellation = { requestedAt, status: 'requested' };
    attempt.updatedAt = requestedAt;
    this.updateAttemptSync(attempt);
    this.insertCancellationQueueItem(
      `session:cancel:${attempt.attemptId}`, attempt.taskId, { attemptId: attempt.attemptId }, requestedAt,
    );
    return { status: 'queued', attemptId: attempt.attemptId, taskId: attempt.taskId };
  }
}
