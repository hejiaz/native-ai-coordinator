import {
  FINISHED_GOAL_STATES,
  type JobRecord,
  UNRESOLVED_JOB_STATES,
  type WorktreeRecord,
} from '@native-ai/shared';

import { RevisionConflictError } from '../errors.ts';
import { holdsTurnLease } from '../turn-lease.ts';
import { validJobTransition, validTimestamp } from '../repository-helpers.ts';
import { RoutingEvidenceRepository } from './routing-evidence.ts';
import { storedRecord, type StoredRow, validateRecordForWrite } from '../validation/persisted-records.ts';

/** Local jobs bound to their exact native attempt, and assignment worktrees. */
export class LocalExecutionRepository extends RoutingEvidenceRepository {
  async putJob(job: JobRecord): Promise<void> {
    validateRecordForWrite('jobs', job);
    return this.write(() => this.putJobSync(job));
  }

  /**
   * Atomically proves current native authority and records job intent before any process spawn. The job's connection
   * is the account binding whose turn asks for it; that turn's authority holds the account to the workspace.
   */
  async reserveAttemptJob(job: JobRecord, attemptId: string, connectionId: string, at: string): Promise<void> {
    validateRecordForWrite('jobs', job);
    return this.write(() => {
      const attempt = this.assertOngoingAttemptAuthoritySync(attemptId, at);
      if (connectionId !== this.readSessionSync(attempt.sessionId)!.requested.key.accountBindingId) {
        throw new RevisionConflictError('local job connection is not the active native turn\'s account');
      }
      const task = this.readTaskSync(attempt.taskId)!;
      if (job.state !== 'starting' || job.workspaceId !== task.workspaceId || job.taskId !== attempt.taskId ||
          job.assignmentId !== attempt.request.assignmentId || job.attemptId !== attempt.attemptId) {
        throw new RevisionConflictError('local job identity is not bound to the exact active native attempt');
      }
      const assignment = this.readAssignmentSync(attempt.request.assignmentId);
      if (!assignment || (job.worktreeId ?? null) !== (assignment.worktreeId ?? null)) {
        throw new RevisionConflictError('local job worktree is not bound to the exact active assignment');
      }
      if (this.database.prepare('SELECT 1 AS present FROM jobs WHERE job_id=?').get(job.jobId)) {
        throw new RevisionConflictError(`job already exists: ${job.jobId}`);
      }
      this.putJobSync(job);
    });
  }

  private putJobSync(job: JobRecord): void {
    const existingRow = this.database.prepare(
      'SELECT workspace_id, owner_instance_id, state, payload_json, updated_at FROM jobs WHERE job_id=?',
    ).get(job.jobId) as {
      workspace_id: string; owner_instance_id: string; state: JobRecord['state']; payload_json: string; updated_at: string;
    } | undefined;
    if (existingRow) {
      if (existingRow.workspace_id !== job.workspaceId) throw new Error('job workspace binding is immutable');
      if (Date.parse(job.updatedAt) < Date.parse(existingRow.updated_at)) throw new RevisionConflictError('stale job update');
      if (existingRow.owner_instance_id !== job.ownerInstanceId) {
        const prior = job.reconciliation?.priorOwnerInstanceId;
        if (job.state !== 'orphaned' || prior !== existingRow.owner_instance_id) {
          throw new Error('job update is owned by another coordinator instance');
        }
      }
      if (!validJobTransition(existingRow.state, job.state)) {
        throw new Error(`invalid job state transition: ${existingRow.state} -> ${job.state}`);
      }
    }
    this.database.prepare(`
      INSERT INTO jobs(job_id, workspace_id, owner_instance_id, state, timeout_ms, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET owner_instance_id=excluded.owner_instance_id, state=excluded.state,
        payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `).run(
      job.jobId, job.workspaceId, job.ownerInstanceId, job.state, job.timeoutMs,
      JSON.stringify(job), job.createdAt, job.updatedAt,
    );
  }

  async readJob(jobId: string): Promise<JobRecord | null> {
    return this.readPayload<JobRecord>('jobs', 'job_id', jobId);
  }

