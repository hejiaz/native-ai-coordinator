import { spawn } from 'node:child_process';
import type { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { parseStrict } from './strictjson.ts';
import { isRecord } from './value.ts';

export interface ChildOptions {
  cwd: string;
  /** The child's whole environment. */
  env: NodeJS.ProcessEnv;
  /** `pipe` leaves stdin open for the caller; otherwise it closes at once, since some clients wait on an open one. */
  stdin?: 'close' | 'pipe';
  /** Wall-clock bound, past which the child is terminated; absent, only the caller ends the run. */
  timeoutMs?: number;
  /** Terminates the child when it aborts. */
  signal?: AbortSignal;
  /** How long a terminated child's process group may take to exit before SIGKILL. */
  killGraceMs?: number;
  /** Output of both streams together past which the child is terminated; nothing past it is passed on. */
  maxOutputBytes?: number;
  /** Each stream's text as it is decoded; without it, the text is kept for the result. */
  onText?(stream: 'stdout' | 'stderr', text: string): void;
}

export interface ChildResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
}

export interface SupervisedChild {
  readonly pid: number | undefined;
  /** Open only with `stdin: 'pipe'`. */
  readonly stdin: Writable;
  /** Resolves once the process started; rejects with the reason it could not. */
  readonly started: Promise<void>;
  /** Settles when the child exits, after at most a bounded wait for output its descendants still hold. */
  readonly done: Promise<ChildResult>;
  /** Ends the child's whole process group: SIGTERM now, SIGKILL once after the grace. Later calls do nothing. */
  terminate(): void;
}

const DEFAULT_KILL_GRACE_MS = 5_000;
/** How long output may still arrive after the child exits, from descendants that keep its pipes open. */
const DRAIN_MS = 1_000;

/**
 * Runs one child in its own process group, so termination reaches everything it started. Output is decoded per
 * stream, so a character split across writes arrives whole.
 */
export function superviseChild(bin: string, argv: readonly string[], options: ChildOptions): SupervisedChild {
  const child = spawn(bin, [...argv], { cwd: options.cwd, env: options.env, detached: true, stdio: 'pipe' });
  // A child that stops reading surfaces EPIPE here; its exit settles the run.
  child.stdin.on('error', () => {});
  if (options.stdin !== 'pipe') child.stdin.end();
  const kept = { stdout: '', stderr: '' };
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const flags = { timedOut: false, aborted: false, truncated: false };
  let bytes = 0;
  let terminated = false;
  let settled = false;

  const signalGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-child.pid!, signal); } catch { /* the group is gone */ }
  };
  const terminate = () => {
    if (terminated || settled || child.pid === undefined) return;
    terminated = true;
    signalGroup('SIGTERM');
    setTimeout(() => signalGroup('SIGKILL'), options.killGraceMs ?? DEFAULT_KILL_GRACE_MS).unref();
  };
  const pass = (stream: 'stdout' | 'stderr', text: string) => {
    if (!text) return;
    if (options.onText) options.onText(stream, text);
    else kept[stream] += text;
  };
  for (const stream of ['stdout', 'stderr'] as const) {
    child[stream].on('data', (chunk: Buffer) => {
      if (settled || flags.truncated) return;
      bytes += chunk.length;
      if (options.maxOutputBytes !== undefined && bytes > options.maxOutputBytes) {
        flags.truncated = true;
        terminate();
        return;
      }
      pass(stream, decoders[stream].write(chunk));
    });
  }
  const timer = options.timeoutMs
    ? setTimeout(() => { flags.timedOut = true; terminate(); }, options.timeoutMs)
    : undefined;
  const onAbort = () => { flags.aborted = true; terminate(); };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const started = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  started.catch(() => {});
  const done = new Promise<ChildResult>((resolve, reject) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (error) {
        reject(error);
        return;
      }
      for (const stream of ['stdout', 'stderr'] as const) {
        pass(stream, decoders[stream].end());
        child[stream].destroy();
      }
      resolve({ ...kept, code, signal, ...flags });
    };
    child.once('error', (error) => finish(null, null, error));
    child.once('exit', (code, signal) => {
      setTimeout(() => finish(code, signal), DRAIN_MS).unref();
      child.once('close', () => finish(code, signal));
    });
  });
  return {
    get pid() { return child.pid; },
    stdin: child.stdin,
    started,
    done,
    terminate,
  };
}

/** A reader of a child's newline-delimited JSON output, fed its text as it arrives. */
export interface JsonObjectLines {
  /** Reads more of the output, passing on each line it completes. */
  write(text: string): void;
  /** Passes on the last line, which the output ended without its newline. */
  end(): void;
}

/** Passes each line of the output that holds a JSON object to `onObject`, in order; any other line is skipped. */
export function jsonObjectLines(onObject: (object: Record<string, unknown>) => void): JsonObjectLines {
  let buffered = '';
  const pass = (line: string) => {
    let value: unknown;
    try { value = line.trim() ? parseStrict(line.trim()) : undefined; } catch { return; }
    if (isRecord(value)) onObject(value);
  };
  return {
    write(text) {
      buffered += text;
      for (let newline; (newline = buffered.indexOf('\n')) >= 0;) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        pass(line);
      }
    },
    end() {
      const line = buffered;
      buffered = '';
      pass(line);
    },
  };
}
