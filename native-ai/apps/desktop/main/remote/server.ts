import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';

import { JSON_CONTENT_TYPE, readJsonBody, RequestBodyError, resolveContained } from '@native-ai/shared';

import type { AnyDesktopEventEnvelope } from '../../shared/contracts.ts';
import {
  isRemoteCommand,
  isRemoteRead,
  REMOTE_CSRF_HEADER,
  REMOTE_MAX_BODY_BYTES,
  REMOTE_ROUTES,
} from '../../shared/contracts/remote.ts';
import { validateEventEnvelope } from '../../shared/schema.ts';
import { createDispatchCore, type DesktopServiceFacade } from '../ipc/dispatch-core.ts';
import { redactedMessage, type PrivateRoots } from '../security/redacted-message.ts';
import { buildContentSecurityPolicy } from '../security/window-policy.ts';
import {
  constantTimeEqual,
  deviceCookieHeader,
  isLoopbackAddress,
  type AuthenticatedDevice,
  type RemoteDeviceAuthority,
} from './auth.ts';

export interface RemoteServerConfig {
  ownerLogin: string;
  tailnetHost: string;
}

export interface RemoteServerOptions {
  /** Read on every request so a settings change applies without trusting a stale snapshot. */
  config(): RemoteServerConfig;
  service: DesktopServiceFacade;
  /** The home and data folders, which a failure the server answers with names but never shows. */
  roots: PrivateRoots;
  devices: RemoteDeviceAuthority;
  subscribe(listener: (event: AnyDesktopEventEnvelope) => void): () => void;
  /** Built remote browser bundle; omitted in tests that exercise only the API. */
  staticRoot?: string;
  /** Test seam for the transport peer; production uses the socket's remote address. */
  peerAddress?(request: IncomingMessage): string | undefined;
}

export interface RemoteServer {
  listen(port: number): Promise<number>;
  close(): Promise<void>;
  address(): AddressInfo | undefined;
  closeDeviceStreams(deviceId: string): void;
}

/**
 * Layers 1 to 3 for a request from `peer` with `headers`: the first that refuses it, in the order the server applies
 * them, or undefined when all three pass. An unset owner login or tailnet host refuses every request.
 */
export function transportRefusal(
  peer: string | undefined,
  headers: IncomingHttpHeaders,
  { ownerLogin, tailnetHost }: RemoteServerConfig,
): 'peer' | 'identity' | 'host' | undefined {
  if (!isLoopbackAddress(peer)) return 'peer';
  const login = headers['tailscale-user-login'];
  if (!ownerLogin || typeof login !== 'string' || login !== ownerLogin) return 'identity';
  if (!tailnetHost || headers.host !== tailnetHost) return 'host';
  return undefined;
}

class Rejection extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const HEARTBEAT_MS = 25_000;
const JSON_BODY = { maxBytes: REMOTE_MAX_BODY_BYTES, contentType: JSON_CONTENT_TYPE };
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

/**
 * Opt-in remote-control listener. It binds 127.0.0.1 only and is meant to be published to the owner's
 * tailnet by `tailscale serve`, which proxies from loopback, sets the `Tailscale-User-Login` header to the
 * authenticated tailnet user's login in place of any copy the client sent, and passes the client's Host on
 * with its port. Every request passes, in order:
 *   1. loopback peer, 2. owner identity header, 3. exact tailnet Host,
 *   4. paired-device cookie (API routes), 5. exact Origin plus device-bound CSRF token (every POST).
 * Only the "Drive tasks" allowlist reaches the facade; no CORS headers are ever emitted.
 */
