import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { assertContainedRegularFile } from '../workspace/file-access.ts';
import {
  AGENT_FOLDER_ROOT, agentDirectory, canonicalDirectory, isInsideRoot, isSafeRelativePath, openRegularFile,
  readHandle, resolveContained, sha256, sha256File, sha256Handle,
} from '@native-ai/shared';
import type {
  InternalDeletionPlan,
  InternalDiagnosticsSnapshot,
  InternalExportPlan,
  InternalFileAuthority,
} from '../coordinator/internal-contracts.ts';
import { APP_FOLDER } from '@native-ai/workspace';
import type { DesktopAuthorityAdapter } from './contracts.ts';

const TEXT_EXTENSIONS = new Set([
  '.css', '.csv', '.html', '.java', '.js', '.json', '.jsx', '.kt', '.log', '.m', '.md', '.markdown',
  '.mm', '.py', '.rb', '.rs', '.sh', '.sql', '.swift', '.toml', '.ts', '.tsx', '.txt', '.xml', '.yaml', '.yml',
]);

export interface SupportExportPlan {
  revision: number;
  entryIds: string[];
}

export type SupportExportEntry = InternalDiagnosticsSnapshot['entries'][number] & { entryId: string };

export async function chooseExistingDirectory(
  authority: DesktopAuthorityAdapter,
  purpose: 'workspace' | 'export_destination',
): Promise<string> {
  const selected = await authority.chooseDirectory(purpose);
  if (!selected) throw new Error(`${purpose} selection was cancelled`);
  if (!isAbsolute(selected)) throw new Error(`${purpose} selection must be absolute`);
  return canonicalDirectory(selected, `${purpose} selection`);
}

/**
 * The agent folder a folder chosen in the picker names, by its real path: the workspace root `root` itself, or its path
 * below the root, which agentDirectory accepts. A folder outside the workspace is refused.
 */
export async function chosenAgentFolder(root: string, selected: string): Promise<string> {
  if (!isAbsolute(selected)) throw new Error('agent folder selection must be absolute');
  const [realRoot, chosen] = await Promise.all([fs.realpath(root), canonicalDirectory(selected, 'agent folder')]);
  if (chosen === realRoot) return AGENT_FOLDER_ROOT;
  if (!isInsideRoot(realRoot, chosen)) throw new Error('Choose a folder inside the workspace folder.');
  const folder = relative(realRoot, chosen).split(sep).join('/');
  await agentDirectory(root, folder);
  return folder;
}

