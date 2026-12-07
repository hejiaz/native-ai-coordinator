// Workspace MCP server (the authorized workspace bridge: a workspace/tool access path).
//
// This is the CROSS-VENDOR file bridge: it exposes the run's workspace as MCP tools
// (list / read / search / guarded-write / publish) so a native cloud session (ChatGPT Developer-Mode
// connector, Claude custom connector, Gemini custom MCP, …) can read inputs and write artifacts back over
// one documented protocol (Streamable HTTP remote MCP), instead of a per-vendor desktop folder mount.
//
// Security posture: project-bound; paths resolved against the authorized workspace root only;
// reads AND writes reuse the WorkspaceBridge guard (one writable folder, no traversal, no symlink
// escape); the HTTP surface requires BOTH a bearer token and the capability path secret, each a BridgeSecret,
// checked identically on every method, with connection and stream caps;
// the bridge exposes NO shell, secret export, or permission tools.
//
// Provenance: every write that arrives through this server came over the connector from a
// NATIVE session's tool call, so its bytes originate from the native worker — not the controller. Each write
// is reported via onNativeWrite so the controller can record it as a native_write with its channel.
//
// Zero third-party dependencies: MCP JSON-RPC (initialize / tools/list / tools/call) is implemented directly
// over node:http — a minimal, self-contained implementation rather than a full MCP SDK.

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { WorkspaceRoots } from './bridge.ts';
import {
  WorkspaceFileTools,
  type AttemptScopedFileAccess,
  type NativeWriteRecord,
} from './mcp-file-tools.ts';
import {
  WORKSPACE_JOB_TOOLS,
  callWorkspaceJobTool,
  type WorkspaceJobToolOperations,
} from './mcp-job-tools.ts';
import { isRecord, parse, readJsonBody, v } from '@native-ai/shared';

export type { NativeWriteRecord } from './mcp-file-tools.ts';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

/** Backing logic for the workspace MCP tools, reusing the guarded WorkspaceBridge. Transport-agnostic. */
export class WorkspaceMcpServer {
  private readonly fileTools: WorkspaceFileTools;
  private readonly jobTools?: WorkspaceJobToolOperations;
  private readonly authorizeCall?: (tool: string, args: Record<string, unknown>) => Promise<void>;

  constructor(
    paths: WorkspaceRoots,
    onNativeWrite?: (rec: NativeWriteRecord) => void | Promise<void>,
    connectionId?: string,
    jobTools?: WorkspaceJobToolOperations,
    authorizeCall?: (tool: string, args: Record<string, unknown>) => Promise<void>,
    attemptScopedFileAccess?: AttemptScopedFileAccess,
  ) {
    this.fileTools = new WorkspaceFileTools(
      paths,
      onNativeWrite ?? (() => {}),
      connectionId ?? 'mcp-' + Math.random().toString(16).slice(2, 10),
      attemptScopedFileAccess,
    );
    this.jobTools = jobTools;
    this.authorizeCall = authorizeCall;
  }

  listTools(): ToolDef[] {
    const fileTools = this.fileTools.definitions();
    return this.jobTools ? [...fileTools, ...WORKSPACE_JOB_TOOLS] : fileTools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      await this.authorizeCall?.(name, args);
      if (this.jobTools) {
        const jobResult = await callWorkspaceJobTool(name, args, this.jobTools);
        if (jobResult !== undefined) return { content: [{ type: 'text', text: jobResult }] };
      }
      const fileResult = await this.fileTools.call(name, args);
      return fileResult === undefined
        ? { content: [{ type: 'text', text: `unknown tool: ${name}` }], isError: true }
        : { content: [{ type: 'text', text: fileResult }] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { content: [{ type: 'text', text: `error: ${msg}` }], isError: true };
    }
  }

