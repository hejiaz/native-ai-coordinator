// The user's own files in a workspace folder: the folder's top named for a planner that is sent it, without opening any
// entry, and a file recorded at its exact bytes when the user attaches one or a step is handed one by path.

import { promises as fs } from 'node:fs';
import { relative, sep } from 'node:path';

import { resolveContained } from './path.ts';
import type { ReadyFileArtifactRef } from './records/artifact.ts';
import { openRegularFile, RefusedFileError, sha256, sha256Handle } from './util.ts';

/** The most entries the folder list names; a folder whose top holds more is said to. */
const MAX_LISTED_TOP_ENTRIES = 1_000;
const MAX_RELATIVE_PATH_LENGTH = 4_096;

/**
 * The folder list a planner is sent, as Markdown: what `root` holds at its top, by name, a folder with a trailing slash,
 * never a hidden entry (the app's `.native-ai`, `.git`) or a link. One directory read gives each entry's kind, so no entry
 * is opened or stat'ed: in a synced folder reading an online-only file downloads it. The read stops past
 * MAX_LISTED_TOP_ENTRIES, and the list says the top holds more.
 */
export async function folderTopText(root: string): Promise<string> {
  const names: string[] = [];
  let more = false;
  // The folder's iterator closes it when the loop ends, however it ends.
  for await (const entry of await fs.opendir(root)) {
    if (entry.name.startsWith('.') || !(entry.isFile() || entry.isDirectory())) continue;
    if (names.length >= MAX_LISTED_TOP_ENTRIES) { more = true; break; }
    names.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
  }
  names.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return [
    '# The top of this task\'s folder',
    '',
    'What the folder holds at its top, a folder marked with a trailing /. A step is handed any file in the folder, inside ' +
      'a folder too, by naming its path in its inputs.',
    '',
    ...names.length === 0 ? ['The folder holds nothing at its top.'] : names.map((name) => `- ${name}`),
    ...more ? ['', 'The folder\'s top holds more than this list names.'] : [],
    '',
  ].join('\n');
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
