import { createDefaultPolicy, taskPlanningPreferencesFromPolicy } from '@native-ai/policy';
import { AGENT_FOLDER_ROOT, createWorkerTurnRequest, type WorkerTurnRequest } from '@native-ai/shared';
import type { TaskPlanningPreferences } from '@native-ai/shared';

/** The fake account's work mode at its one model, which the fixtures' tasks plan in. */
export const FIXTURE_PLANNER = {
  providerId: 'fake', accountBindingId: 'fake-account', nativeModeId: 'work', modelId: 'model',
  effortId: 'provider_default',
};

/** A task's authority fields; `seats` is how many of its planner steps may run at once (the policy default if unset). */
export function taskAuthority(maxNativeTurns: number, seats?: number): {
  controlRevision: number;
  agentFolder: string;
  planningPreferences: TaskPlanningPreferences;
  planningPreferenceRevision: number;
} {
  const planningPreferences = taskPlanningPreferencesFromPolicy(createDefaultPolicy());
  planningPreferences.maxNativeTurns = maxNativeTurns;
  if (seats !== undefined) planningPreferences.maxConcurrentWorkers = seats;
  planningPreferences.planner = { ...FIXTURE_PLANNER };
  return {
    controlRevision: 1,
    agentFolder: AGENT_FOLDER_ROOT,
    planningPreferences,
    planningPreferenceRevision: 1,
  };
}

export function assignmentAuthority(suffix: string) {
  return {
    planning: { decisionId: `decision:${suffix}`, actionId: `action:${suffix}` },
  };
}

export function workerRequest(input: {
  attemptId: string;
  taskId: string;
  assignmentId: string;
  instructionRevision: number;
  objective: string;
  inputArtifactIds?: string[];
  inputArtifactRevisions?: Record<string, string>;
}): WorkerTurnRequest {
  const inputArtifactIds = input.inputArtifactIds ?? [];
  return createWorkerTurnRequest({
    attemptId: input.attemptId,
    taskId: input.taskId,
    assignmentId: input.assignmentId,
    instructionRevision: input.instructionRevision,
    objective: input.objective,
    instructions: [{
      instructionId: `instruction:${input.instructionRevision}`, revision: input.instructionRevision,
      text: input.objective, createdAt: '2026-11-04T00:00:00.000Z',
    }],
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
    agentFolder: AGENT_FOLDER_ROOT,
    inputArtifactIds,
    inputArtifactRevisions: input.inputArtifactRevisions ?? Object.fromEntries(
      inputArtifactIds.map((artifactId) => [artifactId, `revision:${artifactId}`]),
    ),
  });
}
