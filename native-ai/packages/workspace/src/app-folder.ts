// The app's own folder inside a working folder: one subfolder per task for its task.md and plan.md and the files its
// workers hand back, and the folder's one model-profiles.md. Nothing authoritative lives here; the records stay in the app's data folder.

import { lstat } from 'node:fs/promises';
import { basename, isAbsolute, join, normalize, sep } from 'node:path';

import { atomicCreate, isSafeRelativePath, resolveContained, sha256 } from '@native-ai/shared';

import { resolvePublishPath } from './publish.ts';

/** The app folder, hidden, at the working folder's top. */
export const APP_FOLDER = '.native-ai';

const README = 'This folder holds one folder per task under tasks/, named by the day the task was created: the ' +
  'task\'s instructions and plan, which Native AI Coordinator writes as task.md and plan.md, and the files its ' +
  'workers wrote; and model-profiles.md, which every task planned in this folder reads. The app keeps its records ' +
  'elsewhere, so deleting a folder here ' +
  'removes only those files; to delete a task\'s files with its records, open the task and choose Delete. The ' +
  '.gitignore here keeps the folder out of Git.\n';

/** Where one task's files live, relative to the working folder: derived from the task's creation day and id alone. */
export function taskFolder(task: { taskId: string; createdAt: string }): string {
  return `${APP_FOLDER}/tasks/${task.createdAt.slice(0, 10)}-${sha256(task.taskId).slice(0, 8)}`;
}

/**
 * The file a step's reply is saved as, in its task's folder: named by the step's label, which the planner knows it by,
 * and its assignment, so a label used again names another file.
 */
export function stepReplyPath(folder: string, step: { actionId: string; assignmentId: string }): string {
  const label = step.actionId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '').slice(0, 64) || 'step';
  return `${folder}/${label}-${sha256(step.assignmentId).slice(0, 8)}.md`;
}

/**
 * The file a step's `saveAs` names in the task's working folder `agentFolder`, relative to the workspace root; undefined
 * when it is not a file there: absolute, leading out of the working folder, or inside the app folder. A path is read
 * from the workspace root, as every path the planner writes and is shown; a bare file name is the working
 * folder's file of that name.
 */
export function deliverablePath(agentFolder: string, saveAs: string): string | undefined {
  if (isAbsolute(saveAs)) return undefined;
  const folder = normalize(agentFolder);
  const path = normalize(saveAs.includes('/') ? saveAs : join(folder, saveAs));
  const inFolder = folder === '.' ? path !== '..' && !path.startsWith(`..${sep}`) : path.startsWith(`${folder}${sep}`);
  const relative = path.split(sep).join('/');
  return inFolder && !inAppFolder(relative) && isSafeRelativePath(relative) ? relative : undefined;
}

/** Whether a working-folder path is in the app folder. */
export function inAppFolder(path: string): boolean {
  // A name differing only in case is the same folder on a case-insensitive disk, macOS's default.
  const folded = normalize(path).split(sep).join('/').toLowerCase();
  return folded === APP_FOLDER || folded.startsWith(`${APP_FOLDER}/`);
}

/**
 * The file of the working folder a step's reply is saved as: the path its `saveAs` names there, else that name's last
 * part there, so a reply is saved where the user finds it wherever it can be (owner, 2026-12-01); undefined when
 * neither is a file of the working folder.
 */
export function deliverableName(agentFolder: string, saveAs: string): string | undefined {
  return deliverablePath(agentFolder, saveAs) ?? deliverablePath(agentFolder, basename(saveAs));
}

/** The `n`th name beside a taken `path`, numbered before its extension as Finder numbers a copy: "report (2).md". */
export function freeName(path: string, n: number): string {
  const dot = path.lastIndexOf('.');
  const at = dot > path.lastIndexOf('/') + 1 ? dot : path.length;
  return `${path.slice(0, at)} (${n})${path.slice(at)}`;
}

/**
 * The first free name for `name` in the working folder at `root`: `name` itself, else the first numbered name beside it
 * ("report (2).md"). A name is free only when nothing is there: a file, whoever wrote it, is left alone. Undefined when
 * none of the names tried is free.
 */
export async function firstFreeName(root: string, name: string): Promise<string | undefined> {
  for (let n = 1; n <= MAX_FREE_NAMES; n += 1) {
    const path = n === 1 ? name : freeName(name, n);
    if (await isFree(root, path).catch(() => false)) return path;
  }
  return undefined;
}

/** How many names beside a taken one are tried. */
const MAX_FREE_NAMES = 99;

/** Whether nothing is at `path`; a name the disk cannot read or reach is not free. */
async function isFree(root: string, path: string): Promise<boolean> {
  const absolute = await resolveContained(root, path);
  if (absolute === undefined) return false;
  return lstat(absolute).then(() => false, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return true;
    throw error;
  });
}

/** A native session keeps its optional output directory across serialized continuations within this task. */
export function sessionOutputFolder(folder: string, sessionId: string): string {
  return `${folder}/output-${sha256(sessionId).slice(0, 8)}`;
}

/**
 * Where a browser turn's attached files are written, in its task's folder, one folder per attempt: Chrome drops a file
 * only from disk, under the name its path ends in, so each is written there under the name the page shows it by.
 */
export function attachedFilesFolder(folder: string, attemptId: string): string {
  return `${folder}/attached-${sha256(attemptId).slice(0, 8)}`;
}

/** Writes the app folder's .gitignore and README.md once, inside the working folder; a file already there stays. */
export async function ensureAppFolder(workspaceRoot: string): Promise<void> {
  for (const [name, text] of [['.gitignore', '*\n'], ['README.md', README]] as const) {
    const path = await resolvePublishPath(workspaceRoot, `${APP_FOLDER}/${name}`, 'app folder');
    try { await atomicCreate(path, text); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}
