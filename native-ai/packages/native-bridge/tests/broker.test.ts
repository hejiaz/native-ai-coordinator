import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { promises as fsPromises } from 'node:fs';
import {
  access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import {
  BRIDGE_EXTENSION_RELOAD, BRIDGE_EXTENSION_RELOADING, BRIDGE_HOST_UNREACHABLE, BridgeExtensionReloadError,
  BridgeExtensionReloadingError, BridgeHostUnreachableError,
} from '../src/errors.ts';
import {
  SocketBridgeClient,
  browserProfileSockets,
  invokeBrowserProfile,
  readNativeHostKey,
  startNativeMessagingBroker,
  validateNativeMessagingManifest,
  type NativeMessagingBrokerOptions,
} from '../src/broker.ts';
import { extensionFilesDigest, publishExtension, publishedExtensionBuild } from '../src/extension-files.ts';
import {
  bridgeSocketPath, browserProfileSocketPath, extensionFolder, launcherPath, launcherScript, nativeHostConfigPath,
} from '../src/host-layout.ts';
import { NATIVE_MESSAGE_LIMITS, NativeMessageDecoder, encodeNativeMessage } from '../src/framing.ts';
import { HOST_RESPONSE_TIMEOUT_MS, MAX_DETAIL_LENGTH } from '@native-ai/native-bridge/protocol-contract';
import {
  answerChallenge, createInstallationKey, type BridgeGrant, type BridgeSession, type ProviderBinding,
} from '../src/protocol.ts';
import { stallAfterBind } from './host-stall.ts';

// macOS's per-user tmpdir is too long for a Unix socket path; /tmp keeps these fixtures under the limit.
const socketTmp = process.platform === 'darwin' ? '/tmp' : tmpdir();

const grant: BridgeGrant = {
  surfaceKey: {
    providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId: 'chat',
    modelId: 'provider_default', effortId: 'provider_default',
  },
  providerOrigin: 'https://chatgpt.com',
  browserProfileId: 'profile-1',
  accountId: 'account-1',
};
const session: BridgeSession = { conversationLocator: 'https://chatgpt.com/c/conversation-1', sessionClaim: 'session:8' };
const binding: ProviderBinding = { ...grant, ...session };
const key = createInstallationKey();
const hostConfig = { schemaVersion: 3, publicKey: key.publicKey };
const running = (attemptId: string) => ({ attemptId, state: 'running' });
/**
 * A profile's hello, from an extension whose executing modules name `build` when published, running under a manifest
 * of `version`.
 */
const hello = (browserProfileId = binding.browserProfileId, build?: string, version?: string) =>
  encodeNativeMessage({
    kind: 'browser_profile_hello', browserProfileId, ...(build ? { build } : {}), ...(version ? { version } : {}),
  }, 'fromChrome');
const refusal = (reason: string) => ({
  requestId: 'unknown', status: 'unknown', detail: `native bridge invocation is invalid: ${reason}`,
});

/** A host serving one browser profile over in-memory browser streams, with every message it relayed to the browser. */
async function startHost(
  t: { after: (fn: () => Promise<void>) => void },
  prefix: string,
  options: Partial<NativeMessagingBrokerOptions> = {},
) {
  const directory = await mkdtemp(join(socketTmp, prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'bridge.sock');
  const browserInput = new PassThrough();
  const browserOutput = new PassThrough();
  const relayed: Array<{ requestId: string }> = [];
  const decoder = new NativeMessageDecoder('toChrome');
  browserOutput.on('data', (chunk: Buffer) => { relayed.push(...decoder.push(chunk) as typeof relayed); });
  const broker = await startNativeMessagingBroker({
    socketPath, installationKey: async () => key.publicKey, browserInput, browserOutput, ...options,
  });
  t.after(() => broker.close());
  const scoped = browserProfileSocketPath(socketPath, binding.browserProfileId);
  const client = (installationKey = key.privateKey) => new SocketBridgeClient({ socketPath, installationKey, grant });
  const answer = (requestId: string, value: unknown) =>
    browserInput.write(encodeNativeMessage({ requestId, status: 'ok', value }, 'fromChrome'));
  /** The next request relayed to the browser after the first `seen`. */
  const relayedAfter = async (seen: number) => {
    await waitFor(() => relayed.length > seen);
    return relayed[seen]!;
  };
  return { directory, socketPath, scoped, browserInput, browserOutput, broker, relayed, client, answer, relayedAfter };
}

async function activate(host: { browserInput: PassThrough; scoped: string }): Promise<void> {
  host.browserInput.write(hello());
  await waitForSocket(host.scoped);
}

/** A raw connection to a profile socket: each message the host sends, and the frames this side writes. */
async function connectRaw(socketPath: string) {
  const socket = createConnection(socketPath);
  const decoder = new NativeMessageDecoder('fromChrome');
  const received: unknown[] = [];
  const waiting: Array<(value: unknown) => void> = [];
  socket.on('data', (chunk) => {
    for (const message of decoder.push(chunk)) {
      const resolve = waiting.shift();
      if (resolve) resolve(message); else received.push(message);
    }
  });
  await once(socket, 'connect');
  return {
    next: () => new Promise<unknown>((resolve) => {
      if (received.length > 0) resolve(received.shift()); else waiting.push(resolve);
    }),
    send: (...values: unknown[]) =>
      socket.write(Buffer.concat(values.map((value) => encodeNativeMessage(value, 'toChrome')))),
    write: (bytes: Buffer) => socket.write(bytes),
    close: () => socket.destroy(),
  };
}

/** Opens a raw connection and answers its challenge with `answerFor`, then sends `request`. */
async function authenticatedRaw(socketPath: string, request: unknown, answerFor = (challenge: string) =>
  answerChallenge(key.privateKey, challenge)) {
  const raw = await connectRaw(socketPath);
  const { kind, challenge } = await raw.next() as { kind: string; challenge: string };
  assert.equal(kind, 'challenge');
  raw.send({ kind: 'authenticate', answer: answerFor(challenge) }, { kind: 'invoke', request });
  return { raw, challenge };
}

const observeRequest = (requestId: string) =>
  ({ requestId, operation: 'observe', binding, payload: { attemptId: 'attempt-1' } });

test('a host relays one request on a connection the installation key opened, and returns its response', async (t) => {
  const host = await startHost(t, 'native-bridge-broker-');
  await activate(host);
  const result = host.client().invoke('observe', { attemptId: 'attempt-1' }, session);
  const request = await host.relayedAfter(0);

  // The exact target and operation travel as plain data: no pairing token, signature, nonce or timestamp.
  assert.deepEqual(request,
    { requestId: request.requestId, operation: 'observe', binding, payload: { attemptId: 'attempt-1' } });
  assert.match(request.requestId, /^bridge:/);
  host.answer(request.requestId, running('attempt-1'));
  assert.deepEqual(await result, { status: 'ok', value: running('attempt-1') });
  assert.equal(host.relayed.length, 1, 'nothing but the request reaches the browser');
});

// Only Chrome's own limits bound what the bridge carries, direction by direction
// (https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging): what Chrome answers may be up to
// 64 MiB, and the socket that relays it to the app adds no tighter bound; what goes to Chrome is at most 1 MB.
test('an answer from Chrome past 1 MB reaches the app whole, through the host and its socket', async (t) => {
  const host = await startHost(t, 'native-bridge-large-answer-');
  await activate(host);
  const reply = { attemptId: 'attempt-1', responseId: 'r-1', text: 'x'.repeat(3 * 1024 * 1024) };
  const result = host.client().invoke('collect', { attemptId: 'attempt-1' }, session);
  const request = await host.relayedAfter(0);
  // Framed here as Chrome frames it, so only the host and the app read it.
  const body = Buffer.from(JSON.stringify({ requestId: request.requestId, status: 'ok', value: reply }));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  host.browserInput.write(Buffer.concat([header, body]));
  assert.deepEqual(await result, { status: 'ok', value: reply });
});

// An answer the host read whole but cannot pass on (within Chrome's 64 MiB as Chrome wrote it, past it once written
// again: each "1E9" is written out in full) still answers its request, as one the host lost after relaying it.
test('an answer the host cannot pass on still answers its request, as lost after relay', async (t) => {
  const host = await startHost(t, 'native-bridge-unrelayable-');
  await activate(host);
  const client = new SocketBridgeClient({ socketPath: host.socketPath, installationKey: key.privateKey, grant,
    timeoutMs: 15_000 });
  const result = client.invoke('observe', { attemptId: 'attempt-1' }, session);
  const request = await host.relayedAfter(0);
  const numbers = '1E9,'.repeat(6 * 1024 * 1024);
  const body = Buffer.from(`{"requestId":${JSON.stringify(request.requestId)},"status":"ok","value":[${numbers}0]}`);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  host.browserInput.write(Buffer.concat([header, body]));
  assert.deepEqual(await result, { status: 'unknown', detail: 'browser bridge returned an invalid response',
    stage: 'no_page_answer', sent: 'unknown' });
});

// The connection is never opened, so a host left waiting on it cannot keep its socket from closing, and the request,
// which reached no browser, is answered as one no page step answered that sent nothing.
test('a request past Chrome\'s 1 MB is answered unsent by the app before it opens a connection', { timeout: 10_000 },
  async (t) => {
    const host = await startHost(t, 'native-bridge-large-request-');
    await activate(host);
    const text = 'x'.repeat(1024 * 1024);
    const answer = await host.client().invoke('send_turn', { ...submitPayload, text }, session);
    assert.deepEqual({ ...answer, detail: undefined },
      { status: 'unknown', detail: undefined, stage: 'no_page_answer', sent: false });
    assert.match((answer as { detail: string }).detail, /exceeds the native-message limit/);
    assert.deepEqual(host.relayed, []);
  });

/**
 * The app's answer for a request its host refused before relaying it: no page step answered it and nothing was sent, a
 * submit too, since the host relays nothing it refused; a read of a turn still cannot say whether its turn was.
 */
const refusedAnswer = (why: string, sent: false | 'unknown' = false) => ({
  status: 'unknown', detail: `native host refused the invocation: ${why}`, stage: 'no_page_answer', sent,
});

// A host refuses a connection at its authentication before any request reaches the browser, so the app answers
// the refused request as one that sent nothing, never throws it as a broken bridge: a prepare is tried again, and a
// submit made nothing.
test('a connection answered with any other key is refused, sending nothing, and nothing reaches the browser',
  async (t) => {
    const host = await startHost(t, 'native-bridge-wrong-key-');
    await activate(host);
    const client = host.client(createInstallationKey().privateKey);
    const why = 'native bridge invocation is invalid: connection authentication failed';
    assert.deepEqual(await client.invoke('send_turn', submitPayload, session), refusedAnswer(why));
    assert.deepEqual(await client.invoke('prepare_turn', { attemptId: 'attempt-1' }, session), refusedAnswer(why));
    assert.deepEqual(await client.invoke('observe', { attemptId: 'attempt-1' }, session),
      refusedAnswer(why, 'unknown'));
    assert.deepEqual(host.relayed, []);
  });

test('a host whose installation key config cannot be read refuses the request, which sent nothing', async (t) => {
  const host = await startHost(t, 'native-bridge-config-unreadable-', {
    installationKey: async () => { throw new Error('EACCES: host.json is being replaced'); },
  });
  await activate(host);
  const why = 'native bridge invocation is invalid: native host config is unreadable or invalid';
  assert.deepEqual(await host.client().invoke('send_turn', submitPayload, session), refusedAnswer(why));
  assert.deepEqual(await host.client().invoke('prepare_turn', { attemptId: 'attempt-1' }, session),
    refusedAnswer(why));
  assert.deepEqual(host.relayed, []);
});

test('a request sent before the connection authenticates is refused, and nothing reaches the browser', async (t) => {
  const host = await startHost(t, 'native-bridge-unauthenticated-');
  await activate(host);
  const raw = await connectRaw(host.scoped);
  assert.equal((await raw.next() as { kind: string }).kind, 'challenge');
  raw.send({ kind: 'invoke', request: observeRequest('request-early') });

  assert.deepEqual(await raw.next(), refusal('connection is not authenticated'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(host.relayed, []);
});

test('an answer replayed on another connection is refused, as is a second answer on one connection', async (t) => {
  const host = await startHost(t, 'native-bridge-replay-');
  await activate(host);
  const { challenge } = await authenticatedRaw(host.scoped, observeRequest('request-first'));
  assert.equal((await host.relayedAfter(0)).requestId, 'request-first');

  const replayed = answerChallenge(key.privateKey, challenge);
  const { raw: second } = await authenticatedRaw(host.scoped, observeRequest('request-replayed'), () => replayed);
  assert.deepEqual(await second.next(), refusal('connection authentication failed'));

  const third = await connectRaw(host.scoped);
  const { challenge: fresh } = await third.next() as { challenge: string };
  const answer = { kind: 'authenticate', answer: answerChallenge(key.privateKey, fresh) };
  third.send(answer, answer, { kind: 'invoke', request: observeRequest('request-twice') });
  assert.match((await third.next() as { detail: string }).detail,
    /^native bridge invocation is invalid: native bridge invocation\.kind/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(host.relayed.map(({ requestId }) => requestId), ['request-first']);
});

test('a message beyond the size limit is refused before it is read, and nothing reaches the browser',
  { timeout: 10_000 }, async (t) => {
    const host = await startHost(t, 'native-bridge-oversized-');
    await activate(host);
    const raw = await connectRaw(host.scoped);
    await raw.next();
    const header = Buffer.alloc(4);
    header.writeUInt32LE(NATIVE_MESSAGE_LIMITS.toChrome + 1);
    raw.write(header);

    assert.match((await raw.next() as { detail: string }).detail,
      /^native bridge invocation is invalid: announced message of 1048577 bytes exceeds the native-message limit/);
    assert.deepEqual(host.relayed, []);
  });

// A host refuses only before it relays: once its one invocation reached the browser, a refusal would tell the app that
// a request which may have sent its turn sent nothing. Whatever the connection sends after it, a second invocation or
// bytes that frame nothing, is dropped unread, and the relayed answer is the connection's one answer.
test('one connection carries one invocation; what follows it is dropped unread and the relayed answer stands',
  async (t) => {
    const host = await startHost(t, 'native-bridge-one-invocation-');
    await activate(host);
    const oversized = Buffer.alloc(4);
    oversized.writeUInt32LE(NATIVE_MESSAGE_LIMITS.toChrome + 1);
    const extra = encodeNativeMessage({ kind: 'invoke', request: observeRequest('request-extra') }, 'toChrome');
    for (const [index, [label, trailing, sameWrite]] of ([
      ['a second invocation', extra, false],
      ['a second invocation in the same write', extra, true],
      ['bytes that frame nothing', oversized, false],
    ] as const).entries()) {
      const requestId = `request-${index}`;
      const raw = await connectRaw(host.scoped);
      const { challenge } = await raw.next() as { challenge: string };
      const opening = [{ kind: 'authenticate', answer: answerChallenge(key.privateKey, challenge) },
        { kind: 'invoke', request: observeRequest(requestId) }]
        .map((message) => encodeNativeMessage(message, 'toChrome'));
      raw.write(Buffer.concat(sameWrite ? [...opening, trailing] : opening));
      const relayed = await host.relayedAfter(host.relayed.length);
      assert.equal(relayed.requestId, requestId);
      if (!sameWrite) raw.write(trailing);
      // The trailing input reaches the host before the browser answers.
      await new Promise((resolve) => setTimeout(resolve, 50));
      host.answer(requestId, running('attempt-1'));
      assert.deepEqual(await raw.next(), { requestId, status: 'ok', value: running('attempt-1') }, label);
    }
    assert.ok(!host.relayed.some(({ requestId }) => requestId === 'request-extra'), 'a second invocation never relays');
  });

// A connection refused while its answer is still being checked stays refused: the invocation queued behind that answer
// is never relayed, so the refusal the app read, a request that sent nothing, holds.
test('a connection refused while its authentication is pending never relays the invocation queued behind it',
  async (t) => {
    let looked: () => void = () => {};
    const lookedUp = new Promise<void>((resolve) => { looked = resolve; });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const host = await startHost(t, 'native-bridge-refused-pending-', {
      installationKey: async () => { looked(); await held; return key.publicKey; },
    });
    await activate(host);
    const raw = await connectRaw(host.scoped);
    const { challenge } = await raw.next() as { challenge: string };
    raw.send({ kind: 'authenticate', answer: answerChallenge(key.privateKey, challenge) },
      { kind: 'invoke', request: observeRequest('request-refused') });
    await lookedUp;
    const oversized = Buffer.alloc(4);
    oversized.writeUInt32LE(NATIVE_MESSAGE_LIMITS.toChrome + 1);
    raw.write(oversized);
    assert.match((await raw.next() as { detail: string }).detail,
      /^native bridge invocation is invalid: announced message of 1048577 bytes exceeds the native-message limit/);
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(host.relayed, [], 'nothing reaches the browser once the connection is refused');
  });

test('requests reach the browser in the order the host relays them', async (t) => {
  // Each connection's key lookup is held until all three wait, so the host relays all three at once, in lookup order.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let lookups = 0;
  const host = await startHost(t, 'native-bridge-order-', {
    installationKey: async () => { lookups += 1; await held; return key.publicKey; },
  });
  await activate(host);
  const requestIds = ['request-one', 'request-two', 'request-three'];
  for (const [index, requestId] of requestIds.entries()) {
    const { raw } = await authenticatedRaw(host.scoped, observeRequest(requestId));
    t.after(async () => raw.close());
    await waitFor(() => lookups > index);
  }
  release();
  await waitFor(() => host.relayed.length === requestIds.length);
  assert.deepEqual(host.relayed.map(({ requestId }) => requestId), requestIds);
});

test('a host relays request and response unread: the extension and the app each check them once', async (t) => {
  const host = await startHost(t, 'native-bridge-relay-');
  await activate(host);
  const request = {
    requestId: 'request-relayed', operation: 'not-an-operation', binding: { providerOrigin: 'https://example.com' },
    payload: { selector: '#anything' },
  };
  const { raw } = await authenticatedRaw(host.scoped, request);
  assert.deepEqual(await host.relayedAfter(0), request);
  const response = { requestId: 'request-relayed', status: 'ok', value: { unchecked: true }, extra: 'kept' };
  host.browserInput.write(encodeNativeMessage(response, 'fromChrome'));
  assert.deepEqual(await raw.next(), response);
});

test('the app waits past the host\'s own wait, so the host\'s named answer reaches it', async (t) => {
  const host = await startHost(t, 'native-bridge-app-wait-');
  await activate(host);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = host.client().invoke('observe', { attemptId: 'attempt-1' }, session);
  while (host.relayed.length === 0) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(HOST_RESPONSE_TIMEOUT_MS);
  assert.deepEqual(await result,
    { status: 'unknown', detail: 'browser bridge response timed out', stage: 'no_page_answer', sent: 'unknown' });
});

const submitPayload = { attemptId: 'attempt-1', text: 'Start.', nativeAttemptAnchor: 'turn-anchor:none' };

// An answer the host makes itself, for a request it delivered and then lost (Chrome quit, the extension's worker
// died, it gave no answer in time, or what it sent could not be read), says whether anything was sent as the worker's
// own answers do: an operation that never sends a turn sent nothing, so a prepare is tried again; a submit the worker
// may have pressed Send for, and a read of a turn, cannot say, so neither is sent again.
for (const [lost, detail] of [
  ['the browser disconnects', 'browser bridge disconnected'],
  ['the browser gives no answer in time', 'browser bridge response timed out'],
  ['the browser answers unreadably', 'browser bridge returned an invalid response'],
] as const) {
  test(`a delivered request the host loses because ${lost} says a prepare sent nothing and a submit may have`,
    async (t) => {
      const host = await startHost(t, 'native-bridge-lost-', { responseTimeoutMs: 200 });
      await activate(host);
      const answers: unknown[][] = [];
      for (const [operation, payload] of [
        ['prepare_turn', { attemptId: 'attempt-1' }], ['open_session', { mode: 'attach' }],
        ['send_turn', submitPayload], ['observe', { attemptId: 'attempt-1' }],
      ] as const) {
        const result = host.client().invoke(operation, payload, session);
        await host.relayedAfter(host.relayed.length);
        if (detail === 'browser bridge disconnected') host.browserInput.end();
        if (detail === 'browser bridge returned an invalid response') {
          host.browserInput.write(encodeNativeMessage([], 'fromChrome'));
        }
        answers.push([operation, await result]);
        if (detail === 'browser bridge disconnected') break;
      }
      const lostAnswer = (sent: boolean | 'unknown') => ({ status: 'unknown', detail, stage: 'no_page_answer', sent });
      assert.deepEqual(answers[0], ['prepare_turn', lostAnswer(false)]);
      if (detail === 'browser bridge disconnected') return;
      assert.deepEqual(answers.slice(1), [
        ['open_session', lostAnswer(false)], ['send_turn', lostAnswer('unknown')], ['observe', lostAnswer('unknown')],
      ]);
    });
}

test('a submit the host loses after delivering it is never answered as one that sent nothing', async (t) => {
  const host = await startHost(t, 'native-bridge-lost-submit-');
  await activate(host);
  const result = host.client().invoke('send_turn', submitPayload, session);
  await host.relayedAfter(0);
  host.browserInput.end();
  assert.deepEqual(await result,
    { status: 'unknown', detail: 'browser bridge disconnected', stage: 'no_page_answer', sent: 'unknown' });
});

// What the app's client answers when the host itself gives no answer (it never answers in time, or it closes the
// connection first) says the same: a prepare sent nothing; a submit may have.
test('a request the client gets no host answer for says a prepare sent nothing and a submit may have', async (t) => {
  const host = await startHost(t, 'native-bridge-client-wait-', { responseTimeoutMs: 60_000 });
  await activate(host);
  const client = new SocketBridgeClient({ socketPath: host.socketPath, installationKey: key.privateKey, grant,
    timeoutMs: 100 });
  const timedOut = { status: 'unknown', detail: 'native bridge invocation timed out', stage: 'no_page_answer' };
  assert.deepEqual(await client.invoke('prepare_turn', { attemptId: 'attempt-1' }, session),
    { ...timedOut, sent: false });
  assert.deepEqual(await client.invoke('send_turn', submitPayload, session), { ...timedOut, sent: 'unknown' });

  const directory = await mkdtemp(join(socketTmp, 'native-bridge-client-closed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'bridge.sock');
  const closing = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => closing.listen(browserProfileSocketPath(socketPath, grant.browserProfileId),
    resolve));
  t.after(() => new Promise<void>((resolve) => closing.close(() => resolve())));
  const closed = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant });
  const disconnected = { status: 'unknown', detail: 'native bridge disconnected before responding', stage: 'no_page_answer' };
  assert.deepEqual(await closed.invoke('prepare_turn', { attemptId: 'attempt-1' }, session),
    { ...disconnected, sent: false });
  // That host closed before it challenged the connection, so the request was never written: nothing was sent.
  assert.deepEqual(await closed.invoke('send_turn', submitPayload, session), { ...disconnected, sent: false });
});

// The client writes its request only once the host has challenged the connection. A host that closes, or says
// nothing, before its challenge never had the request, so even a submit sent nothing; one that closes after it may have
// relayed the submit to the worker, so the submit may have been sent.
test('a request the client never wrote, its host silent or closed before the challenge, sent nothing, a submit too',
  async (t) => {
    const directory = await mkdtemp(join(socketTmp, 'native-bridge-client-unwritten-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const serve = async (name: string, connection: (socket: import('node:net').Socket) => void) => {
      const socketPath = join(directory, name);
      const server = createServer(connection);
      await new Promise<void>((resolve) => server.listen(browserProfileSocketPath(socketPath, grant.browserProfileId),
        resolve));
      t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
      return new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant, timeoutMs: 200 });
    };
    const silent = await serve('silent.sock', (socket) => { t.after(() => socket.destroy()); });
    assert.deepEqual(await silent.invoke('send_turn', submitPayload, session),
      { status: 'unknown', detail: 'native bridge invocation timed out', stage: 'no_page_answer', sent: false });

    const afterChallenge = await serve('challenged.sock', (socket) => {
      socket.write(encodeNativeMessage({ kind: 'challenge', challenge: 'challenge-1' }, 'fromChrome'));
      socket.once('data', () => socket.end());
    });
    assert.deepEqual(await afterChallenge.invoke('send_turn', submitPayload, session),
      { status: 'unknown', detail: 'native bridge disconnected before responding', stage: 'no_page_answer', sent: 'unknown' });
  });

// A host that stops (Chrome quits, or the app is replaced) while a connection waits between its challenge and its
// invocation, as its installation key is read, never relays that invocation. It was never delivered, so it is answered
// as no page step answered it, saying nothing was sent, a submit too; never refused as an invalid invocation, which the
// app reads as a broken bridge.
test('a request the host stops before relaying answers that nothing was sent, a submit too', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let lookups = 0;
  const host = await startHost(t, 'native-bridge-closing-', {
    installationKey: async () => { lookups += 1; await held; return key.publicKey; },
  });
  await activate(host);
  const answers = Promise.all([
    host.client().invoke('prepare_turn', { attemptId: 'attempt-1' }, session),
    host.client().invoke('send_turn', submitPayload, session),
    host.client().invoke('observe', { attemptId: 'attempt-1' }, session),
  ]);
  await waitFor(() => lookups === 3);
  host.browserInput.end();
  const closing = host.broker.close();
  release();
  const closed = { status: 'unknown', detail: 'native host is closed', stage: 'no_page_answer' };
  assert.deepEqual(await answers,
    [{ ...closed, sent: false }, { ...closed, sent: false }, { ...closed, sent: 'unknown' }]);
  await closing;
  assert.deepEqual(host.relayed, [], 'nothing reached the browser');
});

// A request the host could not write to the browser never reached the extension: a submit or a prepare sent
// nothing, which the host's answer says in the field the app reads it by; a read of a turn still cannot say.
test('a request the host could not write to the browser answers that nothing was sent', async (t) => {
  const browserOutput = new Writable({ write: (_chunk, _encoding, done) => done(new Error('write EPIPE')) });
  browserOutput.on('error', () => {});
  const host = await startHost(t, 'native-bridge-unwritten-', { browserOutput });
  await activate(host);
  const undelivered = { status: 'unknown', detail: 'browser bridge request could not be written', stage: 'no_page_answer' };
  assert.deepEqual(await host.client().invoke('send_turn',
    { attemptId: 'attempt-1', text: 'Start.', nativeAttemptAnchor: 'turn-anchor:none' }, session),
  { ...undelivered, sent: false });
  assert.deepEqual(await host.client().invoke('prepare_turn', { attemptId: 'attempt-1' }, session),
    { ...undelivered, sent: false });
  assert.deepEqual(await host.client().invoke('observe', { attemptId: 'attempt-1' }, session),
    { ...undelivered, sent: 'unknown' });
});

test('a host without an installation key refuses every connection, each request sending nothing', async (t) => {
  const host = await startHost(t, 'native-bridge-no-key-', { installationKey: async () => undefined });
  await activate(host);
  const why = 'native bridge invocation is invalid: native host has no installation key';
  assert.deepEqual(await host.client().invoke('observe', { attemptId: 'attempt-1' }), refusedAnswer(why, 'unknown'));
  assert.deepEqual(await host.client().invoke('send_turn', submitPayload, session), refusedAnswer(why));
  assert.deepEqual(host.relayed, []);
});

test('native broker accepts a socket invocation fragmented before its frame header is complete', async (t) => {
  const host = await startHost(t, 'native-bridge-fragment-');
  await activate(host);
  const raw = await connectRaw(host.scoped);
  const { challenge } = await raw.next() as { challenge: string };
  const frames = Buffer.concat([
    encodeNativeMessage({ kind: 'authenticate', answer: answerChallenge(key.privateKey, challenge) }, 'toChrome'),
    encodeNativeMessage({ kind: 'invoke', request: observeRequest('request-fragmented') }, 'toChrome'),
  ]);
  for (let offset = 0; offset < frames.length; offset += 2) {
    raw.write(frames.subarray(offset, offset + 2));
    await new Promise((resolve) => setImmediate(resolve));
  }
  host.answer((await host.relayedAfter(0)).requestId, running('attempt-1'));
  assert.deepEqual(await raw.next(), { requestId: 'request-fragmented', status: 'ok', value: running('attempt-1') });
});

test('an invocation that reaches the profile socket before activation publishes is held, then served', async (t) => {
  const host = await startHost(t, 'native-bridge-activation-race-');
  // The socket is already accepting while activation is still securing it; hold activation right there.
  let releaseActivation!: () => void;
  const activationHeld = new Promise<void>((resolve) => { releaseActivation = resolve; });
  const originalChmod = fsPromises.chmod;
  t.mock.method(fsPromises, 'chmod', async (path: string, mode: number) => {
    if (path === host.scoped) await activationHeld;
    return originalChmod(path, mode);
  });
  host.browserInput.write(hello());
  await waitForSocket(host.scoped);

  const result = host.client().invoke('observe', { attemptId: 'attempt-activation-race' }, session);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(host.relayed, [], 'nothing reaches the browser before the profile is published');
  releaseActivation();

  host.answer((await host.relayedAfter(0)).requestId, running('attempt-activation-race'));
  assert.deepEqual(await result, { status: 'ok', value: running('attempt-activation-race') });
});

test('a connection held while activation fails is closed, never answered with another request identity', { timeout: 5_000 }, async (t) => {
  let failActivation!: () => void;
  const activationHeld = new Promise<void>((_resolve, reject) => {
    failActivation = () => reject(Object.assign(new Error('chmod failed'), { code: 'EPERM' }));
  });
  const host = await startHost(t, 'native-bridge-activation-fail-');
  const originalChmod = fsPromises.chmod;
  t.mock.method(fsPromises, 'chmod', async (path: string, mode: number) => {
    if (path === host.scoped) await activationHeld;
    return originalChmod(path, mode);
  });
  host.browserInput.write(hello());
  await waitForSocket(host.scoped);

  const result = host.client().invoke('observe', { attemptId: 'attempt-activation-fail' }, session);
  await new Promise((resolve) => setTimeout(resolve, 50));
  failActivation();

  assert.deepEqual(await result, {
    status: 'unknown', detail: 'native bridge disconnected before responding', stage: 'no_page_answer', sent: 'unknown',
  });
  assert.deepEqual(host.relayed, []);
});

const reloading = (error: unknown) =>
  error instanceof BridgeExtensionReloadingError && error.message === BRIDGE_EXTENSION_RELOADING;
const reloadInstruction = (error: unknown) =>
  error instanceof BridgeExtensionReloadError && error.message === BRIDGE_EXTENSION_RELOAD;

test('a hello from an extension loaded from another build is refused by name and asked to reload once', async (t) => {
  const host = await startHost(t, 'native-bridge-build-', { extensionBuild: 'build-b' });
  host.browserInput.write(hello(binding.browserProfileId, 'build-a'));
  await waitForSocket(host.scoped);

  await assert.rejects(host.client().invoke('observe', { attemptId: 'attempt-1' }, session), reloading);
  assert.deepEqual(host.relayed, [{ kind: 'reload', build: 'build-b' }], 'one reload request, and no invocation');

  // A prior attempt did not establish the installed build; it must not create an endless reload loop.
  host.browserInput.write(encodeNativeMessage({ kind: 'reload_declined' }, 'fromChrome'));
  await waitFor(async () => reloadInstruction(
    await host.client().invoke('observe', { attemptId: 'attempt-2' }, session).catch((error) => error)));
  assert.deepEqual(host.relayed, [{ kind: 'reload', build: 'build-b' }]);
});

test('a hello that names no build, to a host that installed one, is refused by name and asked to reload', async (t) => {
  const host = await startHost(t, 'native-bridge-unstamped-', { extensionBuild: 'build-b', responseTimeoutMs: 1_000 });
  host.browserInput.write(hello(binding.browserProfileId));
  await waitForSocket(host.scoped);

  await assert.rejects(host.client().invoke('observe', { attemptId: 'attempt-1' }, session), reloading);
  assert.deepEqual(host.relayed, [{ kind: 'reload', build: 'build-b' }], 'one reload request, and no invocation');
});

test('a stale worker in the published folder is refused without diagnosing a different extension folder', async (t) => {
  const { published, diagnostic } = JSON.parse(await readFile(
    new URL('./fixtures/stale-extension.json', import.meta.url), 'utf8'));
  assert.equal(diagnostic.extensionCard.source, 'published userData/extension');
  assert.equal(published.publishedLiteral, published.publishedFilesDigest);
  assert.equal(published.manifestVersionName, null);
  assert.equal(diagnostic.firstFrame.status, 'unknown');

  // Replay the terminal mismatch in fixtures/stale-extension.json through the wire protocol.
  // This does not reproduce Chrome's cache mechanism or infer a different installation path from a mismatch.
  const host = await startHost(t, 'native-bridge-stale-worker-', { extensionBuild: published.publishedLiteral });
  host.browserInput.write(hello(binding.browserProfileId));
  await waitForSocket(host.scoped);
  await assert.rejects(host.client().invoke('observe', { attemptId: 'attempt-1' }, session), reloading);
  host.browserInput.write(encodeNativeMessage({ kind: 'reload_declined' }, 'fromChrome'));
  const error = await host.client().invoke('observe', { attemptId: 'attempt-2' }, session).catch((error) => error);
  assert.ok(error instanceof BridgeExtensionReloadError);
  assert.doesNotMatch(error.message, /remove it and load|another folder|wrong folder/i,
    'a stale executing worker in the published folder does not establish that Chrome loaded a different folder');
  assert.match(error.message, /build/i, 'the refusal identifies the observed build mismatch');
  assert.deepEqual(host.relayed, [{ kind: 'reload', build: published.publishedLiteral }],
    'the bounded reload remains refused and no provider invocation is forwarded');
});

/** A minimal extension published as the app publishes one: its build, and the version its published manifest names. */
async function publishedBuild(t: { after: (fn: () => Promise<void>) => void }) {
  const directory = await mkdtemp(join(socketTmp, 'native-bridge-published-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bundled = join(directory, 'bundled');
  await mkdir(bundled);
  await writeFile(join(bundled, 'background.js'), 'export {};\n');
  await writeFile(join(bundled, 'manifest.json'), JSON.stringify({
    manifest_version: 3, version: '0.1.0', background: { service_worker: 'background.js', type: 'module' },
  }));
  const folder = join(directory, 'extension');
  const build = await publishExtension(bundled, folder);
  const { version } = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8')) as { version: string };
  return { build, version };
}

// After an app update Chrome can keep the extension's previous manifest while its worker runs the new files: a module
// added since is not web-accessible under the old manifest, and every operation fails. The build matches; the manifest
// Chrome runs does not (owner validation, 2026-11-23).
test('a hello from the installed build running an old manifest is refused by name and asked to reload once',
  async (t) => {
    const { build, version } = await publishedBuild(t);
    const host = await startHost(t, 'native-bridge-old-manifest-', { extensionBuild: build });
    const oldVersion = '17401.16773.54199.18872';
    assert.notEqual(oldVersion, version);
    host.browserInput.write(hello(binding.browserProfileId, build, oldVersion));
    await waitForSocket(host.scoped);

    await assert.rejects(host.client().invoke('observe', { attemptId: 'attempt-1' }, session), reloading);
    assert.deepEqual(host.relayed, [{ kind: 'reload', build }], 'one reload request, and no invocation');
  });

test('a hello from the installed build is served, and a host that installed none serves only an unstamped one',
  async (t) => {
    const { build, version } = await publishedBuild(t);
    const installed = await startHost(t, 'native-bridge-same-build-', { extensionBuild: build });
    installed.browserInput.write(hello(binding.browserProfileId, build, version));
    await waitForSocket(installed.scoped);
    const result = installed.client().invoke('observe', { attemptId: 'attempt-1' }, session);
    installed.answer((await installed.relayedAfter(0)).requestId, running('attempt-1'));
    assert.equal((await result).status, 'ok');

    const source = await startHost(t, 'native-bridge-no-build-');
    source.browserInput.write(hello(binding.browserProfileId, 'build-b'));
    await waitForSocket(source.scoped);
    await assert.rejects(source.client().invoke('observe', { attemptId: 'attempt-1' }, session), reloadInstruction);
    assert.deepEqual(source.relayed, [], 'with no installed build there is nothing to reload into');
  });

test('a client whose browser profile has no host serving it says the extension is not connected', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'native-bridge-client-absent-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const client = new SocketBridgeClient({
    socketPath: join(directory, 'bridge.sock'), installationKey: key.privateKey, grant,
  });
  await assert.rejects(client.invoke('discover', {}, session),
    (error) => error instanceof BridgeHostUnreachableError && error.message === BRIDGE_HOST_UNREACHABLE);
});

test('a client accepts only its own request identity; only the exact host refusal shape reads as a refusal', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'native-bridge-client-identity-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'bridge.sock');
  let reply: unknown;
  const host = createServer((socket) => {
    const decoder = new NativeMessageDecoder('toChrome');
    socket.write(encodeNativeMessage({ kind: 'challenge', challenge: 'c'.repeat(43) }, 'fromChrome'));
    socket.on('data', (chunk) => {
      const messages = decoder.push(chunk) as Array<{ kind: string }>;
      if (messages.some(({ kind }) => kind === 'invoke')) socket.end(encodeNativeMessage(reply, 'fromChrome'));
    });
  });
  await new Promise<void>((resolve) => host.listen(browserProfileSocketPath(socketPath, grant.browserProfileId), resolve));
  t.after(() => new Promise<void>((resolve) => host.close(() => resolve())));
  const client = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant });
  const invoke = () => client.invoke('observe', { attemptId: 'attempt-1' }, session);

  for (const forged of [
    { requestId: 'bridge:someone-else', status: 'ok', value: running('attempt-1') },
    { requestId: 'unknown', status: 'ok', value: running('attempt-1') },
    { requestId: 'unknown', status: 'ok', detail: 'native bridge invocation is invalid' },
    { requestId: 'unknown', status: 'unknown', detail: 'native bridge invocation is invalid', value: running('attempt-1') },
    // A refusal says why by the protocol's rule for a reason, as every answer does.
    { requestId: 'unknown', status: 'unknown', detail: 'x'.repeat(MAX_DETAIL_LENGTH + 1) },
  ]) {
    reply = forged;
    await assert.rejects(invoke, /response identity mismatch/);
  }
  // A refusal, made before anything is relayed, is answered as a request no page step answered (see refusedAnswer).
  reply = { requestId: 'unknown', status: 'unknown', detail: 'native bridge invocation is invalid' };
  assert.deepEqual(await invoke(), refusedAnswer('native bridge invocation is invalid', 'unknown'));
  // The host's reason reaches the app whole, however long, up to the length a detail may be.
  const why = `native bridge invocation is invalid: ${'native bridge invocation.request.payload is invalid; '.repeat(8)}`;
  reply = { requestId: 'unknown', status: 'unknown', detail: why };
  assert.deepEqual(await invoke(), refusedAnswer(why, 'unknown'));
});

