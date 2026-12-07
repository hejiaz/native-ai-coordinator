import { PROVIDER_MANIFEST } from '@native-ai/endpoint';
import {
  AccountObservation,
  applyRefreshReplies,
  listedModels,
  MODEL_NOTES_LIMITS,
  ModelNotes,
  parse,
  RefreshSources,
  type AccountBindingRecord,
  type AccountObservationRecord,
  type GrantRecord,
  type SubscriptionAccountRecord,
  type JobTemplateRecord,
  type ModelNotesRefresh,
  type RefreshReply,
  type WorkspaceRecord, type AccountParticipation, workspacePermitsTarget,
} from '@native-ai/shared';
import {
  accountKindConflicts,
  PolicyValidationError,
  resolveEligibility,
  validatePolicy,
  type UserPolicy,
} from '@native-ai/policy';

import type {
  DispatchConfirmationRecord,
  PolicyPreview,
  VersionedModelNotes,
  VersionedPolicy,
  WorkspaceDeletionPreview,
} from '../contracts.ts';
import { CoordinatorDatabaseOwner } from '../owner.ts';
import { parseStoredJson } from '../validation/persisted-records.ts';
import { assertRevision, RevisionConflictError } from '../errors.ts';
import {
  participationRevision,
  validTimestamp,
  validateId,
} from '../repository-helpers.ts';
import {
  GRANT_COLUMNS,
  storedGrant,
  storedObservation,
  storedRecord,
  type StoredGrantRow,
  type StoredObservationRow,
  type StoredRow,
  validateGrantRecord,
  validateRecordForWrite,
} from '../validation/persisted-records.ts';
import { deletionScope } from '../workspace-owned-records.ts';

export class ConfigurationRepository extends CoordinatorDatabaseOwner {
  /** A relation exists only after the account-holder names the exact native bindings sharing a subscription. */
  async saveSubscriptionAccount(record: SubscriptionAccountRecord): Promise<SubscriptionAccountRecord> {
    validateRecordForWrite('subscription_accounts', record);
    return this.write(() => {
      const current = this.subscriptionAccountsSync();
      const members = record.accountBindingIds.toSorted();
      this.assertSubscriptionMembers(record, current);
      const existing = current.find(account => account.subscriptionAccountId === record.subscriptionAccountId);
      if (existing) return existing;
      const saved = { ...record, accountBindingIds: members };
      this.database.prepare('INSERT INTO subscription_accounts(subscription_account_id, payload_json) VALUES (?, ?)')
        .run(saved.subscriptionAccountId, JSON.stringify(saved));
      this.invalidateMemberResourcesSync(members);
      return structuredClone(saved);
    });
  }

  async listSubscriptionAccounts(): Promise<SubscriptionAccountRecord[]> {
    this.assertOpen();
    return this.subscriptionAccountsSync();
  }

  async removeSubscriptionAccount(subscriptionAccountId: string): Promise<boolean> {
    validateId(subscriptionAccountId, 'subscriptionAccountId');
    return this.write(() => this.removeSubscriptionAccountSync(subscriptionAccountId));
  }

  private removeSubscriptionAccountSync(id: string): boolean {
    const account = this.readPayload<SubscriptionAccountRecord>('subscription_accounts', 'subscription_account_id', id);
    if (!account) return false;
    this.database.prepare('DELETE FROM subscription_accounts WHERE subscription_account_id=?').run(id);
    this.invalidateMemberResourcesSync(account.accountBindingIds);
    return true;
  }

  /** Old singleton/shared readings must not be carried into a newly declared subscription relation. */
  private invalidateMemberResourcesSync(accountBindingIds: readonly string[]): void {
    let changed = false;
    const remove = this.database.prepare('DELETE FROM subscription_resources WHERE account_binding_id=?');
    for (const id of accountBindingIds) changed = Number(remove.run(id).changes) > 0 || changed;
    if (changed) this.database.prepare("UPDATE state_revisions SET revision=revision+1 WHERE name='subscription_resources'").run();
  }

  /** The policy at `revision`, by default the latest one. */
  async readPolicy(revision?: number): Promise<VersionedPolicy | null> {
    this.assertOpen();
    return this.readPolicySync(revision);
  }