  async listJobs(workspaceId: string): Promise<JobRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM jobs WHERE workspace_id=? ORDER BY created_at, job_id',
    ).all(workspaceId) as StoredRow[]).map((row) => storedRecord<JobRecord>(row.payload_json, 'jobs'));
  }

  /** Records one bounded terminal job signal; it wakes only its exact task, once the turn that started it ended. */
  async recordTerminalJobEvent(jobId: string, observedAt: string): Promise<boolean> {
    validTimestamp(observedAt, 'job result observedAt');
    return this.write(() => {
      const job = this.readPayload<JobRecord>('jobs', 'job_id', jobId);
      if (!job) throw new Error(`unknown job: ${jobId}`);
      if (UNRESOLVED_JOB_STATES.includes(job.state)) {
        throw new RevisionConflictError(`job is ${job.state}, not terminal`);
      }
      if (!job.taskId) return false;
      if (Boolean(job.assignmentId) !== Boolean(job.attemptId)) {
        throw new RevisionConflictError('job result has a partial originating-attempt binding');
      }
      const attempt = job.attemptId ? this.readAttemptSync(job.attemptId) : null;
      if (job.assignmentId && job.attemptId) {
        const assignment = this.readAssignmentSync(job.assignmentId);
        if (!assignment || !attempt || assignment.taskId !== job.taskId ||
            attempt.taskId !== job.taskId || attempt.request.assignmentId !== job.assignmentId) {
          throw new RevisionConflictError('job result is not bound to its exact originating attempt');
        }
      }
      // The turn that started the job reads its status itself while it runs, and that turn's outcome asks the planner.
      const startingTurnRuns = attempt !== null && holdsTurnLease(attempt.state);
      const eventId = `job-result:${job.jobId}`;
      if (this.database.prepare('SELECT 1 AS present FROM events WHERE event_id=?').get(eventId)) return false;
      this.insertEvent({
        eventId,
        taskId: job.taskId,
        source: 'local_job',
        correlationId: eventId,
        type: 'local_job_result',
        payload: {
          jobId: job.jobId,
          ...(job.assignmentId ? { assignmentId: job.assignmentId } : {}),
          ...(job.attemptId ? { attemptId: job.attemptId } : {}),
          state: job.state,
          ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
          ...(job.signal !== undefined ? { signal: job.signal } : {}),
          ...(job.error ? { error: job.error } : {}),
          stdoutTruncated: job.stdoutTruncated,
          stderrTruncated: job.stderrTruncated,
        },
        receivedAt: observedAt,
        ...(startingTurnRuns ? { handledAt: observedAt } : {}),
      });
      const task = this.readTaskSync(job.taskId);
      if (!startingTurnRuns && task && !FINISHED_GOAL_STATES.has(task.state)) {
        this.insertQueueItem({
          queueItemId: `job-result-route:${job.jobId}`,
          taskId: job.taskId,
          kind: 'route',
          urgency: 75,
          availableAt: observedAt,
          leaseOwner: null,
          leaseExpiresAt: null,
          state: 'ready',
          payload: {
            reason: 'local_job_result', jobId: job.jobId,
            ...(job.attemptId ? { attemptId: job.attemptId } : {}),
          },
          createdAt: observedAt,
          updatedAt: observedAt,
        });
      }
      return true;
    });
  }

  async putWorktree(worktree: WorktreeRecord): Promise<void> {
    validateRecordForWrite('worktrees', worktree);
    return this.write(() => this.upsertWorktreeSync(worktree));
  }

  /**
   * Writes `worktree` only while its stored state is still `from`, in one commit, and says whether it did: of two
   * operations that read the same copy, only the first to move it goes on.
   */
  async moveWorktree(from: WorktreeRecord['state'], worktree: WorktreeRecord): Promise<boolean> {
    validateRecordForWrite('worktrees', worktree);
    return this.write(() => {
      const stored = this.database.prepare('SELECT state FROM worktrees WHERE worktree_id=?')
        .get(worktree.worktreeId) as { state: string } | undefined;
      if (stored?.state !== from) return false;
      this.upsertWorktreeSync(worktree);
      return true;
    });
  }

  /** Atomically makes one pre-open assignment use one exact worktree. */
  async bindAssignmentWorktree(worktree: WorktreeRecord): Promise<void> {
    validateRecordForWrite('worktrees', worktree);
    return this.write(() => {
      const assignment = this.readAssignmentSync(worktree.assignmentId);
      if (!assignment) throw new Error(`unknown assignment: ${worktree.assignmentId}`);
      const task = this.readTaskSync(assignment.taskId);
      if (!task || task.workspaceId !== worktree.workspaceId) {
        throw new Error('worktree assignment is not in the exact workspace');
      }
      if (assignment.sessionId !== null || assignment.state !== 'queued') {
        throw new Error('worktree must be bound before the assignment session opens');
      }
      if (assignment.worktreeId && assignment.worktreeId !== worktree.worktreeId) {
        throw new Error('assignment is already bound to another worktree');
      }
      const occupied = this.database.prepare(
        "SELECT worktree_id FROM worktrees WHERE assignment_id=? AND state!='removed' AND worktree_id!=?",
      ).get(worktree.assignmentId, worktree.worktreeId);
      if (occupied) throw new Error('assignment already has an active worktree');
      this.upsertWorktreeSync(worktree);
      this.putAssignmentSync({ ...assignment, worktreeId: worktree.worktreeId, updatedAt: worktree.updatedAt });
    });
  }

  async listWorktrees(workspaceId: string): Promise<WorktreeRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM worktrees WHERE workspace_id=? ORDER BY created_at, worktree_id',
    ).all(workspaceId) as StoredRow[]).map((row) => storedRecord<WorktreeRecord>(row.payload_json, 'worktrees'));
  }

  private upsertWorktreeSync(worktree: WorktreeRecord): void {
    this.database.prepare(`
      INSERT INTO worktrees(worktree_id, workspace_id, assignment_id, baseline_commit, state, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worktree_id) DO UPDATE SET state=excluded.state, payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `).run(
      worktree.worktreeId, worktree.workspaceId, worktree.assignmentId, worktree.baselineCommit,
      worktree.state, JSON.stringify(worktree), worktree.createdAt, worktree.updatedAt,
    );
  }
}