export async function executeExport(plan: InternalExportPlan, destination: string): Promise<string> {
  const exportDirectoryName = `native-ai-export-${randomUUID()}`;
  const outputRoot = join(await canonicalDirectory(destination, 'export destination'), exportDirectoryName);
  await fs.mkdir(outputRoot);
  try {
    // Several artifacts may pin one checkout file (e.g. attached to two tasks): copy it once, list each.
    const copied = new Map<string, string | undefined>();
    for (const file of plan.files) {
      const destinationPath = exportFilePath(outputRoot, file);
      assertContainedOutput(outputRoot, destinationPath);
      if (copied.has(destinationPath)) {
        if (copied.get(destinationPath) !== file.revisionHash) {
          throw new Error(`conflicting revisions for ${file.relativePath}`);
        }
        continue;
      }
      const source = await assertContainedRegularFile(file.workspaceRoot, file.absolutePath);
      await fs.mkdir(dirname(destinationPath), { recursive: true });
      await copyVerifiedRegularFile(source, destinationPath, file.revisionHash);
      copied.set(destinationPath, file.revisionHash);
    }
    await fs.writeFile(join(outputRoot, 'manifest.json'), `${JSON.stringify(plan.manifest, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    await fs.rm(outputRoot, { recursive: true, force: true });
    throw error;
  }
  return exportDirectoryName;
}

export async function executeSupportExport(
  entries: SupportExportEntry[],
  destination: string,
): Promise<string> {
  const exportDirectoryName = `native-ai-support-${randomUUID()}`;
  const outputRoot = join(await canonicalDirectory(destination, 'support export destination'), exportDirectoryName);
  await fs.mkdir(outputRoot);
  try {
    const records = entries.map(({ entryId: _entryId, ...entry }) => entry);
    await fs.writeFile(
      join(outputRoot, 'diagnostics.jsonl'),
      records.length ? `${records.map((entry) => JSON.stringify(entry)).join('\n')}\n` : '',
      { flag: 'wx', mode: 0o600 },
    );
    await fs.writeFile(join(outputRoot, 'manifest.json'), `${JSON.stringify({
      schemaVersion: 1,
      kind: 'redacted_support_export',
      diagnosticEntryCount: records.length,
      excludes: ['credentials', 'prompts', 'file paths', 'query and outcome content', 'screenshots'],
    }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await fs.rm(outputRoot, { recursive: true, force: true });
    throw error;
  }
  return exportDirectoryName;
}

export function supportEntries(snapshot: InternalDiagnosticsSnapshot): SupportExportEntry[] {
  return snapshot.entries.map((entry, index) => ({
    ...entry,
    entryId: `diagnostic:${sha256(`${index}\0${JSON.stringify(entry)}`)}`,
  }));
}

export function assertExportPlan(plan: InternalExportPlan): void {
  plan.files.forEach(assertFileAuthority);
}

export function assertDeletionPlan(plan: InternalDeletionPlan): void {
  plan.generatedFiles.forEach(assertFileAuthority);
}

/**
 * The real path of a task's folder, `relativePath` in `workspaceRoot`, refused when a link is on its way: what is found
 * through a link is elsewhere, not the task's. Undefined when the task's folder is gone, or a folder on its way is gone
 * or is no folder: nothing of the task is on disk there.
 */
export async function taskFolderPath(workspaceRoot: string, relativePath: string): Promise<string | undefined> {
  if (!await entryAt(join(workspaceRoot, relativePath))) return undefined;
  const folder = join(await fs.realpath(workspaceRoot), relativePath);
  if (await resolveContained(workspaceRoot, relativePath) !== folder) {
    throw new Error(`the task's folder is reached through a link: ${relativePath}`);
  }
  return folder;
}

/** Removes `folder`, and each folder in it, once empty; files stay. */
export async function removeEmptyFolder(folder: string): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try { entries = await fs.readdir(folder, { withFileTypes: true }); } catch (error) {
    if (isGoneError(error)) return;
    throw error;
  }
  for (const entry of entries) if (entry.isDirectory()) await removeEmptyFolder(join(folder, entry.name));
  await fs.rmdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code ?? '')) throw error;
  });
}

export function assertFileAuthority(file: InternalFileAuthority): void {
  if (!isAbsolute(file.workspaceRoot) || !isAbsolute(file.absolutePath)) {
    throw new Error('artifact authority paths must be absolute');
  }
  if (!isSafeRelativePath(file.relativePath)) throw new Error('artifact relative path is unsafe');
}

/**
 * A preview of the whole file at `path`, shown from the one read that checks it against its pinned `revisionHash`.
 */
export async function readFilePreview(path: string, artifactId: string, revision: number, revisionHash?: string) {
  const extension = extname(path).toLowerCase();
  const isText = TEXT_EXTENSIONS.has(extension);
  const unsupported = { revision, artifactId, mediaType: 'unsupported' as const };
  if (!isText && revisionHash === undefined) return unsupported;
  const chunks: Buffer[] = [];
  const handle = await openRegularFile(path, { label: 'artifact path' });
  try {
    if (revisionHash === undefined) chunks.push(await readHandle(handle, { label: 'artifact path' }));
    else {
      const keep = (chunk: Buffer) => { if (isText) chunks.push(Buffer.from(chunk)); };
      assertRevision(await sha256Handle(handle, keep), revisionHash);
    }
  } finally {
    await handle.close();
  }
  if (!isText) return unsupported;
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return unsupported;
  }
  return {
    revision,
    artifactId,
    mediaType: extension === '.md' || extension === '.markdown' ? 'markdown' as const : 'text' as const,
    content,
  };
}