  async previewPolicy(raw: unknown, expectedRevision?: number): Promise<PolicyPreview> {
    const policy = validatePolicy(raw);
    const current = await this.readPolicy();
    const currentRevision = current?.revision ?? 0;
    if (expectedRevision !== undefined) assertRevision('policy', currentRevision, expectedRevision);
    const conflicts = this.accountConflicts(policy);
    const eligibility = resolveEligibility({ targets: this.currentTargetsSync(), policy });
    return {
      currentRevision,
      nextRevision: currentRevision + 1,
      policy,
      eligibleTargetIds: eligibility.eligible.map((target) => target.targetId),
      errors: conflicts,
    };
  }

  async savePolicy(raw: unknown, expectedRevision: number, createdAt = new Date().toISOString()): Promise<VersionedPolicy> {
    const policy = validatePolicy(raw);
    validTimestamp(createdAt, 'policy createdAt');
    return this.write(() => {
      const [conflict] = this.accountConflicts(policy);
      if (conflict) throw new PolicyValidationError(conflict);
      const currentRevision = this.latestRevision('policy_revisions');
      assertRevision('policy', currentRevision, expectedRevision);
      const revision = currentRevision + 1;
      this.database.prepare(
        'INSERT INTO policy_revisions(revision, payload_json, created_at) VALUES (?, ?, ?)',
      ).run(revision, JSON.stringify(policy), createdAt);
      // A dispatch proposal still waiting on its decision was planned under the policy this one replaces, so its step
      // cannot be sent: the proposal expires, and the planner's next brief says so of its step, as of a declined one.
      for (const row of this.database.prepare(`
        SELECT payload_json FROM approvals WHERE decision='pending' AND json_extract(payload_json, '$.kind')='dispatch'
      `).all() as Array<{ payload_json: string }>) {
        const proposal = storedRecord<DispatchConfirmationRecord>(row.payload_json, 'approvals');
        this.writeApprovalSync({
          ...proposal, decision: 'expired', decidedAt: createdAt,
          invalidation: { reason: 'superseded by a newer policy', at: createdAt },
        }, createdAt);
        const eventId = `dispatch-confirmation-decision:${proposal.approvalId}`;
        this.insertEvent({
          eventId, taskId: proposal.taskId, source: 'coordinator', correlationId: eventId,
          type: 'dispatch_confirmation_decision', payload: { approvalId: proposal.approvalId, decision: 'expired' },
          receivedAt: createdAt,
        });
      }
      return { revision, policy, createdAt };
    });
  }

  async readModelNotes(): Promise<VersionedModelNotes> {
    this.assertOpen();
    return this.readModelNotesRevision();
  }

  async saveModelNotes(raw: unknown, expectedRevision: number, createdAt = new Date().toISOString()): Promise<VersionedModelNotes> {
    const notes = parse(ModelNotes, structuredClone(raw), 'model notes');
    validTimestamp(createdAt, 'model notes createdAt');
    return this.write(() => this.insertModelNotes(notes, expectedRevision, null, createdAt));
  }

  /**
   * Restores the notes as they were before the latest change, as a new revision. Undoing an undo continues further
   * back, down to the shipped seed.
   */
  async undoModelNotes(expectedRevision: number, createdAt = new Date().toISOString()): Promise<VersionedModelNotes> {
    validTimestamp(createdAt, 'model notes createdAt');
    return this.write(() => {
      const current = this.database.prepare(
        'SELECT revision, restores_revision FROM model_notes_revisions ORDER BY revision DESC LIMIT 1',
      ).get() as { revision: number; restores_revision: number | null } | undefined;
      const target = current ? (current.restores_revision ?? current.revision) - 1 : -1;
      if (target < 0) throw new Error('there is nothing to undo in the model notes');
      return this.insertModelNotes(this.readModelNotesRevision(target).notes, expectedRevision, target, createdAt);
    });
  }

  async readModelNotesRefresh(): Promise<ModelNotesRefresh | null> {
    this.assertOpen();
    const row = this.database.prepare(
      'SELECT * FROM model_notes_refreshes ORDER BY started_at DESC, rowid DESC LIMIT 1',
    ).get() as ModelNotesRefreshRow | undefined;
    return row ? {
      taskId: row.task_id,
      startedAt: row.started_at,
      state: row.state,
      ...row.detail !== null && { detail: row.detail },
      ...row.applied_revision !== null && { appliedRevision: row.applied_revision },
      ...row.sources_json !== null && {
        sources: parse(RefreshSources, parseStoredJson(row.sources_json), 'model notes refresh sources'),
      },
      ...row.finished_at !== null && { finishedAt: row.finished_at },
    } : null;
  }

