import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { CoordinatorEvent } from '@native-ai/coordinator';
import type { AttemptRecord } from '@native-ai/shared';

import { redactedMessage, type PrivateRoots } from '../security/redacted-message.ts';
import { setLatestAttempt } from './attempt-projection-index.ts';

/**
 * Builds metadata-only integration diagnostics; prompt, outcome, and filesystem content are excluded, and so is any
 * private path or secret the event's detail holds.
 */
export async function coordinatorDiagnosticContext(
  database: CoordinatorDatabase,
  event: CoordinatorEvent,
  roots: PrivateRoots,
): Promise<Record<string, unknown>> {
  const eventDetail = event.detail ? { detail: redactedMessage(event.detail, roots).slice(0, 1_024) } : {};
  if (!event.taskId) return { failureStage: event.type, ...eventDetail };
  const task = await database.readTask(event.taskId);
  if (!task) return { taskId: event.taskId, failureStage: event.type, ...eventDetail };
  // A failed operation can be opening a different session, before it has any attempt. Its event carries no turn
  // identity, so the task's latest worker is not evidence of which operation failed.
  if (event.type === 'operation_failed') return {
    taskId: task.taskId, failureStage: event.type, ...eventDetail,
    instructionRevision: task.instructionRevision, policyRevision: task.policyRevision,
  };
  // The task's latest turn, of its turns listed oldest prepared first.
  const latest = new Map<string, AttemptRecord>();
  for (const turn of await database.listAttempts(task.taskId)) setLatestAttempt(latest, task.taskId, turn);
  const attempt = latest.get(task.taskId);
  const session = attempt ? await database.readSession(attempt.sessionId) : null;
  return {
    taskId: task.taskId,
    failureStage: event.type,
    ...eventDetail,
    instructionRevision: task.instructionRevision,
    policyRevision: task.policyRevision,
    ...(attempt ? {
      attemptId: attempt.attemptId,
      transport: attempt.transport,
      ...(session ? {
        targetId: session.requested.targetId,
        providerId: session.requested.key.providerId,
        accountBindingId: session.requested.key.accountBindingId,
      } : {}),
      deliveryEvidence: attempt.state.delivery,
      nativeTurnState: attempt.state.turn,
      artifactState: attempt.state.artifact,
    } : {}),
    ...(session?.nativeVersion ? { nativeVersion: session.nativeVersion } : {}),
  };
}