export async function preflightGeneratedFiles<T extends Pick<InternalFileAuthority, 'workspaceRoot' |
  'absolutePath' | 'revisionHash'>>(files: readonly T[]) {
  const present: Array<{ file: T; safePath: string }> = [];
  const gone: T[] = [];
  for (const file of files) {
    // A file already gone needs no removing; one present must be the file its revision pinned, itself and not a link
    // to another, or none is removed.
    const entry = await entryAt(file.absolutePath);
    if (!entry) {
      gone.push(file);
      continue;
    }
    if (entry.isSymbolicLink()) throw new Error(`artifact path is a link: ${file.absolutePath}`);
    const safePath = await assertContainedRegularFile(file.workspaceRoot, file.absolutePath);
    if (!file.revisionHash) throw new Error('generated-file revision hash is required');
    await verifyRegularFileRevision(safePath, file.revisionHash);
    present.push({ file, safePath });
  }
  return { present, gone };
}

/**
 * Removes each preflighted file, `removed` told of each in turn. Just before each removal its path is resolved again
 * and must still be the file the preflight found: a folder swapped for a link since then is refused, not followed.
 */
export async function removePreflighted<T extends Pick<InternalFileAuthority, 'workspaceRoot' | 'absolutePath'>>(
  files: ReadonlyArray<{ file: T; safePath: string }>, removed: (file: T) => Promise<unknown> = async () => {},
): Promise<void> {
  for (const { file, safePath } of files) {
    if (await assertContainedRegularFile(file.workspaceRoot, file.absolutePath) !== safePath) {
      throw new Error(`artifact path changed since it was checked: ${file.absolutePath}`);
    }
    await fs.unlink(safePath);
    await removed(file);
  }
}

/** What is at `path` itself, a link not followed, or undefined when nothing is. */
async function entryAt(path: string): Promise<import('node:fs').Stats | undefined> {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (isGoneError(error)) return undefined;
    throw error;
  }
}

/** Whether an error says nothing is at a path: it, or a folder on its way, is missing or is no folder. */
function isGoneError(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
}

export async function verifyRegularFileRevision(path: string, revisionHash?: string): Promise<void> {
  if (revisionHash !== undefined) assertRevision(await sha256File(path, 'artifact path'), revisionHash);
}

/** A file's bytes match the revision its artifact pinned; an artifact without one pins nothing. */
function assertRevision(hash: string, revisionHash: string | undefined): void {
  if (revisionHash !== undefined && hash !== revisionHash) throw new Error('artifact revision hash mismatch');
}

export function samePlan(left: InternalExportPlan | InternalDeletionPlan, right: typeof left): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function exportFilePath(outputRoot: string, file: InternalFileAuthority): string {
  // A copy is not hidden: the app folder's name comes off a task's files.
  const relativePath = file.relativePath.startsWith(`${APP_FOLDER}/`)
    ? file.relativePath.slice(APP_FOLDER.length + 1) : file.relativePath;
  // Worktree checkouts get their own tree so a worktree copy never collides with the workspace-root file.
  return file.worktreeId
    ? resolve(outputRoot, 'worktrees', encodeURIComponent(file.worktreeId), relativePath)
    : resolve(outputRoot, 'files', relativePath);
}

function assertContainedOutput(root: string, candidate: string): void {
  if (!isInsideRoot(root, candidate)) throw new Error('export path escapes destination');
}

/** Copies the regular file at `source` to a new owner-only `destination`, checking the bytes it copied. */
async function copyVerifiedRegularFile(source: string, destination: string, revisionHash?: string): Promise<void> {
  const sourceHandle = await openRegularFile(source, { label: 'export source' });
  try {
    const destinationHandle = await fs.open(destination, 'wx', 0o600);
    try {
      assertRevision(await sha256Handle(sourceHandle, (chunk) => destinationHandle.writeFile(chunk)), revisionHash);
    } finally {
      await destinationHandle.close();
    }
  } finally {
    await sourceHandle.close();
  }
}
