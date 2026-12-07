import { promises as fs } from 'node:fs';
import { join, relative } from 'node:path';

import type { WorkspaceTreeEntry, WorkspaceTreeSnapshot } from '@native-ai/shared';

const MAX_VISITED_FILES = 2_000;
const MAX_VISITED_ENTRIES = 2_000;
const MAX_VISITED_DIRECTORIES = 1_000;
const MAX_DEPTH = 20;

export interface WorkspaceWalkResult {
  entries: WorkspaceTreeEntry[];
  files: string[];
  skippedSymlinks: number;
  unreadableDirectories: number;
  limitReached: boolean;
}

/** Walks an already-authorized root without following symlinks or exposing absolute paths. */
export async function boundedWorkspaceWalk(base: string, root: string): Promise<WorkspaceWalkResult> {
  const result: WorkspaceWalkResult = {
    entries: [], files: [], skippedSymlinks: 0, unreadableDirectories: 0, limitReached: false,
  };
  const pending: Array<{ path: string; depth: number }> = [{ path: base, depth: 0 }];
  let visitedEntries = 0;
  let visitedDirectories = 0;

  while (pending.length > 0 && result.files.length < MAX_VISITED_FILES) {
    if (visitedDirectories >= MAX_VISITED_DIRECTORIES || visitedEntries >= MAX_VISITED_ENTRIES) {
      result.limitReached = true;
      break;
    }
    const current = pending.shift()!;
    visitedDirectories += 1;
    const entries: import('node:fs').Dirent[] = [];
    let directory: import('node:fs').Dir;
    try {
      directory = await fs.opendir(current.path);
    } catch {
      result.unreadableDirectories += 1;
      continue;
    }
    try {
      while (visitedEntries < MAX_VISITED_ENTRIES) {
        const entry = await directory.read();
        if (!entry) break;
        entries.push(entry);
        visitedEntries += 1;
      }
      if (visitedEntries >= MAX_VISITED_ENTRIES && await directory.read() !== null) {
        result.limitReached = true;
      }
    } finally {
      await directory.close();
    }

    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.isSymbolicLink()) {
        result.skippedSymlinks += 1;
        continue;
      }
      const absolute = join(current.path, entry.name);
      const relativePath = relative(root, absolute);
      if (entry.isDirectory()) {
        result.entries.push({ relativePath, kind: 'directory' });
        if (current.depth >= MAX_DEPTH || visitedDirectories + pending.length >= MAX_VISITED_DIRECTORIES) {
          result.limitReached = true;
          continue;
        }
        pending.push({ path: absolute, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        result.entries.push({ relativePath, kind: 'file' });
        result.files.push(relativePath);
        if (result.files.length >= MAX_VISITED_FILES) {
          result.limitReached = true;
          break;
        }
      }
    }
  }
  if (pending.length > 0) result.limitReached = true;
  return result;
}

export async function listWorkspaceTree(
  primaryRoot: string,
  additionalRoots: readonly string[],
): Promise<WorkspaceTreeSnapshot> {
  const roots = [primaryRoot, ...additionalRoots];
  return {
    roots: await Promise.all(roots.map(async (root, index) => {
      const scan = await boundedWorkspaceWalk(root, root);
      return {
        rootId: index === 0 ? 'primary' : `additional:${index}`,
        label: index === 0 ? 'Workspace' : `Additional root ${index}`,
        entries: scan.entries,
        omissions: {
          skippedSymlinks: scan.skippedSymlinks,
          unreadableDirectories: scan.unreadableDirectories,
          traversalLimitReached: scan.limitReached,
        },
      };
    })),
  };
}
