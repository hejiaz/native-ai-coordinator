import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type {
  AnyDesktopEventEnvelope,
  CommandEnvelope,
  CommandName,
  CommandResults,
  ReadEnvelope,
  ReadName,
  ReadResults,
} from '../shared/contracts.ts';
import { REMOTE_COMMANDS, REMOTE_MAX_DEVICES, REMOTE_READS } from '../shared/contracts/remote.ts';
import {
  createRemoteDeviceAuthority,
  isLoopbackAddress,
  type RemoteDeviceRecord,
} from '../main/remote/auth.ts';
import { createRemoteServer, transportRefusal, type RemoteServerOptions } from '../main/remote/server.ts';
import { TEST_ROOTS } from './canonical-fixtures.ts';

const HOST = 'laptop.example-tailnet.ts.net';
const OWNER = 'owner@example.com';
const ORIGIN = `https://${HOST}`;
const IDENTITY = { host: HOST, 'tailscale-user-login': OWNER };

interface Response { status: number; headers: IncomingHttpHeaders; body: string }

function send(port: number, options: {
  method?: string; path: string; headers?: Record<string, string>; body?: string | Buffer;
}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path,
      headers: options.headers, setHost: false,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', (error: NodeJS.ErrnoException) => {
      // An oversized upload may be cut off after the server has already answered.
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') resolve({ status: -1, headers: {}, body: '' });
      else reject(error);
    });
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

function commandBody(command: string, payload: unknown, expectedRevision = 3): string {
  return JSON.stringify({ requestId: `request:${command}`, command, expectedRevision, payload });
}

const PAUSE = commandBody('pause_task', { taskId: 'task:1' });

class FakeFacade {
  readonly commands: unknown[] = [];
  readonly reads: unknown[] = [];
  failure: Error | undefined;
  async command<K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]> {
    this.commands.push(request);
    if (this.failure) throw this.failure;
    return { acceptedRevision: request.expectedRevision + 1 } as CommandResults[K];
  }
  async read<K extends ReadName>(request: ReadEnvelope<K>): Promise<ReadResults[K]> {
    this.reads.push(request);
    if (this.failure) throw this.failure;
    return { revision: 9, items: [] } as unknown as ReadResults[K];
  }
}

class FakeEvents {
  readonly listeners = new Set<(event: AnyDesktopEventEnvelope) => void>();
  subscribe = (listener: (event: AnyDesktopEventEnvelope) => void): () => void => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  emit(event: unknown): void {
    for (const listener of this.listeners) listener(event as AnyDesktopEventEnvelope);
  }
}

async function harness(t: TestContext, overrides: Partial<RemoteServerOptions> = {}) {
  let now = 1_000_000;
  let devices: RemoteDeviceRecord[] = [];
  const authority = createRemoteDeviceAuthority({
    devices: () => devices,
    addDevice: async (record) => { devices = [...devices, record]; return true; },
    now: () => now,
  });
  const facade = new FakeFacade();
  const events = new FakeEvents();
  const server = createRemoteServer({
    config: () => ({ ownerLogin: OWNER, tailnetHost: HOST }),
    service: facade,
    roots: TEST_ROOTS,
    devices: authority,
    subscribe: events.subscribe,
    ...overrides,
  });
  const port = await server.listen(0);
  t.after(() => server.close());
  const pair = async (label = 'Phone'): Promise<{ cookie: string; csrf: string; deviceId: string }> => {
    const { pairingCode } = authority.issuePairingCode();
    const response = await send(port, {
      method: 'POST', path: '/api/pair',
      headers: { ...IDENTITY, origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode, label }),
    });
    assert.equal(response.status, 200, response.body);
    const setCookie = response.headers['set-cookie']?.[0] ?? '';
    const parsed = JSON.parse(response.body) as { csrfToken: string; deviceId: string };
    return { cookie: setCookie.split(';')[0]!, csrf: parsed.csrfToken, deviceId: parsed.deviceId };
  };
  const post = (path: string, body: string, headers: Record<string, string>) => send(port, {
    method: 'POST', path, body,
    headers: { ...IDENTITY, origin: ORIGIN, 'content-type': 'application/json', ...headers },
  });
  return {
    port, server, authority, facade, events, pair, post,
    advance: (ms: number) => { now += ms; },
    revokeAll: () => { devices = []; },
    replaceDevices: (next: RemoteDeviceRecord[]) => { devices = next; },
    storedDevices: () => devices,
  };
}

