import { durableId, isRecord, jsonObjectLines, minimalChildEnvironment, superviseChild, v } from '@native-ai/shared';
import { AdapterOperationError } from './adapter.ts';

/** The documented non-inference control requests this app sends; none starts a thread or a turn. */
export type CodexControlMethod = 'account/rateLimits/read' | 'account/read' | 'model/list';

export interface CodexControlProcess {
  bin: string;
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  timeoutMs: number;
}

/** Requests on one app-server process, which loads the login once at startup and never reloads it. */
export interface CodexControlSession {
  request(method: CodexControlMethod, params: Record<string, unknown> | null): Promise<unknown>;
  close(): void;
}

export type CodexControlExchange = (process: CodexControlProcess) => CodexControlSession;

export interface CodexControlOptions {
  bin: string;
  cwd: string;
  environment?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  exchange?: CodexControlExchange;
}

export async function withCodexControlSession<T>(
  options: CodexControlOptions,
  use: (session: CodexControlSession) => Promise<T>,
): Promise<T> {
  assertAbsoluteControlPaths(options);
  const session = (options.exchange ?? openCodexAppServerSession)(controlRequest(options));
  try {
    return await use(session);
  } finally {
    session.close();
  }
}

/** The signed-in account as the client reports it. `refreshToken: false` keeps the read from refreshing a token. */
export function requestCodexAccount(session: CodexControlSession): Promise<unknown> {
  return session.request('account/read', { refreshToken: false });
}

/** A model the signed-in client offers in its own picker, with the reasoning efforts that model advertises. */
export interface CodexModelOffer {
  modelId: string;
  efforts: string[];
}

/** The client's own model and effort ids: held to the durable alphabet, whatever their length. */
const CLIENT_ID = durableId(Infinity);

/**
 * The models this login may select, as the client's picker lists them (hidden ones left out), read across every page
 * the app-server offers. Any malformed page fails the whole read, so a caller never offers a partial or guessed list;
 * a cursor the server already gave, which would never end the list, is malformed.
 */
export async function requestCodexModels(session: CodexControlSession): Promise<CodexModelOffer[]> {
  const offers = new Map<string, string[]>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  while (true) {
    const result = await session.request('model/list', { includeHidden: false, ...(cursor ? { cursor } : {}) });
    if (!isRecord(result) || !Array.isArray(result.data)) throw new AdapterOperationError('Codex model list is malformed');
    for (const model of result.data) {
      if (!isRecord(model) || !v.is(CLIENT_ID, model.model) ||
          !Array.isArray(model.supportedReasoningEfforts)) {
        throw new AdapterOperationError('Codex model list is malformed');
      }
      if (model.hidden === true || offers.has(model.model)) continue;
      const efforts: unknown[] = model.supportedReasoningEfforts.map((option) =>
        isRecord(option) && option.reasoningEffort);
      if (!efforts.every((effort) => v.is(CLIENT_ID, effort))) {
        throw new AdapterOperationError('Codex model list is malformed');
      }
      offers.set(model.model, [...new Set(efforts)]);
    }
    if (result.nextCursor === undefined || result.nextCursor === null) {
      return [...offers].map(([modelId, efforts]) => ({ modelId, efforts }));
    }
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor)) {
      throw new AdapterOperationError('Codex model list is malformed');
    }
    cursor = result.nextCursor;
    cursors.add(cursor);
  }
}

function controlRequest(options: CodexControlOptions): CodexControlProcess {
  return {
    bin: options.bin,
    cwd: options.cwd,
    environment: options.environment,
    timeoutMs: options.timeoutMs ?? 10_000,
  };
}

const INITIALIZE = {
  id: 1,
  method: 'initialize',
  params: { clientInfo: { name: 'native-ai-coordinator', version: '1' }, capabilities: {} },
};

interface PendingControlRequest {
  method: CodexControlMethod;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** The command line of the app-server process every control session runs. */
export const CODEX_CONTROL_ARGV: readonly string[] = Object.freeze(['app-server', '--stdio']);

/** The control session `withCodexControlSession` opens when its caller passes no exchange of its own. */
export function openCodexAppServerSession(control: CodexControlProcess): CodexControlSession {
  const pending = new Map<number, PendingControlRequest>();
  const unsent: Array<Record<string, unknown>> = [];
  let nextId = 2;
  let initialized = false;
  let ended: ((method: CodexControlMethod) => Error) | undefined;
  const messages = jsonObjectLines(read);
  const child = superviseChild(control.bin, [...CODEX_CONTROL_ARGV], {
    cwd: control.cwd, env: minimalChildEnvironment(process.env, control.environment), stdin: 'pipe',
    onText: (stream, text) => { if (stream === 'stdout') messages.write(text); },
  });
  const write = (value: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(value)}\n`);
  // Any failure ends the whole session: a later reply could not be trusted to come from the same login state.
  const end = (reason: (method: CodexControlMethod) => Error) => {
    if (ended) return;
    ended = reason;
    child.stdin.end();
    child.terminate();
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(reason(request.method));
    }
    pending.clear();
  };
  const failure = (message: string) => () => new AdapterOperationError(message);
  child.done.then(
    () => end((method) => new AdapterOperationError(`Codex app-server closed before returning ${method}`)),
    () => end(failure('Codex app-server could not be started')),
  );
  function read(message: Record<string, unknown>): void {
    if (ended) return;
    if (message.id === 1 && !initialized) {
      if (message.error) {
        end(failure('Codex app-server initialization failed'));
        return;
      }
      initialized = true;
      write({ method: 'initialized' });
      for (const request of unsent.splice(0)) write(request);
      return;
    }
    const request = typeof message.id === 'number' ? pending.get(message.id) : undefined;
    if (!request) return;
    pending.delete(message.id as number);
    clearTimeout(request.timer);
    if (message.error || message.result === undefined) {
      request.reject(new AdapterOperationError(`Codex ${request.method} control read failed`));
    } else {
      request.resolve(message.result);
    }
  }
  write(INITIALIZE);
  return {
    request: (method, params) => new Promise((resolve, reject) => {
      if (ended) {
        reject(ended(method));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(
        () => end((pendingMethod) => new AdapterOperationError(`Codex ${pendingMethod} control read timed out`)),
        control.timeoutMs,
      );
      timer.unref?.();
      pending.set(id, { method, resolve, reject, timer });
      const message = { id, method, params };
      if (initialized) write(message); else unsent.push(message);
    }),
    close: () => end(failure('Codex control session closed')),
  };
}

function assertAbsoluteControlPaths(options: Pick<CodexControlOptions, 'bin' | 'cwd'>): void {
  if (!options.bin.startsWith('/') || !options.cwd.startsWith('/')) {
    throw new AdapterOperationError('Codex control read requires absolute executable and working-directory paths');
  }
}
