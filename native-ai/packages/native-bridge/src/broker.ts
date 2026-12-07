import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import {
  ensurePrivateDirectory, exactly, isRecord, parse, parseStrict, readOwnerOnlyFile, record, serialQueue, text, v,
} from '@native-ai/shared';

import { HOST_RESPONSE_TIMEOUT_MS, failedClosed, outcomeDetail } from '@native-ai/native-bridge/protocol-contract';
import {
  BRIDGE_EXTENSION_RELOAD,
  BRIDGE_EXTENSION_RELOADING,
  BridgeAuthenticationError,
  BridgeExtensionReloadError,
  BridgeExtensionReloadingError,
  BridgeHostUnreachableError,
  BridgeProtocolError,
} from './errors.ts';
import { encodeNativeMessage, NativeMessageDecoder, NativeMessageProtocolError } from './framing.ts';
import { registrationVersion } from './extension-files.ts';
import { assertProfileSocketsFit, browserProfileSocketPath } from './host-layout.ts';
import {
  InstallationPublicKey,
  acceptsChallengeAnswer,
  answerChallenge,
  detailText,
  newChallenge,
  validateBridgeHandlerResult,
  type BridgeGrant,
  type BridgeHandlerResult,
  type BridgeOperation,
  type BridgeOperationPayload,
  type BridgeRequest,
  type BridgeSession,
} from './protocol.ts';

const resolved = () => v.check((value: string) => !PLACEHOLDER.test(value), 'contains an unresolved placeholder');
const ONE_ORIGIN = 'must list exactly one extension origin';
const NativeMessagingManifest = record({
  name: exactly('com.native_ai.coordinator'),
  description: text(4096),
  path: v.pipe(text(4096), resolved(), v.check(isAbsolute, 'must be absolute')),
  type: exactly('stdio'),
  allowed_origins: v.pipe(v.array(v.pipe(text(4096), resolved(),
    v.regex(/^chrome-extension:\/\/[a-z]{32}\/$/, 'must be a chrome-extension origin')), ONE_ORIGIN),
  v.length(1, ONE_ORIGIN)),
});
export type NativeMessagingManifest = v.InferOutput<typeof NativeMessagingManifest>;

export interface NativeMessagingBrokerOptions {
  socketPath: string;
  /**
   * The installation key's public half, read at each connection: the app writes host.json when it first runs and may
   * replace it later, and the host authenticates every connection against what it holds then.
   */
  installationKey: () => Promise<string | undefined>;
  /**
   * The extension build the app published where Chrome loads it, which the running extension must be, under the
   * manifest published with it; none when nothing was published, so only an extension that names no build is served.
   */
  extensionBuild?: string;
  browserInput: Readable;
  browserOutput: Writable;
  responseTimeoutMs?: number;
}

export interface RunningNativeMessagingBroker {
  socketPath: string;
  close(): Promise<void>;
}

export interface SocketBridgeClientOptions {
  socketPath: string;
  /** The installation key's private half, which answers each connection's challenge. */
  installationKey: string;
  grant: BridgeGrant;
  /** The model names the account's latest check read from its model menu in the grant's mode, read for each request. */
  offeredModelNames?: () => Promise<readonly string[]>;
  timeoutMs?: number;
}

export interface BridgeOperationClient {
  invoke(operation: BridgeOperation, payload: BridgeOperationPayload, session?: BridgeSession): Promise<BridgeHandlerResult>;
}

interface PendingRequest {
  socket: Socket;
  timer: NodeJS.Timeout;
  request: unknown;
}

const CLIENT_TIMEOUT_MARGIN_MS = 5_000;
/** The identity the broker answers with when it refuses an invocation, which then never reaches the browser. */
const REFUSED_REQUEST_ID = 'unknown';
const PLACEHOLDER = /__[A-Z0-9_]+__/;

/**
 * Browser-native-messaging is browser initiated. This broker lets the desktop app reach the browser over one owner-only
 * Unix socket per browser profile. Each connection is challenged once and opened by the installation key's answer; the
 * one request it then carries is relayed through Chromium's framed stdin/stdout channel unread, since the extension's
 * service worker checks every request and the app checks every result. It does not open a TCP/HTTP listener.
 */