test('a host refuses a socket directory others may access, and leaves its mode alone', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'nai-loose-socket-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o755);
  await assert.rejects(startNativeMessagingBroker({
    socketPath: join(directory, 'bridge.sock'), installationKey: async () => key.publicKey,
    browserInput: new PassThrough(), browserOutput: new PassThrough(),
  }), /native host socket directory must be owner-only/);
  assert.equal((await fsPromises.stat(directory)).mode & 0o777, 0o755);
});

test('host.json holds only the installation public key, owner-only; an absent file holds none', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'native-bridge-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'host.json');
  const write = (value: unknown) => writeFile(configPath, JSON.stringify(value), { mode: 0o600 });
  assert.equal(await readNativeHostKey(configPath), undefined);
  await write(hostConfig);
  await chmod(configPath, 0o600);
  assert.equal(await readNativeHostKey(configPath), key.publicKey);

  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey
    .export({ format: 'der', type: 'spki' }).toString('base64');
  for (const [value, error] of [
    [{ schemaVersion: 2, bindings: [] }, /native host config\.schemaVersion must be 3/],
    [{ ...hostConfig, privateKey: key.privateKey }, /native host config\.privateKey is not recognized/],
    [{ ...hostConfig, bindings: [] }, /native host config\.bindings is not recognized/],
    [{ ...hostConfig, publicKey: rsa }, /native host config\.publicKey must be a base64 Ed25519 key/],
    [{ ...hostConfig, publicKey: key.privateKey }, /native host config\.publicKey must be a base64 Ed25519 key/],
  ] as const) {
    await write(value);
    await assert.rejects(readNativeHostKey(configPath), error, JSON.stringify(value));
  }
  await writeFile(configPath, '{', { mode: 0o600 });
  await assert.rejects(readNativeHostKey(configPath), /not valid JSON/);
  await write(hostConfig);
  await chmod(configPath, 0o644);
  await assert.rejects(readNativeHostKey(configPath), /owner-only/);
});