const paired = (session: { cookie: string; csrf: string }) => ({ cookie: session.cookie, 'x-native-ai-csrf': session.csrf });

test('the remote server binds only the loopback interface', async (t) => {
  const { server } = await harness(t);
  assert.equal(server.address()?.address, '127.0.0.1');
});

test('loopback peer check accepts only the exact loopback forms', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(address), true);
  for (const address of [undefined, '', '100.101.102.103', '127.0.0.2', '::ffff:10.0.0.1', '0.0.0.0']) {
    assert.equal(isLoopbackAddress(address), false, String(address));
  }
});

test('the transport check names the first layer that refuses, in the order the server applies them', () => {
  const config = { ownerLogin: OWNER, tailnetHost: HOST };
  assert.equal(transportRefusal('127.0.0.1', IDENTITY, config), undefined);
  assert.equal(transportRefusal('::ffff:127.0.0.1', IDENTITY, config), undefined);
  assert.equal(transportRefusal('100.101.102.103', IDENTITY, config), 'peer');
  assert.equal(transportRefusal(undefined, { host: 'elsewhere' }, config), 'peer');
  assert.equal(transportRefusal('::1', { host: 'elsewhere' }, config), 'identity');
  assert.equal(transportRefusal('::1', { ...IDENTITY, 'tailscale-user-login': 'intruder@example.com' }, config),
    'identity');
  assert.equal(transportRefusal('::1', { ...IDENTITY, host: `${HOST}:8443` }, config), 'host');
  assert.equal(transportRefusal('::1', { 'tailscale-user-login': OWNER }, config), 'host');
  // An unset owner or host refuses everything, even a request that names the same empty value.
  assert.equal(transportRefusal('::1', { host: HOST, 'tailscale-user-login': '' }, { ...config, ownerLogin: '' }),
    'identity');
  assert.equal(transportRefusal('::1', { host: '', 'tailscale-user-login': OWNER }, { ...config, tailnetHost: '' }),
    'host');
});

test('an authorized paired device reaches the facade with the validated envelope', async (t) => {
  const { post, pair, facade } = await harness(t);
  const session = await pair();
  const response = await post('/api/command', PAUSE, paired(session));
  assert.equal(response.status, 200, response.body);
  assert.deepEqual(JSON.parse(response.body), { result: { acceptedRevision: 4 } });
  assert.equal(facade.commands.length, 1);
  const read = await post('/api/read', JSON.stringify({ requestId: 'r:1', read: 'approvals', params: { taskId: 'task:1' } }), paired(session));
  assert.equal(read.status, 200, read.body);
  assert.deepEqual(JSON.parse(read.body), { result: { revision: 9, items: [] } });
});

test('layer 1: a non-loopback peer is rejected before any other check', async (t) => {
  let peer = '127.0.0.1';
  const { port, post, pair, facade } = await harness(t, { peerAddress: () => peer });
  const session = await pair();
  peer = '100.101.102.103';
  assert.equal((await send(port, { path: '/', headers: IDENTITY })).status, 403);
  assert.equal((await post('/api/command', PAUSE, paired(session))).status, 403);
  assert.equal((await send(port, { path: '/api/events', headers: { ...IDENTITY, cookie: session.cookie } })).status, 403);
  peer = '::ffff:127.0.0.1';
  assert.equal((await post('/api/command', PAUSE, paired(session))).status, 200);
  assert.equal(facade.commands.length, 1);
});

test('layer 2: a missing or spoofed Tailscale identity header is rejected', async (t) => {
  const { port, pair, facade } = await harness(t);
  const session = await pair();
  for (const identity of [undefined, 'intruder@example.com', `${OWNER}, ${OWNER}`, OWNER.toUpperCase()]) {
    const headers: Record<string, string> = {
      host: HOST, origin: ORIGIN, 'content-type': 'application/json', ...paired(session),
    };
    if (identity !== undefined) headers['tailscale-user-login'] = identity;
    const response = await send(port, { method: 'POST', path: '/api/command', headers, body: PAUSE });
    assert.equal(response.status, 403, `identity ${String(identity)}`);
    const page = await send(port, { path: '/', headers: { host: HOST, ...(identity ? { 'tailscale-user-login': identity } : {}) } });
    assert.equal(page.status, 403);
  }
  assert.equal(facade.commands.length, 0);
});

