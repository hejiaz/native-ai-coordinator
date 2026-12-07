import { isAbsolute } from 'node:path';

import { recordWorkspaceFile, type ArtifactRef, type TaskRecord, type WorkspaceRecord } from '@native-ai/shared';

const MAX_ATTACHED_FILES = 32;

export async function userFileArtifacts(
  workspace: WorkspaceRecord,
  task: TaskRecord,
  selectedPaths: readonly string[],
): Promise<ArtifactRef[]> {
  if (task.workspaceId !== workspace.workspaceId) throw new Error('task does not belong to the selected workspace');
  if (selectedPaths.length === 0 || selectedPaths.length > MAX_ATTACHED_FILES) {
    throw new Error(`select between one and ${MAX_ATTACHED_FILES} workspace files`);
  }
  const artifacts: ArtifactRef[] = [];
  for (const selectedPath of selectedPaths) {
    if (typeof selectedPath !== 'string' || !isAbsolute(selectedPath)) {
      throw new Error('selected workspace file path is invalid');
    }
    const artifact = await recordWorkspaceFile(workspace.rootPath, workspace.workspaceId, task.taskId, selectedPath);
    if (artifacts.some(({ relativePath }) => relativePath === artifact.relativePath)) {
      throw new Error('the same workspace file was selected more than once');
    }
    artifacts.push(artifact);
  }
  return artifacts;
}
