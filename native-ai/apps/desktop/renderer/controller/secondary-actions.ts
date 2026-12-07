import {
  enableDeclaredSet, updatePolicyToggle, validatePolicy, type AccountKindOf, type UserPolicy,
} from '@native-ai/policy/policy';
import { parseStrict, sameSurfaceKey, workspacePermitsTarget } from '@native-ai/shared/browser';
import type { ApprovalSummary, CommandResults } from '../../shared/contracts.ts';
import type { DesktopAppController } from './types.ts';
import type { ControllerRuntime } from './runtime.ts';
import { errorMessage, requireWorkspace, unsupported } from './runtime.ts';

type SecondaryActions = Pick<DesktopAppController,
  | 'editPolicy' | 'editPolicyTree' | 'enableAllPolicyTargets' | 'previewPolicy' | 'savePolicy' | 'useAllAccounts'
  | 'decideApproval'
  | 'editModelNotes' | 'discardModelNotes' | 'saveModelNotes' | 'undoModelNotes' | 'refreshModelNotes'
  | 'createJobTemplate' | 'startJob' | 'cancelJob' | 'createWorktree' | 'integrateWorktree' | 'removeWorktree'
  | 'previewExport' | 'executeExport' | 'previewDiagnostics' | 'executeSupportExport'
  | 'previewDeletion' | 'executeGeneratedFileDeletion' | 'executeApplicationRecordDeletion'
  | 'executeFileAndRecordDeletion' | 'applyUpdate'>;

const NO_MODEL_NOTES_DRAFT = { modelNotesDraft: undefined, modelNotesDraftRevision: undefined };