test('layer 3: any Host other than the configured tailnet name is rejected', async (t) => {
  const { port, pair, facade } = await harness(t);
  const session = await pair();
  for (const host of [undefined, `127.0.0.1:${port}`, 'localhost', `${HOST}:443`, `evil.${HOST}`, 'laptop.example-tailnet.ts.net.evil.com']) {
    const headers: Record<string, string> = {
      'tailscale-user-login': OWNER, origin: ORIGIN, 'content-type': 'application/json', ...paired(session),
    };
    if (host !== undefined) headers.host = host;
    const response = await send(port, { method: 'POST', path: '/api/command', headers, body: PAUSE });
    assert.equal(response.status, 403, `host ${String(host)}`);
  }
  assert.equal(facade.commands.length, 0);
});

test('layer 4: a missing, forged, or revoked device cookie is rejected on every API route', async (t) => {
  const { port, post, pair, facade, revokeAll, storedDevices } = await harness(t);
  const session = await pair();
  assert.equal((await post('/api/command', PAUSE, { 'x-native-ai-csrf': session.csrf })).status, 401);
  const [name, value] = session.cookie.split('=') as [string, string];
  const forged = `${name}=${value.slice(0, value.indexOf('.') + 1)}${'A'.repeat(43)}`;
  assert.equal((await post('/api/command', PAUSE, { cookie: forged, 'x-native-ai-csrf': session.csrf })).status, 401);
  assert.equal((await post('/api/command', PAUSE, { cookie: `${name}=garbage`, 'x-native-ai-csrf': session.csrf })).status, 401);
  assert.equal((await send(port, { path: '/api/session', headers: IDENTITY })).status, 401);
  assert.equal((await send(port, { path: '/api/events', headers: IDENTITY })).status, 401);
  // Only a digest of the device secret is ever stored.
  const secret = value.slice(value.indexOf('.') + 1);
  assert.equal(JSON.stringify(storedDevices()).includes(secret), false);
  assert.equal((await post('/api/command', PAUSE, paired(session))).status, 200);
  revokeAll();
  assert.equal((await post('/api/command', PAUSE, paired(session))).status, 401);
  assert.equal(facade.commands.length, 1);
});

test('layer 4: pairing sets a host-bound HttpOnly Secure SameSite=Strict cookie and a session read', async (t) => {
  const { port, authority } = await harness(t);
  const { pairingCode } = authority.issuePairingCode();
  const response = await send(port, {
    method: 'POST', path: '/api/pair', headers: { ...IDENTITY, origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode, label: 'Phone' }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers['set-cookie']?.[0] ?? '';
  assert.match(cookie, /^__Host-native-ai-device=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=\d+$/u);
  const { csrfToken } = JSON.parse(response.body) as { csrfToken: string };
  const sessionRead = await send(port, { path: '/api/session', headers: { ...IDENTITY, cookie: cookie.split(';')[0]! } });
  assert.equal(sessionRead.status, 200);
  assert.equal((JSON.parse(sessionRead.body) as { csrfToken: string }).csrfToken, csrfToken);
  // The code is single-use.
  const replay = await send(port, {
    method: 'POST', path: '/api/pair', headers: { ...IDENTITY, origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode, label: 'Other' }),
  });
  assert.equal(replay.status, 403);
});

test('layer 4: pairing is rate limited and repeated failures burn the code', async (t) => {
  const { port, authority, advance, storedDevices } = await harness(t);
  const { pairingCode } = authority.issuePairingCode();
  const attempt = (code: string) => send(port, {
    method: 'POST', path: '/api/pair', headers: { ...IDENTITY, origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode: code, label: 'Phone' }),
  });
  for (let index = 0; index < 5; index += 1) assert.equal((await attempt('ZZZZZZZZZZ')).status, 403);
  assert.equal((await attempt(pairingCode)).status, 429);
  advance(61_000);
  assert.equal((await attempt(pairingCode)).status, 403, 'five failures invalidate the outstanding code');
  assert.equal(storedDevices().length, 0);
  const fresh = authority.issuePairingCode();
  assert.equal((await attempt(fresh.pairingCode)).status, 200);
  advance(10 * 60_000);
  const expired = authority.issuePairingCode();
  advance(5 * 60_000 + 1);
  assert.equal((await attempt(expired.pairingCode)).status, 403, 'expired codes are rejected');
});

