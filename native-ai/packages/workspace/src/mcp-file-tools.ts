import { randomUUID } from 'node:crypto';
import { extname, join } from 'node:path';

import {
  anyText, digest, int, nowIso, openRegularFile, parse, readRegularFile, record, sha256, sha256Handle, text, v,
} from '@native-ai/shared';

import { WorkspaceBridge, type WorkspaceRoots } from './bridge.ts';
import {
  type AttemptToolAuthority,
  toolDefinitions,
  withAuthority,
  type WorkspaceToolDefinition,
} from './mcp-attempt-authority.ts';
import { boundedWorkspaceWalk } from './workspace-tree.ts';

export interface NativeWriteRecord {
  /** One durable identity per file-tool mutation; exact callback replay keeps this identity. */
  writeId: string;
  ts: string;
  tool: string;
  relPath: string;
  bytes: number;
  sha256: string;
  readiness: 'writing' | 'ready';
  origin: 'native_write';
  channel: 'mcp_connector';
  connectionId: string;
  /** Present when a shared connection endpoint resolved the write through exact turn authority. */
  attemptId?: string;
  /** Nonsecret exact-session selector; bridge authentication and receiver state are the authority. */
  sessionId?: string;
}

export interface AttemptScopedFileAccess {
  resolveRoots(authority: AttemptToolAuthority): Promise<WorkspaceRoots>;
}

const DEFAULT_PAGE_ITEMS = 100;
const MAX_PAGE_ITEMS = 200;
const MAX_READ_BYTES = 64 * 1024;
const MAX_SEARCH_FILE_BYTES = 256 * 1024;
const MAX_SEARCH_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_SEARCH_MATCH_BYTES = 4 * 1024;
const MAX_SEARCH_RESPONSE_BYTES = 64 * 1024;
const MAX_SEARCH_MATCHES = 2_000;
const UNSUPPORTED_SEARCH_EXTENSIONS = new Set([
  '.doc', '.docx', '.gif', '.gz', '.jpeg', '.jpg', '.pdf', '.png', '.ppt', '.pptx', '.tar', '.webp',
  '.xls', '.xlsx', '.zip',
]);

const page = {
  cursor: v.optional(int(0), 0),
  limit: v.optional(int(1, MAX_PAGE_ITEMS), DEFAULT_PAGE_ITEMS),
};

/** Each file tool's arguments, defined once: the server parses calls with them and advertises them. */
const FILE_TOOLS = {
  workspace_list: {
    description: 'List a bounded page of files under the authorized workspace.',
    input: record({ dir: v.optional(anyText(), ''), ...page }),
  },
  workspace_read: {
    description: 'Read a bounded UTF-8 page of one authorized workspace file.',
    input: record({ path: text(), cursor: page.cursor }),
  },
  workspace_search: {
    description: 'Search authorized text files and return a bounded page with omission metadata.',
    input: record({ query: text(), ...page }),
  },
  workspace_write: {
    description: "Write a draft in this task's folder; this does not publish a ready artifact.",
    input: record({
      path: text(),
      content: anyText(),
      expectedSha256: v.optional(
        v.pipe(digest(), v.description('required to replace an existing file; omit for create-only'))),
    }),
  },
  workspace_publish: {
    description: "Publish an existing file in this task's folder only at its exact SHA-256 revision.",
    input: record({ path: text(), expectedSha256: v.pipe(digest(), v.description('exact revision to publish')) }),
  },
};
type FileToolName = keyof typeof FILE_TOOLS;
type FileArgs<N extends FileToolName> = v.InferOutput<(typeof FILE_TOOLS)[N]['input']>;

export const WORKSPACE_FILE_TOOLS: readonly WorkspaceToolDefinition[] = toolDefinitions(FILE_TOOLS);

export function workspaceFileToolsForAttemptScope(): WorkspaceToolDefinition[] {
  return toolDefinitions(FILE_TOOLS, true);
}

export class WorkspaceFileTools {
  private readonly paths: WorkspaceRoots;
  private readonly onNativeWrite: (record: NativeWriteRecord) => void | Promise<void>;
  private readonly connectionId: string;
  private readonly attemptScope?: AttemptScopedFileAccess;

  constructor(
    paths: WorkspaceRoots,
    onNativeWrite: (record: NativeWriteRecord) => void | Promise<void>,
    connectionId: string,
    attemptScope?: AttemptScopedFileAccess,
  ) {
    this.paths = paths;
    this.onNativeWrite = onNativeWrite;
    this.connectionId = connectionId;
    this.attemptScope = attemptScope;
  }

