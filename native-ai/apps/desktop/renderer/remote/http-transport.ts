import type { InvokeChannel, PreloadTransport } from '../../preload/api.ts';
import { REMOTE_CSRF_HEADER, REMOTE_ROUTES } from '../../shared/contracts/remote.ts';

export interface EventSourceLike {
  onmessage: ((event: { data: string }) => void) | null;
  onerror: (() => void) | null;
  onopen: (() => void) | null;
  /** 2 (CLOSED) once the browser has given up, e.g. after a non-200 reconnect; it then never retries on its own. */
  readonly readyState: number;
  close(): void;
}

export interface HttpTransportOptions {
  fetch: typeof fetch;
  EventSource: new (url: string) => EventSourceLike;
  /** Timer seam for tests; defaults to `setTimeout`. */
  schedule?(run: () => void, ms: number): void;
}

export interface RemoteSession {
  deviceId: string;
  csrfToken: string;
}

export interface HttpTransport extends PreloadTransport {
  /** Resolve the paired-device session from the HttpOnly cookie, or undefined when this browser is not paired. */
  session(): Promise<RemoteSession | undefined>;
  pair(pairingCode: string, label: string): Promise<RemoteSession>;
  /** Called when the desktop rejects a session this browser held, e.g. after the owner revoked the device. */
  onUnpaired(listener: () => void): () => void;
  /** Called whenever the desktop refuses this phone at this address (DesktopRefused), the stream's check included. */
  onRefused(listener: () => void): () => void;
  /** Called when the event stream reconnects; events sent while it was down are lost, so the caller refreshes. */
  onReconnect(listener: () => void): () => void;
}

/**
 * The desktop did not answer: the phone is offline, the Mac asleep or off the tailnet, or the app closed, so the
 * network failed or something other than the app answered for it. The app's own refusals keep their words instead.
 */
export class DesktopUnreachable extends Error {
  constructor(detail: string) {
    super(`The desktop did not answer: ${detail}`);
    this.name = 'DesktopUnreachable';
  }
}

/**
 * The desktop answered but does not accept this phone at this address. A phone that never paired is refused alike, so
 * this says nothing of a pairing and unpairs nothing.
 */
export class DesktopRefused extends Error {
  constructor() {
    super('The desktop does not accept this phone at this address');
    this.name = 'DesktopRefused';
  }
}

/** A transport failure, on which the phone offers nothing: the desktop out of reach, or refusing this phone here. */
export type Away = 'unreachable' | 'refused';

/** The away a transport failure means; any other error is the desktop's answer, a refusal in its words included. */
export function awayOf(error: unknown): Away | undefined {
  return error instanceof DesktopUnreachable ? 'unreachable' : error instanceof DesktopRefused ? 'refused' : undefined;
}

const EVENT_SOURCE_CLOSED = 2;
const STREAM_RETRY_MS = 1_000;
const STREAM_RETRY_MAX_MS = 30_000;

/**
 * Same-origin HTTP implementation of the preload transport so the renderer's `createNativeAIBridge`
 * (and its envelope validation) is reused unchanged on the phone. The device cookie is HttpOnly; only
 * the device-bound CSRF token is held in memory.
 */
