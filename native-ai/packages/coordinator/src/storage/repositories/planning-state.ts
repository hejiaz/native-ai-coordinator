import type { AssignmentRecord, SubscriptionResourceRecord, SubscriptionResourceEvidence } from '@native-ai/shared';
import type { QueueItemRecord } from '../contracts.ts';

import { assertRevision, RevisionConflictError } from '../errors.ts';
import { validateRecordForWrite } from '../validation/persisted-records.ts';
import { QueueRepository } from './queue.ts';

export interface SubscriptionResourceSnapshot {
  revision: number;
  records: SubscriptionResourceRecord[];
}

export class PlanningStateRepository extends QueueRepository {
  async putPlannedAssignmentAndEnqueue(
    assignment: AssignmentRecord,
    queueItem: QueueItemRecord,
  ): Promise<void> {
    validateRecordForWrite('assignments', assignment);
    if (queueItem.taskId !== assignment.taskId || queueItem.kind !== 'open_session') {
      throw new Error('assignment and open-session queue identity do not match');
    }
    return this.write(() => {
      this.putAssignmentSync(assignment);
      this.insertQueueItem(queueItem);
    });
  }

  /** Saves allowance evidence and returns it as every read projects it, with the surfaces it covers now. */
  async saveSubscriptionResource(
    record: SubscriptionResourceEvidence,
    expectedRevision: number,
    expectedSnapshotRevision?: number,
  ): Promise<SubscriptionResourceRecord> {
    return this.write(() => this.saveSubscriptionResourceSync(
      record, expectedRevision, expectedSnapshotRevision,
    ));
  }

  private saveSubscriptionResourceSync(
    record: SubscriptionResourceEvidence,
    expectedRevision: number,
    expectedSnapshotRevision?: number,
  ): SubscriptionResourceRecord {
    validateRecordForWrite('subscription_resources', record);
    const projected = this.projectSubscriptionResourceSync(record);
    const matching = this.database.prepare(`
        SELECT resource_id, provider_id, quota_scope_id, quota_pool_id, revision FROM subscription_resources
        WHERE resource_id=? OR (provider_id=? AND quota_scope_id=? AND quota_pool_id=?)
      `).all(record.resourceId, record.providerId, record.quotaScopeId, record.quotaPoolId) as Array<{
        resource_id: string; provider_id: string; quota_scope_id: string; quota_pool_id: string; revision: number;
      }>;
    if (matching.some(row => row.resource_id === record.resourceId && (row.provider_id !== record.providerId ||
      row.quota_scope_id !== record.quotaScopeId || row.quota_pool_id !== record.quotaPoolId))) {
      throw new RevisionConflictError('resource identity belongs to another quota scope or pool');
    }
    const existing = matching.find(row => row.provider_id === record.providerId &&
      row.quota_scope_id === record.quotaScopeId && row.quota_pool_id === record.quotaPoolId);
    const currentRevision = existing?.revision ?? 0;
    const snapshotRevision = this.subscriptionResourceRevisionSync();
    if (expectedSnapshotRevision !== undefined && snapshotRevision !== expectedSnapshotRevision) {
      throw new RevisionConflictError(
        `subscription resource snapshot conflict: expected ${expectedSnapshotRevision}, current ${snapshotRevision}`,
      );
    }
    assertRevision('subscription resource', currentRevision, expectedRevision, record.revision);
    if (existing && existing.resource_id !== record.resourceId) {
      throw new RevisionConflictError('subscription resource identity changed for the same quota scope and pool');
    }
    this.database.prepare(`
        INSERT INTO subscription_resources(
          resource_id, provider_id, account_binding_id, quota_scope_id, quota_pool_id, revision, state,
          payload_json, observed_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(resource_id) DO UPDATE SET account_binding_id=excluded.account_binding_id,
          revision=excluded.revision, state=excluded.state,
          payload_json=excluded.payload_json, observed_at=excluded.observed_at, expires_at=excluded.expires_at
    `).run(
      record.resourceId, record.providerId, record.accountBindingId, record.quotaScopeId, record.quotaPoolId,
      record.revision, record.state, JSON.stringify(record), record.observedAt, record.expiresAt ?? null,
    );
    this.database.prepare(
      "UPDATE state_revisions SET revision=revision+1 WHERE name='subscription_resources'",
    ).run();
    return projected;
  }

  async subscriptionResourceRevision(): Promise<number> {
    this.assertOpen();
    return this.subscriptionResourceRevisionSync();
  }

  async readSubscriptionResource(resourceId: string): Promise<SubscriptionResourceRecord | null> {
    const evidence = this.readPayload<SubscriptionResourceEvidence>('subscription_resources', 'resource_id', resourceId);
    return evidence ? this.projectSubscriptionResourceSync(evidence) : null;
  }

  async listSubscriptionResources(): Promise<SubscriptionResourceRecord[]> {
    this.assertOpen();
    return this.listSubscriptionResourcesSync();
  }

  async readSubscriptionResourceSnapshot(): Promise<SubscriptionResourceSnapshot> {
    this.assertOpen();
    const revision = this.subscriptionResourceRevisionSync();
    return { revision, records: this.listSubscriptionResourcesSync() };
  }
}
