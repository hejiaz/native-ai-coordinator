import type { AnyReadEnvelope, ReadResults } from '../../shared/contracts.ts';
import { artifactAuthorityRevision, assertUtilityRead, type InternalDeletionPlan, type InternalExportPlan, type PrivilegedUtilityFacade } from '../coordinator/internal-contracts.ts';
import { OneUseTokenStore } from '../security/one-use-token-store.ts';
import { assertContainedRegularFile } from '../workspace/file-access.ts';
import {
  assertDeletionPlan,
  assertExportPlan,
  assertFileAuthority,
  readFilePreview,
  supportEntries,
  type SupportExportPlan,
} from './files.ts';
import type { AccountDetection } from './connect-detected.ts';
import { isUpdateStatus, safeJobSummary, updateStatusRevision } from './helpers.ts';

export interface PrivilegedReadContext {
  backend: PrivilegedUtilityFacade;
  exportPreviews: OneUseTokenStore<InternalExportPlan>;
  deletionPreviews: OneUseTokenStore<InternalDeletionPlan>;
  supportPreviews: OneUseTokenStore<SupportExportPlan>;
  /** False when this build has no update feed, so nothing will ever be downloaded. */
  updatesEnabled: boolean;
  /** The version running, as the app reports it. */
  appVersion: string;
  /** Whether the main process holds the computer awake now. */
  keepingAwake(): boolean;
  /** What this desktop can do with the owner's Google Chrome, fixed for the process. */
  chrome: { canOpen: boolean; extensionFolder?: string };
  /** Main's account detection, whose latest pass the renderer reads. */
  detection: Pick<AccountDetection, 'latest'>;
}

export async function executePrivilegedRead(
  read: AnyReadEnvelope,
  context: PrivilegedReadContext,
): Promise<unknown> {
  const { backend, exportPreviews, deletionPreviews, supportPreviews } = context;
  if (read.read === 'update_status') {
    const running = { runningVersion: context.appVersion };
    if (!context.updatesEnabled) return { state: 'disabled', ...running, revision: 0 };
    const status = await backend.internal({ kind: 'update_status' });
    if (!isUpdateStatus(status)) throw new Error('coordinator returned an invalid update status');
    return { ...status, ...running, revision: updateStatusRevision(status) };
  }
  if (read.read === 'keep_awake') {
    const keepingAwake = context.keepingAwake();
    return { revision: keepingAwake ? 1 : 0, keepingAwake } satisfies ReadResults['keep_awake'];
  }
  if (read.read === 'chrome') return { revision: 0, ...context.chrome } satisfies ReadResults['chrome'];
  if (read.read === 'detected_accounts') return context.detection.latest();
  if (read.read === 'jobs') {
    const snapshot = await backend.internal({ kind: 'list_jobs', workspaceId: read.params.workspaceId });
    return {
      revision: snapshot.revision,
      worktreeRevision: snapshot.worktreeRevision,
      items: snapshot.jobs.map((job) => safeJobSummary(job, snapshot.templates)),
      availableExecutables: snapshot.templates.map(({ templateId, label, allowUserArgs }) => ({
        executableId: templateId, label, allowUserArgs,
      })),
      worktrees: snapshot.worktrees.map(({ worktreeId, assignmentId, baselineCommit, resultCommit, state }) => ({
        worktreeId, assignmentId, baselineCommit, ...(resultCommit ? { resultCommit } : {}), state,
      })),
    };
  }
  if (read.read === 'export_preview') {
    const plan = await backend.internal({ kind: 'export_plan', workspaceId: read.params.workspaceId });
    assertExportPlan(plan);
    return {
      revision: plan.revision,
      previewId: exportPreviews.issue(plan),
      ordinaryFileCount: plan.files.length,
      entries: plan.files.map(({ artifactId, relativePath, revisionHash }) => ({
        artifactId, relativePath, ...(revisionHash ? { revisionHash } : {}),
      })),
      excludedSensitiveEntries: plan.excludedSensitiveEntries,
    };
  }
  if (read.read === 'deletion_preview') {
    const { workspaceId, taskId } = read.params;
    const plan = await backend.internal({ kind: 'deletion_plan', workspaceId, ...(taskId ? { taskId } : {}) });
    assertDeletionPlan(plan);
    return {
      revision: plan.revision,
      previewId: deletionPreviews.issue(plan),
      entries: plan.generatedFiles.map(({ artifactId, relativePath }) => ({ artifactId, relativePath })),
      scopes: [
        {
          scope: 'application_records', supported: true,
          warning: plan.applicationRecords.blockers.length
            ? `Blocked: ${plan.applicationRecords.blockers.join('; ')}`
            : 'Deletes only this application’s records; workspace files and provider content remain.',
        },
        {
          scope: 'generated_files', supported: true,
          warning: 'Deletes only the generated files listed in this revision-pinned preview.',
        },
        {
          scope: 'provider_content', supported: false,
          warning: 'Local deletion does not erase provider conversations.',
        },
      ],
      applicationRecords: { counts: plan.applicationRecords.counts, blockers: plan.applicationRecords.blockers },
      ...(plan.task ? { task: {
        taskId: plan.task.taskId, unrecordedFiles: plan.task.unrecordedFiles.map(({ relativePath }) => relativePath),
      } } : {}),
    } satisfies ReadResults['deletion_preview'];
  }
  if (read.read === 'diagnostics_preview') {
    const snapshot = await backend.internal({ kind: 'diagnostics_snapshot' });
    const entries = supportEntries(snapshot);
    return {
      revision: snapshot.revision,
      previewId: supportPreviews.issue({ revision: snapshot.revision, entryIds: entries.map(({ entryId }) => entryId) }),
      writeStatus: snapshot.writeError ? 'failed' : 'healthy',
      ...(snapshot.writeError ? { writeError: snapshot.writeError } : {}),
      entries,
    };
  }
  if (read.read === 'file_preview') {
    const resolved = await backend.internal({
      kind: 'resolve_artifact', workspaceId: read.params.workspaceId, artifactId: read.params.artifactId,
    });
    assertFileAuthority(resolved);
    const revision = artifactAuthorityRevision(resolved);
    if (revision !== read.params.expectedRevision) throw new Error('artifact revision conflict');
    const safePath = await assertContainedRegularFile(resolved.workspaceRoot, resolved.absolutePath);
    return readFilePreview(safePath, resolved.artifactId, revision, resolved.revisionHash);
  }
  assertUtilityRead(read);
  return backend.read(read);
}
