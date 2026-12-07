import {
  FINISHED_GOAL_STATES,
  type ArtifactRef,
  type AssignmentRecord,
  type EventRecord,
  type GrantRecord,
  type InstructionRecord,
  type OutcomeRecord,
  type TaskRecord,
} from '@native-ai/shared';

import type { QueueItemRecord } from '../contracts.ts';
import { validTimestamp } from '../repository-helpers.ts';
import {
  storedRecord,
  type StoredRow,
  validateGrantRecord,
  validateRecordForWrite,
} from '../validation/persisted-records.ts';
import { SessionCancellationRepository } from './session-cancellation.ts';

/** Durable artifact publication and outcome recording. */
export class ArtifactOutcomeRepository extends SessionCancellationRepository {
  async putArtifact(taskId: string, artifact: ArtifactRef, updatedAt: string): Promise<void> {
    validateRecordForWrite('artifacts', artifact);
    validTimestamp(updatedAt, 'artifact updatedAt');
    return this.write(() => this.putArtifactSync(taskId, artifact, updatedAt));
  }

  /** Records exact user-selected file revisions and the instruction that makes them current in one commit. */
  async appendInstructionWithArtifacts(
    task: TaskRecord,
    expectedRevision: number,
    instruction: InstructionRecord,
    event: EventRecord,
    routeItem: QueueItemRecord,
    artifacts: readonly ArtifactRef[],
  ): Promise<void> {
    for (const artifact of artifacts) validateRecordForWrite('artifacts', artifact);
    return this.write(() => {
      for (const artifact of artifacts) this.putArtifactSync(task.taskId, artifact, task.updatedAt);
      this.appendInstructionSync(task, expectedRevision, instruction, event, routeItem);
    });
  }

  /** Records a file a running native turn wrote or published, with its event; the turn's outcome wakes routing. */
  async recordNativeWrite(
    taskId: string,
    artifact: ArtifactRef,
    event: EventRecord,
    updatedAt: string,
  ): Promise<void> {
    validateRecordForWrite('artifacts', artifact);
    validTimestamp(updatedAt, 'native write updatedAt');
    if (event.taskId !== taskId ||
        event.type !== (artifact.readiness === 'ready' ? 'native_file_published' : 'native_file_write')) {
      throw new Error('native write event does not match its artifact task');
    }
    return this.write(() => {
      this.putArtifactSync(taskId, artifact, updatedAt);
      this.insertEvent(event);
    });
  }

  protected putArtifactSync(taskId: string, artifact: ArtifactRef, updatedAt: string): void {
    const { workspaceId, revisionHash } = artifact;
    const existingRow = this.database.prepare(
      'SELECT task_id, assignment_id, workspace_id, readiness, revision_hash, payload_json FROM artifacts WHERE artifact_id=?',
    ).get(artifact.artifactId) as {
      task_id: string; assignment_id: string | null; workspace_id: string; readiness: string;
      revision_hash: string | null; payload_json: string;
    } | undefined;
    if (existingRow) {
      const existing = storedRecord<ArtifactRef>(existingRow.payload_json, 'artifacts');
      if (existingRow.task_id !== taskId || existingRow.workspace_id !== workspaceId ||
          existingRow.assignment_id !== (artifact.producerAssignmentId ?? null) ||
          existing.producerAttemptId !== artifact.producerAttemptId ||
          existing.producerAssignmentId !== artifact.producerAssignmentId ||
          existing.relativePath !== artifact.relativePath ||
          existing.derivedFromArtifactId !== artifact.derivedFromArtifactId ||
          (existingRow.readiness === 'ready' && existingRow.revision_hash !== (revisionHash ?? null))) {
        throw new Error('artifact immutable identity or ready revision changed');
      }
    }
    // A revision being written or ready is the current one at its path: every earlier revision there is superseded,
    // one found missing included.
    if (artifact.readiness === 'writing' || artifact.readiness === 'ready') {
      const priorRows = this.database.prepare(`
        SELECT artifact_id, payload_json FROM artifacts
        WHERE task_id=? AND workspace_id=? AND artifact_id!=? AND readiness!='superseded'
          AND json_extract(payload_json, '$.relativePath')=?
      `).all(taskId, workspaceId, artifact.artifactId, artifact.relativePath) as Array<{
        artifact_id: string; payload_json: string;
      }>;
      for (const row of priorRows) this.setReadinessSync(row.artifact_id, row.payload_json, 'superseded', updatedAt);
    }
    this.database.prepare(`
      INSERT INTO artifacts(artifact_id, task_id, assignment_id, workspace_id, readiness, revision_hash, payload_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(artifact_id) DO UPDATE SET readiness=excluded.readiness, revision_hash=excluded.revision_hash,
        payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `).run(
      artifact.artifactId, taskId, artifact.producerAssignmentId ?? null, workspaceId,
      artifact.readiness, revisionHash ?? null, JSON.stringify(artifact), updatedAt,
    );
  }