  /** Records the task that runs a refresh. Only one refresh runs at a time. */
  async beginModelNotesRefresh(taskId: string, startedAt: string): Promise<void> {
    validateId(taskId, 'refresh task id');
    validTimestamp(startedAt, 'refresh startedAt');
    await this.write(() => {
      this.assertNoRunningModelNotesRefresh();
      this.database.prepare(
        "INSERT INTO model_notes_refreshes(task_id, started_at, state) VALUES (?, ?, 'running')",
      ).run(taskId, startedAt);
    });
  }

  assertNoRunningModelNotesRefresh(): void {
    this.assertOpen();
    if (this.database.prepare("SELECT 1 FROM model_notes_refreshes WHERE state='running'").get()) {
      throw new Error('a model notes refresh is already running');
    }
  }

  /**
   * Merges a refresh's replies, in order, into the current notes as one new revision and marks the refresh applied with
   * the page each fact cited and why it left out each `refused` entry, in one transaction. Returns null when the refresh is no longer running, so a refresh is
   * applied at most once.
   */
  async applyModelNotesRefresh(
    taskId: string,
    replies: readonly RefreshReply[],
    at: string,
    refused: readonly string[] = [],
  ): Promise<VersionedModelNotes | null> {
    validTimestamp(at, 'refresh finishedAt');
    return this.write(() => {
      if (!this.runningModelNotesRefresh(taskId)) return null;
      const current = this.readModelNotesRevision();
      const leftOut = [...refused];
      const applied = applyRefreshReplies(current.notes, replies, at, leftOut);
      const merged = parse(ModelNotes, applied.notes, 'model notes');
      const sources = parse(RefreshSources, applied.sources, 'refresh reply sources');
      const saved = this.insertModelNotes(merged, current.revision, null, at);
      this.database.prepare(
        "UPDATE model_notes_refreshes SET state='applied', applied_revision=?, sources_json=?, detail=?, finished_at=? " +
        'WHERE task_id=?',
      ).run(saved.revision, JSON.stringify(sources), leftOut.length ? leftOut.join('; ').slice(0, MODEL_NOTES_LIMITS.text) : null, at, taskId);
      return saved;
    });
  }

  /** Marks a running refresh failed; the notes are untouched. */
  async failModelNotesRefresh(taskId: string, detail: string, at: string): Promise<void> {
    validTimestamp(at, 'refresh finishedAt');
    await this.write(() => {
      this.database.prepare(
        "UPDATE model_notes_refreshes SET state='failed', detail=?, finished_at=? WHERE task_id=? AND state='running'",
      ).run(detail.slice(0, MODEL_NOTES_LIMITS.text), at, taskId);
    });
  }

  private runningModelNotesRefresh(taskId: string): boolean {
    return Boolean(this.database.prepare(
      "SELECT 1 FROM model_notes_refreshes WHERE task_id=? AND state='running'",
    ).get(taskId));
  }

  private insertModelNotes(
    notes: ModelNotes,
    expectedRevision: number,
    restoresRevision: number | null,
    createdAt: string,
  ): VersionedModelNotes {
    const currentRevision = this.latestRevision('model_notes_revisions');
    assertRevision('model notes', currentRevision, expectedRevision);
    const revision = currentRevision + 1;
    this.database.prepare(
      'INSERT INTO model_notes_revisions(revision, payload_json, restores_revision, created_at) VALUES (?, ?, ?, ?)',
    ).run(revision, JSON.stringify(notes), restoresRevision, createdAt);
    return { revision, notes, createdAt };
  }

  async putWorkspace(record: WorkspaceRecord, createdAt = new Date().toISOString()): Promise<void> {
    validateRecordForWrite('workspaces', record);
    this.assertWorkspaceParticipationSync(record.accountParticipation);
    validTimestamp(createdAt, 'workspace createdAt');
    return this.write(() => {
      const existing = this.readPayload<WorkspaceRecord>('workspaces', 'workspace_id', record.workspaceId);
      if (existing && (
        existing.rootPath !== record.rootPath ||
        JSON.stringify(existing.additionalRootPaths) !== JSON.stringify(record.additionalRootPaths)
      )) {
        throw new RevisionConflictError('workspace root authority is immutable');
      }
      this.database.prepare(`
        INSERT INTO workspaces(workspace_id, root_path, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id) DO UPDATE SET
          root_path=excluded.root_path, payload_json=excluded.payload_json, updated_at=excluded.updated_at
      `).run(record.workspaceId, record.rootPath, JSON.stringify(record), createdAt, createdAt);
    });
  }