export async function startNativeMessagingBroker(
  options: NativeMessagingBrokerOptions,
): Promise<RunningNativeMessagingBroker> {
  validateAbsolutePath(options.socketPath, 'socketPath');
  await ensurePrivateDirectory(dirname(options.socketPath), { label: 'native host socket' });
  const pending = new Map<string, PendingRequest>();
  const browserDecoder = new NativeMessageDecoder('fromChrome');
  let closed = false;
  let browserProfileId: string | undefined;
  // Set when the profile's extension is not the installed build: every connection is refused with why.
  let extensionRefusal: string | undefined;
  let activeSocketPath: string | undefined;
  let server: Server | undefined;
  // The stream keeps writes in call order, and each frame is one write.
  const writeBrowser = async (message: unknown): Promise<void> =>
    writeStream(options.browserOutput, encodeNativeMessage(message, 'toChrome'));

  // A relayed request the host lost is answered as no page step answered it (see failedClosed): it may have reached the
  // worker, so its Send press, which only the worker sees, may have gone.
  const lost = ({ socket, request }: PendingRequest, detail: string): void =>
    writeSocketResponse(socket, failedClosed(request, detail, true));
  const failPending = (detail: string): void => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      lost(request, detail);
    }
    pending.clear();
  };

  const onBrowserData = (chunk: unknown): void => {
    try {
      for (const value of browserDecoder.push(asBytes(chunk))) {
        if (isKind(value, 'browser_profile_hello')) {
          void activateProfile(parse(ProfileHello, value, 'browser profile hello', BridgeProtocolError))
            .catch(() => failPending('browser profile activation failed'));
          continue;
        }
        if (isKind(value, 'reload_declined')) {
          parse(ReloadDeclined, value, 'extension reload answer', BridgeProtocolError);
          // This build already had its bounded reload attempt; the remaining mismatch does not identify its cause.
          if (extensionRefusal === BRIDGE_EXTENSION_RELOADING) extensionRefusal = BRIDGE_EXTENSION_RELOAD;
          continue;
        }
        if (!browserProfileId) throw new BridgeProtocolError('browser profile identity is unavailable');
        const { requestId } = parse(RequestIdentity, value, 'browser bridge response', BridgeProtocolError);
        const request = pending.get(requestId);
        if (!request) continue;
        // The response is relayed as the browser sent it; the app checks it. It is written before the request leaves
        // the pending set, so one the host cannot write is still answered below, as lost after relay.
        writeSocketResponse(request.socket, value);
        pending.delete(requestId);
        clearTimeout(request.timer);
      }
    } catch {
      failPending('browser bridge returned an invalid response');
    }
  };
  const onBrowserEnd = (): void => {
    try { browserDecoder.finish(); } catch { /* all pending requests fail identically below */ }
    failPending('browser bridge disconnected');
  };
  options.browserInput.on('data', onBrowserData);
  options.browserInput.once('end', onBrowserEnd);
  options.browserInput.once('error', onBrowserEnd);

  const activations = serialQueue();
  const activateProfile = (hello: v.InferOutput<typeof ProfileHello>): Promise<void> =>
    activations(() => activateProfileOnce(hello));
  // Publish profile state only once the socket is listening, so a failed attempt leaves nothing behind to retry past.
  const activateProfileOnce = async (hello: v.InferOutput<typeof ProfileHello>): Promise<void> => {
    const { browserProfileId: profileId, build, version } = hello;
    if (closed) throw new BridgeProtocolError('native host is closed');
    if (browserProfileId) {
      if (browserProfileId !== profileId) throw new BridgeProtocolError('browser profile identity changed');
      return;
    }
    // A profile's socket serves from its hello on; an extension that is not the installed build, or runs it under
    // another manifest than the one published with it, is refused on every connection, and asked once to reload into
    // that build, which Chrome then reads, manifest and files, from the folder it loads. After an app update Chrome can
    // keep the old manifest while the worker runs the new files, and a module added since is then not web-accessible.
    const socketPath = browserProfileSocketPath(options.socketPath, profileId);
    let publish: (published: boolean) => void = () => {};
    const candidate = createConnectionServer(new Promise((resolve) => { publish = resolve; }));
    await removeStaleSocket(socketPath);
    await listen(candidate, socketPath);
    try {
      await fs.chmod(socketPath, 0o600);
      if (closed) throw new BridgeProtocolError('native host is closed');
    } catch (error) {
      publish(false);
      await closeServer(candidate);
      throw error;
    }
    const { extensionBuild } = options;
    browserProfileId = profileId;
    if (build !== extensionBuild || (extensionBuild !== undefined && version !== registrationVersion(extensionBuild))) {
      extensionRefusal = extensionBuild === undefined ? BRIDGE_EXTENSION_RELOAD : BRIDGE_EXTENSION_RELOADING;
    }
    activeSocketPath = socketPath;
    server = candidate;
    publish(true);
    if (extensionRefusal === BRIDGE_EXTENSION_RELOADING) {
      await writeBrowser({ kind: 'reload', build: extensionBuild }).catch(() => {});
    }
  };

  // The socket accepts before activation publishes; hold each connection unread until then, and drop it if activation
  // fails.
  const createConnectionServer = (published: Promise<boolean>): Server =>
    createServer({ pauseOnConnect: true }, (socket) => {
      socket.on('error', () => {});
      void published.then((active) => { if (active) serveConnection(socket); else socket.destroy(); });
    });

  /**
   * One connection: a challenge, the installation key's answer, then exactly one invocation, each in turn. Once the
   * invocation is taken the host answers it alone, so a request it relayed is never answered by a refusal: bytes the
   * connection sends later are not decoded, and a message decoded with the invocation is passed over. Once refused, a
   * connection relays nothing.
   */
  const serveConnection = (socket: Socket): void => {
    if (extensionRefusal) {
      writeSocketResponse(socket, { requestId: REFUSED_REQUEST_ID, status: 'unknown', detail: extensionRefusal });
      // Read on, unheard, until the client closes its end, so the connection closes and the host can stop.
      socket.resume();
      return;
    }
    const challenge = newChallenge();
    // What the app sends goes on to Chrome, so it is bounded as a message to Chrome.
    const decoder = new NativeMessageDecoder('toChrome');
    let stage: 'challenged' | 'authenticated' | 'invoked' | 'refused' = 'challenged';
    const turns = serialQueue();
    const refuseOnce = (error: unknown): void => {
      if (stage === 'refused') return;
      stage = 'refused';
      refuse(socket, error);
    };
    socket.on('data', (chunk) => {
      if (stage === 'invoked' || stage === 'refused') return;
      let messages: unknown[];
      try { messages = decoder.push(chunk); } catch (error) {
        refuseOnce(error);
        return;
      }
      for (const message of messages) {
        void turns(async () => {
          if (stage === 'challenged') {
            await authenticate(challenge, message);
            // A connection refused while its answer was checked stays refused, so nothing queued behind it relays.
            if (stage !== 'challenged') return;
            stage = 'authenticated';
          } else if (stage === 'authenticated') {
            // An invocation throws only before it relays (an invalid request, or one already in flight), so it is
            // refused.
            stage = 'invoked';
            await forwardInvocation(socket, message);
          }
        }).catch(refuseOnce);
      }
    });
    socket.write(encodeNativeMessage({ kind: 'challenge', challenge }, 'fromChrome'));
    socket.resume();
  };

  const authenticate = async (challenge: string, message: unknown): Promise<void> => {
    if (isKind(message, 'invoke')) throw new BridgeAuthenticationError('connection is not authenticated');
    const { answer } = parse(Authentication, message, 'native bridge authentication', BridgeAuthenticationError);
    let publicKey: string | undefined;
    try { publicKey = await options.installationKey(); } catch {
      throw new BridgeProtocolError('native host config is unreadable or invalid');
    }
    if (publicKey === undefined) throw new BridgeAuthenticationError('native host has no installation key');
    if (!acceptsChallengeAnswer(publicKey, challenge, answer)) {
      throw new BridgeAuthenticationError('connection authentication failed');
    }
  };

  const forwardInvocation = async (socket: Socket, message: unknown): Promise<void> => {
    const { request } = parse(Invocation, message, 'native bridge invocation', BridgeProtocolError);
    const { requestId } = request;
    if (pending.has(requestId)) throw new BridgeProtocolError('request id is already in flight');
    // A request the host does not relay never reached the extension, so it sent nothing, as an answer no page step made
    // says: one that arrives once the host has stopped, or one it could not write to the browser.
    const undelivered = (detail: string): void => writeSocketResponse(socket, failedClosed(request, detail));
    if (closed) return undelivered('native host is closed');
    const timer = setTimeout(() => {
      pending.delete(requestId);
      lost(entry, 'browser bridge response timed out');
    }, options.responseTimeoutMs ?? HOST_RESPONSE_TIMEOUT_MS);
    timer.unref?.();
    const entry = { socket, timer, request };
    pending.set(requestId, entry);
    await writeBrowser(request).catch(() => {
      const current = pending.get(requestId);
      if (!current) return;
      pending.delete(requestId);
      clearTimeout(current.timer);
      undelivered('browser bridge request could not be written');
    });
  };

  return {
    socketPath: options.socketPath,
    close: async () => {
      if (closed) return;
      closed = true;
      options.browserInput.off('data', onBrowserData);
      failPending('native host stopped');
      if (server) await closeServer(server);
      if (activeSocketPath) await fs.rm(activeSocketPath, { force: true });
    },
  };
}