test('pairing at the device limit keeps the code and tells the phone to revoke a device first', async (t) => {
  const { port, authority, replaceDevices, storedDevices } = await harness(t);
  const record = (index: number): RemoteDeviceRecord => ({
    deviceId: `device-${index.toString(16).padStart(32, '0')}`, label: `Device ${index}`, tokenHash: 'a'.repeat(64),
    pairedAt: '2026-01-01T00:00:00.000Z',
  });
  const full = Array.from({ length: REMOTE_MAX_DEVICES }, (_, index) => record(index));
  replaceDevices(full);
  const { pairingCode } = authority.issuePairingCode();
  const attempt = () => send(port, {
    method: 'POST', path: '/api/pair', headers: { ...IDENTITY, origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ pairingCode, label: 'Phone' }),
  });
  const refused = await attempt();
  assert.equal(refused.status, 403);
  assert.match(refused.body, /maximum number of paired devices/u);
  assert.doesNotMatch(refused.body, /invalid or expired/u);
  assert.equal(storedDevices().length, REMOTE_MAX_DEVICES);
  replaceDevices(full.slice(1));
  assert.equal((await attempt()).status, 200, 'the correct code is not spent by the refusal');
});

test('layer 5: every POST requires the exact tailnet Origin', async (t) => {
  const { port, pair, facade, authority } = await harness(t);
  const session = await pair();
  for (const origin of [undefined, 'null', 'https://evil.example', `http://${HOST}`, `${ORIGIN}:8443`]) {
    const headers: Record<string, string> = { ...IDENTITY, 'content-type': 'application/json', ...paired(session) };
    if (origin !== undefined) headers.origin = origin;
    assert.equal((await send(port, { method: 'POST', path: '/api/command', headers, body: PAUSE })).status, 403, String(origin));
    const { pairingCode } = authority.issuePairingCode();
    const pairHeaders = { ...headers };
    delete pairHeaders.cookie;
    assert.equal((await send(port, {
      method: 'POST', path: '/api/pair', headers: pairHeaders, body: JSON.stringify({ pairingCode, label: 'x' }),
    })).status, 403);
  }
  assert.equal(facade.commands.length, 0);
});

test('layer 5: every POST requires the device-bound CSRF token', async (t) => {
  const { post, pair, facade } = await harness(t);
  const first = await pair('First');
  const second = await pair('Second');
  assert.equal((await post('/api/command', PAUSE, { cookie: first.cookie })).status, 403);
  assert.equal((await post('/api/command', PAUSE, { cookie: first.cookie, 'x-native-ai-csrf': 'wrong' })).status, 403);
  assert.equal((await post('/api/command', PAUSE, { cookie: first.cookie, 'x-native-ai-csrf': second.csrf })).status, 403);
  assert.equal((await post('/api/read', '{}', { cookie: first.cookie })).status, 403);
  assert.equal(facade.commands.length + facade.reads.length, 0);
});

test('POST bodies must be bounded JSON', async (t) => {
  const { post, pair, facade } = await harness(t);
  const session = await pair();
  const oversized = await post('/api/command', `{"pad":"${'x'.repeat(300 * 1024)}"}`, paired(session));
  assert.ok(oversized.status === 413 || oversized.status === -1, String(oversized.status));
  assert.equal((await post('/api/command', 'not json', paired(session))).status, 400);
  assert.equal((await post('/api/command', PAUSE, { ...paired(session), 'content-type': 'text/plain' })).status, 415);
  assert.equal(facade.commands.length, 0);
});

test('a duplicate key is refused', async (t) => {
  const { post, pair, facade } = await harness(t);
  const session = await pair();
  const body = PAUSE.replace('"payload":', '"payload":{"taskId":"task:2"},"payload":');
  assert.equal((await post('/api/command', body, paired(session))).status, 400);
  assert.deepEqual(facade.commands, []);
});