export function createRemoteServer(options: RemoteServerOptions): RemoteServer {
  const core = createDispatchCore(options.service, options.roots, {
    allowCommand: isRemoteCommand, allowRead: isRemoteRead,
  });
  const streams = new Map<ServerResponse, { deviceId: string; cookie: string | undefined }>();
  let unsubscribe: (() => void) | undefined;
  const peerOf = options.peerAddress ?? ((request: IncomingMessage) => request.socket.remoteAddress);

  const broadcast = (event: AnyDesktopEventEnvelope): void => {
    let frame: string;
    try {
      frame = `data: ${JSON.stringify(validateEventEnvelope(event))}\n\n`;
    } catch {
      return; // A malformed or content-bearing envelope is dropped, never forwarded.
    }
    for (const [response, stream] of streams) {
      if (options.devices.authenticate(stream.cookie)?.deviceId !== stream.deviceId) endStream(response);
      else response.write(frame);
    }
  };

  const endStream = (response: ServerResponse): void => {
    if (!streams.delete(response)) return;
    response.end();
    if (streams.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = undefined;
    }
  };

  const assertTransport = (request: IncomingMessage): void => {
    if (transportRefusal(peerOf(request), request.headers, options.config())) throw new Rejection(403, 'forbidden');
  };

  const assertDevice = (request: IncomingMessage): AuthenticatedDevice => {
    const device = options.devices.authenticate(request.headers.cookie);
    if (!device) throw new Rejection(401, 'device is not paired');
    return device;
  };

  const assertOrigin = (request: IncomingMessage): void => {
    if (request.headers.origin !== `https://${options.config().tailnetHost}`) throw new Rejection(403, 'forbidden');
  };

  const assertCsrf = (request: IncomingMessage, device: AuthenticatedDevice): void => {
    const token = request.headers[REMOTE_CSRF_HEADER];
    if (typeof token !== 'string' || !constantTimeEqual(token, device.csrfToken)) throw new Rejection(403, 'forbidden');
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    assertTransport(request);
    const path = requestPath(request.url);
    if (request.method === 'POST') {
      if (path === REMOTE_ROUTES.pair) {
        assertOrigin(request);
        const body = await readJsonBody(request, JSON_BODY) as { pairingCode?: unknown; label?: unknown } | null;
        const outcome = await options.devices.pair(body?.pairingCode, body?.label);
        if (outcome.status === 'rate_limited') throw new Rejection(429, 'too many pairing attempts');
        if (outcome.status === 'device_limit') {
          throw new Rejection(403, 'this desktop already has the maximum number of paired devices; revoke one on the desktop first');
        }
        if (outcome.status !== 'paired') throw new Rejection(403, 'pairing code is invalid or expired');
        response.setHeader('Set-Cookie', [deviceCookieHeader(outcome.cookieValue)]);
        return sendJson(response, 200, { deviceId: outcome.deviceId, csrfToken: outcome.csrfToken });
      }
      if (path !== REMOTE_ROUTES.command && path !== REMOTE_ROUTES.read) throw new Rejection(404, 'not found');
      const device = assertDevice(request);
      assertOrigin(request);
      assertCsrf(request, device);
      const message = await readJsonBody(request, JSON_BODY);
      try {
        const result = path === REMOTE_ROUTES.command ? await core.dispatchCommand(message) : await core.dispatchRead(message);
        return sendJson(response, 200, { result });
      } catch (error) {
        return sendJson(response, 422, { error: redactedMessage(error, options.roots) });
      }
    }
    if (request.method !== 'GET') throw new Rejection(405, 'method not allowed');
    if (path === REMOTE_ROUTES.session) {
      const device = assertDevice(request);
      return sendJson(response, 200, { deviceId: device.deviceId, csrfToken: device.csrfToken });
    }
    if (path === REMOTE_ROUTES.events) return openStream(request, response, assertDevice(request));
    if (path.startsWith('/api/')) throw new Rejection(404, 'not found');
    return await serveStatic(response, options.staticRoot, path);
  };

  const openStream = (request: IncomingMessage, response: ServerResponse, device: AuthenticatedDevice): void => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
    response.write(': connected\n\n');
    streams.set(response, { deviceId: device.deviceId, cookie: request.headers.cookie });
    unsubscribe ??= options.subscribe(broadcast);
    const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), HEARTBEAT_MS);
    heartbeat.unref();
    response.on('close', () => {
      clearInterval(heartbeat);
      endStream(response);
    });
  };

  // Host is enforced by layer 3 itself, so Node's generic 400 for a missing Host is disabled.
  const server = createServer({ requireHostHeader: false }, (request, response) => {
    applySecurityHeaders(response);
    handle(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const refused = error instanceof Rejection || error instanceof RequestBodyError;
      const status = refused ? error.status : 500;
      const message = refused ? error.message : 'remote request failed';
      if (status === 413) response.setHeader('Connection', 'close');
      sendJson(response, status, { error: redactedMessage(message, options.roots) });
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  return Object.freeze({
    listen(port: number): Promise<number> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
          server.off('error', reject);
          resolve((server.address() as AddressInfo).port);
        });
      });
    },
    close(): Promise<void> {
      for (const response of [...streams.keys()]) endStream(response);
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
    address(): AddressInfo | undefined {
      const address = server.address();
      return address && typeof address === 'object' ? address : undefined;
    },
    closeDeviceStreams(deviceId: string): void {
      for (const [response, stream] of [...streams]) if (stream.deviceId === deviceId) endStream(response);
    },
  });
}

function applySecurityHeaders(response: ServerResponse): void {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function requestPath(url: string | undefined): string {
  const raw = (url ?? '/').split('?')[0]!;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new Rejection(400, 'malformed path');
  }
  // Traversal, backslashes, and NUL never resolve to a file; the raw form is checked too.
  if (/(?:^|[/\\])\.\.(?:[/\\]|$)|\\|\0/u.test(decoded) || /(?:^|\/)\.\.(?:\/|$)/u.test(raw)) {
    throw new Rejection(404, 'not found');
  }
  return decoded;
}

async function serveStatic(response: ServerResponse, root: string | undefined, path: string): Promise<void> {
  if (!root) throw new Rejection(404, 'not found');
  const relative = path === '/' ? 'index.html' : path.replace(/^\/+/u, '');
  const contentType = CONTENT_TYPES[extname(relative).toLowerCase()];
  if (!contentType) throw new Rejection(404, 'not found');
  let body: Buffer;
  try {
    const file = await resolveContained(root, relative);
    if (!file) throw new Error('outside root');
    body = await readFile(file);
  } catch {
    throw new Rejection(404, 'not found');
  }
  response.setHeader('Content-Security-Policy', `${buildContentSecurityPolicy()}; frame-ancestors 'none'`);
  response.writeHead(200, { 'Content-Type': contentType });
  response.end(body);
}