/**
 * The socket of every browser profile a native host serves for this socket path now: each name the host derives for a
 * profile, held by a socket that accepts. Which profile it is, the profile's own extension answers.
 */
export async function browserProfileSockets(baseSocketPath: string): Promise<string[]> {
  validateAbsolutePath(baseSocketPath, 'socketPath');
  assertProfileSocketsFit(baseSocketPath);
  const names = await fs.readdir(dirname(baseSocketPath)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const prefix = `${basename(baseSocketPath)}.`;
  const sockets = names.filter((name) => name.startsWith(prefix) && /^[0-9a-f]{24}$/.test(name.slice(prefix.length)))
    .sort().map((name) => join(dirname(baseSocketPath), name));
  const live = await Promise.all(sockets.map(socketAccepts));
  return sockets.filter((_socket, index) => live[index]);
}

/**
 * One request to the browser profile whose socket is `socketPath`, answered with the extension's result, checked. The
 * app waits a margin past the host's own wait, so the host's named answer, timed out or not, is the one it reads.
 * A host refuses only before it relays anything, so a refused request never reached the browser: an extension of
 * another build is thrown by its own error, which its callers read by type, and any other refusal is answered as no page
 * step answered it (see failedClosed), having sent nothing.
 */
export async function invokeBrowserProfile(
  socketPath: string,
  installationKey: string,
  request: BridgeRequest,
  timeoutMs = HOST_RESPONSE_TIMEOUT_MS + CLIENT_TIMEOUT_MARGIN_MS,
): Promise<BridgeHandlerResult> {
  // The request goes on to Chrome, so it is bounded as a message to Chrome. One past that opens no connection: it
  // reached no browser, so it is answered as no page step answered it, having sent nothing.
  let invocation: Buffer;
  try {
    invocation = encodeNativeMessage({ kind: 'invoke', request }, 'toChrome');
  } catch (error) {
    const unsent = failedClosed(request, outcomeDetail('native bridge request cannot be carried', error));
    return responseResult(unsent, request.requestId, request.binding.providerOrigin);
  }
  const response = await invokeSocket(socketPath, installationKey, request, invocation, timeoutMs);
  const refusal = hostRefusal(response);
  if (refusal === BRIDGE_EXTENSION_RELOAD) throw new BridgeExtensionReloadError();
  if (refusal === BRIDGE_EXTENSION_RELOADING) throw new BridgeExtensionReloadingError();
  const answer = refusal === undefined ? response
    : failedClosed(request, `native host refused the invocation: ${refusal}`);
  return responseResult(answer, request.requestId, request.binding.providerOrigin);
}

export class SocketBridgeClient implements BridgeOperationClient {
  private readonly options: SocketBridgeClientOptions;

  constructor(options: SocketBridgeClientOptions) {
    validateAbsolutePath(options.socketPath, 'socketPath');
    const socketPath = browserProfileSocketPath(options.socketPath, options.grant.browserProfileId);
    this.options = { ...options, socketPath };
  }

  async invoke(
    operation: BridgeOperation,
    payload: BridgeOperationPayload,
    session: BridgeSession = {},
  ): Promise<BridgeHandlerResult> {
    const offeredModelNames = await this.options.offeredModelNames?.() ?? [];
    // Each caller pairs an operation with its own payload; the extension checks the pair on arrival.
    const request = {
      requestId: `bridge:${randomUUID()}`, operation, binding: { ...this.options.grant, ...session }, payload,
      ...(offeredModelNames.length > 0 ? { offeredModelNames: [...offeredModelNames] } : {}),
    } as BridgeRequest;
    return invokeBrowserProfile(this.options.socketPath, this.options.installationKey, request, this.options.timeoutMs);
  }
}

/** The installation public key host.json holds; an absent file holds none, and anything else unreadable is refused. */
export async function readNativeHostKey(path: string): Promise<string | undefined> {
  validateAbsolutePath(path, 'config path');
  let contents: string;
  try {
    contents = await readOwnerOnlyFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new BridgeProtocolError('native host config must be an owner-only regular file');
  }
  let value: unknown;
  try { value = parseStrict(contents); } catch {
    throw new BridgeProtocolError('native host config is not valid JSON');
  }
  return parse(NativeHostConfig, value, 'native host config', BridgeProtocolError).publicKey;
}

export function validateNativeMessagingManifest(input: unknown): NativeMessagingManifest {
  return parse(NativeMessagingManifest, input, 'native messaging manifest', BridgeProtocolError);
}

/** A refused invocation never reaches the browser; a bridge error's message is fixed text naming the check. */
function refuse(socket: Socket, error: unknown): void {
  writeSocketResponse(socket, {
    requestId: REFUSED_REQUEST_ID,
    status: 'unknown',
    detail: error instanceof BridgeProtocolError || error instanceof NativeMessageProtocolError
      ? outcomeDetail('native bridge invocation is invalid', error)
      : 'native bridge invocation is invalid',
  });
}

function isKind(input: unknown, kind: string): input is Record<string, unknown> {
  return isRecord(input) && input.kind === kind;
}

function hostRefusal(value: unknown): string | undefined {
  return v.is(HostRefusal, value) ? value.detail : undefined;
}

function responseResult(value: unknown, expectedRequestId: string, providerOrigin: string): BridgeHandlerResult {
  const { requestId, ...result } = parse(RequestIdentity, value, 'browser bridge response', BridgeProtocolError);
  if (requestId !== expectedRequestId) throw new BridgeProtocolError('browser bridge response identity mismatch');
  return validateBridgeHandlerResult(result, providerOrigin);
}

function writeSocketResponse(socket: Socket, value: unknown): void {
  if (socket.destroyed || socket.writableEnded) return;
  socket.end(encodeNativeMessage(value, 'fromChrome'));
}

const UNREACHABLE_CODES = new Set(['ENOENT', 'ECONNREFUSED']);
const DISCONNECT_CODES = new Set(['ECONNRESET', 'EPIPE']);

const DISCONNECTED = 'native bridge disconnected before responding';

/**
 * One request over one connection: the host's challenge is answered with the installation key, the request follows,
 * and the one message after the challenge is the response. A host that refuses first sends that refusal instead.
 */
async function invokeSocket(
  socketPath: string, installationKey: string, request: BridgeRequest, invocation: Buffer, timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    // The host answers with what Chrome sent, so its answer is bounded as a message from Chrome.
    const decoder = new NativeMessageDecoder('fromChrome');
    let settled = false;
    let challenged = false;
    // The host gave no answer, so the request is answered as no page step answered it (see failedClosed). It is written
    // as the host's challenge arrives, so only from then may it have reached the worker, and its Send press have gone.
    const unanswered = (detail: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(failedClosed(request, detail, challenged));
    };
    const timer = setTimeout(() => unanswered('native bridge invocation timed out'), timeoutMs);
    timer.unref?.();
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error instanceof Error ? error : new BridgeProtocolError('native bridge invocation failed'));
    };
    let connected = false;
    socket.once('connect', () => { connected = true; });
    socket.on('data', (chunk) => {
      try {
        for (const message of decoder.push(chunk)) {
          if (settled) throw new BridgeProtocolError('native bridge returned multiple responses');
          if (!challenged && isKind(message, 'challenge')) {
            challenged = true;
            const { challenge } = parse(Challenge, message, 'native bridge challenge', BridgeProtocolError);
            const answer = answerChallenge(installationKey, challenge);
            socket.write(Buffer.concat([encodeNativeMessage({ kind: 'authenticate', answer }, 'toChrome'), invocation]));
            continue;
          }
          settled = true;
          clearTimeout(timer);
          socket.end();
          resolve(message);
        }
      } catch (error) { fail(error); }
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      // Nothing listens on the profile's socket: no extension has started a host for it.
      if (!connected && UNREACHABLE_CODES.has(error.code ?? '')) fail(new BridgeHostUnreachableError());
      // A host that closes a connection it never read resets it on Linux, where macOS ends it: both are a disconnect.
      else if (connected && DISCONNECT_CODES.has(error.code ?? '')) unanswered(DISCONNECTED);
      else fail(error);
    });
    socket.once('end', () => unanswered(DISCONNECTED));
  });
}

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** A crashed host leaves its socket file behind; remove it only when it is a socket nobody accepts on. */
async function removeStaleSocket(socketPath: string): Promise<void> {
  let stat;
  try { stat = await fs.lstat(socketPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) throw new BridgeProtocolError('browser profile socket path is occupied');
  if (await socketAccepts(socketPath)) throw new BridgeProtocolError('browser profile socket is served by another native host');
  await fs.rm(socketPath, { force: true });
}

/**
 * Whether a host accepts on the socket: only the errors an invocation reads as no host listening say it does not. Any
 * other error leaves a socket that may be served, so it is never removed as stale.
 */
function socketAccepts(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(socketPath);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', (error: NodeJS.ErrnoException) => resolve(!UNREACHABLE_CODES.has(error.code ?? '')));
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function writeStream(output: Writable, value: Buffer): Promise<void> {
  return new Promise((resolve, reject) => output.write(value, (error) => error ? reject(error) : resolve()));
}

function validateAbsolutePath(value: string, name: string): void {
  if (!isAbsolute(value) || value.includes('\0') || PLACEHOLDER.test(value)) {
    throw new BridgeProtocolError(`${name} must be an absolute configured path without unresolved placeholders`);
  }
}

const bridgeText = () => text(4096);

/** host.json: the installation key's public half and nothing else. */
const NativeHostConfig = record({ schemaVersion: exactly(3), publicKey: InstallationPublicKey });
const Challenge = record({ kind: exactly('challenge'), challenge: bridgeText() });
const Authentication = record({ kind: exactly('authenticate'), answer: bridgeText() });
/**
 * What the host reads of a request and of its response: only the request id that pairs them. The extension checks the
 * rest of a request, and the app the rest of a response, by its status.
 */
const RequestIdentity = v.looseObject({ requestId: bridgeText() }, 'must be an object');
const Invocation = record({ kind: exactly('invoke'), request: RequestIdentity });
/**
 * A profile's first message: who it is, the build its executing worker modules name, if published, and the version of
 * the manifest Chrome runs it under.
 */
const ProfileHello = record({
  kind: exactly('browser_profile_hello'), browserProfileId: bridgeText(), build: v.optional(bridgeText()),
  version: v.optional(bridgeText()),
});
const ReloadDeclined = record({ kind: exactly('reload_declined') });
/** What the host answers in place of a response when it refuses a connection: no request, and why. */
const HostRefusal = record({
  requestId: exactly(REFUSED_REQUEST_ID), status: exactly('unknown'), detail: detailText(),
});

function asBytes(value: unknown): Uint8Array {
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return value;
  throw new BridgeProtocolError('native input stream emitted a non-byte chunk');
}