export function secondaryActions(runtime: ControllerRuntime): SecondaryActions {
  const { operation, read, command, update, reportResult, refreshBootstrap } = runtime;
  const editPolicyDraft = (edit: (policy: UserPolicy) => UserPolicy): void => {
    try {
      const updated = edit(validatePolicy(parseStrict(runtime.state().policyDraft)));
      update({
        policyDraft: JSON.stringify(updated, null, 2), policyPreview: undefined,
        error: undefined, notice: 'Policy draft updated. Preview before saving.',
      });
    } catch (error) { update({ error: errorMessage(error) }); }
  };
  // How each account was connected, so a provider's browser account and official client can be enabled together.
  const accountKind = (): AccountKindOf => {
    const methods = new Map((runtime.state().connections?.connections ?? [])
      .map(({ connectionId, method }) => [connectionId, method]));
    return (accountBindingId) => methods.get(accountBindingId);
  };
  // Only an unsupported result leaves the one-use deletion preview unconsumed; any other outcome needs a new review.
  const executeDeletion = async (
    scopes: Array<'generated_files' | 'application_records'>, missing: string,
  ): Promise<CommandResults['execute_deletion']> => {
    const preview = runtime.state().deletionPreview;
    if (!preview) throw new Error(missing);
    const result = await command('execute_deletion', preview.revision, { previewId: preview.previewId, scopes })
      .catch((error: unknown) => { update({ deletionPreview: undefined }); throw error; });
    if (!unsupported(result)) update({ deletionPreview: undefined });
    return result;
  };
  return {
    editPolicy(json) { update({ policyDraft: json, policyPreview: undefined }); },
    editPolicyTree(path, enabled) {
      // A model is a target only through an enabled effort, so ticking a model that offers one effort ticks that effort.
      const efforts = enabled && path.modelId && !path.effortId
        ? [...new Set((runtime.state().connections?.targets ?? []).map(({ identity }) => identity).filter((target) =>
          target.providerId === path.providerId && target.accountBindingId === path.accountBindingId &&
          target.nativeModeId === path.nativeModeId && target.modelId === path.modelId).map(({ effortId }) => effortId))]
        : [];
      const toggled = efforts.length === 1 ? { ...path, effortId: efforts[0] } : path;
      editPolicyDraft((policy) => updatePolicyToggle(policy, toggled, enabled, accountKind()));
    },
    enableAllPolicyTargets(providerId, requested) {
      const targets = (runtime.state().connections?.targets ?? []).map(({ identity }) => identity)
        .filter((target) => target.providerId === providerId && requested.some((key) => sameSurfaceKey(target, key)));
      editPolicyDraft((policy) => [...new Set(targets.map(({ accountBindingId }) => accountBindingId))]
        .reduce((next, accountBindingId) => enableDeclaredSet(next, providerId,
          targets.filter((target) => target.accountBindingId === accountBindingId), accountKind()), policy));
    },
    useAllAccounts: (members) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      const current = state.workspaceParticipation;
      if (!current || current.workspaceId !== workspaceId) throw new Error('Workspace participation is unavailable.');
      if (!state.policy) throw new Error('The policy is unavailable.');
      if (state.policyDraft !== state.policy.policyJson) throw new Error('Save or discard your policy changes first.');
      const kind = accountKind();
      const targets = (state.connections?.targets ?? []).map(({ identity }) => identity);
      const policy = [...new Set(targets.map(({ providerId, accountBindingId }) =>
        JSON.stringify([providerId, accountBindingId])))].map((key) => JSON.parse(key) as [string, string])
        .reduce((next, [providerId, accountBindingId]) => enableDeclaredSet(next, providerId, targets.filter((target) =>
          target.providerId === providerId && target.accountBindingId === accountBindingId), kind),
        validatePolicy(parseStrict(state.policy.policyJson)));
      const policyJson = JSON.stringify(policy, null, 2);
      // Previewed first, so a policy that cannot be saved turns nothing on.
      const preview = await read('policy_preview', { policyJson });
      if (preview.errors.length > 0) throw new Error('Resolve policy preview errors before saving.');
      await command('set_workspace_participation', current.revision, { workspaceId, accountParticipation: [
        ...current.accountParticipation.filter((member) => !workspacePermitsTarget(members, member)), ...members] });
      await command('save_policy', preview.revision, {
        policyJson, cancelAffectedActiveTurns: false,
      });
      const [saved, workspaceParticipation, workspaceAuthority, connections] = await Promise.all([
        read('policy', {}), read('workspace_participation', { workspaceId }),
        read('workspace_authority', { workspaceId }), read('connection_status', {}),
      ]);
      update({
        policy: saved, policyDraft: saved.policyJson, policyPreview: undefined, workspaceParticipation,
        workspaceAuthority, connections, notice: 'Every account is on, with every model it offers.',
      });
    }),
    previewPolicy: () => operation(async () => {
      update({ policyPreview: await read('policy_preview', { policyJson: runtime.state().policyDraft }) });
    }),
    savePolicy: (cancelAffectedActiveTurns = false) => operation(async () => {
      const state = runtime.state();
      const preview = state.policyPreview;
      if (!preview) throw new Error('Preview this exact policy JSON before saving.');
      if (preview.errors.length > 0) throw new Error('Resolve policy preview errors before saving.');
      const result = await command('save_policy', preview.revision, {
        policyJson: state.policyDraft, cancelAffectedActiveTurns,
      });
      const policy = await read('policy', {});
      update({
        policy, policyDraft: policy.policyJson, policyPreview: undefined,
        notice: `Policy saved.${cancellationResultNotice(result.cancellationResults)}`,
      });
    }),
    editModelNotes(notes) {
      const { modelNotes, modelNotesDraft, modelNotesDraftRevision } = runtime.state();
      update({ modelNotesDraft: notes, modelNotesDraftRevision: modelNotesDraft ? modelNotesDraftRevision : modelNotes?.revision });
    },
    discardModelNotes() { update(NO_MODEL_NOTES_DRAFT); },
    saveModelNotes: () => operation(async () => {
      const { modelNotes, modelNotesDraft, modelNotesDraftRevision } = runtime.state();
      if (!modelNotes || !modelNotesDraft) throw new Error('There are no model-note changes to save.');
      await command('save_model_notes', modelNotesDraftRevision ?? modelNotes.revision, {
        notesJson: JSON.stringify(modelNotesDraft),
      });
      update({ modelNotes: await read('model_notes', {}), ...NO_MODEL_NOTES_DRAFT, notice: 'Model notes saved.' });
    }),
    undoModelNotes: () => operation(async () => {
      const { modelNotes } = runtime.state();
      if (!modelNotes) throw new Error('Model notes are unavailable.');
      await command('undo_model_notes', modelNotes.revision, {});
      update({
        modelNotes: await read('model_notes', {}), ...NO_MODEL_NOTES_DRAFT,
        notice: 'Model notes restored to the version before the last change.',
      });
    }),
    refreshModelNotes: (everything) => operation(async () => {
      const state = runtime.state();
      if (!state.modelNotes) throw new Error('Model notes are unavailable.');
      if (state.modelNotesDraft) throw new Error('Save or discard your note changes before refreshing.');
      await command('refresh_model_notes', state.modelNotes.revision, { workspaceId: requireWorkspace(state), everything });
      const [, modelNotes] = await Promise.all([refreshBootstrap(), read('model_notes', {})]);
      update({
        modelNotes,
        notice: 'Refresh started as a task. The notes update when it finishes; Undo reverts it.',
      });
    }),
    decideApproval: (approvalId, choice) => operation(async () => {
      const shown = runtime.state().approvals?.items ?? [];
      const approval = shown.find((item) => item.approvalId === approvalId);
      if (!approval) throw new Error('The approval is no longer visible.');
      // Main checks a decision against its own task's approvals by that task's revision. The screen shows every
      // task's, so the decision goes only while the task's own read still holds exactly what the screen showed.
      const current = await read('approvals', { taskId: approval.taskId });
      if (!sameApprovals(current.items, shown.filter(({ taskId }) => taskId === approval.taskId))) {
        update({ approvals: await read('approvals', {}) });
        throw new Error('The approvals changed since they were shown. Review them again.');
      }
      const result = await command('decide_approval', current.revision, {
        taskId: approval.taskId,
        approvalId,
        choice,
        approvalRevision: approval.revision,
        actionDigest: approval.actionDigest,
      });
      reportResult(result, 'Dispatch decision recorded.');
      update({ approvals: await read('approvals', {}) });
    }),
    createJobTemplate: (label) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      const picked = await command('pick_job_executable', state.jobs?.revision ?? 0, {});
      if (unsupported(picked)) { update({ notice: picked.detail }); return; }
      const created = await command('create_job_template', state.jobs?.revision ?? 0, {
        workspaceId, selectionToken: picked.selectionToken, label, fixedArgs: [], allowUserArgs: true,
        timeoutMs: 60 * 60 * 1_000,
      });
      update({ jobs: await read('jobs', { workspaceId }), notice: `Approved ${picked.displayName} as ${label}.` });
      if (!created.templateId) throw new Error('job template creation returned no identity');
    }),
    startJob: (executableId, args) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      const taskId = state.task?.workspaceId === workspaceId ? state.task.taskId : undefined;
      const result = await command('start_job', state.jobs?.revision ?? 0, {
        workspaceId, executableId, args, ...(taskId ? { taskId } : {}),
      });
      reportResult(result, 'Local job started.');
      update({ jobs: await read('jobs', { workspaceId }) });
    }),
    cancelJob: (jobId) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      reportResult(await command('cancel_job', state.jobs?.revision ?? 0, { workspaceId, jobId }), 'Job cancellation requested.');
      update({ jobs: await read('jobs', { workspaceId }) });
    }),
    createWorktree: (assignmentId, baseline) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      reportResult(await command('create_worktree', state.jobs?.worktreeRevision ?? 0, {
        workspaceId, assignmentId, baseline,
      }), 'Isolated assignment worktree created.');
      update({ jobs: await read('jobs', { workspaceId }) });
    }),
    integrateWorktree: (worktreeId, resultCommit) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      reportResult(await command('integrate_worktree', state.jobs?.worktreeRevision ?? 0, {
        workspaceId, worktreeId, resultCommit,
      }), 'Worktree result integrated serially into the workspace.');
      update({ jobs: await read('jobs', { workspaceId }) });
    }),
    removeWorktree: (worktreeId) => operation(async () => {
      const state = runtime.state();
      const workspaceId = requireWorkspace(state);
      reportResult(await command('remove_worktree', state.jobs?.worktreeRevision ?? 0, {
        workspaceId, worktreeId,
      }), 'Working copy removed.');
      update({ jobs: await read('jobs', { workspaceId }) });
    }),
    previewExport: () => operation(async () => {
      const workspaceId = requireWorkspace(runtime.state());
      update({ exportPreview: await read('export_preview', { workspaceId }) });
    }),
    executeExport: () => operation(async () => {
      const preview = runtime.state().exportPreview;
      if (!preview) throw new Error('Preview the export before choosing a destination.');
      const destination = await command('pick_export_destination', preview.revision, {});
      if (unsupported(destination)) { update({ notice: destination.detail }); return; }
      update({ exportPreview: undefined }); // execute_export consumes the one-use preview whatever its outcome.
      const result = await command('execute_export', preview.revision, {
        previewId: preview.previewId, destinationToken: destination.destinationToken,
      });
      reportResult(result, result.status === 'completed' ? `Exported to ${result.exportDirectoryName}.` : result.detail);
    }),
    previewDiagnostics: () => operation(async () => {
      update({ diagnosticsPreview: await read('diagnostics_preview', {}) });
    }),
    executeSupportExport: (includedEntryIds) => operation(async () => {
      const preview = runtime.state().diagnosticsPreview;
      if (!preview) throw new Error('Preview diagnostics before exporting a support bundle.');
      const destination = await command('pick_export_destination', preview.revision, {});
      if (unsupported(destination)) { update({ notice: destination.detail }); return; }
      update({ diagnosticsPreview: undefined }); // execute_support_export consumes the one-use preview.
      const result = await command('execute_support_export', preview.revision, {
        previewId: preview.previewId, destinationToken: destination.destinationToken, includedEntryIds,
      });
      reportResult(result, result.status === 'completed' ? `Support bundle exported to ${result.exportDirectoryName}.` : result.detail);
    }),
    previewDeletion: (taskId) => operation(async () => {
      const workspaceId = requireWorkspace(runtime.state());
      update({ deletionPreview: await read('deletion_preview', { workspaceId, ...(taskId ? { taskId } : {}) }) });
    }),
    executeGeneratedFileDeletion: () => operation(async () => {
      const result = await executeDeletion(['generated_files'], 'Preview deletion before deleting generated files.');
      reportResult(result, result.status === 'completed' ? `Deleted ${result.deletedArtifactIds.length} generated file(s).` : result.detail);
    }),
    executeApplicationRecordDeletion: () => operation(async () => {
      const result = await executeDeletion(['application_records'],
        'Preview deletion before deleting application records.');
      reportResult(result, result.status === 'completed'
        ? 'Application records deleted. Workspace files and provider content were not deleted.' : result.detail);
      if (result.status === 'completed') {
        update({ task: undefined, files: undefined, activity: undefined, usage: undefined });
        await refreshBootstrap();
      }
    }),
    executeFileAndRecordDeletion: () => operation(async () => {
      const result = await executeDeletion(['generated_files', 'application_records'],
        'Preview deletion before deleting a task.');
      reportResult(result, result.status === 'completed'
        ? `Deleted the task's ${result.deletedArtifactIds.length} recorded file(s), its other files and its records.`
        : result.detail);
      if (result.status === 'completed') {
        update({ task: undefined, files: undefined, activity: undefined, usage: undefined });
        await refreshBootstrap();
      }
    }),
    applyUpdate: () => operation(async () => {
      const status = runtime.state().updateStatus;
      if (!status) throw new Error('Update status is unavailable.');
      const result = await command('apply_update', status.revision, {});
      if (result.status === 'installing') update({ notice: `Installing Native AI Coordinator ${result.version}.` });
      else update({ notice: result.status === 'deferred' ? result.reason : result.detail });
      update({ updateStatus: await read('update_status', {}) });
    }),
  };
}

/** Whether two reads hold the same approvals, each at the same revision and in the same state, in any order. */
function sameApprovals(left: readonly ApprovalSummary[], right: readonly ApprovalSummary[]): boolean {
  const written = (items: readonly ApprovalSummary[]) => items.map((item) => JSON.stringify(item)).sort().join('\n');
  return written(left) === written(right);
}

function cancellationResultNotice(results: CommandResults['save_policy']['cancellationResults']): string {
  const requested = results.filter(({ status }) => status === 'queued' || status === 'already_requested');
  const failed = results.filter(({ status }) => status === 'failed');
  const terminal = results.filter(({ status }) => status === 'already_terminal');
  return [
    requested.length > 0 ? ` Cancellation requested for ${requested.map(({ sessionId }) => sessionId).join(', ')}.` : '',
    failed.length > 0 ? ` Cancellation could not be requested for ${failed.map(({ sessionId, detail }) =>
      `${sessionId}${detail ? `: ${detail}` : ''}`).join(', ')}.` : '',
    terminal.length > 0 ? ` ${terminal.map(({ sessionId }) => sessionId).join(', ')} already terminal.` : '',
  ].join('');
}
