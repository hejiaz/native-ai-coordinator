import type { SessionInputTurnRequest, TaskRecord } from '@native-ai/shared';
import { taskFolder } from '@native-ai/workspace';

import type { SessionInputRecord } from '../database.ts';

/** The request an Ask or queued input's own turn sends: its words, in its task, started where its task starts. */
export function sessionInputRequest(
  task: TaskRecord,
  input: Pick<SessionInputRecord, 'inputId' | 'mode' | 'content'>,
): SessionInputTurnRequest {
  return {
    version: 1,
    requestKind: 'session_input',
    sessionInputMode: input.mode,
    attemptId: input.inputId,
    taskId: task.taskId,
    assignmentId: `session-input:${input.inputId}`,
    agentFolder: task.agentFolder,
    taskFolder: taskFolder(task),
    objective: input.content,
    inputArtifactIds: [],
  };
}