test('installer must replace every native-host manifest placeholder before installation', () => {
  assert.throws(() => validateNativeMessagingManifest({
    name: 'com.native_ai.coordinator',
    description: 'Native AI Coordinator authenticated browser bridge',
    path: '__ABSOLUTE_NATIVE_HOST_PATH__',
    type: 'stdio',
    allowed_origins: ['chrome-extension://__EXTENSION_ID__/'],
  }), /unresolved placeholder/);
  const manifest = {
    name: 'com.native_ai.coordinator',
    description: 'Native AI Coordinator authenticated browser bridge',
    path: '/Applications/Native AI Coordinator.app/Contents/Resources/native-ai-native-host',
    type: 'stdio',
    allowed_origins: ['chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef/'],
  };
  assert.deepEqual(validateNativeMessagingManifest(manifest), manifest);
  for (const [change, error] of [
    [{ name: 'com.other' }, /native messaging manifest\.name must be "com\.native_ai\.coordinator"/],
    [{ type: 'socket' }, /\.type must be "stdio"/],
    [{ path: 'relative/native-host' }, /\.path must be absolute/],
    [{ allowed_origins: ['https://example.com/'] }, /allowed_origins\[0\] must be a chrome-extension origin/],
    [{ allowed_origins: [] }, /allowed_origins must list exactly one extension origin/],
    [{ allowed_origins: [...manifest.allowed_origins, ...manifest.allowed_origins] }, /must list exactly one/],
    [{ extra: true }, /\.extra is not recognized/],
  ] as const) {
    assert.throws(() => validateNativeMessagingManifest({ ...manifest, ...change }), error, JSON.stringify(change));
  }
});

