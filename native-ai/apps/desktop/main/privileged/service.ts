import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';

import type {
  AnyCommandEnvelope,
  AnyReadEnvelope,
  CommandEnvelope,
  CommandName,
  CommandResults,
  ReadEnvelope,
  ReadName,
  ReadResults,
} from '../../shared/contracts.ts';
import { assertContainedRegularFile } from '../workspace/file-access.ts';
import {
  artifactAuthorityRevision,
  assertUtilityCommand,
  type InternalDeletionPlan,
  type InternalExportPlan,
  type InternalFileAuthority,
  type PrivilegedUtilityFacade,
} from '../coordinator/internal-contracts.ts';
import { OneUseTokenStore } from '../security/one-use-token-store.ts';
import {
  assertDeletionPlan,
  assertExportPlan,
  assertFileAuthority,
  chooseExistingDirectory,
  chosenAgentFolder,
  executeExport,
  executeSupportExport,
  preflightGeneratedFiles,
  removeEmptyFolder,
  removePreflighted,
  samePlan,
  supportEntries,
  taskFolderPath,
  type SupportExportPlan,
  verifyRegularFileRevision,
} from './files.ts';
import { unsupported, verifyExecutable } from './helpers.ts';
import type {
  DesktopAuthorityAdapter,
  PrivilegedDesktopFacade,
} from './contracts.ts';
import { configureOfficialClientConnection, connectChosenOfficialClient } from './configure-connection.ts';
import { createAccountDetection, readProviderSetup, type AccountDetection } from './connect-detected.ts';
import { runChromeCommand } from './chrome.ts';
import { openNativeUrl } from './native-link.ts';
import { executePrivilegedRead } from './reads.ts';
import { applyPrivilegedUpdate } from './update.ts';
export type { DesktopAuthorityAdapter, PrivilegedDesktopFacade } from './contracts.ts';

/**
 * Adds filesystem/UI authority in the main process while keeping paths out of renderer messages. `detection` is main's
 * account detection, which the owner's Check runs and the detection read reads.
 */
