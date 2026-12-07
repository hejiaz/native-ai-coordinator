import { CoordinatorDatabase, CoordinatorService, RevisionConflictError } from '@native-ai/coordinator';
import { validatePolicy } from '@native-ai/policy';
import { parseStrict, subscriptionAccountIdOf, type ApprovalChoice } from '@native-ai/shared';
import type { CommandEnvelope, CommandResults } from '../../shared/contracts.ts';
import { WorkspaceTransferService } from '../workspace/transfers.ts';
import { checkConnection, disconnectConnection } from './connections.ts';
import type { UtilityCommandEnvelope, UtilityCommandName } from './internal-contracts.ts';
import { policyImpact } from './policy-impact.ts';
import { assertBootstrapRevision, assertSessionRevision, snapshotRevision } from './projections.ts';
import { readConnectionStatus } from './reads.ts';

export function executeDesktopCommand<K extends UtilityCommandName>(
  request: CommandEnvelope<K>,
  service: CoordinatorService,
  database: CoordinatorDatabase,
  workspaceTransfers: WorkspaceTransferService,
): Promise<CommandResults[K]>;
export async function executeDesktopCommand(
  request: UtilityCommandEnvelope,
  service: CoordinatorService,
  database: CoordinatorDatabase,
  workspaceTransfers: WorkspaceTransferService,
): Promise<CommandResults[UtilityCommandName]> {
  switch (request.command) {
    case 'create_task': {
      await assertBootstrapRevision(database, request.expectedRevision);
      const task = await service.createTask({
        workspaceId: request.payload.workspaceId,
        goal: request.payload.goal,
        agentFolder: request.payload.agentFolder,
        constraints: request.payload.constraints,
        planningPreferences: request.payload.planningPreferences,
      });
      return { taskId: task.taskId, acceptedRevision: task.controlRevision };
    }
    case 'update_task_planning_preferences': {
      const task = await service.updateTaskPlanningPreferences(
        request.payload.taskId,
        request.payload.preferences,
        request.expectedRevision,
      );
      return { acceptedRevision: task.planningPreferenceRevision };
    }
    case 'set_workspace_participation': {
      const connected = new Set((await database.listAccountBindings()).map(({ bindingId }) => bindingId));
      const unavailable = request.payload.accountParticipation.find(({ accountBindingId }) =>
        !connected.has(accountBindingId));
      if (unavailable) {
        throw new Error(`workspace participation requires a connected provider account: ${unavailable.accountBindingId}`);
      }
      const participation = await database.setWorkspaceAccountParticipationAndRequestCancellations(
        request.payload.workspaceId,
        request.payload.accountParticipation,
        request.expectedRevision,
        new Date().toISOString(),
      );
      return { acceptedRevision: participation.revision };
    }
    case 'check_connection':
      return checkConnection(request.payload.connectionId, request.expectedRevision, service, database);
    case 'disconnect_connection':
      return disconnectConnection(request.payload.connectionId, request.expectedRevision, database);
    case 'link_subscription_accounts':
    case 'unlink_subscription_account': {
      const snapshot = await readConnectionStatus(database);
      if (snapshot.revision !== request.expectedRevision) {
        throw new Error(`connection revision conflict: expected ${request.expectedRevision}, current ${snapshot.revision}`);
      }
      if (request.command === 'link_subscription_accounts') {
        const accountBindingIds = request.payload.accountBindingIds.toSorted();
        const binding = (await database.listAccountBindings()).find(({ bindingId }) => bindingId === accountBindingIds[0]);
        if (!binding) throw new Error('subscription association requires an existing native binding');
        await database.saveSubscriptionAccount({
          subscriptionAccountId: subscriptionAccountIdOf(binding.providerId, accountBindingIds),
          providerId: binding.providerId,
          accountBindingIds,
        });
      } else {
        if (!await database.removeSubscriptionAccount(request.payload.subscriptionAccountId)) {
          throw new Error('subscription association no longer exists');
        }
      }
      return { acceptedRevision: (await readConnectionStatus(database)).revision };
    }
    // Each task command is checked once, by the coordinator, against the fact it changes: an instruction against the
    // task's instruction revision, which the task read names; a replacement against the replaced session's revision.
    // The task's record is no token: background work rewrites it on every send.
    case 'add_instruction': {
      const task = await service.addInstruction(request.payload.taskId, request.payload.text, request.expectedRevision);
      return { acceptedRevision: task.instructionRevision };
    }
    case 'send_session_input': {
      // A session input names the exact session revision; the coordinator checks it as it records the input.
      const task = await service.sendSessionInput(request.payload);
      return { acceptedRevision: task.instructionRevision };
    }
    case 'replace_session': {
      const task = await service.replaceSession(
        request.payload.taskId,
        request.payload.sessionId,
        request.payload.text,
        request.payload.artifactIds,
        request.expectedRevision,
      );
      return { acceptedRevision: task.instructionRevision };
    }
    case 'execute_workspace_transfer':
      return workspaceTransfers.execute(request.payload.previewToken, request.expectedRevision);
    // Pause, Resume and Stop carry no revision: each acts on the task as it is now, and pausing or stopping a task that
    // is not running changes nothing.
    case 'pause_task':
    case 'resume_task': {
      if (request.command === 'pause_task') await service.pauseTask(request.payload.taskId);
      else await service.resumeTask(request.payload.taskId);
      const task = await requireTask(database, request.payload.taskId);
      return { acceptedRevision: task.instructionRevision };
    }
    case 'stop_task': {
      await service.stopTask(request.payload.taskId);
      const task = await requireTask(database, request.payload.taskId);
      return { acceptedRevision: task.instructionRevision };
    }
    case 'save_policy': {
      // The draft saves at the revision it was read at; savePolicy refuses it once the policy has moved on.
      const nextPolicy = validatePolicy(parseStrict(request.payload.policyJson));
      const impact = await policyImpact(nextPolicy, database);
      const saved = await database.savePolicy(nextPolicy, request.expectedRevision);
      const cancellationResults: Array<{
        sessionId: string;
        status: 'queued' | 'already_requested' | 'already_terminal' | 'failed';
        detail?: string;
      }> = [];
      if (request.payload.cancelAffectedActiveTurns) {
        for (const sessionId of impact.affectedActiveSessionIds) {
          const session = await database.readSession(sessionId);
          if (!session) {
            cancellationResults.push({ sessionId, status: 'failed', detail: 'session record is unavailable' });
            continue;
          }
          try {
            const result = await service.requestSessionCancellation(sessionId);
            cancellationResults.push({ sessionId, status: result.status });
          } catch (error) {
            cancellationResults.push({
              sessionId,
              status: 'failed',
              detail: error instanceof Error ? error.message : 'native cancellation request failed',
            });
          }
        }
      }
      return { acceptedRevision: saved.revision, cancellationResults };
    }
    case 'save_model_notes':
      return { acceptedRevision: (await database.saveModelNotes(parseStrict(request.payload.notesJson), request.expectedRevision)).revision };
    case 'undo_model_notes':
      return { acceptedRevision: (await database.undoModelNotes(request.expectedRevision)).revision };
    case 'refresh_model_notes': {
      const { revision } = await database.readModelNotes();
      if (revision !== request.expectedRevision) {
        throw new RevisionConflictError(`model notes revision conflict: expected ${request.expectedRevision}, current ${revision}`);
      }
      const { taskId } = await service.refreshModelNotes(request.payload.workspaceId, request.payload.everything);
      return { taskId, acceptedRevision: revision };
    }
    case 'refresh_subscription_resource': {
      const result = await service.refreshSubscriptionResource(
        request.payload.workspaceId, request.payload.targetId, request.expectedRevision,
      );
      if (result.status === 'supported') {
        return {
          status: 'supported',
          acceptedRevision: result.snapshotRevision,
          detail: 'Subscription allowance refreshed without a model turn.',
        };
      }
      if (result.status === 'unsupported') return unsupported(request.command, result.detail);
      if (result.status === 'unknown') return {
        status: 'unknown', detail: result.detail, retainedRevision: request.expectedRevision,
      };
      return {
        status: 'failed', operation: request.command, detail: result.detail,
        retainedRevision: request.expectedRevision,
      };
    }
    case 'decide_approval':
      return decideApproval(
        request.payload.taskId,
        request.payload.approvalId,
        request.payload.choice,
        request.payload.approvalRevision,
        request.payload.actionDigest,
        request.expectedRevision,
        service,
        database,
      );
    case 'open_session':
      return reopenSession(request.payload.sessionId, request.expectedRevision, service, database);
    case 'close_session': {
      const session = await database.readSession(request.payload.sessionId);
      if (!session) return unsupported(request.command, 'The exact native session is unavailable.');
      assertSessionRevision(session, request.expectedRevision);
      try {
        const closed = await service.closeSession(session.sessionId, session.updatedAt);
        return { acceptedRevision: closed.controlRevision };
      } catch (error) {
        return {
          status: 'blocked',
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    }
    case 'cancel_session': {
      const session = await database.readSession(request.payload.sessionId);
      if (!session) return unsupported(request.command, 'The exact native session is unavailable.');
      assertSessionRevision(session, request.expectedRevision);
      const result = await service.requestSessionCancellation(session.sessionId, request.payload.turnId);
      if (result.status === 'already_terminal') {
        return { status: 'blocked', detail: 'The exact native session has no active turn to cancel.' };
      }
      const updated = await database.readSession(session.sessionId);
      if (!updated) {
        return {
          status: 'blocked',
          detail: 'The exact native session disappeared after cancellation was queued.',
        };
      }
      return { acceptedRevision: updated.controlRevision };
    }
  }
}

async function decideApproval(
  taskId: string,
  approvalId: string,
  choice: ApprovalChoice,
  approvalRevision: number,
  actionDigest: string,
  expectedRevision: number,
  service: CoordinatorService,
  database: CoordinatorDatabase,
): Promise<CommandResults['decide_approval']> {
  if (snapshotRevision(await database.listDispatchConfirmations(taskId)) !== expectedRevision) {
    throw new Error('approval revision conflict');
  }
  // Storage refuses an approval id that names no dispatch confirmation of the task.
  await service.decideDispatchConfirmation(
    taskId,
    approvalId,
    choice === 'deny' ? 'denied' : 'approved',
    approvalRevision,
    actionDigest,
  );
  return { acceptedRevision: snapshotRevision(await database.listDispatchConfirmations(taskId)) };
}

async function reopenSession(
  sessionId: string,
  expectedRevision: number,
  service: CoordinatorService,
  database: CoordinatorDatabase,
): Promise<CommandResults['open_session']> {
  const session = await database.readSession(sessionId);
  if (!session) return unsupported('open_session', 'The exact native session is unavailable.');
  assertSessionRevision(session, expectedRevision);
  const result = await service.reopenSession(sessionId, session.updatedAt);
  if (result.status === 'supported') {
    return { acceptedRevision: result.value.session.controlRevision };
  }
  if (result.status === 'unsupported') return unsupported('open_session', result.detail);
  return {
    status: 'failed', operation: 'open_session', detail: result.detail,
    retainedRevision: expectedRevision,
  };
}

function unsupported(operation: UtilityCommandName, detail: string) {
  return { status: 'unsupported' as const, operation, detail };
}

async function requireTask(database: CoordinatorDatabase, taskId: string) {
  const task = await database.readTask(taskId);
  if (!task) throw new Error(`unknown task: ${taskId}`);
  return task;
}
