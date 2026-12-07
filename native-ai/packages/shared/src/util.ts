// Small filesystem, crypto, request-body and serialization helpers. Standard-library only (no third-party deps for
// the offline suite).
import { createHash, randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { dirname, resolve } from 'node:path';

import { parseStrict } from './strictjson.ts';

export function rand128Hex(): string {
  return randomBytes(16).toString('hex');
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** An opaque id derived from `parts`: the same parts always give the same id under one prefix. */
export function stableId(prefix: string, parts: readonly string[]): string {
  return `${prefix}:${sha256(parts.join('\0')).slice(0, 32)}`;
}

/**
 * Runs `operation` after every earlier operation queued under the same key has settled, so concurrent
 * callers for one key never overlap. A failed operation does not block the next one.
 */
export async function serializeByKey<T>(
  tails: Map<string, Promise<void>>,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  // Tails only ever resolve (they wait on `release`, never on the operation), so no link rejects.
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveValue) => { release = resolveValue; });
  const tail = previous.then(() => current);
  tails.set(key, tail);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

/** A queue of one key: each operation runs after every earlier one has settled (see `serializeByKey`). */
export function serialQueue(): <T>(operation: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>();
  return (operation) => serializeByKey(tails, '', operation);
}

/** `values` grouped by `keyFor`: keys in first-seen order, each group in input order (as `Map.groupBy`). */
export function groupBy<T, K>(values: Iterable<T>, keyFor: (value: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const value of values) {
    const key = keyFor(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}

type FileHandle = Awaited<ReturnType<typeof fs.open>>;

/** A file a read refused: a link, anything but a regular file, one others may access, or one over its size limit. */
export class RefusedFileError extends Error {
  readonly code = 'REFUSED_FILE';
}

export interface RegularFileOptions {
  /** What the file is, as refusals name it. */
  label?: string;
  /** Also refuse a file that anyone but its owner may read or write. */
  ownerOnly?: boolean;
}

/**
 * Opens `path` for reading only when it is a regular file. A link at `path` is refused rather than followed, and a
 * FIFO or device is refused without waiting for a writer.
 */
export async function openRegularFile(
  path: string, { label = 'file', ownerOnly = false }: RegularFileOptions = {},
): Promise<FileHandle> {
  let handle: FileHandle;
  try {
    handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new RefusedFileError(`${label} is a link`);
    throw error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new RefusedFileError(`${label} is not a regular file`);
    if (ownerOnly && (metadata.mode & 0o077) !== 0) throw new RefusedFileError(`${label} is not owner-only`);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Reads an open file from its start to its end, handing `each` every chunk in order, valid only until it returns. */
async function readChunks(handle: FileHandle, each: (chunk: Buffer) => unknown): Promise<void> {
  const buffer = Buffer.alloc(64 * 1024);
  for (let position = 0; ;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return;
    await each(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
}

/** The SHA-256 of an open file from its start to its end; `each` also sees every hashed chunk (see `readChunks`). */
export async function sha256Handle(handle: FileHandle, each?: (chunk: Buffer) => unknown): Promise<string> {
  const hash = createHash('sha256');
  await readChunks(handle, (chunk) => {
    hash.update(chunk);
    return each?.(chunk);
  });
  return hash.digest('hex');
}

export async function sha256File(path: string, label?: string): Promise<string> {
  const handle = await openRegularFile(path, { label });
  try { return await sha256Handle(handle); } finally { await handle.close(); }
}

/** The bytes of an open file from its start to its end, refused once they exceed `maxBytes`. */
export async function readHandle(
  handle: FileHandle,
  { maxBytes = Number.POSITIVE_INFINITY, label = 'file' }: { maxBytes?: number; label?: string } = {},
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  await readChunks(handle, (chunk) => {
    size += chunk.length;
    if (size > maxBytes) throw new RefusedFileError(`${label} exceeds the size limit of ${maxBytes} bytes`);
    chunks.push(Buffer.from(chunk));
  });
  return Buffer.concat(chunks, size);
}

/** The bytes of the regular file at `path` (see `openRegularFile`), refused once they exceed `maxBytes`. */
export async function readRegularFile(
  path: string, { maxBytes, ...options }: RegularFileOptions & { maxBytes?: number } = {},
): Promise<Buffer> {
  const handle = await openRegularFile(path, options);
  try { return await readHandle(handle, { maxBytes, label: options.label }); } finally { await handle.close(); }
}

/** A request body a server refused, with the HTTP status that says why. */
export class RequestBodyError extends Error {
  readonly status: 400 | 413 | 415;
  constructor(status: RequestBodyError['status'], message: string) {
    super(message);
    this.status = status;
  }
}

/** The type a JSON request body declares: `application/json`, with no charset or with UTF-8. */
export const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/iu;

/**
 * The one JSON value in `request`'s body, parsed strictly, so a duplicate key is refused. A body over `maxBytes`, or
 * declared as one, is refused without reading the rest; with `contentType`, the declared type must match it.
 */
export async function readJsonBody(
  request: IncomingMessage,
  { maxBytes = Number.POSITIVE_INFINITY, contentType }: { maxBytes?: number; contentType?: RegExp } = {},
): Promise<unknown> {
  if (contentType && !contentType.test(request.headers['content-type'] ?? '')) {
    throw new RequestBodyError(415, 'expected JSON');
  }
  const tooLarge = new RequestBodyError(413, `request body exceeds ${maxBytes} bytes`);
  if (Number(request.headers['content-length'] ?? 0) > maxBytes) throw tooLarge;
  const chunks: Buffer[] = [];
  let size = 0;
  // The caller still answers on this connection, so stopping early must not destroy it.
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw tooLarge;
    chunks.push(chunk);
  }
  try {
    return parseStrict(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestBodyError(400, 'request body is not valid JSON');
  }
}

export function readOwnerOnlyFile(path: string): Promise<Buffer>;
export function readOwnerOnlyFile(path: string, encoding: 'utf8'): Promise<string>;
export async function readOwnerOnlyFile(path: string, encoding?: 'utf8'): Promise<Buffer | string> {
  const bytes = await readRegularFile(path, { ownerOnly: true });
  return encoding === undefined ? bytes : bytes.toString(encoding);
}

/**
 * Makes the directory at `path`, and any missing parent, owner-only. An existing directory others may access is made
 * owner-only with `repair` and refused otherwise; anything but a directory at `path`, a link included, is refused.
 * Refusals name the directory by `label`.
 */
export async function ensurePrivateDirectory(
  path: string, { label, repair = false }: { label: string; repair?: boolean },
): Promise<void> {
  await fs.mkdir(path, { recursive: true, mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const metadata = await fs.lstat(path);
  if (!metadata.isDirectory()) throw new RefusedFileError(`${label} is not a directory`);
  if ((metadata.mode & 0o077) === 0) return;
  if (!repair) throw new RefusedFileError(`${label} directory must be owner-only`);
  await fs.chmod(path, 0o700);
}

export interface AtomicWriteOptions {
  fileMode?: number;
}

/** Crash-safe write: write to a temp sibling then rename (atomic on same filesystem). */
export async function atomicWrite(
  path: string,
  contents: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const abs = resolve(path);
  const parent = dirname(abs);
  await fs.mkdir(parent, { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${rand128Hex()}`;
  try {
    await writeSyncedTemp(tmp, contents, options.fileMode);
    await fs.rename(tmp, abs);
    await syncDirectory(parent);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

/** Crash-safe no-clobber publication using a synced sibling and hard link. */
export async function atomicCreate(
  path: string,
  contents: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const abs = resolve(path);
  const parent = dirname(abs);
  await fs.mkdir(parent, { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${rand128Hex()}`;
  try {
    await writeSyncedTemp(tmp, contents, options.fileMode);
    await fs.link(tmp, abs);
    await syncDirectory(parent);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

/** `atomicWrite` of a file in a folder made owner-only first (see `ensurePrivateDirectory`). */
export async function atomicWritePrivate(
  path: string,
  contents: string | Uint8Array,
  fileMode = 0o600,
): Promise<void> {
  await ensurePrivateDirectory(dirname(resolve(path)), { label: 'private file folder', repair: true });
  return atomicWrite(path, contents, { fileMode });
}

async function writeSyncedTemp(path: string, contents: string | Uint8Array, mode?: number): Promise<void> {
  const handle = await fs.open(path, 'wx', mode);
  try {
    await handle.writeFile(contents);
    if (mode !== undefined) await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(path, 'r');
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM'].includes(code ?? '')) throw error;
  } finally {
    await handle?.close();
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