  definitions(): WorkspaceToolDefinition[] {
    return this.attemptScope ? workspaceFileToolsForAttemptScope() : [...WORKSPACE_FILE_TOOLS];
  }

  async call(name: string, args: Record<string, unknown>): Promise<string | undefined> {
    if (!Object.hasOwn(FILE_TOOLS, name)) return undefined;
    const { input }: { input: v.GenericSchema & { entries: v.ObjectEntries } } = FILE_TOOLS[name as FileToolName];
    const { attemptId, sessionId, ...toolArgs } = parse(this.attemptScope ? withAuthority(input) : input, args,
      `${name} arguments`) as Record<string, unknown>;
    const authority = this.attemptScope ? { attemptId, sessionId } as AttemptToolAuthority : undefined;
    const bridge = new WorkspaceBridge(authority ? await this.attemptScope!.resolveRoots(authority) : this.paths);
    switch (name as FileToolName) {
      case 'workspace_list': return JSON.stringify(await this.list(bridge, toolArgs as FileArgs<'workspace_list'>));
      case 'workspace_read': return JSON.stringify(await this.read(bridge, toolArgs as FileArgs<'workspace_read'>));
      case 'workspace_search':
        return JSON.stringify(await this.search(bridge, toolArgs as FileArgs<'workspace_search'>));
      case 'workspace_write':
        return JSON.stringify(await this.write(bridge, toolArgs as FileArgs<'workspace_write'>, authority));
      case 'workspace_publish':
        return JSON.stringify(await this.publish(bridge, toolArgs as FileArgs<'workspace_publish'>, authority));
    }
  }

  private async list(bridge: WorkspaceBridge, { dir, cursor, limit }: FileArgs<'workspace_list'>) {
    const root = await bridge.resolveInsideWorkspace('', 'list dir');
    const base = await bridge.resolveInsideWorkspace(dir, 'list dir');
    const scan = await boundedWorkspaceWalk(base, root);
    const entries = scan.files.sort().slice(cursor, cursor + limit);
    const next = cursor + entries.length;
    const complete = !scan.limitReached && next >= scan.files.length;
    return {
      entries, cursor, nextCursor: complete ? null : next, complete,
      omissions: {
        skippedSymlinks: scan.skippedSymlinks,
        unreadableDirectories: scan.unreadableDirectories,
        traversalLimitReached: scan.limitReached,
      },
    };
  }