/** The package entry, spawned with `hostOptions`, serves a request over real stdio on its data root's socket. */
async function entryServesOneRequest(
  t: { after: (fn: () => void | Promise<void>) => void }, prefix: string, hostOptions?: HostEntryOptions,
): Promise<void> {
  const { home, root, configPath } = await hostLayoutFixture(t, prefix);
  await writeFile(configPath, JSON.stringify(hostConfig), { mode: 0o600 });
  const child = spawnHostEntry(configPath, home, hostOptions);
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  const socketPath = bridgeSocketPath(root, home);
  child.stdin.write(hello());
  await waitForProfile(socketPath, child);

  const client = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant });
  const browser = answerInvocations(child);
  const resultPromise = client.invoke('observe', { attemptId: 'attempt-1' }, session);
  const request = await browser.next() as { requestId: string };
  const answer = { requestId: request.requestId, status: 'ok', value: running('attempt-1') };
  child.stdin.write(encodeNativeMessage(answer, 'fromChrome'));

  assert.deepEqual(await resultPromise, { status: 'ok', value: running('attempt-1') });
  child.stdin.end();
  assert.equal(await waitForChildExit(child), 0);
}

test('package native-host entrypoint speaks Chromium framing over real stdio on the socket its data root names',
  (t) => entryServesOneRequest(t, 'native-bridge-entry-'));