test('commands and reads outside the Drive tasks allowlist never reach the facade', async (t) => {
  const { post, pair, facade } = await harness(t);
  const session = await pair();
  const denied = [
    commandBody('save_policy', { policyJson: '{}', cancelAffectedActiveTurns: false }),
    commandBody('configure_remote_control', { enabled: false, port: 47615, ownerLogin: '', tailnetHost: '' }),
    commandBody('revoke_remote_device', { deviceId: 'device-1' }),
    commandBody('execute_deletion', { previewId: 'p:1', scopes: ['generated_files'] }),
    commandBody('start_job', { workspaceId: 'w:1', executableId: 'e:1', args: [] }),
    commandBody('open_chrome', {}),
    commandBody('install_chrome_extension', {}),
    commandBody('open_chrome_extensions', {}),
    commandBody('set_data_grant', {
      workspaceId: 'w:1', targetId: 't', bindingId: 'b:1', source: 's', account: 'a',
      scopes: [], operations: ['read'], enabled: true,
    }),
  ];
  for (const body of denied) {
    const response = await post('/api/command', body, paired(session));
    assert.notEqual(response.status, 200, body);
  }
  for (const read of [
    'policy', 'connection_status', 'jobs', 'files', 'file_preview', 'remote_control', 'export_preview', 'chrome',
  ]) {
    const params = read === 'jobs' || read === 'files' || read === 'export_preview' ? { workspaceId: 'w:1' }
      : read === 'file_preview' ? { workspaceId: 'w:1', artifactId: 'a:1', expectedRevision: 1 } : {};
    const response = await post('/api/read', JSON.stringify({ requestId: 'r:1', read, params }), paired(session));
    assert.equal(response.status, 422, read);
    assert.match((JSON.parse(response.body) as { error: string }).error, /not available/u);
  }
  assert.equal(facade.commands.length + facade.reads.length, 0);
  assert.deepEqual([...REMOTE_COMMANDS].sort(), [
    'add_instruction', 'create_task', 'decide_approval', 'pause_task', 'refresh_subscription_resource',
    'resume_task', 'send_session_input', 'stop_task',
  ]);
  assert.deepEqual([...REMOTE_READS].sort(), [
    'activity', 'approvals', 'bootstrap', 'session', 'subscription_resources', 'task', 'usage',
  ]);
});

test('facade failures are returned sanitized', async (t) => {
  const { post, pair, facade } = await harness(t);
  const session = await pair();
  facade.failure = new Error('failed reading /Users/owner/private/notes.md with token=abc123 at file:///tmp/x');
  const response = await post('/api/command', PAUSE, paired(session));
  assert.equal(response.status, 422);
  const { error } = JSON.parse(response.body) as { error: string };
  assert.doesNotMatch(error, /Users|abc123|file:/u);
  assert.match(error, /\[private path\]/u);
  assert.match(error, /token=\[REDACTED\]/u);
});

test('facade failures name the home folder the server was given, and show no part of the path in it', async (t) => {
  const roots = {
    home: '/Users/John Smith', userData: '/Users/John Smith/Library/Application Support/Native AI Coordinator',
  };
  const { post, pair, facade } = await harness(t, { roots });
  const session = await pair();
  facade.failure = new Error("ENOENT: no such file or directory, realpath '/Users/John Smith/My Projects/plan'");
  const response = await post('/api/command', PAUSE, paired(session));
  assert.equal(response.status, 422);
  assert.deepEqual(JSON.parse(response.body), { error: "ENOENT: no such file or directory, realpath '[home]/…'" });
});

test('no response carries CORS headers, including preflight and rejections', async (t) => {
  const { port, post, pair } = await harness(t);
  const session = await pair();
  const responses = [
    await send(port, { method: 'OPTIONS', path: '/api/command', headers: { ...IDENTITY, origin: 'https://evil.example', 'access-control-request-method': 'POST' } }),
    await send(port, { path: '/', headers: { host: HOST } }),
    await post('/api/command', PAUSE, paired(session)),
    await post('/api/command', PAUSE, {}),
  ];
  for (const response of responses) {
    for (const header of Object.keys(response.headers)) assert.doesNotMatch(header, /^access-control-/u);
    assert.equal(response.headers['cache-control'], 'no-store');
  }
  assert.equal(responses[0]!.status, 405);
});

