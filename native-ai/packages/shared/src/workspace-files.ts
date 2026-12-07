// The user's own files in a workspace folder: listed for the planner, and recorded at their exact bytes when the user
// attaches one, a step is handed one by path, or a chat planner's turn carries one.

import { promises as fs } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { resolveContained } from './path.ts';
import type { ReadyFileArtifactRef } from './records/artifact.ts';
import { openRegularFile, RefusedFileError, sha256, sha256Handle } from './util.ts';

/** The most folder files the planner is shown; a folder with more is listed up to this many. */
export const MAX_LISTED_WORKSPACE_FILES = 200;
const MAX_LISTED_DEPTH = 4;
const MAX_RELATIVE_PATH_LENGTH = 4_096;
/** Folders that hold tools' state rather than the user's work. */
const UNLISTED_FOLDERS = new Set(['node_modules', '__pycache__']);

/**
 * The user's files in `root`, as relative paths in a stable order: regular files reached through no link, never a
 * hidden entry (the app's `.native-ai`, `.git`) or a tool's folder, at most MAX_LISTED_WORKSPACE_FILES of them.
 */
export async function listWorkspaceFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (folder: string, depth: number): Promise<void> => {
    const entries = await fs.readdir(join(root, folder), { withFileTypes: true }).catch(() => []);
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (files.length >= MAX_LISTED_WORKSPACE_FILES) return;
      if (entry.name.startsWith('.')) continue;
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isFile()) files.push(path);
      else if (entry.isDirectory() && depth < MAX_LISTED_DEPTH && !UNLISTED_FOLDERS.has(entry.name)) {
        await walk(path, depth + 1);
      }
    }
  };
  await walk('', 1);
  return files;
}

/**
 * The file `candidatePath` names in `root` (absolute, or relative to it), recorded for `taskId` at the bytes it holds
 * now: refused unless it is a regular file inside the folder, and if it changes while it is read.
 */
export async function recordWorkspaceFile(
  root: string, workspaceId: string, taskId: string, candidatePath: string,
): Promise<ReadyFileArtifactRef> {
  if (!candidatePath || candidatePath.includes('\0')) throw new Error('workspace file path is invalid');
  const canonicalPath = await resolveContained(root, candidatePath);
  if (!canonicalPath) throw new Error('workspace file path escapes the workspace');
  const relativePath = relative(await fs.realpath(root), canonicalPath).split(sep).join('/');
  if (!relativePath || relativePath.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new Error('workspace file has an invalid relative path');
  }
  // One handle, opened without following a link, gives the bytes hashed, their count and their time.
  const handle = await openRegularFile(canonicalPath, { label: 'workspace file' });
  let byteSize = 0;
  const record = async () => {
    const before = await handle.stat();
    const revisionHash = await sha256Handle(handle, (chunk) => { byteSize += chunk.length; });
    return { before, revisionHash, after: await handle.stat() };
  };
  const { before, revisionHash, after } = await record().finally(() => handle.close());
  if (byteSize !== after.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new RefusedFileError(`workspace file changed while it was being recorded: ${relativePath}`);
  }
  return {
    artifactId: `artifact:user:${sha256(`${taskId}\0${relativePath}\0${revisionHash}`)}`,
    workspaceId,
    relativePath,
    revisionHash,
    byteSize,
    readiness: 'ready',
    provenance: 'user_supplied',
    accessMethod: 'controller',
    sourceTimestamp: after.mtime.toISOString(),
  };
}