  /**
   * A task's own artifacts and the ones in its workspace it names as required inputs, which another task recorded; with
   * `own`, only the ones the task recorded itself.
   */
  async listArtifacts(taskId: string, own = false): Promise<ArtifactRef[]> {
    this.assertOpen();
    if (own) {
      return (this.database.prepare('SELECT * FROM artifacts WHERE task_id=? ORDER BY artifact_id').all(taskId) as StoredRow[])
        .map((row) => storedRecord<ArtifactRef>(row.payload_json, 'artifacts'));
    }
    return (this.database.prepare(`
      SELECT * FROM artifacts WHERE task_id=?
      UNION
      SELECT artifacts.* FROM tasks
        JOIN json_each(tasks.payload_json, '$.constraints.requiredArtifactIds') AS required
        JOIN artifacts ON artifacts.artifact_id=required.value AND artifacts.workspace_id=tasks.workspace_id
        WHERE tasks.task_id=?
      ORDER BY artifact_id
    `).all(taskId, taskId) as StoredRow[])
      .map((row) => storedRecord<ArtifactRef>(row.payload_json, 'artifacts'));
  }

  async listArtifactsByWorkspace(workspaceId: string): Promise<ArtifactRef[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM artifacts WHERE workspace_id=? ORDER BY artifact_id',
    ).all(workspaceId) as StoredRow[])
      .map((row) => storedRecord<ArtifactRef>(row.payload_json, 'artifacts'));
  }

  async listArtifactsBySession(sessionId: string): Promise<ArtifactRef[]> {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT artifact.* FROM artifacts AS artifact
      JOIN assignments AS assignment ON assignment.assignment_id=artifact.assignment_id
      WHERE assignment.session_id=? ORDER BY artifact.artifact_id
    `).all(sessionId) as StoredRow[])
      .map((row) => storedRecord<ArtifactRef>(row.payload_json, 'artifacts'));
  }

  async completeArtifactTransfer(
    taskId: string,
    artifact: ArtifactRef,
    revokedGrant: GrantRecord,
    updatedAt: string,
  ): Promise<void> {
    validateRecordForWrite('artifacts', artifact);
    validateGrantRecord(revokedGrant);
    validTimestamp(updatedAt, 'artifact transfer updatedAt');
    return this.write(() => {
      const task = this.readTaskSync(taskId);
      if (!task || task.workspaceId !== artifact.workspaceId) {
        throw new Error('transferred artifact is not bound to its destination task workspace');
      }
      this.putArtifactSync(taskId, artifact, updatedAt);
      this.putGrantSync(revokedGrant);
    });
  }

  async readArtifact(artifactId: string): Promise<ArtifactRef | null> {
    return this.readPayload<ArtifactRef>('artifacts', 'artifact_id', artifactId);
  }

  async markArtifactsUnavailable(workspaceId: string, artifactIds: readonly string[], updatedAt: string): Promise<void> {
    validTimestamp(updatedAt, 'artifact deletion updatedAt');
    return this.write(() => {
      for (const artifactId of [...new Set(artifactIds)]) {
        const row = this.database.prepare(
          'SELECT workspace_id, payload_json FROM artifacts WHERE artifact_id=?',
        ).get(artifactId) as { workspace_id: string; payload_json: string } | undefined;
        if (!row || row.workspace_id !== workspaceId) throw new Error(`artifact is not bound to workspace: ${artifactId}`);
        this.setReadinessSync(artifactId, row.payload_json, 'unavailable', updatedAt);
      }
    });
  }

  private setReadinessSync(
    artifactId: string, payloadJson: string, readiness: 'superseded' | 'unavailable', updatedAt: string,
  ): void {
    const artifact = storedRecord<ArtifactRef>(payloadJson, 'artifacts');
    artifact.readiness = readiness;
    this.database.prepare(`
      UPDATE artifacts SET readiness=?, payload_json=?, updated_at=? WHERE artifact_id=?
    `).run(readiness, JSON.stringify(artifact), updatedAt, artifactId);
  }

  async recordOutcome(
    outcome: Omit<OutcomeRecord, 'disposition'>,
    assignment: AssignmentRecord,
    routeItem?: QueueItemRecord,
  ): Promise<void> {
    return this.write(() => this.recordOutcomeSync(outcome, assignment, routeItem));
  }

  /**
   * Records `outcome`, the one outcome of its attempt, with its assignment's terminal state, and queues `routeItem`
   * while the outcome is news to the task's planner.
   */
  protected recordOutcomeSync(
    outcome: Omit<OutcomeRecord, 'disposition'>,
    assignment: AssignmentRecord,
    routeItem?: QueueItemRecord,
  ): void {
    validateRecordForWrite('assignments', assignment);
    if (assignment.assignmentId !== outcome.assignmentId) {
      throw new Error('outcome is not bound to its terminal assignment');
    }
    const existing = this.database.prepare(
      'SELECT payload_json FROM outcomes WHERE attempt_id=?',
    ).get(outcome.attemptId) as { payload_json: string } | undefined;
    if (existing) {
      const persisted = storedRecord<OutcomeRecord>(existing.payload_json, 'outcomes');
      const replayed: OutcomeRecord = { ...outcome, disposition: persisted.disposition };
      if (JSON.stringify(persisted) !== JSON.stringify(replayed)) {
        throw new Error('outcome evidence conflicts with the immutable attempt outcome');
      }
      return;
    }
    const attempt = this.database.prepare(
      'SELECT assignment_id FROM attempts WHERE attempt_id=?',
    ).get(outcome.attemptId) as { assignment_id: string } | undefined;
    if (!attempt || attempt.assignment_id !== assignment.assignmentId) {
      throw new Error('outcome attempt is not bound to its assignment');
    }
    const task = this.readTaskSync(assignment.taskId);
    if (!task) throw new Error(`unknown task: ${assignment.taskId}`);
    const recordedOutcome: OutcomeRecord = {
      ...outcome,
      disposition: outcomeDisposition(task, outcome),
    };
    validateRecordForWrite('outcomes', recordedOutcome);
    this.putAssignmentSync(assignment);
    this.database.prepare(`
      INSERT INTO outcomes(outcome_id, assignment_id, attempt_id, instruction_revision, payload_json, observed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      recordedOutcome.outcomeId, recordedOutcome.assignmentId, recordedOutcome.attemptId,
      recordedOutcome.instructionRevision, JSON.stringify(recordedOutcome), recordedOutcome.observedAt,
    );
    const { failureClassification: refused } = outcome;
    if (refused === 'safety_refusal' && task.instructionRevision === outcome.instructionRevision) {
      this.pauseHandledSync(task, `${refused}:${outcome.outcomeId}`, refused, {
        attemptId: outcome.attemptId, detail: `the native product refused it for safety: ${outcome.conciseFinding}`,
      }, outcome.observedAt);
    }
    // A current outcome is news to the planner. A superseded one wakes it only while the task holds an event its planner
    // was never shown, such as the instruction whose own route found this turn under way and waited on it.
    const current = task.instructionRevision === recordedOutcome.instructionRevision;
    const unshown = () => this.database.prepare('SELECT 1 FROM events WHERE task_id=? AND handled_at IS NULL')
      .get(task.taskId) !== undefined;
    if (routeItem && task.state === 'active' && (current || unshown())) {
      this.insertQueueItem(routeItem);
      this.insertEvent(outcomeWake(recordedOutcome, assignment.taskId, routeItem));
    }
  }

  async hasOutcomeForAttempt(attemptId: string): Promise<boolean> {
    this.assertOpen();
    return this.database.prepare('SELECT 1 FROM outcomes WHERE attempt_id=?').get(attemptId) !== undefined;
  }

  async listOutcomes(taskId: string): Promise<OutcomeRecord[]> {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT o.* FROM outcomes o JOIN assignments a ON a.assignment_id=o.assignment_id
      WHERE a.task_id=? ORDER BY o.observed_at, o.outcome_id
    `).all(taskId) as StoredRow[]).map((row) => storedRecord<OutcomeRecord>(row.payload_json, 'outcomes'));
  }
}

/**
 * The unhandled event that wakes routing for `outcome`, under its route's reason. The outcome record keeps the fact;
 * the event carries it into the next planner turn when the route finds the task's routing run already open.
 */
function outcomeWake(outcome: OutcomeRecord, taskId: string, routeItem: QueueItemRecord): EventRecord {
  const eventId = `outcome:${outcome.outcomeId}`;
  return {
    eventId, taskId, source: 'coordinator', correlationId: eventId, type: routeItem.payload.reason as string,
    payload: { outcomeId: outcome.outcomeId }, receivedAt: outcome.observedAt,
  };
}

function outcomeDisposition(
  task: TaskRecord,
  outcome: Pick<OutcomeRecord, 'instructionRevision'>,
): NonNullable<OutcomeRecord['disposition']> {
  if (FINISHED_GOAL_STATES.has(task.state)) return 'late';
  return outcome.instructionRevision !== task.instructionRevision ? 'superseded' : 'incorporated';
}