function openStream(port: number, headers: Record<string, string>): Promise<{
  status: number; next(): Promise<string>; close(): void;
}> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path: '/api/events', headers, setHost: false }, (response) => {
      let buffer = '';
      const waiting: Array<(value: string) => void> = [];
      const frames: string[] = [];
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (!frame.startsWith('data: ')) continue;
          const waiter = waiting.shift();
          if (waiter) waiter(frame.slice(6)); else frames.push(frame.slice(6));
        }
      });
      resolve({
        status: response.statusCode ?? 0,
        next: () => new Promise((done) => { const frame = frames.shift(); if (frame) done(frame); else waiting.push(done); }),
        close: () => request.destroy(),
      });
    });
    request.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'ECONNRESET') reject(error); });
    request.end();
  });
}

test('events stream only after authentication and forward only content-free envelopes', async (t) => {
  const { port, pair, events } = await harness(t);
  const denied = await openStream(port, { ...IDENTITY });
  assert.equal(denied.status, 401);
  denied.close();
  assert.equal(events.listeners.size, 0, 'no subscription is opened for an unauthenticated stream');
  const session = await pair();
  const stream = await openStream(port, { ...IDENTITY, cookie: session.cookie });
  t.after(() => stream.close());
  assert.equal(stream.status, 200);
  events.emit({ event: 'state_changed', cursor: 1, payload: { scope: 'task', entityId: 'task:1', content: 'secret file body' } });
  events.emit({ event: 'state_changed', cursor: 2, payload: { scope: 'task', entityId: 'task:1' } });
  assert.deepEqual(JSON.parse(await stream.next()), { event: 'state_changed', cursor: 2, payload: { scope: 'task', entityId: 'task:1' } });
});

test('revoking a device closes its open event stream', async (t) => {
  const { port, pair, events, server, revokeAll } = await harness(t);
  const session = await pair();
  const stream = await openStream(port, { ...IDENTITY, cookie: session.cookie });
  t.after(() => stream.close());
  revokeAll();
  server.closeDeviceStreams(session.deviceId);
  assert.equal(events.listeners.size, 0, 'closeDeviceStreams ends the stream without waiting for an event');
});

test('a revoked device stream ends at the next event even without an explicit close', async (t) => {
  const { port, pair, events, revokeAll } = await harness(t);
  const session = await pair();
  const stream = await openStream(port, { ...IDENTITY, cookie: session.cookie });
  t.after(() => stream.close());
  revokeAll();
  events.emit({ event: 'job_changed', cursor: 4, payload: { jobId: 'job:1' } });
  assert.equal(events.listeners.size, 0, 'every event re-authenticates each open stream');
});

test('static files are served only after the peer, identity, and host layers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'remote-static-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>remote</title>');
  const { port } = await harness(t, { staticRoot: root });
  const page = await send(port, { path: '/', headers: IDENTITY });
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy'] ?? ''), /frame-ancestors 'none'/u);
  assert.equal((await send(port, { path: '/', headers: { host: HOST } })).status, 403);
  assert.equal((await send(port, { path: '/../../etc/passwd', headers: IDENTITY })).status, 404);
  assert.equal((await send(port, { path: '/%2e%2e/%2e%2e/etc/passwd', headers: IDENTITY })).status, 404);
});

test('a static file that links outside the static root is not served', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'remote-static-'));
  const outside = await mkdtemp(join(tmpdir(), 'remote-outside-'));
  t.after(() => Promise.all([root, outside].map((path) => rm(path, { recursive: true, force: true }))));
  await writeFile(join(outside, 'secret.js'), 'outside-root-secret');
  await symlink(join(outside, 'secret.js'), join(root, 'app.js'));
  const { port } = await harness(t, { staticRoot: root });
  const linked = await send(port, { path: '/app.js', headers: IDENTITY });
  assert.equal(linked.status, 404);
  assert.doesNotMatch(linked.body, /outside-root-secret/u);
});

test('the install manifest loads before pairing, as a web manifest, behind the same layers', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'remote-static-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'manifest.webmanifest'), '{"name":"remote"}');
  const { port } = await harness(t, { staticRoot: root });
  const manifest = await send(port, { path: '/manifest.webmanifest', headers: IDENTITY });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers['content-type'], 'application/manifest+json');
  assert.equal((await send(port, { path: '/manifest.webmanifest', headers: { host: HOST } })).status, 403);
  const wrongHost = { ...IDENTITY, host: 'other.example-tailnet.ts.net' };
  assert.equal((await send(port, { path: '/manifest.webmanifest', headers: wrongHost })).status, 403);
});