export function createPrivilegedDesktopFacade(
  backend: PrivilegedUtilityFacade,
  authority: DesktopAuthorityAdapter,
  now: () => number = Date.now,
  detection: AccountDetection = createAccountDetection(backend, authority),
): PrivilegedDesktopFacade {
  const workspaceSelections = new OneUseTokenStore<string>({ prefix: 'workspace-selection', now });
  const exportDestinations = new OneUseTokenStore<string>({ prefix: 'export-destination', now });
  const executableSelections = new OneUseTokenStore<string>({ prefix: 'executable-selection', now });
  const exportPreviews = new OneUseTokenStore<InternalExportPlan>({ prefix: 'export-preview', now });
  const deletionPreviews = new OneUseTokenStore<InternalDeletionPlan>({ prefix: 'deletion-preview', now });
  const supportPreviews = new OneUseTokenStore<SupportExportPlan>({ prefix: 'support-preview', now });

  const markUnavailable = (workspaceId: string, files: ReadonlyArray<{ artifactId: string }>) => backend.internal({
    kind: 'mark_artifacts_unavailable', workspaceId, artifactIds: files.map(({ artifactId }) => artifactId),
  });
  const findConnection = async (requestId: string, connectionId: string) => {
    const status = await backend.read({
      requestId: `${requestId}:connection-status`, read: 'connection_status', params: {},
    }) as ReadResults['connection_status'];
    return status.connections.find((connection) => connection.connectionId === connectionId);
  };
  const registerWorkspace = (absolutePath: string, displayName: string, expectedRevision: number) => backend.internal({
    kind: 'register_workspace', workspaceId: `workspace:${randomUUID()}`, absolutePath, displayName, expectedRevision,
  });

  return {
    async command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]> {
      const command = request as AnyCommandEnvelope;
      let result: unknown;
      switch (command.command) {
        case 'configure_official_client_connection': {
          result = await configureOfficialClientConnection(command, backend, authority);
          break;
        }
        case 'connect_detected_accounts': {
          result = await detection.run(command);
          break;
        }
        case 'disconnect_connection': {
          // The utility checks the connection and its revision once, where the binding lives.
          const removed = await backend.command(command) as { acceptedRevision: number };
          try {
            const forgotten = await authority.forgetConnectionBridges(command.payload.connectionId);
            result = { ...removed, cleanupStatus: forgotten > 0 ? 'removed' : 'not_required' };
          } catch {
            result = {
              ...removed, cleanupStatus: 'required',
              detail: 'The connection was removed, but its local workspace bridge secrets could not be forgotten.',
            };
          }
          break;
        }
        case 'configure_workspace_bridge': {
          // The card the owner acted on is current; whether its account can take the bridge, the utility checks once.
          const connection = await findConnection(command.requestId, command.payload.connectionId);
          if (!connection || connection.revision !== command.expectedRevision) {
            throw new Error('provider connection revision conflict');
          }
          const configured = await authority.configureWorkspaceBridge(
            command.payload.workspaceId,
            command.payload.connectionId,
            command.payload.enabled,
          );
          result = { acceptedRevision: connection.revision, ...configured };
          break;
        }
        case 'apply_update': {
          result = await applyPrivilegedUpdate(command, backend, authority);
          break;
        }
        case 'begin_connection': {
          const { providerId, method } = command.payload;
          await readProviderSetup(backend, command);
          await authority.beginProviderOnboarding(providerId, method);
          // A browser account connects once it is signed in at the provider's page; an official client once chosen.
          if (method !== 'official_client') {
            result = {
              status: 'blocked', detail: 'Sign in on the page that opened, then choose Check for new accounts.',
            };
            break;
          }
          const connected = await connectChosenOfficialClient(providerId, backend, authority);
          result = connected
            ? { acceptedRevision: command.expectedRevision, connectionId: connected.connectionId }
            : { status: 'blocked', detail: 'No official client was chosen.' };
          break;
        }
        case 'pick_workspace': {
          const selected = await chooseExistingDirectory(authority, 'workspace');
          result = { selectionToken: workspaceSelections.issue(selected), displayName: basename(selected) };
          break;
        }
        case 'create_temporary_workspace': {
          result = await registerWorkspace(
            await authority.createTemporaryWorkspace(), 'Temporary workspace', command.expectedRevision,
          );
          break;
        }
        case 'pick_job_executable': {
          const selected = await authority.chooseExecutable();
          if (!selected) throw new Error('executable selection was cancelled');
          const executable = await verifyExecutable(selected);
          result = {
            selectionToken: executableSelections.issue(executable.path),
            displayName: basename(executable.path),
          };
          break;
        }
        case 'create_job_template': {
          const selected = executableSelections.take(command.payload.selectionToken);
          const executable = await verifyExecutable(selected);
          const created = await backend.internal({
            kind: 'create_job_template',
            workspaceId: command.payload.workspaceId,
            templateId: `job-template:${randomUUID()}`,
            label: command.payload.label,
            executable: executable.path,
            executableSha256: executable.sha256,
            fixedArgs: command.payload.fixedArgs,
            allowUserArgs: command.payload.allowUserArgs,
            timeoutMs: command.payload.timeoutMs,
          });
          result = { templateId: created.template.templateId, acceptedRevision: created.revision };
          break;
        }
        case 'attach_workspace_files': {
          const selectedPaths = await authority.chooseWorkspaceFiles();
          if (selectedPaths.length === 0) {
            result = { status: 'blocked', detail: 'Workspace file selection was cancelled.' };
            break;
          }
          result = await backend.internal({
            kind: 'attach_user_files',
            workspaceId: command.payload.workspaceId,
            taskId: command.payload.taskId,
            selectedPaths,
            expectedRevision: command.expectedRevision,
          });
          break;
        }
        case 'select_workspace': {
          const absolutePath = workspaceSelections.take(command.payload.selectionToken);
          result = await registerWorkspace(absolutePath, basename(absolutePath), command.expectedRevision);
          break;
        }
        case 'pick_agent_folder': {
          const { rootPath } = await backend.internal({ kind: 'workspace_root', ...command.payload });
          const selected = await authority.chooseDirectory('agent_folder', rootPath);
          result = selected ? { agentFolder: await chosenAgentFolder(rootPath, selected) }
            : { status: 'blocked', detail: 'No folder was chosen.' };
          break;
        }
        case 'pick_export_destination': {
          const selected = await chooseExistingDirectory(authority, 'export_destination');
          result = { destinationToken: exportDestinations.issue(selected), displayName: basename(selected) };
          break;
        }
        case 'access_file': {
          const resolved = await backend.internal({
            kind: 'resolve_artifact',
            workspaceId: command.payload.workspaceId,
            artifactId: command.payload.artifactId,
          }) as InternalFileAuthority;
          assertFileAuthority(resolved);
          if (artifactAuthorityRevision(resolved) !== command.expectedRevision) {
            throw new Error('artifact revision conflict');
          }
          const safePath = await assertContainedRegularFile(resolved.workspaceRoot, resolved.absolutePath);
          await verifyRegularFileRevision(safePath, resolved.revisionHash);
          if (command.payload.disposition === 'reveal') await authority.revealFile(safePath);
          else await authority.openFile(safePath);
          result = { acceptedRevision: command.expectedRevision };
          break;
        }
        case 'open_native_url':
          result = await openNativeUrl(command, backend, authority);
          break;
        case 'open_chrome':
        case 'install_chrome_extension':
        case 'open_chrome_extensions':
          result = await runChromeCommand(command, authority);
          break;
        case 'execute_export': {
          const preview = exportPreviews.take(command.payload.previewId);
          const destination = exportDestinations.take(command.payload.destinationToken);
          const current = await backend.internal({ kind: 'export_plan', workspaceId: preview.workspaceId });
          assertExportPlan(current);
          if (current.revision !== preview.revision || current.revision !== command.expectedRevision || !samePlan(current, preview)) {
            result = { status: 'stale', detail: 'export preview changed; review it again before exporting' };
            break;
          }
          const exportDirectoryName = await executeExport(current, destination);
          result = { status: 'completed', acceptedRevision: current.revision, exportDirectoryName };
          break;
        }
        case 'execute_support_export': {
          const preview = supportPreviews.take(command.payload.previewId);
          const destination = exportDestinations.take(command.payload.destinationToken);
          const currentSnapshot = await backend.internal({ kind: 'diagnostics_snapshot' });
          const currentEntries = supportEntries(currentSnapshot);
          if (currentSnapshot.revision !== preview.revision || currentSnapshot.revision !== command.expectedRevision ||
              JSON.stringify(currentEntries.map(({ entryId }) => entryId)) !== JSON.stringify(preview.entryIds)) {
            result = { status: 'stale', detail: 'diagnostics changed; review them again before exporting' };
            break;
          }
          const included = new Set(command.payload.includedEntryIds);
          if (included.size !== command.payload.includedEntryIds.length ||
              command.payload.includedEntryIds.some((entryId) => !preview.entryIds.includes(entryId))) {
            throw new Error('support export contains an unknown or duplicate diagnostic entry');
          }
          const exportDirectoryName = await executeSupportExport(
            currentEntries.filter(({ entryId }) => included.has(entryId)),
            destination,
          );
          result = { status: 'completed', acceptedRevision: currentSnapshot.revision, exportDirectoryName };
          break;
        }
        case 'execute_deletion': {
          const preview = deletionPreviews.peek(command.payload.previewId);
          const { scopes } = command.payload;
          // A task's deletion is of its files, or of its files and its records; a workspace's, of either alone.
          const taskId = preview.task?.taskId;
          const kinds: ReadonlyArray<readonly (typeof scopes)[number][]> = taskId
            ? [['generated_files'], ['generated_files', 'application_records']]
            : [['generated_files'], ['application_records'], ['provider_content']];
          if (!kinds.some((kind) => kind.length === scopes.length && kind.every((scope) => scopes.includes(scope)))) {
            result = {
              status: 'unsupported', operation: 'execute_deletion',
              detail: taskId ? 'Delete a task\'s files, or its files and its records.'
                : 'Delete application records and generated files as separate operations.',
            };
            break;
          }
          const scope = scopes[0];
          if (scope === 'provider_content') {
            result = {
              status: 'unsupported', operation: 'execute_deletion',
              detail: 'Provider-side deletion is unavailable because no verified native delete operation is configured.',
            };
            break;
          }
          deletionPreviews.take(command.payload.previewId);
          const current = await backend.internal({
            kind: 'deletion_plan', workspaceId: preview.workspaceId, ...(taskId ? { taskId } : {}),
          });
          assertDeletionPlan(current);
          if (current.revision !== preview.revision || current.revision !== command.expectedRevision || !samePlan(current, preview)) {
            result = { status: 'stale', detail: 'deletion preview changed; review it again before deleting files' };
            break;
          }
          const records = scopes.includes('application_records');
          if ((records || current.task) && current.applicationRecords.blockers.length > 0) {
            result = { status: 'blocked', detail: current.applicationRecords.blockers.join('; ') };
            break;
          }
          if (current.task) {
            // The task's folder is reached through no link, and every file is checked at its pinned revision, before
            // any is removed; the records go before the files.
            const folder = await taskFolderPath(current.task.workspaceRoot, current.task.folder);
            const recorded = await preflightGeneratedFiles(current.generatedFiles);
            const unrecorded = await preflightGeneratedFiles(current.task.unrecordedFiles);
            const deleted = records ? await backend.internal({
              kind: 'delete_workspace_records', workspaceId: current.workspaceId, taskId: current.task.taskId,
              expectedFingerprint: current.applicationRecords.fingerprint,
            }) : undefined;
            await removePreflighted(recorded.present);
            await removePreflighted(unrecorded.present);
            const unavailable = [...recorded.present.map(({ file }) => file), ...recorded.gone];
            if (!records && unavailable.length > 0) await markUnavailable(current.workspaceId, unavailable);
            if (folder) await removeEmptyFolder(folder);
            result = {
              status: 'completed', acceptedRevision: current.revision,
              deletedArtifactIds: recorded.present.map(({ file }) => file.artifactId),
              ...(deleted ? { deletedRecordCounts: deleted.counts } : {}),
            };
            break;
          }
          if (scope === 'application_records') {
            const bridgeCleanup = await authority.removeWorkspaceBridgeAuthority(current.workspaceId);
            let deleted;
            try {
              deleted = await backend.internal({
                kind: 'delete_workspace_records',
                workspaceId: current.workspaceId,
                expectedFingerprint: current.applicationRecords.fingerprint,
              });
            } catch (error) {
              try {
                await bridgeCleanup.rollback();
              } catch (rollbackError) {
                throw new AggregateError(
                  [error, rollbackError],
                  'application-record deletion failed and workspace bridge authority could not be restored',
                );
              }
              throw error;
            }
            result = {
              status: 'completed', acceptedRevision: current.revision,
              deletedArtifactIds: [], deletedRecordCounts: deleted.counts,
            };
            break;
          }
          const filesToDelete = await preflightGeneratedFiles(current.generatedFiles);
          await removePreflighted(filesToDelete.present, (file) => markUnavailable(current.workspaceId, [file]));
          if (filesToDelete.gone.length > 0) await markUnavailable(current.workspaceId, filesToDelete.gone);
          result = {
            status: 'completed', acceptedRevision: current.revision,
            deletedArtifactIds: filesToDelete.present.map(({ file }) => file.artifactId),
          };
          break;
        }
        case 'start_job': {
          const started = await backend.internal({
            kind: 'start_job_template',
            workspaceId: command.payload.workspaceId,
            templateId: command.payload.executableId,
            args: command.payload.args,
            jobId: `job:${randomUUID()}`,
            ...(command.payload.taskId ? { taskId: command.payload.taskId } : {}),
          });
          if (!started.job) {
            result = unsupported('start_job', `Executable ID ${command.payload.executableId} is not allowed.`);
            break;
          }
          result = { jobId: started.job.jobId, acceptedRevision: started.revision };
          break;
        }
        case 'cancel_job': {
          const cancelled = await backend.internal({
            kind: 'cancel_job', workspaceId: command.payload.workspaceId, jobId: command.payload.jobId,
          });
          if (cancelled.result === 'not_owned') {
            result = unsupported('cancel_job', 'The job belongs to a prior process and cannot be cancelled safely.');
          } else if (cancelled.result === 'already_terminal' || cancelled.result === 'not_found') {
            result = { status: 'blocked', detail: `Job cancellation is ${cancelled.result.replaceAll('_', ' ')}.` };
          } else {
            result = { acceptedRevision: cancelled.revision };
          }
          break;
        }
        case 'create_worktree': {
          const created = await backend.internal({
            kind: 'create_worktree',
            workspaceId: command.payload.workspaceId,
            assignmentId: command.payload.assignmentId,
            baseline: command.payload.baseline,
            worktreeId: `worktree:${randomUUID()}`,
            expectedRevision: command.expectedRevision,
          });
          result = { worktreeId: created.worktree.worktreeId, acceptedRevision: created.revision };
          break;
        }
        case 'integrate_worktree': {
          const integrated = await backend.internal({
            kind: 'integrate_worktree', ...command.payload, expectedRevision: command.expectedRevision,
          });
          result = { acceptedRevision: integrated.revision };
          break;
        }
        case 'remove_worktree': {
          try {
            const removed = await backend.internal({
              kind: 'remove_worktree', ...command.payload, expectedRevision: command.expectedRevision,
            });
            // A copy another Merge or Remove holds comes back untouched, in that operation's state.
            const { state } = removed.worktree;
            result = state === 'removed' ? { acceptedRevision: removed.revision } : {
              status: 'blocked',
              detail: state === 'integrating'
                ? 'The working copy is being merged.' : 'The working copy is already being removed.',
            };
          } catch {
            // Git's own message names the copy's path under app data, so the window gets the reasons alone.
            result = {
              status: 'blocked',
              detail: 'The working copy was not removed: its session is still open, or it changed since it was merged.',
            };
          }
          break;
        }
        default:
          assertUtilityCommand(command);
          result = await backend.command(command);
      }
      return result as CommandResults[K];
    },

    async read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]> {
      const read = request as AnyReadEnvelope;
      const result = await executePrivilegedRead(read, {
        backend, exportPreviews, deletionPreviews, supportPreviews, updatesEnabled: Boolean(authority.applyUpdate),
        keepingAwake: () => authority.keepingAwake(), appVersion: authority.appVersion,
        chrome: {
          canOpen: Boolean(authority.openChrome),
          ...authority.extensionFolder ? { extensionFolder: authority.extensionFolder } : {},
        },
        detection,
      });
      return result as ReadResults[K];
    },
  };
}
