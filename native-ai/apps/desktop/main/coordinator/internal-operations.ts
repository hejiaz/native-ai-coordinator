import { isAbsolute } from 'node:path';

import {
  CoordinatorDatabase, CoordinatorService, LocalDiagnostics, UpdateGate, type DispatchPauseReason,
} from '@native-ai/coordinator';
import { canonicalDirectory, isWithinRealPath, type JobRecord } from '@native-ai/shared';
import { WorkspaceMcpRuntimeManager } from '@native-ai/workspace';
import { manifestAccountGroup } from '@native-ai/endpoint/manifest';
import type { AnyDesktopEventEnvelope } from '../../shared/contracts.ts';
import type {
  DesktopInternalRequest,
  DesktopInternalKind,
  DesktopInternalRequestFor,
  DesktopInternalResult,
  DesktopInternalResults,
} from './internal-contracts.ts';
import { FAKE_DEVELOPMENT_TARGET } from '../development/fake-provider-gate.ts';
import { verifyExecutableIdentity } from '../security/executable-identity.ts';
import type { ProductionProviders } from '../providers/endpoint-runtime.ts';
import { bootstrapRevision, jobsRevision, snapshotRevision } from './projections.ts';
import {
  createAssignmentWorktree,
  integrateAssignmentWorktree,
  removeAssignmentWorktree,
  worktreesRevision,
} from './worktree-operations.ts';
import {
  observeJobCompletion,
  reconcileStartupJobs,
  recordJobResult,
  shutdownJobManagers,
  type RuntimeJobManagers,
} from './job-runtime.ts';
import { userFileArtifacts } from './user-file-attachments.ts';
import { connectBrowserAccounts, connectOfficialClient } from './connections.ts';
import { deletionPlan, exportPlan, keepAwakeStatus, requireWorkspace, updateActivity, updateStatus } from './internal-plans.ts';
import { artifactFileAuthority } from './artifact-location.ts';
import {
  resolveWorkspaceBridgeConfig,
  workspaceBridgeStatus,
} from './workspace-bridge-operations.ts';

export { resolveWorkspaceBridgeConfig };

type DrainResult = Awaited<ReturnType<CoordinatorService['runUntilIdle']>>;
type EmitDesktopEvent = (
  event: AnyDesktopEventEnvelope['event'],
  payload: AnyDesktopEventEnvelope['payload'],
) => void;

export interface RuntimeInternalDependencies {
  service: CoordinatorService;
  database: CoordinatorDatabase;
  jobManagers: RuntimeJobManagers;
  workspaceBridges: WorkspaceMcpRuntimeManager;
  userDataDir: string;
  emit: EmitDesktopEvent;
  fakeProviderEnabled: boolean;
  drain(): Promise<DrainResult>;
  diagnostics: LocalDiagnostics;
  diagnosticWriteError(): string | undefined;
  updateGate: UpdateGate;
  /** Production's account reads, which connecting an account asks; absent, nothing can be connected. */
  providers?: ProductionProviders;
}