test('a spawned host stopped between binding its profile socket and listening on it serves the request sent once found',
  // Under load the scheduler can stop a host right there: the socket's file exists, and nothing accepts on it yet.
  (t) => entryServesOneRequest(t, 'native-bridge-entry-stalled-', { stalledAfterBindMs: 300 }));

test('a host serves a key written after it started and refuses a replaced one, never restarting', async (t) => {
  const { home, root, configPath } = await hostLayoutFixture(t, 'native-bridge-unkeyed-');
  const child = spawnHostEntry(configPath, home);
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  child.stdin.write(hello());
  // Before the app writes its key the host already serves its profile's socket.
  const socketPath = bridgeSocketPath(root, home);
  await waitForProfile(socketPath, child);
  const client = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant, timeoutMs: 5_000 });
  assert.deepEqual(await client.invoke('observe', { attemptId: 'before' }, session),
    refusedAnswer('native bridge invocation is invalid: native host has no installation key', 'unknown'));

  // Writing host.json is all it takes; the same process authenticates the next connection with that key.
  await writeFile(configPath, JSON.stringify(hostConfig), { mode: 0o600 });
  const browser = answerInvocations(child);
  const keyed = client.invoke('observe', { attemptId: 'keyed' }, session);
  const request = await browser.next() as { requestId: string };
  child.stdin.write(encodeNativeMessage({ requestId: request.requestId, status: 'ok', value: running('keyed') },
    'fromChrome'));
  assert.equal((await keyed).status, 'ok');

  // A replaced key refuses the old one at once, still without a restart.
  const replaced = { ...hostConfig, publicKey: createInstallationKey().publicKey };
  await writeFile(configPath, JSON.stringify(replaced), { mode: 0o600 });
  assert.deepEqual(await client.invoke('observe', { attemptId: 'replaced' }, session),
    refusedAnswer('native bridge invocation is invalid: connection authentication failed', 'unknown'));
  assert.equal(child.exitCode, null);
});