  async readWorkspace(workspaceId: string): Promise<WorkspaceRecord | null> {
    return this.readPayload<WorkspaceRecord>('workspaces', 'workspace_id', workspaceId);
  }

  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM workspaces ORDER BY created_at, workspace_id',
    ).all() as StoredRow[]).map((row) => storedRecord<WorkspaceRecord>(row.payload_json, 'workspaces'));
  }

  async readWorkspaceParticipation(workspaceId: string): Promise<{ revision: number; accountParticipation: AccountParticipation[] }> {
    const workspace = await this.readWorkspace(workspaceId);
    if (!workspace) throw new Error(`unknown workspace: ${workspaceId}`);
    const { accountParticipation } = workspace;
    return { revision: participationRevision(workspaceId, accountParticipation), accountParticipation };
  }

  async setWorkspaceAccountParticipation(
    workspaceId: string,
    accountParticipation: AccountParticipation[],
    expectedRevision: number,
    updatedAt = new Date().toISOString(),
  ): Promise<{ revision: number; accountParticipation: AccountParticipation[] }> {
    validateId(workspaceId, 'workspaceId');
    return this.write(() => this.setWorkspaceAccountParticipationSync(
      workspaceId, accountParticipation, expectedRevision, updatedAt,
    ));
  }

  /** Writes the workspace's participating accounts, in one order, as the workspace schema accepts them. */
  protected setWorkspaceAccountParticipationSync(
    workspaceId: string,
    accountParticipation: readonly AccountParticipation[],
    expectedRevision: number,
    updatedAt: string,
  ): { revision: number; accountParticipation: AccountParticipation[]; removedAccountParticipation: AccountParticipation[] } {
    const workspace = this.readPayload<WorkspaceRecord>('workspaces', 'workspace_id', workspaceId);
    if (!workspace) throw new Error(`unknown workspace: ${workspaceId}`);
    const currentIds = workspace.accountParticipation;
    const currentRevision = participationRevision(workspaceId, currentIds);
    assertRevision('workspace participation', currentRevision, expectedRevision);
    const selected = [...accountParticipation];
    const next = { ...workspace, accountParticipation: selected };
    validateRecordForWrite('workspaces', next);
    this.assertWorkspaceParticipationSync(selected);
    selected.sort((left, right) =>
      left.accountBindingId.localeCompare(right.accountBindingId) || left.accountGroupId.localeCompare(right.accountGroupId));
    this.database.prepare('UPDATE workspaces SET payload_json=?, updated_at=? WHERE workspace_id=?')
      .run(JSON.stringify(next), updatedAt, workspaceId);
    return {
      revision: participationRevision(workspaceId, selected),
      accountParticipation: selected,
      removedAccountParticipation: currentIds.filter((member) => !workspacePermitsTarget(selected, member)),
    };
  }

  /** Declared groups belong to exact connection methods; unknown test/development routes use only their default group. */
  private assertWorkspaceParticipationSync(members: readonly AccountParticipation[]): void {
    const bindings = new Map(this.accountBindingsSync().map(binding => [binding.bindingId, binding]));
    for (const member of members) {
      const binding = bindings.get(member.accountBindingId);
      if (!binding) continue;
      const provider = PROVIDER_MANIFEST[binding.providerId];
      const groups = provider ? Object.values(provider.surfaces)
        .filter(surface => surface.family === binding.method).map(surface => surface.accountGroup.id) : ['account'];
      if (!groups.includes(member.accountGroupId)) throw new Error('account group is not offered by this native binding');
    }
  }

  /** A provider's two accounts must be one browser account and one official client, as their bindings record. */
  private accountConflicts(policy: UserPolicy): string[] {
    const methods = new Map(this.accountBindingsSync().map(({ bindingId, method }) => [bindingId, method]));
    return accountKindConflicts(policy, (accountBindingId) => methods.get(accountBindingId));
  }

  /** Saves an account the owner connected. A binding saved again replaces the earlier one and its observation. */
  async saveAccountBinding(binding: AccountBindingRecord): Promise<AccountBindingRecord> {
    validateRecordForWrite('account_bindings', binding);
    return this.write(() => {
      this.database.prepare(`
        INSERT INTO account_bindings(binding_id, payload_json, observation_json, created_at) VALUES (?, ?, NULL, ?)
        ON CONFLICT(binding_id) DO UPDATE SET payload_json=excluded.payload_json, observation_json=NULL,
          created_at=excluded.created_at
      `).run(binding.bindingId, JSON.stringify(binding), binding.createdAt);
      return structuredClone(binding);
    });
  }

  /** Removes a binding and its observation; false when no such binding is saved. */
  async removeAccountBinding(bindingId: string): Promise<boolean> {
    validateId(bindingId, 'bindingId');
    return this.write(() => {
      for (const account of this.subscriptionAccountsSync()) {
        if (account.accountBindingIds.includes(bindingId)) this.removeSubscriptionAccountSync(account.subscriptionAccountId);
      }
      this.invalidateMemberResourcesSync([bindingId]);
      return Number(this.database.prepare('DELETE FROM account_bindings WHERE binding_id=?').run(bindingId).changes) === 1;
    });
  }

  async listAccountBindings(): Promise<AccountBindingRecord[]> {
    this.assertOpen();
    return this.accountBindingsSync();
  }

  private accountBindingsSync(): AccountBindingRecord[] {
    const rows = this.database.prepare('SELECT * FROM account_bindings ORDER BY created_at, binding_id').all();
    return (rows as StoredRow[])
      .map((row) => storedRecord<AccountBindingRecord>(row.payload_json, 'account_bindings'));
  }

  /**
   * Makes `observation` a saved binding's latest; a browser account bills its subscription by construction. A mode it
   * read replaces that mode's models, and a mode it left out or could not read keeps the models read before.
   */
  async saveAccountObservation(observation: AccountObservationRecord): Promise<AccountObservationRecord> {
    parse(AccountObservation, observation, 'account observation');
    return this.write(() => {
      const binding = this.readPayload<AccountBindingRecord>('account_bindings', 'binding_id', observation.bindingId);
      if (!binding) throw new Error(`unknown account binding: ${observation.bindingId}`);
      if ((binding.method === 'official_client') !== (observation.billing !== undefined)) {
        throw new Error('account observation.billing must be present exactly when the account is an official client');
      }
      const kept = structuredClone(observation);
      kept.models = keptModels(this.accountObservationSync(observation.bindingId)?.models ?? {}, kept.models);
      this.database.prepare('UPDATE account_bindings SET observation_json=? WHERE binding_id=?')
        .run(JSON.stringify(kept), observation.bindingId);
      return kept;
    });
  }

  /** A binding's latest observation; null until it is first checked. */
  async readAccountObservation(bindingId: string): Promise<AccountObservationRecord | null> {
    validateId(bindingId, 'bindingId');
    this.assertOpen();
    return this.accountObservationSync(bindingId);
  }

  private accountObservationSync(bindingId: string): AccountObservationRecord | null {
    const row = this.database.prepare(
      'SELECT binding_id, observation_json FROM account_bindings WHERE binding_id=? AND observation_json IS NOT NULL',
    ).get(bindingId) as StoredObservationRow | undefined;
    return row ? storedObservation(row) : null;
  }

  async saveJobTemplate(record: JobTemplateRecord, expectedRevision: number): Promise<JobTemplateRecord> {
    validateRecordForWrite('job_templates', record);
    return this.write(() => {
      const current = this.readPayload<JobTemplateRecord>('job_templates', 'template_id', record.templateId);
      assertRevision('job template', current?.revision ?? 0, expectedRevision, record.revision);
      if (current && (current.workspaceId !== record.workspaceId || current.executable !== record.executable)) {
        throw new RevisionConflictError('job template workspace and executable identity are immutable');
      }
      this.database.prepare(`
        INSERT INTO job_templates(template_id, workspace_id, revision, payload_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(template_id) DO UPDATE SET revision=excluded.revision,
          payload_json=excluded.payload_json, updated_at=excluded.updated_at
      `).run(
        record.templateId, record.workspaceId, record.revision, JSON.stringify(record),
        record.createdAt, record.updatedAt,
      );
      return structuredClone(record);
    });
  }

  async readJobTemplate(templateId: string): Promise<JobTemplateRecord | null> {
    validateId(templateId, 'templateId');
    return this.readPayload<JobTemplateRecord>('job_templates', 'template_id', templateId);
  }

  async listJobTemplates(workspaceId: string): Promise<JobTemplateRecord[]> {
    this.assertOpen();
    return (this.database.prepare(
      'SELECT * FROM job_templates WHERE workspace_id=? ORDER BY created_at, template_id',
    ).all(workspaceId) as StoredRow[]).map(
      (row) => storedRecord<JobTemplateRecord>(row.payload_json, 'job_templates'),
    );
  }

  /** What deleting a workspace's records, or with `taskId` only that task's, would remove. */
  async previewWorkspaceDeletion(workspaceId: string, taskId?: string): Promise<WorkspaceDeletionPreview> {
    this.assertOpen();
    return this.workspaceDeletionPreviewSync(workspaceId, taskId);
  }

  async deleteWorkspaceRecords(
    workspaceId: string,
    expectedFingerprint: string,
    taskId?: string,
  ): Promise<WorkspaceDeletionPreview> {
    if (!expectedFingerprint.trim()) throw new Error('workspace deletion fingerprint is required');
    return this.write(() => {
      const preview = this.workspaceDeletionPreviewSync(workspaceId, taskId);
      if (preview.fingerprint !== expectedFingerprint) throw new RevisionConflictError('workspace deletion preview is stale');
      if (preview.blockers.length > 0) throw new Error(`workspace deletion is blocked: ${preview.blockers.join('; ')}`);
      for (const { table, where } of deletionScope(taskId)) {
        this.database.prepare(`DELETE FROM ${table} WHERE ${where}`).run(taskId ?? workspaceId);
      }
      return preview;
    });
  }

  async putGrant(input: GrantRecord): Promise<void> {
    validateGrantRecord(input);
    validateId(input.grantId, 'grantId');
    return this.write(() => this.putGrantSync(input));
  }

  async listGrants(workspaceId: string): Promise<GrantRecord[]> {
    this.assertOpen();
    return (this.database.prepare(`
      SELECT ${GRANT_COLUMNS}
      FROM grants WHERE workspace_id=? ORDER BY grant_id
    `).all(workspaceId) as unknown as StoredGrantRow[]).map(storedGrant);
  }

  /** Removes one account binding from every workspace. */
  protected revokeAccountWorkspaceAuthoritySync(accountBindingId: string, updatedAt: string): void {
    const workspaces = (this.database.prepare('SELECT * FROM workspaces ORDER BY workspace_id').all() as StoredRow[])
      .map((row) => storedRecord<WorkspaceRecord>(row.payload_json, 'workspaces'));
    for (const workspace of workspaces) {
      if (!workspace.accountParticipation.some(member => member.accountBindingId === accountBindingId)) continue;
      const next = {
        ...workspace,
        accountParticipation: workspace.accountParticipation.filter((member) => member.accountBindingId !== accountBindingId),
      };
      this.database.prepare('UPDATE workspaces SET payload_json=?, updated_at=? WHERE workspace_id=?')
        .run(JSON.stringify(next), updatedAt, workspace.workspaceId);
    }
  }

  protected putGrantSync(input: GrantRecord): void {
    const existing = this.database.prepare(
      'SELECT workspace_id, kind, subject_id, revision FROM grants WHERE grant_id=?',
    ).get(input.grantId) as {
      workspace_id: string; kind: GrantRecord['kind']; subject_id: string; revision: number;
    } | undefined;
    if (existing) {
      if (existing.workspace_id !== input.workspaceId || existing.kind !== input.kind ||
          existing.subject_id !== input.subjectId) {
        throw new Error('grant workspace, kind, and subject are immutable');
      }
      if (input.revision !== existing.revision + 1) {
        throw new RevisionConflictError(
          `grant revision conflict: expected ${existing.revision + 1}, received ${input.revision}`,
        );
      }
    } else if (input.revision !== 1) {
      throw new RevisionConflictError(`new grant revision must be 1, received ${input.revision}`);
    }
    this.database.prepare(`
      INSERT INTO grants(grant_id, workspace_id, kind, subject_id, state, revision, payload_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(grant_id) DO UPDATE SET state=excluded.state, revision=excluded.revision,
        payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `).run(
      input.grantId, input.workspaceId, input.kind, input.subjectId, input.state, input.revision,
      JSON.stringify(input.payload), input.updatedAt,
    );
  }
}

type ObservedModels = AccountObservationRecord['models'];

/** `next` over `previous`: each mode `next` read as a list, and each it could not read that was never read before. */
function keptModels(previous: ObservedModels, next: ObservedModels): ObservedModels {
  const read = (models: ObservedModels, mode: string) => listedModels(models, mode) !== undefined;
  return Object.fromEntries([
    ...Object.entries(previous),
    ...Object.entries(next).filter(([mode]) => read(next, mode) || !read(previous, mode)),
  ]);
}

interface ModelNotesRefreshRow {
  task_id: string;
  started_at: string;
  state: ModelNotesRefresh['state'];
  detail: string | null;
  applied_revision: number | null;
  sources_json: string | null;
  finished_at: string | null;
}
