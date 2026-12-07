// Deterministic validation of a router proposal. The router supplies only a proposal; resource state, completion
// criteria, and approvals come from local state. A replay of a step is the executor's to find, by the step's identity.

import { sessionName, type ExecutableAction } from './planner-decision.ts';
import type { RouterInput } from './types.ts';
import { requiredOperationsForWorkerDispatch, type ArtifactRef, type ResolvedTarget } from '@native-ai/shared';

export interface GuardResult {
  ok: boolean;
  reason?: string;
}

/** Validate one action against the input its decision was made on. */
export function validateExecutableDispatch(action: ExecutableAction, input: RouterInput): GuardResult {
  // Where a step may go is the menu's (resolveStep), which resolved the action on this same input: it offers a new chat
  // only on an eligible option, and a session only when it can take its next turn. So the step's target is read here,
  // not judged again, and the step is checked only for what the menu does not decide.
  const targetId = action.kind === 'create_assignment'
    ? action.targetId
    : input.activeSessions.find(({ sessionId }) => sessionId === action.sessionId)!.target.targetId;
  // Send start enforces this same set, as a browser adapter does for a file input before it sends, so a plan the guard
  // accepts is never refused at the native boundary for want of an operation.
  const operations = input.operationSupportByTarget?.[targetId] ?? [];
  const missing = requiredOperationsForWorkerDispatch(
    input.taskConstraints?.requiredOps, action.artifactIds.length > 0 ? 'files' : 'none',
  ).find((operation) => !operations.includes(operation));
  if (missing) {
    return fail(action.kind === 'create_assignment'
      ? `target does not support ${missing} for this assignment: ${targetId}`
      : `session target does not support ${missing} for this turn: ${targetId}`);
  }
  // The task's required inputs; whether each input is a ready file of the workspace at its pinned revision is the send
  // start's (resolveReadyFileInputs).
  const omittedRequired = input.taskConstraints?.requiredArtifactIds?.find((artifactId) =>
    !action.artifactIds.includes(artifactId));
  return omittedRequired ? fail(`required file is missing: ${requiredFileName(input.artifacts, omittedRequired)}`) : ok();
}

/**
 * A file the task requires, as the brief names it: its path. A required id is a recorded file of the task's workspace,
 * the only kind New task offers, which the task's artifacts hold (listArtifacts).
 */
export function requiredFileName(artifacts: readonly ArtifactRef[], artifactId: string): string {
  return artifacts.find((artifact) => artifact.artifactId === artifactId)!.relativePath;
}

/**
 * The target `action` goes to, as the menu offers it now: a new chat's option, or the option of the bound session it
 * continues; otherwise why the menu does not offer it. A planned or approved step is resolved by it when it acts, as the
 * menu may have changed since its decision; when the decision is made, the menu itself decides (resolveStep).
 */
export function offeredTarget(
  action: ExecutableAction,
  input: RouterInput,
): { ok: true; target: ResolvedTarget } | { ok: false; reason: string } {
  if (action.kind === 'create_assignment') {
    const target = input.eligible.find((candidate) => candidate.targetId === action.targetId);
    return target ? { ok: true, target } : fail(`target not in the eligible catalog: ${action.targetId}`);
  }
  const session = input.activeSessions.find((candidate) => candidate.sessionId === action.sessionId);
  if (!session) return fail(`session ${sessionName(input.steps, action.sessionId).name} is not currently bound`);
  return input.eligible.some((candidate) => candidate.targetId === session.target.targetId)
    ? { ok: true, target: session.target }
    : fail(`session target is no longer eligible; future turns are denied: ${session.target.targetId}`);
}

const ok = (): GuardResult => ({ ok: true });
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