  /** Handle one MCP JSON-RPC request. Supports initialize, tools/list, tools/call. */
  async handleRpc(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'invalid request' } };
    }
    switch (req.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'native-ai-workspace', version: '0.1.0' },
          },
        };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: this.listTools() } };
      case 'tools/call': {
        const params = req.params ?? {};
        const name = String(params.name ?? '');
        const args = (params.arguments as Record<string, unknown>) ?? {};
        const result = await this.callTool(name, args);
        return { jsonrpc: '2.0', id, result };
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${req.method}` } };
    }
  }
}

/**
 * Auth + resource limits for the HTTP surface. BOTH gates are mandatory and BOTH are checked identically on
 * every method (authenticated connection state — there is no "read-only" or "session teardown"
 * method that deserves a weaker check):
 * - bearerToken: require `Authorization: Bearer <token>`. Must be a BridgeSecret; an absent token, or one that is
 *   not a BridgeSecret, is a configuration error, not "open access".
 * - pathSecret: require the request path to equal `/<pathSecret>` — an unguessable capability URL. Must also
 *   be a BridgeSecret. It defends the surface when a header is stripped by an intermediary.
 * The only method that cannot present the bearer is the CORS preflight (`OPTIONS`): per the Fetch standard a
 * browser sends a preflight WITHOUT the author's `Authorization` header, so requiring it there would make the
 * gate impossible to satisfy rather than stricter. The preflight still has to hit the capability path, and it
 * returns nothing but CORS headers — it exposes no workspace state.
 */
export interface HttpAuth {
  bearerToken?: string | null;
  pathSecret?: string;
  /** Max simultaneous TCP connections (default 32). Beyond this the listener stops accepting. */
  maxConnections?: number;
  /** Max simultaneous held-open SSE streams (default 8). Beyond this a GET gets 503. */
  maxSseStreams?: number;
}

/** Thrown when the HTTP surface is asked to start without both mandatory gates. */
export class HttpAuthConfigError extends Error {}

const SECRET_RULE = 'must be 32 to 512 of: letters, digits, _ and -';
/** A workspace bridge secret, its bearer token or its capability path: what this surface takes and a binding saves. */
export const BridgeSecret = v.pipe(v.string(SECRET_RULE), v.regex(/^[A-Za-z0-9_-]{32,512}$/u, SECRET_RULE));

export const HTTP_DEFAULTS = {
  maxConnections: 32,
  maxSseStreams: 8,
  headersTimeoutMs: 15_000,
  requestTimeoutMs: 60_000,
} as const;

/** Constant-time string comparison; falls back to a length check without leaking via early return. */
function secretEquals(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    // Still burn a comparison of equal-length buffers so the timing does not advertise the length.
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

function requireSecret(value: unknown, field: string): string {
  return parse(BridgeSecret, value, field, HttpAuthConfigError);
}

/**
 * Minimal Streamable-HTTP MCP endpoint. Every request must present BOTH the capability path and the
 * bearer token (authenticated connection state), and the surface is bounded by connection and SSE-stream
 * caps. Intended to sit behind an HTTPS tunnel (OpenAI Secure MCP Tunnel /
 * Cloudflare Tunnel) so native cloud sessions can reach it as a custom connector. A minimal endpoint for one
 * account-holder's own workspace, not a general-purpose MCP server.
 *
 * Throws `HttpAuthConfigError` when either gate is missing or not a BridgeSecret — a workspace bridge with no
 * authentication is a configuration error, never a supported mode.
 */
export function createHttpServer(server: WorkspaceMcpServer, auth: HttpAuth): http.Server {
  if (typeof auth !== 'object' || auth === null) {
    throw new HttpAuthConfigError('workspace MCP HTTP surface requires a canonical auth object');
  }
  // Fail closed at construction: an unauthenticated workspace bridge must never be reachable, not even
  // "temporarily behind a tunnel". Both gates are mandatory.
  const bearerToken = requireSecret(auth.bearerToken, 'bearerToken');
  const secretPath = requireSecret(auth.pathSecret, 'pathSecret');
  const maxConnections = auth.maxConnections ?? HTTP_DEFAULTS.maxConnections;
  const maxSseStreams = auth.maxSseStreams ?? HTTP_DEFAULTS.maxSseStreams;
  let openSseStreams = 0;

  /** The capability path, checked identically for every method. */
  const pathOkOf = (httpReq: http.IncomingMessage): boolean =>
    secretEquals((httpReq.url ?? '/').split('?')[0].replace(/^\/+|\/+$/g, ''), secretPath);

  /** The bearer gate, checked identically for every method that can carry a header. */
  const bearerOkOf = (httpReq: http.IncomingMessage): boolean => {
    const header = httpReq.headers['authorization'];
    const value = Array.isArray(header) ? header[0] : header;
    if (typeof value !== 'string') return false;
    const m = /^Bearer[ \t]+(.+)$/.exec(value.trim());
    return m !== null && secretEquals(m[1].trim(), bearerToken);
  };

  const unauthorized = (httpRes: http.ServerResponse): void => {
    httpRes.writeHead(401, { 'content-type': 'application/json' }).end(
      rpcErrorBody(-32001, 'unauthorized'),
    );
  };

  const httpServer = http.createServer((httpReq, httpRes) => {
    const pathOk = pathOkOf(httpReq);
    // CORS preflight (browser-hosted MCP clients): a preflight cannot carry `Authorization` at all, so the
    // capability path is the gate it CAN satisfy; it returns CORS headers only, never workspace state.
    if (httpReq.method === 'OPTIONS') {
      if (!pathOk) { httpRes.writeHead(401).end(); return; }
      httpRes.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'content-type, authorization, mcp-session-id, mcp-protocol-version',
      }).end();
      return;
    }
    // Every other method — GET (SSE), POST (JSON-RPC), DELETE (session teardown), and anything unsupported —
    // passes through exactly the same gate before the method is even considered.
    if (!(pathOk && bearerOkOf(httpReq))) { unauthorized(httpRes); return; }

    // MCP Streamable HTTP: GET opens the server->client SSE stream. Some connector validators
    // (e.g. ChatGPT's newer Plugins flow) require this channel to exist before they will register.
    // We never push server-initiated messages, so we open the stream and hold it with heartbeats.
    if (httpReq.method === 'GET') {
      if (openSseStreams >= maxSseStreams) {
        httpRes.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' }).end(
          rpcErrorBody(-32002, 'too many open streams'),
        );
        return;
      }
      openSseStreams++;
      httpRes.writeHead(200, SSE_HEADERS);
      httpRes.write(': mcp stream open\n\n');
      const hb = setInterval(() => { try { httpRes.write(': hb\n\n'); } catch { /* closed */ } }, 15000);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        clearInterval(hb);
        openSseStreams--;
      };
      httpReq.on('close', release);
      httpRes.on('close', release);
      return;
    }
    // DELETE terminates a session; we are stateless, so acknowledge (authenticated like everything else).
    if (httpReq.method === 'DELETE') { httpRes.writeHead(200).end(); return; }
    if (httpReq.method !== 'POST') {
      httpRes.writeHead(405).end('method not allowed');
      return;
    }
    // What a client past both gates writes is its own: its body is read whole.
    void readJsonBody(httpReq).then(async (body) => {
      const rpcReq = body as JsonRpcRequest;
      if (!isRecord(rpcReq)) {
        httpRes.writeHead(400, { 'content-type': 'application/json' }).end(rpcErrorBody(-32600, 'invalid request'));
        return;
      }
      // JSON-RPC notifications (no id, e.g. notifications/initialized) get 202 with no body per MCP
      // Streamable HTTP; they must not receive a JSON-RPC response object.
      if ((rpcReq.id === undefined || rpcReq.id === null) &&
          typeof rpcReq.method === 'string' && rpcReq.method.startsWith('notifications/')) {
        httpRes.writeHead(202).end();
        return;
      }
      const resp = await server.handleRpc(rpcReq);
      // MCP Streamable HTTP: if the client prefers SSE, return the JSON-RPC response as a single
      // SSE event and close the stream. Strict validators (ChatGPT's connectors/mcp) require this.
      const accept = String(httpReq.headers['accept'] ?? '');
      const wantsSse = accept.includes('text/event-stream');
      if (wantsSse) {
        httpRes.writeHead(200, SSE_HEADERS);
        httpRes.write(`event: message\ndata: ${JSON.stringify(resp)}\n\n`);
        httpRes.end();
        return;
      }
      httpRes.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }).end(JSON.stringify(resp));
    }, () => {
      httpRes.writeHead(400, { 'content-type': 'application/json' }).end(rpcErrorBody(-32700, 'parse error'));
    });
  });

  // Connection caps: bound how much of the box one client (or a scanner that found the tunnel) can hold.
  httpServer.maxConnections = maxConnections;
  httpServer.headersTimeout = HTTP_DEFAULTS.headersTimeoutMs;
  httpServer.requestTimeout = HTTP_DEFAULTS.requestTimeoutMs;
  return httpServer;
}

const SSE_HEADERS = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache, no-transform',
  connection: 'keep-alive',
  'access-control-allow-origin': '*',
} as const;

/** A JSON-RPC error response for a request whose id is unknown or unusable. */
function rpcErrorBody(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } });
}
