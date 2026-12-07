import { constants, promises as fs } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { AGENT_FOLDER_ROOT } from './records/task.ts';

/** Portable artifact/workspace-relative path syntax. Filesystem containment still belongs to the caller. */
export function isSafeRelativePath(value: string, options: { allowEmpty?: boolean } = {}): boolean {
  if (
    typeof value !== 'string' || (value.length === 0 && !options.allowEmpty) || value.includes('\0') || value.includes('\\') ||
    value.startsWith('/') || /^[A-Za-z]:/.test(value)
  ) return false;
  if (value.length === 0) return true;
  return value.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Lexical containment of one resolved path in another: the root itself counts only with `allowRoot`. Callers resolve
 * links first (realpath) where a link could leave the root.
 */
export function isInsideRoot(root: string, candidate: string, options: { allowRoot?: boolean } = {}): boolean {
  const rel = relative(root, candidate);
  if (rel === '') return options.allowRoot === true;
  return !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * `candidate` (absolute, or relative to `root`) with every existing link on it resolved, or undefined when that real
 * path lies outside the real `root`; the root itself counts only with `allowRoot`. A missing tail resolves below its
 * nearest existing ancestor, so a path about to be created can be checked.
 */
export async function resolveContained(
  root: string, candidate: string, options: { allowRoot?: boolean } = {},
): Promise<string | undefined> {
  const [realRoot, real] = await Promise.all([
    realpathWithMissingTail(root), realpathWithMissingTail(resolve(root, candidate)),
  ]);
  return isInsideRoot(realRoot, real, options) ? real : undefined;
}

/**
 * The directory a task's official clients start in: `root` for AGENT_FOLDER_ROOT, else the folder `folder` names in it,
 * refused unless it is a relative path in `root`, reached through no link, and an existing folder.
 */
export async function agentDirectory(root: string, folder: string): Promise<string> {
  if (folder === AGENT_FOLDER_ROOT) return root;
  const named = `agent folder ${JSON.stringify(folder)}`;
  if (!isSafeRelativePath(folder)) throw new Error(`${named} is not a relative path inside the workspace`);
  // A file on the way leaves nothing to resolve or find there: the folder is missing.
  const absent = (error: NodeJS.ErrnoException): null => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  };
  const real = await resolveContained(root, folder).catch(absent);
  if (real !== null && real !== join(await fs.realpath(root), folder)) {
    throw new Error(`${named} is reached through a link`);
  }
  const found = real === null ? null : await fs.stat(real).catch(absent);
  if (!found) throw new Error(`${named} is missing`);
  if (!found.isDirectory()) throw new Error(`${named} is not a folder`);
  return join(root, folder);
}

/** The real path of the directory at `path`, refused when it resolves to anything else. */
export async function canonicalDirectory(path: string, label = 'path'): Promise<string> {
  const real = await fs.realpath(path);
  if (!(await fs.stat(real)).isDirectory()) throw new Error(`${label} is not a directory`);
  return real;
}

/** The real path of the regular, executable file at the absolute `path`; anything else is refused by `label`. */
export async function canonicalExecutable(path: string, label = 'executable'): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`${label} path must be absolute`);
  const real = await fs.realpath(path);
  if (!(await fs.stat(real)).isFile()) throw new Error(`${label} is not a regular file`);
  try { await fs.access(real, constants.X_OK); } catch { throw new Error(`${label} is not executable`); }
  return real;
}

/** Whether `candidate` resolves to `parent` or below it, following every existing symlink on both paths. */
export async function isWithinRealPath(parent: string, candidate: string): Promise<boolean> {
  return await resolveContained(parent, candidate, { allowRoot: true }) !== undefined;
}

/** Resolve every existing symlink without creating anything on the path as a side effect. */
async function realpathWithMissingTail(candidate: string): Promise<string> {
  let cursor = resolve(candidate);
  const missing: string[] = [];
  for (;;) {
    try {
      const existing = await fs.realpath(cursor);
      return resolve(existing, ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.push(basename(cursor));
      cursor = parent;
    }
  }
}
