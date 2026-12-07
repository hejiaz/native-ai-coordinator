import { promises as fs } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { ensurePrivateDirectory, resolveContained } from '@native-ai/shared';

export async function assertContainedRegularFile(workspaceRoot: string, candidatePath: string): Promise<string> {
  if (!isAbsolute(workspaceRoot) || !isAbsolute(candidatePath)) {
    throw new Error('workspace and artifact paths must be absolute main-process paths');
  }
  const realCandidate = await resolveContained(workspaceRoot, candidatePath);
  if (!realCandidate) throw new Error('artifact path escapes workspace');
  const stat = await fs.stat(realCandidate);
  if (!stat.isFile()) throw new Error('artifact path is not a regular file');
  return realCandidate;
}

/** A new workspace folder in the app's owner-only folder of temporary workspaces. */
export async function createTemporaryWorkspace(userDataDir: string): Promise<string> {
  const parent = join(userDataDir, 'temporary-workspaces');
  await ensurePrivateDirectory(parent, { label: 'temporary workspaces', repair: true });
  // A directory mkdtemp creates is owner-only.
  return fs.mkdtemp(join(parent, 'workspace-'));
}
