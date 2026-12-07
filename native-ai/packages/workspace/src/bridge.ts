// Workspace bridge.
// Performs ONLY the file operations a native worker's authorized request asks for, confined to the
// authorized workspace root (reads) and one writable folder inside it (writes), a task's own folder.
//
// Boundary rules enforced here:
//  - reject path traversal (..), null bytes, and absolute escapes — on READS as well as writes
//  - reject symlink escape out of the workspace — on READS as well as writes: lexical containment is not
//    enough, because an in-workspace symlink resolves to an out-of-workspace file when it is opened
//  - only paths under the writable folder may be written by a worker request; everything else is read-only to it,
//    and a write never hashes through a link at its own path
// This confines the BRIDGE. It is not claimed to sandbox an independently overprivileged native shell.

import { dirname, relative, resolve, sep } from 'node:path';
import {
  atomicCreate, atomicWrite, isSafeRelativePath, RefusedFileError, resolveContained, serializeByKey, sha256File,
} from '@native-ai/shared';

/** Minimal workspace layout the bridge needs: an authorized workspace root and the writable folder inside it. */
export interface WorkspaceRoots {
  /** Absolute (or resolvable) path of the authorized workspace root. Reads are confined here. */
  workspace: string;
  /** Absolute (or resolvable) path of the worker-writable folder inside the workspace. Writes are confined here. */
  working: string;
}

export class WorkspaceBoundaryError extends Error {}

const writeTails = new Map<string, Promise<void>>();

/** Reject the syntactic escapes before anything touches the filesystem. Applied identically to reads and
 *  writes: a read path is just as capable of traversing out of the workspace as a write path. */
function assertSafeRelPath(relPath: string, label: string, allowEmpty = false): void {
  if (isSafeRelativePath(relPath, { allowEmpty })) return;
  if (relPath.split(/[\\/]/).includes('..')) {
    throw new WorkspaceBoundaryError(`${label}: parent traversal rejected`);
  }
  throw new WorkspaceBoundaryError(`${label}: unsafe relative path rejected`);
}

export class WorkspaceBridge {
  private readonly workspaceAbs: string;
  private readonly workingAbs: string;
  /** The writable folder as a workspace-relative path; none when it is the workspace itself or outside it. */
  private readonly writablePrefix: string | undefined;

  constructor(paths: WorkspaceRoots) {
    this.workspaceAbs = resolve(paths.workspace);
    this.workingAbs = resolve(paths.working);
    const prefix = relative(this.workspaceAbs, this.workingAbs).split(sep).join('/');
    this.writablePrefix = isSafeRelativePath(prefix) ? prefix : undefined;
  }

  /** A worker's path named inside the writable folder: a bare name is taken as inside it. */
  underWorking(rel: string): string {
    return this.writablePrefix && !rel.startsWith(`${this.writablePrefix}/`) ? `${this.writablePrefix}/${rel}` : rel;
  }

  /** Resolve a worker-supplied workspace-relative output path in the writable folder, enforcing all boundary rules. */
  private resolveWorkingWrite(rel: string): string {
    // rel is workspace-relative, e.g. ".native-ai/tasks/<task>/blocker.json".
    const folder = `${this.writablePrefix ?? '(none)'}/`;
    if (!this.writablePrefix || !rel.startsWith(folder)) {
      throw new WorkspaceBoundaryError(`worker writes must target ${folder}, got ${rel}`);
    }
    const relPath = rel.slice(folder.length);
    assertSafeRelPath(relPath, 'worker write');
    return resolve(this.workingAbs, relPath);
  }

  /** A create requires no current file; an update requires the current file at the expected revision. */
  private async assertWriteRevision(target: string, expectedSha256: string | undefined): Promise<void> {
    if (!(await resolveContained(this.workspaceAbs, dirname(target), { allowRoot: true }))) {
      throw new WorkspaceBoundaryError('worker write: symlink escape out of the workspace');
    }
    const current = await readCurrentHash(target);
    if (expectedSha256 === undefined && current !== null) {
      throw new WorkspaceBoundaryError('worker write conflicts with an existing file');
    }
    if (expectedSha256 !== undefined && current !== expectedSha256) {
      throw new WorkspaceBoundaryError('worker write expected revision does not match current file');
    }
  }

  /**
   * Resolve a workspace-relative path to the real path it would open, rejecting traversal AND symlink escape.
   * Both are enforced: lexical containment alone lets `inputs/link -> /etc/passwd` read an external file.
   * A missing leaf is allowed (resolved below its nearest existing ancestor) so callers can resolve a path
   * that is about to be created.
   */
  async resolveInsideWorkspace(rel: string, label = 'workspace path'): Promise<string> {
    assertSafeRelPath(rel, label, true);
    const real = await resolveContained(this.workspaceAbs, rel, { allowRoot: true });
    if (!real) throw new WorkspaceBoundaryError(`${label}: symlink escape out of the workspace`);
    return real;
  }

  /**
   * Persist bytes explicitly supplied by a native worker's authorized write request.
   * The bytes MUST originate from the worker; the bridge does not compute or repair content.
   */
  async workerWrite(
    relPathUnderWorkspace: string,
    bytesFromWorker: string,
    expectedSha256?: string,
  ): Promise<string> {
    const target = this.resolveWorkingWrite(relPathUnderWorkspace);
    return serializeByKey(writeTails, target, async () => {
      await this.assertWriteRevision(target, expectedSha256);
      if (expectedSha256 === undefined) await atomicCreate(target, bytesFromWorker);
      else await atomicWrite(target, bytesFromWorker);
      return target;
    });
  }

  /** Preflight a draft write before its durable intent is recorded. The write repeats this check under its lock. */
  async assertWorkerWriteRevision(relPathUnderWorkspace: string, expectedSha256?: string): Promise<void> {
    await this.assertWriteRevision(this.resolveWorkingWrite(relPathUnderWorkspace), expectedSha256);
  }
}

/** The revision at a write target: null when nothing is there, refused when it is a link or not a regular file. */
async function readCurrentHash(path: string): Promise<string | null> {
  try { return await sha256File(path, 'worker write target'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof RefusedFileError) throw new WorkspaceBoundaryError(error.message);
    throw error;
  }
}
