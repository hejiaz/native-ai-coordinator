import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory, isRecord, parseStrict, serialQueue } from '@native-ai/shared';

export interface DiagnosticEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  event: string;
  at: string;
  fields?: Record<string, unknown>;
}

export interface LocalDiagnosticsOptions {
  directory: string;
  maxBytes?: number;
  maxFiles?: number;
}

export type DiagnosticWriteResult = { ok: true } | { ok: false; error: 'entry_too_large' | 'write_failed' };

/** Bounded, redacted diagnostics. A write failure is returned to product state and is never reported as success. */
export class LocalDiagnostics {
  private readonly directory: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  /** Appends take turns, and a read waits for every append queued ahead of it. */
  private readonly serial = serialQueue();

  constructor(options: LocalDiagnosticsOptions) {
    this.directory = options.directory;
    this.maxBytes = positive(options.maxBytes ?? 2 * 1024 * 1024, 'maxBytes');
    this.maxFiles = positive(options.maxFiles ?? 4, 'maxFiles');
  }

  append(entry: DiagnosticEntry): Promise<DiagnosticWriteResult> {
    return this.serial(() => this.write(entry));
  }

  private async write(entry: DiagnosticEntry): Promise<DiagnosticWriteResult> {
    try {
      if (!Number.isFinite(Date.parse(entry.at))) throw new Error('diagnostic timestamp is invalid');
      await ensurePrivateDirectory(this.directory, { label: 'diagnostics', repair: true });
      const line = boundedLine(entry, this.maxBytes);
      if (!line) return { ok: false, error: 'entry_too_large' };
      const path = join(this.directory, 'diagnostics.jsonl');
      const currentBytes = await fileSize(path);
      // A write cut short by a crash or a full disk leaves a torn tail; start after it rather than inside it.
      let text = currentBytes > 0 && !(await endsWithNewline(path, currentBytes)) ? `\n${line}` : line;
      if (currentBytes + Buffer.byteLength(text) > this.maxBytes) {
        await rotate(path, this.maxFiles);
        text = line;
      }
      await fs.appendFile(path, text, { encoding: 'utf8', mode: 0o600 });
      return { ok: true };
    } catch {
      return { ok: false, error: 'write_failed' };
    }
  }

  async read(): Promise<DiagnosticEntry[]> {
    await this.serial(async () => {});
    const base = join(this.directory, 'diagnostics.jsonl');
    const paths = [
      ...Array.from({ length: Math.max(0, this.maxFiles - 1) }, (_, index) => `${base}.${this.maxFiles - 1 - index}`),
      base,
    ];
    const entries: DiagnosticEntry[] = [];
    for (const path of paths) {
      let text: string;
      try {
        text = await fs.readFile(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        // One torn or malformed line must not hide every other retained entry.
        try { entries.push(parseEntry(line)); } catch { /* skipped */ }
      }
    }
    return entries.sort((left, right) => left.at.localeCompare(right.at) || left.event.localeCompare(right.event));
  }
}

export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'ready'; version: string }
  | { state: 'deferred'; version: string; reason: string }
  | { state: 'installing'; version: string };

export class UpdateGate {
  private version: string | null = null;
  private installStarted = false;

  get installing(): boolean { return this.installStarted; }

  offer(version: string): void {
    if (!version.trim()) throw new Error('update version is required');
    this.version = version;
    this.installStarted = false;
  }

  status(activeNativeTurns: number, activeLocalJobs: number): UpdateStatus {
    if (!this.version) return { state: 'idle' };
    if (this.installStarted) return { state: 'installing', version: this.version };
    if (activeNativeTurns > 0 || activeLocalJobs > 0) {
      return { state: 'deferred', version: this.version, reason: 'active native turns or local jobs' };
    }
    return { state: 'ready', version: this.version };
  }

  beginInstall(version: string, activeNativeTurns: number, activeLocalJobs: number): UpdateStatus {
    const status = this.status(activeNativeTurns, activeLocalJobs);
    if (status.state !== 'ready' || status.version !== version) {
      throw new Error(status.state === 'deferred'
        ? 'cannot apply an update while native turns or local jobs are active'
        : 'update install does not match a ready staged version');
    }
    this.installStarted = true;
    return { state: 'installing', version };
  }
}

const SECRET_KEY = /authorization|cookie|credential|password|secret|token|prompt|path|outcome|query|screenshot|body|content/i;
const MAX_DIAGNOSTIC_STRING = 512;

function redact(value: unknown, key = '', depth = 0): unknown {
  if (SECRET_KEY.test(key)) return '[REDACTED]';
  if (depth > 8) return '[TRUNCATED]';
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redact(item, '', depth + 1));
  if (typeof value === 'string') {
    return value.length <= MAX_DIAGNOSTIC_STRING ? value : `${value.slice(0, MAX_DIAGNOSTIC_STRING)}[TRUNCATED]`;
  }
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).slice(0, 100).map(([childKey, child]) => [
    childKey,
    redact(child, childKey, depth + 1),
  ]));
}

function boundedLine(entry: DiagnosticEntry, maxBytes: number): string | null {
  const full = `${JSON.stringify(redact(entry))}\n`;
  if (Buffer.byteLength(full) <= maxBytes) return full;
  const compact = `${JSON.stringify({
    level: entry.level,
    event: entry.event.slice(0, 64),
    at: entry.at,
    fields: { truncated: true },
  })}\n`;
  return Buffer.byteLength(compact) <= maxBytes ? compact : null;
}

function parseEntry(line: string): DiagnosticEntry {
  const parsed = parseStrict(line);
  if (!isRecord(parsed)) throw new Error('diagnostic log contains a malformed entry');
  if (!['debug', 'info', 'warn', 'error'].includes(String(parsed.level)) ||
      typeof parsed.event !== 'string' || !parsed.event.trim() ||
      typeof parsed.at !== 'string' || !Number.isFinite(Date.parse(parsed.at))) {
    throw new Error('diagnostic log contains a malformed entry');
  }
  const fields = parsed.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)
    ? redact(parsed.fields) as Record<string, unknown>
    : undefined;
  return {
    level: parsed.level as DiagnosticEntry['level'],
    event: parsed.event,
    at: parsed.at,
    ...(fields ? { fields } : {}),
  };
}

async function fileSize(path: string): Promise<number> {
  try { return (await fs.stat(path)).size; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

async function endsWithNewline(path: string, size: number): Promise<boolean> {
  const file = await fs.open(path, 'r');
  try {
    const last = Buffer.alloc(1);
    await file.read(last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    await file.close();
  }
}

async function rotate(path: string, maxFiles: number): Promise<void> {
  if (maxFiles === 1) {
    await fs.writeFile(path, '', { mode: 0o600 });
    return;
  }
  await fs.rm(`${path}.${maxFiles - 1}`, { force: true });
  for (let index = maxFiles - 2; index >= 1; index--) {
    await renameIfPresent(`${path}.${index}`, `${path}.${index + 1}`);
  }
  await renameIfPresent(path, `${path}.1`);
}

async function renameIfPresent(from: string, to: string): Promise<void> {
  try { await fs.rename(from, to); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