test('native broker replaces a stale profile socket but never steals or removes a live one', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'native-bridge-stale-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'bridge.sock');
  const scoped = browserProfileSocketPath(socketPath, binding.browserProfileId);
  const options = {
    socketPath, installationKey: async () => key.publicKey, browserOutput: new PassThrough(), responseTimeoutMs: 100,
  };

  // A live peer owns the path: activation fails, close leaves the peer's socket, and a later hello retries.
  const peer = createServer();
  await new Promise<void>((resolve) => peer.listen(scoped, resolve));
  const input = new PassThrough();
  const broker = await startNativeMessagingBroker({ ...options, browserInput: input });
  t.after(() => broker.close());
  input.write(hello());
  await new Promise((resolve) => setTimeout(resolve, 100));
  await new Promise<void>((resolve) => peer.close(() => resolve()));
  input.write(hello());
  await waitForSocket(scoped);
  const client = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant, timeoutMs: 2_000 });
  assert.deepEqual((await client.invoke('observe', { attemptId: 'retry' })).status, 'unknown');
  await broker.close();

  const livePeer = createServer();
  await new Promise<void>((resolve) => livePeer.listen(scoped, resolve));
  const otherInput = new PassThrough();
  const other = await startNativeMessagingBroker({ ...options, browserInput: otherInput });
  otherInput.write(hello());
  await new Promise((resolve) => setTimeout(resolve, 100));
  await other.close();
  await access(scoped);
  await new Promise<void>((resolve) => livePeer.close(() => resolve()));

  // A crashed host left its socket file behind: activation replaces it.
  const crashed = spawn(process.execPath, ['-e',
    `require('node:net').createServer().listen(${JSON.stringify(scoped)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  await new Promise((resolve) => crashed.once('exit', resolve));
  await access(scoped);
  const staleInput = new PassThrough();
  const stale = await startNativeMessagingBroker({ ...options, browserInput: staleInput });
  t.after(() => stale.close());
  staleInput.write(hello());
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual((await client.invoke('observe', { attemptId: 'stale' })).status, 'unknown');
});

test('native broker never removes a non-socket file at its profile socket path', async (t) => {
  const host = await startHost(t, 'native-bridge-occupied-', { responseTimeoutMs: 100 });
  await writeFile(host.scoped, 'not a socket');
  host.browserInput.write(hello());
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await readFile(host.scoped, 'utf8'), 'not a socket');
  await assert.rejects(() => connectRaw(host.scoped));
});

test('concurrent profile hellos activate one profile only; a second profile never gets its own socket', async (t) => {
  const host = await startHost(t, 'native-bridge-concurrent-hello-');
  // Both hellos arrive in one chunk, so both activations start before either finishes.
  host.browserInput.write(Buffer.concat([hello(), hello('profile-2')]));
  await waitForSocket(host.scoped);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(() => access(browserProfileSocketPath(host.socketPath, 'profile-2')));
  await host.broker.close();
  await assert.rejects(() => access(host.scoped));
});

test('native-host entrypoint shuts down cleanly when the browser closes its stdout', async (t) => {
  const { home, root, configPath } = await hostLayoutFixture(t, 'native-bridge-epipe-');
  const socketPath = bridgeSocketPath(root, home);
  await writeFile(configPath, JSON.stringify(hostConfig), { mode: 0o600 });
  const child = spawnHostEntry(configPath, home);
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  child.stdin.write(hello());
  const scoped = browserProfileSocketPath(socketPath, binding.browserProfileId);
  await waitForProfile(socketPath, child);
  const exited = waitForChildExit(child);
  child.stdout.destroy();

  const client = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant, timeoutMs: 5_000 });
  const result = await client.invoke('observe', { attemptId: 'attempt-epipe' });
  assert.equal(result.status, 'unknown');
  assert.equal(await exited, 0);
  await assert.rejects(access(scoped));
});

test('the app finds each browser profile a host serves by its socket, and asks it what only that profile can answer',
  async (t) => {
    const host = await startHost(t, 'native-bridge-profiles-');
    assert.deepEqual(await browserProfileSockets(host.socketPath), []);
    await activate(host);
    // A file of another shape beside it, or a socket no host accepts on, is no browser profile.
    await writeFile(`${host.socketPath}.notes`, '');
    const stale = createServer();
    await new Promise<void>((resolve) => { stale.listen(`${host.socketPath}.${'0'.repeat(24)}`, resolve); });
    await new Promise<void>((resolve) => { stale.close(() => resolve()); });
    assert.deepEqual(await browserProfileSockets(host.socketPath), [host.scoped]);
    assert.deepEqual(await browserProfileSockets(join(host.directory, 'missing', 'bridge.sock')), []);

    const identify = {
      requestId: 'request-identify', operation: 'identify', binding: { providerOrigin: 'https://chatgpt.com' },
      payload: {},
    } as const;
    const result = invokeBrowserProfile(host.scoped, key.privateKey, identify);
    const relayed = await host.relayedAfter(0);
    assert.deepEqual(relayed, identify);
    host.answer(identify.requestId,
      { browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: null });
    assert.deepEqual(await result, {
      status: 'ok', value: { browserProfileId: 'profile-1', providerOrigin: 'https://chatgpt.com', accountId: null },
    });
  });

test('a profile socket whose file goes between the app listing it and probing it is not found', async (t) => {
  const host = await startHost(t, 'native-bridge-profile-gone-');
  await activate(host);
  // A host that stops removes its socket's file: the listing still names it, and the probe then finds no file there.
  const gone = `${basename(host.socketPath)}.${'f'.repeat(24)}`;
  const readdir = fsPromises.readdir;
  t.mock.method(fsPromises, 'readdir', async (path: string) => [...await readdir(path), gone]);
  assert.deepEqual(await browserProfileSockets(host.socketPath), [host.scoped]);
});

test('the extension files digest names every file by path and content, in a stable order', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'native-bridge-extension-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'catalog'));
  await writeFile(join(directory, 'background.js'), 'export {};\n');
  await writeFile(join(directory, 'catalog', 'openai.js'), 'export default 1;\n');
  const first = await extensionFilesDigest(directory);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(await extensionFilesDigest(directory), first);
  await writeFile(join(directory, 'catalog', 'openai.js'), 'export default 2;\n');
  const edited = await extensionFilesDigest(directory);
  assert.notEqual(edited, first);
  await rename(join(directory, 'catalog', 'openai.js'), join(directory, 'catalog', 'anthropic.js'));
  assert.notEqual(await extensionFilesDigest(directory), edited);
});

test('the extension is published to a folder of its own, stamped with its build, which an install never empties',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-bridge-publish-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bundled = join(root, 'App.app', 'extension');
    const published = join(root, 'user-data', 'extension');
    const bundle = async (files: Record<string, string>) => {
      await mkdir(join(bundled, 'catalog'), { recursive: true });
      await writeFile(join(bundled, 'manifest.json'), JSON.stringify({
        manifest_version: 3, version: '0.1.0', background: { service_worker: 'background.js', type: 'module' },
      }));
      for (const [name, content] of Object.entries(files)) await writeFile(join(bundled, name), content);
    };
    await bundle({ 'background.js': 'export {};\n', 'catalog/openai.js': 'export default 1;\n' });

    const first = await extensionFilesDigest(bundled);
    assert.equal(await publishExtension(bundled, published), first);
    // Full identity belongs to running code; Chrome's registration version is another generated output.
    const { version, ...manifest } = JSON.parse(await readFile(join(published, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest, {
      manifest_version: 3, background: { service_worker: `background.js?build=${first}`, type: 'module' },
    });
    assert.notEqual(version, '0.1.0');
    assert.equal(await publishedExtensionBuild(published), first);
    assert.equal(await readFile(join(published, 'catalog', 'openai.js'), 'utf8'), 'export default 1;\n');
    // An install replaces the bundle; the published folder keeps the files Chrome loaded until the next publish.
    await rm(bundled, { recursive: true });
    await assert.rejects(() => publishExtension(bundled, published));
    assert.equal(await publishedExtensionBuild(published), first);

    await bundle({ 'background.js': 'export {};\n', 'catalog/anthropic.js': 'export default 2;\n' });
    const updated = await extensionFilesDigest(bundled);
    assert.notEqual(updated, first);
    assert.equal(await publishExtension(bundled, published), updated);
    assert.equal(await publishedExtensionBuild(published), updated);
    await assert.rejects(access(join(published, 'catalog', 'openai.js')), 'a removed file does not linger');
    const folder = (await fsPromises.stat(published)).ino;
    await publishExtension(bundled, published);
    assert.equal((await fsPromises.stat(published)).ino, folder, 'the same build is not published again');
    assert.equal(await publishedExtensionBuild(join(root, 'missing')), undefined);
  });

test('an installed host whose publication fails exits instead of serving the previously published build', async (t) => {
  const { home, root: directory, configPath } = await hostLayoutFixture(t, 'native-bridge-publish-failed-');
  const executable = join(directory, 'app-executable');
  const bundled = join(directory, 'bundled-extension');
  await writeFile(executable, 'candidate app');
  await mkdir(bundled);
  await writeFile(join(bundled, 'background.js'), 'export {};\n');
  await writeFile(join(bundled, 'manifest.json'), JSON.stringify({
    manifest_version: 3, version: '0.1.0', background: { service_worker: 'background.js', type: 'module' },
  }));
  const oldBuild = await publishExtension(bundled, extensionFolder(directory));
  await rm(bundled, { recursive: true });
  await writeFile(configPath, JSON.stringify(hostConfig), { mode: 0o600 });
  const host = new URL('../src/native-host.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { runNativeMessagingHost } = await import(${JSON.stringify(host)});
    await runNativeMessagingHost(${JSON.stringify(configPath)}, {
      executable: ${JSON.stringify(executable)}, extensionDirectory: ${JSON.stringify(bundled)},
    });
  `], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdin.write(hello('profile-1', oldBuild));
  const scoped = browserProfileSocketPath(bridgeSocketPath(directory, home), 'profile-1');
  await waitFor(async () => child.exitCode !== null || await access(scoped).then(() => true, () => false));
  assert.equal(child.exitCode, 1, 'failed publication must stop the installed host before it accepts an old worker');
  assert.match(stderr, /ENOENT/, 'the publication failure remains observable');
  await assert.rejects(access(scoped), 'failed publication never exposes a serving profile socket');
  assert.equal(await publishedExtensionBuild(extensionFolder(directory)), oldBuild,
    'refusing the host preserves the previous published files');
});