export function executeDesktopInternal<K extends DesktopInternalKind>(
  request: DesktopInternalRequestFor<K>,
  dependencies: RuntimeInternalDependencies,
): Promise<DesktopInternalResults[K]>;
export async function executeDesktopInternal(
  request: DesktopInternalRequest,
  dependencies: RuntimeInternalDependencies,
): Promise<DesktopInternalResult> {
  const {
    service,
    database,
    jobManagers,
    workspaceBridges,
    userDataDir,
    emit,
    fakeProviderEnabled,
    drain,
    diagnostics,
    diagnosticWriteError,
    updateGate,
    providers,
  } = dependencies;
  const resumeAndDrain = (reason?: DispatchPauseReason) => {
    service.resumeDispatch(reason);
    void drain().catch(() => {});
  };
  const currentBootstrapRevision = async () => {
    const [workspaces, tasks] = await Promise.all([database.listWorkspaces(), database.listTasks()]);
    return bootstrapRevision(workspaces, tasks);
  };
  const listJobState = (workspaceId: string) => Promise.all([
    database.listJobs(workspaceId), database.listJobTemplates(workspaceId),
  ]);
  const recordJob = (ended: JobRecord) => recordJobResult(database, ended, drain);
  const recordedJobManager = async (workspaceId: string, jobId: string) => {
    const record = await database.readJob(jobId);
    const worktree = record?.worktreeId
      ? (await database.listWorktrees(workspaceId)).find(({ worktreeId }) => worktreeId === record.worktreeId)
      : undefined;
    return jobManagers.require(workspaceId, worktree);
  };
  switch (request.kind) {
    case 'connect_official_client':
      if (!providers) throw new Error('official clients cannot be connected in this mode');
      return connectOfficialClient(request.providerId, request.executable, providers, service, database);
    case 'connect_browser_accounts':
      if (!providers) throw new Error('browser accounts cannot be connected in this mode');
      return connectBrowserAccounts(providers, service, database, request.providerIds);
    case 'register_workspace': {
      const currentRevision = await currentBootstrapRevision();
      if (request.expectedRevision !== currentRevision) {
        throw new Error(`workspace revision conflict: expected ${request.expectedRevision}, current ${currentRevision}`);
      }
      if (!isAbsolute(request.absolutePath)) throw new Error('workspace path must be absolute');
      const rootPath = await canonicalDirectory(request.absolutePath, 'workspace path');
      // The team may read and write anywhere in its folder; app data there would expose the database, recovery
      // receipts and credentials to every native session and file bridge.
      if (await isWithinRealPath(rootPath, userDataDir)) {
        throw new Error('This folder contains Native AI\'s own data; choose a narrower folder.');
      }
      const workspace = await service.addWorkspace({
        workspaceId: request.workspaceId,
        rootPath,
        displayName: request.displayName,
        ...(fakeProviderEnabled ? { accountParticipation: [{ accountBindingId: FAKE_DEVELOPMENT_TARGET.key.accountBindingId,
          accountGroupId: manifestAccountGroup(FAKE_DEVELOPMENT_TARGET.key.providerId,
            FAKE_DEVELOPMENT_TARGET.key.nativeModeId).id }] } : {}),
      });
      return { workspaceId: workspace.workspaceId, acceptedRevision: await currentBootstrapRevision() };
    }
    case 'attach_user_files': {
      const [workspace, task] = await Promise.all([
        database.readWorkspace(request.workspaceId),
        database.readTask(request.taskId),
      ]);
      if (!workspace) throw new Error(`unknown workspace: ${request.workspaceId}`);
      if (!task || task.workspaceId !== workspace.workspaceId) {
        throw new Error('task does not belong to the selected workspace');
      }
      const artifacts = await userFileArtifacts(workspace, task, request.selectedPaths);
      // The files come as a new instruction, checked by the coordinator against the instruction revision the owner read.
      const updated = await service.attachUserArtifacts(task.taskId, artifacts, request.expectedRevision);
      emit('state_changed', { scope: 'files', entityId: task.taskId });
      emit('state_changed', { scope: 'task', entityId: task.taskId });
      void drain().catch(() => {});
      return {
        acceptedRevision: updated.instructionRevision,
        artifactIds: artifacts.map(({ artifactId }) => artifactId),
      };
    }
    case 'resolve_artifact': {
      const [workspace, artifact] = await Promise.all([
        requireWorkspace(database, request.workspaceId),
        database.readArtifact(request.artifactId),
      ]);
      const authority = artifact && await artifactFileAuthority(database, workspace, artifact);
      if (!authority) throw new Error('artifact is unavailable or not a local file');
      return authority;
    }
    case 'workspace_root':
      return { rootPath: (await requireWorkspace(database, request.workspaceId)).rootPath };
    case 'export_plan':
      return exportPlan(request.workspaceId, database);
    case 'deletion_plan':
      return deletionPlan(request.workspaceId, database, request.taskId);
    case 'diagnostics_snapshot': {
      try {
        const entries = await diagnostics.read();
        const writeError = diagnosticWriteError();
        return {
          revision: snapshotRevision({ entries, writeFailed: writeError !== undefined }),
          ...(writeError ? { writeError } : {}),
          entries,
        };
      } catch {
        return {
          revision: snapshotRevision({ entries: [], writeFailed: true }),
          writeError: 'Local diagnostics are unavailable.',
          entries: [],
        };
      }
    }
    case 'configure_workspace_bridge': {
      if (!request.enabled) {
        await workspaceBridges.stop(request.workspaceId, request.connectionId);
        return workspaceBridgeStatus(request.workspaceId, request.connectionId, 'stopped');
      }
      await workspaceBridges.start(await resolveWorkspaceBridgeConfig(database, request));
      return workspaceBridgeStatus(request.workspaceId, request.connectionId, 'running');
    }
    case 'restore_workspace_bridges': {
      const configs = [];
      for (const config of request.configs) {
        configs.push(await resolveWorkspaceBridgeConfig(database, config));
      }
      await workspaceBridges.restore(configs);
      return { restored: configs.length, reachability: 'loopback_only', providerAttachment: 'unverified' };
    }
    case 'stage_update': {
      const restoring = updateGate.installing;
      updateGate.offer(request.version);
      if (restoring) resumeAndDrain('update_install');
      return updateStatus(updateGate, database);
    }
    case 'update_status':
      return updateStatus(updateGate, database);
    case 'begin_update_install': {
      await service.pauseDispatch('update_install');
      try {
        const { activeNativeTurns, activeLocalJobs } = await updateActivity(database);
        const status = updateGate.status(activeNativeTurns, activeLocalJobs);
        if (status.state !== 'ready') {
          service.resumeDispatch('update_install');
          return status;
        }
        return updateGate.beginInstall(request.version, activeNativeTurns, activeLocalJobs);
      } catch (error) {
        service.resumeDispatch('update_install');
        throw error;
      }
    }
    case 'delete_workspace_records':
      return database.deleteWorkspaceRecords(request.workspaceId, request.expectedFingerprint, request.taskId);
    case 'mark_artifacts_unavailable':
      await database.markArtifactsUnavailable(request.workspaceId, request.artifactIds, new Date().toISOString());
      return { workspaceId: request.workspaceId, artifactIds: [...request.artifactIds] };
    case 'list_jobs': {
      const [jobs, templates, worktrees] = await Promise.all([
        database.listJobs(request.workspaceId),
        database.listJobTemplates(request.workspaceId),
        database.listWorktrees(request.workspaceId),
      ]);
      return {
        revision: jobsRevision(jobs, templates),
        jobs,
        templates,
        worktreeRevision: worktreesRevision(worktrees),
        worktrees,
      };
    }
    case 'create_job_template': {
      const [jobs, templates] = await listJobState(request.workspaceId);
      await requireWorkspace(database, request.workspaceId);
      const at = new Date().toISOString();
      const template = await database.saveJobTemplate({
        version: 1,
        templateId: request.templateId,
        workspaceId: request.workspaceId,
        label: request.label,
        executable: request.executable,
        executableSha256: request.executableSha256,
        fixedArgs: [...request.fixedArgs],
        allowUserArgs: request.allowUserArgs,
        timeoutMs: request.timeoutMs,
        revision: 1,
        createdAt: at,
        updatedAt: at,
      }, 0);
      return { revision: jobsRevision(jobs, [...templates, template]), template };
    }
    case 'start_job_template': {
      const [jobs, templates] = await listJobState(request.workspaceId);
      const template = templates.find(({ templateId }) => templateId === request.templateId);
      if (!template) return { revision: jobsRevision(jobs, templates) };
      if (request.args.length > 0 && !template.allowUserArgs) {
        throw new Error(`Job template ${request.templateId} does not accept user arguments.`);
      }
      const executable = await verifyExecutableIdentity({
        path: template.executable,
        sha256: template.executableSha256,
      });
      await assertJobTaskBinding(database, request.workspaceId, request.taskId);
      const manager = await jobManagers.require(request.workspaceId);
      const job = await manager.start({
        jobId: request.jobId,
        executable,
        args: [...template.fixedArgs, ...request.args],
        cwd: (await requireWorkspace(database, request.workspaceId)).rootPath,
        ...(request.taskId ? { taskId: request.taskId } : {}),
        timeoutMs: template.timeoutMs,
      });
      observeJobCompletion(manager, job, recordJob);
      return { revision: jobsRevision(await database.listJobs(request.workspaceId), templates), job };
    }
    case 'cancel_job': {
      // Cancel carries no revision: it acts on the job as it is now, and a job that already ended answers so.
      const manager = await recordedJobManager(request.workspaceId, request.jobId);
      const cancelled = await manager.cancel(request.jobId);
      return {
        revision: jobsRevision(...await listJobState(request.workspaceId)),
        ...(cancelled.job ? { job: cancelled.job } : {}),
        result: cancelled.status,
      };
    }
    case 'wait_job': {
      const manager = await recordedJobManager(request.workspaceId, request.jobId);
      const job = await manager.wait(request.jobId);
      return { revision: jobsRevision(...await listJobState(request.workspaceId)), job };
    }
    case 'create_worktree':
      return createAssignmentWorktree({ database, userDataDir, ...request });
    case 'integrate_worktree':
      return integrateAssignmentWorktree({ database, ...request });
    case 'remove_worktree':
      return removeAssignmentWorktree({ database, userDataDir, ...request });
    case 'run_until_idle':
      return drain();
    case 'pause_runtime_for_interruption':
      await service.pauseForInterruption();
      return { status: 'paused' };
    case 'reconcile_runtime_after_interruption':
      await service.reconcileAfterInterruption();
      for (const manager of await jobManagers.opened()) await reconcileStartupJobs(manager, recordJob);
      resumeAndDrain();
      return { status: 'resumed' };
    case 'shutdown_jobs':
      return { stoppedJobIds: await shutdownJobManagers(await jobManagers.opened()) };
    case 'keep_awake_status':
      return { keepAwake: await keepAwakeStatus(database) };
  }
}

async function assertJobTaskBinding(
  database: CoordinatorDatabase,
  workspaceId: string,
  taskId: string | undefined,
): Promise<void> {
  if (!taskId) return;
  const task = await database.readTask(taskId);
  if (!task || task.workspaceId !== workspaceId) {
    throw new Error('local job task does not belong to the exact workspace');
  }
}