  private async read(bridge: WorkspaceBridge, { path, cursor }: FileArgs<'workspace_read'>) {
    const absolute = await bridge.resolveInsideWorkspace(path, 'read');
    const handle = await openRegularFile(absolute, { label: 'read target' });
    try {
      const stat = await handle.stat();
      if (cursor > stat.size) throw new Error('read cursor exceeds file size');
      const buffer = Buffer.alloc(Math.min(MAX_READ_BYTES + 4, stat.size - cursor));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor);
      const decoded = decodeUtf8Page(buffer.subarray(0, bytesRead), Math.min(MAX_READ_BYTES, bytesRead));
      const nextCursor = cursor + decoded.bytes;
      return { path, cursor, nextCursor, text: decoded.text, complete: nextCursor >= stat.size, size: stat.size };
    } finally {
      await handle.close();
    }
  }

  private async search(bridge: WorkspaceBridge, { query: rawQuery, cursor, limit }: FileArgs<'workspace_search'>) {
    const query = rawQuery.toLowerCase();
    const root = await bridge.resolveInsideWorkspace('', 'search');
    const scan = await boundedWorkspaceWalk(root, root);
    const matches: string[] = [];
    let omittedFiles = 0;
    let truncatedMatches = 0;
    let matchLimitReached = false;
    let searchByteLimitReached = false;
    let searchedBytes = 0;
    let unreadableFormats = 0;
    let parseFailures = 0;
    searchFiles:
    for (const relPath of scan.files.sort()) {
      if (UNSUPPORTED_SEARCH_EXTENSIONS.has(extname(relPath).toLowerCase())) {
        unreadableFormats += 1;
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await readRegularFile(join(root, relPath), { maxBytes: MAX_SEARCH_FILE_BYTES });
      } catch {
        omittedFiles += 1;
        continue;
      }
      if (searchedBytes + bytes.length > MAX_SEARCH_TOTAL_BYTES) {
        searchByteLimitReached = true;
        break;
      }
      searchedBytes += bytes.length;
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0')) throw new TypeError('NUL byte in text input');
      } catch {
        parseFailures += 1;
        continue;
      }
      const lines = text.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        if (!lines[index]!.toLowerCase().includes(query)) continue;
        const raw = `${relPath}:${index + 1}: ${lines[index]!.trim()}`;
        const bounded = truncateUtf8(raw, MAX_SEARCH_MATCH_BYTES);
        if (bounded !== raw) truncatedMatches += 1;
        matches.push(bounded);
        if (matches.length >= MAX_SEARCH_MATCHES) {
          matchLimitReached = true;
          break searchFiles;
        }
      }
    }
    const page: string[] = [];
    let responseBytes = 0;
    for (const match of matches.slice(cursor, cursor + limit)) {
      const bytes = Buffer.byteLength(match, 'utf8');
      if (responseBytes + bytes > MAX_SEARCH_RESPONSE_BYTES) break;
      page.push(match);
      responseBytes += bytes;
    }
    const next = cursor + page.length;
    const responseLimitReached = next < Math.min(matches.length, cursor + limit);
    const complete = !scan.limitReached && !matchLimitReached && !searchByteLimitReached && omittedFiles === 0 &&
      unreadableFormats === 0 && parseFailures === 0 && truncatedMatches === 0 &&
      !responseLimitReached && next >= matches.length;
    return {
      matches: page, cursor, nextCursor: next < matches.length ? next : null, complete,
      omissions: {
        skippedSymlinks: scan.skippedSymlinks,
        unreadableDirectories: scan.unreadableDirectories,
        omittedFiles,
        unreadableFormats,
        parseFailures,
        truncatedMatches,
        matchLimitReached,
        searchByteLimitReached,
        responseLimitReached,
        traversalLimitReached: scan.limitReached,
      },
    };
  }

  private async write(
    bridge: WorkspaceBridge,
    { path: rel, content, expectedSha256 }: FileArgs<'workspace_write'>,
    authority?: AttemptToolAuthority,
  ) {
    const relUnderWorkspace = bridge.underWorking(rel);
    await bridge.assertWorkerWriteRevision(relUnderWorkspace, expectedSha256);
    const digest = sha256(content);
    const record = this.writeRecord('workspace_write', 'writing', relUnderWorkspace, Buffer.byteLength(content), digest, authority);
    await this.onNativeWrite(record);
    await bridge.workerWrite(relUnderWorkspace, content, expectedSha256);
    return { status: 'written', path: relUnderWorkspace, ...record };
  }

  private async publish(
    bridge: WorkspaceBridge,
    { path: rel, expectedSha256 }: FileArgs<'workspace_publish'>,
    authority?: AttemptToolAuthority,
  ) {
    const relUnderWorkspace = bridge.underWorking(rel);
    const handle = await openRegularFile(await bridge.resolveInsideWorkspace(relUnderWorkspace, 'publish'), {
      label: 'publish target',
    });
    let size = 0;
    const digest = await sha256Handle(handle, (chunk) => { size += chunk.length; }).finally(() => handle.close());
    if (digest !== expectedSha256) throw new Error('publish expected revision does not match current file');
    const record = this.writeRecord('workspace_publish', 'ready', relUnderWorkspace, size, digest, authority);
    await this.onNativeWrite(record);
    return { status: 'published', path: relUnderWorkspace, ...record };
  }

  private writeRecord(
    tool: 'workspace_write' | 'workspace_publish',
    readiness: NativeWriteRecord['readiness'],
    relPath: string,
    bytes: number,
    digest: string,
    authority?: AttemptToolAuthority,
  ): NativeWriteRecord {
    return {
      writeId: randomUUID(), ts: nowIso(), tool, relPath,
      bytes, sha256: digest, readiness,
      origin: 'native_write', channel: 'mcp_connector', connectionId: this.connectionId,
      ...(authority ? {
        attemptId: authority.attemptId,
        sessionId: authority.sessionId,
      } : {}),
    };
  }
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  for (let end = maxBytes; end > maxBytes - 4; end -= 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end));
    } catch { /* shrink to the previous UTF-8 boundary */ }
  }
  return '';
}

function decodeUtf8Page(buffer: Buffer, preferredBytes: number): { text: string; bytes: number } {
  for (let bytes = preferredBytes; bytes >= Math.max(0, preferredBytes - 3); bytes -= 1) {
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes)), bytes };
    } catch { /* shrink to the prior UTF-8 boundary */ }
  }
  throw new Error('file is not valid UTF-8 at the requested cursor');
}