test('a host run from an installed app publishes its extension and exits once the app is replaced', async (t) => {
  const { home, root: directory, configPath } = await hostLayoutFixture(t, 'native-bridge-installed-');
  const executable = join(directory, 'app-executable');
  await writeFile(executable, 'old build');
  const bundled = join(directory, 'bundled-extension');
  await mkdir(bundled);
  await writeFile(join(bundled, 'background.js'), 'export {};\n');
  await writeFile(join(bundled, 'manifest.json'), JSON.stringify({
    manifest_version: 3, version: '0.1.0', background: { service_worker: 'background.js', type: 'module' },
  }));
  await writeFile(configPath, JSON.stringify(hostConfig), { mode: 0o600 });
  const host = new URL('../src/native-host.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { runNativeMessagingHost } = await import(${JSON.stringify(host)});
    await runNativeMessagingHost(${JSON.stringify(configPath)}, {
      executable: ${JSON.stringify(executable)}, extensionDirectory: ${JSON.stringify(bundled)},
    });
  `], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const decoder = new NativeMessageDecoder('toChrome');
  const received: unknown[] = [];
  child.stdout.on('data', (chunk: Buffer) => { received.push(...decoder.push(chunk)); });
  child.stdin.write(hello('profile-1', 'build-loaded-before'));
  const socketPath = bridgeSocketPath(directory, home);
  await waitForProfile(socketPath, child, 'profile-1');
  // The host publishes what the app bundles to the folder Chrome loads, stamped with its build; an extension still
  // running another build is refused by name and asked, once, to reload into the installed one.
  const build = await extensionFilesDigest(bundled);
  assert.equal(await publishedExtensionBuild(extensionFolder(directory)), build);
  await waitFor(() => received.length > 0);
  assert.deepEqual(received, [{ kind: 'reload', build }]);
  const client = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant, timeoutMs: 5_000 });
  await assert.rejects(client.invoke('observe', { attemptId: 'attempt-1' }, session), reloading);
  assert.deepEqual(received, [{ kind: 'reload', build }]);
  assert.equal(child.exitCode, null);

  // An update moves the old app away and puts the new one at the same path.
  const exited = waitForChildExit(child);
  await rename(executable, `${executable}.old`);
  await copyFile(`${executable}.old`, executable);
  assert.equal(await exited, 0);
});

test('an installed host follows the launcher: it keeps serving while the launcher names its app, and exits once ' +
  'another copy of the app takes the launcher', async (t) => {
  const { home, root } = await hostLayoutFixture(t, 'native-bridge-launcher-');
  // The app's folder is reached through a symlink, as macOS reaches its temporary folders (/var is /private/var), so
  // the path the host runs from is not the canonical one the launcher names.
  const directory = `${root}-linked`;
  await symlink(root, directory);
  const configPath = nativeHostConfigPath(directory);
  const executable = join(directory, 'app-executable');
  await writeFile(executable, 'this copy');
  const bundled = join(directory, 'bundled-extension');
  await mkdir(bundled);
  await writeFile(join(bundled, 'background.js'), 'export {};\n');
  await writeFile(join(bundled, 'manifest.json'), JSON.stringify({
    manifest_version: 3, version: '0.1.0', background: { service_worker: 'background.js', type: 'module' },
  }));
  await writeFile(configPath, JSON.stringify(hostConfig), { mode: 0o600 });
  // The desktop writes the launcher at each start, naming its own canonical executable, by replacing the file.
  const launcher = launcherPath(directory);
  const startFrom = async (app: string) => {
    await writeFile(`${launcher}.next`, launcherScript(app, configPath), { mode: 0o700 });
    await rename(`${launcher}.next`, launcher);
  };
  await startFrom(await realpath(executable));
  const host = new URL('../src/native-host.ts', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    const { runNativeMessagingHost } = await import(${JSON.stringify(host)});
    await runNativeMessagingHost(${JSON.stringify(configPath)}, {
      executable: ${JSON.stringify(executable)}, extensionDirectory: ${JSON.stringify(bundled)},
    });
  `], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  child.stdin.write(hello('profile-1', await extensionFilesDigest(bundled)));
  await waitForProfile(bridgeSocketPath(directory, home), child, 'profile-1');

  // This copy starting again rewrites the launcher with its own app: the host keeps serving.
  await startFrom(await realpath(executable));
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(child.exitCode, null, 'a launcher naming this host\'s own app keeps it serving');

  // A second copy at another path, on the same data root, starts and points the launcher at itself.
  const other = join(directory, 'other-copy', 'app-executable');
  await mkdir(dirname(other));
  await writeFile(other, 'another copy');
  const exited = waitForChildExit(child);
  await startFrom(await realpath(other));
  assert.equal(await exited, 0, 'the host the launcher no longer names stops, so Chrome starts the other copy\'s');
});