export function createHttpTransport(options: HttpTransportOptions): HttpTransport {
  let session: RemoteSession | undefined;
  let source: EventSourceLike | undefined;
  const listeners = new Set<(value: unknown) => void>();
  const unpairedListeners = new Set<() => void>();
  const refusedListeners = new Set<() => void>();
  const reconnectListeners = new Set<() => void>();
  const schedule = options.schedule ?? ((run: () => void, ms: number) => { setTimeout(run, ms); });
  let connectedBefore = false;
  let retryMs = STREAM_RETRY_MS;

  const request = async (path: string, init: RequestInit): Promise<unknown> => {
    let response: Response;
    try {
      response = await options.fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init });
    } catch (error) {
      throw new DesktopUnreachable(error instanceof Error ? error.message : String(error));
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (response.status === 401 && session) {
      session = undefined;
      for (const listener of [...unpairedListeners]) listener();
    }
    // Pairing answers a refused code with 403 in its own words; every other route refuses this phone's address.
    if (response.status === 403 && path !== REMOTE_ROUTES.pair) {
      for (const listener of [...refusedListeners]) listener();
      throw new DesktopRefused();
    }
    if (!response.ok) {
      // The app answers every refusal with its error in JSON; anything else answered for it.
      if (!body || typeof body !== 'object' || typeof (body as { error?: unknown }).error !== 'string') {
        throw new DesktopUnreachable(`answered ${response.status}`);
      }
      throw new Error((body as { error: string }).error);
    }
    return body;
  };

  const asSession = (value: unknown): RemoteSession => {
    const candidate = value as Partial<RemoteSession> | undefined;
    if (typeof candidate?.deviceId !== 'string' || typeof candidate.csrfToken !== 'string') {
      throw new Error('remote session response is invalid');
    }
    return { deviceId: candidate.deviceId, csrfToken: candidate.csrfToken };
  };

  const post = (path: string, value: unknown, csrfToken?: string): Promise<unknown> => request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(csrfToken ? { [REMOTE_CSRF_HEADER]: csrfToken } : {}) },
    body: JSON.stringify(value),
  });

  const open = (): void => {
    const current = new options.EventSource(REMOTE_ROUTES.events);
    source = current;
    current.onmessage = (event) => {
      let value: unknown;
      try {
        value = JSON.parse(event.data);
      } catch {
        return; // The bridge validates every envelope; unparseable frames never reach it.
      }
      for (const listener of [...listeners]) listener(value);
    };
    current.onopen = () => {
      retryMs = STREAM_RETRY_MS;
      if (connectedBefore) for (const listener of [...reconnectListeners]) listener();
      connectedBefore = true;
    };
    current.onerror = () => {
      // The browser retries a dropped connection itself; only a stream it closed for good is reopened here.
      if (source !== current || current.readyState !== EVENT_SOURCE_CLOSED) return;
      source = undefined;
      schedule(() => { void retry(); }, retryMs);
      retryMs = Math.min(retryMs * 2, STREAM_RETRY_MAX_MS);
    };
  };

  // The session check first lets a revoked device reach `onUnpaired` instead of retrying forever.
  const retry = async (): Promise<void> => {
    if (source || listeners.size === 0) return;
    const current = await transport.session().catch(() => undefined);
    if (current && !source && listeners.size > 0) open();
  };

  const transport: HttpTransport = {
    async session() {
      try {
        session = asSession(await request(REMOTE_ROUTES.session, { method: 'GET' }));
      } catch (error) {
        // A 401 has already cleared the session in request(). A desktop out of reach, or refusing this address, is
        // not a lost pairing: once paired, the session held stays and the stream retries; never paired, the check
        // says why it got no session.
        if (awayOf(error) && !session) throw error;
      }
      return session;
    },
    async pair(pairingCode, label) {
      session = asSession(await post(REMOTE_ROUTES.pair, { pairingCode, label }));
      return session;
    },
    async invoke(channel: InvokeChannel, value: unknown) {
      const current = session ?? await transport.session();
      if (!current) throw new Error('this browser is not paired with the desktop');
      const path = channel === 'native-ai:command' ? REMOTE_ROUTES.command : REMOTE_ROUTES.read;
      const body = await post(path, value, current.csrfToken) as { result?: unknown } | undefined;
      // Answered, the desktop accepts this phone: a stream it gave up on reopens now, not when its backoff runs out.
      if (!source && listeners.size > 0) {
        retryMs = STREAM_RETRY_MS;
        open();
      }
      return body?.result;
    },
    onUnpaired(listener) {
      unpairedListeners.add(listener);
      return () => { unpairedListeners.delete(listener); };
    },
    onRefused(listener) {
      refusedListeners.add(listener);
      return () => { refusedListeners.delete(listener); };
    },
    onReconnect(listener) {
      reconnectListeners.add(listener);
      return () => { reconnectListeners.delete(listener); };
    },
    on(_channel, listener) {
      listeners.add(listener);
      if (!source) open();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && source) {
          source.close();
          source = undefined;
          connectedBefore = false;
        }
      };
    },
  };
  return Object.freeze(transport);
}