/** A host in this process binds and listens in one synchronous call: its socket's file is seen only once it accepts. */
async function waitForSocket(path: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try { await access(path); return; } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error('native host did not open its socket');
}

/**
 * Waits until the spawned host `child` serves the profile `profileId` for `socketPath` as the app finds it: a socket
 * that accepts. The socket's file exists from the host's bind, before it listens, and the host can be stopped between.
 */
async function waitForProfile(
  socketPath: string, child: ReturnType<typeof spawn>, profileId = binding.browserProfileId,
): Promise<void> {
  const profileSocket = browserProfileSocketPath(socketPath, profileId);
  // A real child process can take more than one second to load TypeScript when the full suite is saturated.
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if ((await browserProfileSockets(socketPath)).includes(profileSocket)) return;
    if (child.exitCode !== null) throw new Error(`native host exited before opening its socket: ${child.exitCode}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('native host did not open its socket');
}

async function waitFor(predicate: () => boolean | Promise<boolean>): Promise<void> {
  // A spawned host can take more than a second to load TypeScript when the full suite is saturated.
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition was not observed');
}

async function waitForChildExit(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('native host did not exit')), 3_000);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });
}

/** A data root laid out as the app writes it, and a short home so the derived socket path fits the Unix limit. */
async function hostLayoutFixture(t: { after: (fn: () => Promise<void>) => void }, prefix: string) {
  const base = await mkdtemp(join(socketTmp, prefix));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'h');
  const root = join(base, 'data');
  await mkdir(home, { mode: 0o700 });
  await mkdir(join(root, 'native-bridge'), { recursive: true, mode: 0o700 });
  return { home, root, configPath: nativeHostConfigPath(root) };
}

/** With `stalledAfterBindMs`, the host stops that long between binding each socket and listening on it. */
interface HostEntryOptions { stalledAfterBindMs?: number }

function spawnHostEntry(configPath: string, home: string, { stalledAfterBindMs }: HostEntryOptions = {}) {
  const stall = stalledAfterBindMs && `data:text/javascript,${encodeURIComponent(stallAfterBind(stalledAfterBindMs))}`;
  return spawn(process.execPath, [
    ...stall ? ['--import', stall] : [],
    new URL('../src/native-host-entry.ts', import.meta.url).pathname, '--config', configPath,
  ], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: home } });
}

/** The browser side of a spawned host: each relayed request in turn. */
function answerInvocations(child: ReturnType<typeof spawn>) {
  const decoder = new NativeMessageDecoder('toChrome');
  const requests: unknown[] = [];
  const waiting: Array<(value: unknown) => void> = [];
  child.stdout!.on('data', (chunk: Buffer) => {
    for (const message of decoder.push(chunk)) {
      const resolve = waiting.shift();
      if (resolve) resolve(message); else requests.push(message);
    }
  });
  return {
    next: () => new Promise<unknown>((resolve) => {
      const ready = requests.shift();
      if (ready) resolve(ready); else waiting.push(resolve);
    }),
  };
}
