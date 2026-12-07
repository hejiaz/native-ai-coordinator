import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  AnyCommandEnvelope, AnyReadEnvelope, ApprovalSummary, CommandEnvelope, TaskSummary,
} from '../shared/contracts.ts';
import { isRemoteCommand, isRemoteRead } from '../shared/contracts/remote.ts';
import { createNativeAIBridge } from '../preload/api.ts';
import { createDesktopAppController } from '../renderer/controller.ts';
import { createHttpTransport, DesktopUnreachable, type EventSourceLike } from '../renderer/remote/http-transport.ts';
import { watchLink } from '../renderer/remote/link.ts';
import { phoneGroups, remoteWorkspaceName } from '../renderer/remote/remote-tasks.ts';
import { attentionLine } from '../renderer/state-line-model.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';

interface Call { url: string; init: RequestInit | undefined }

function fakeFetch(responses: Record<string, (init: RequestInit | undefined) => { status: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    calls.push({ url, init });
    const handler = responses[url];
    if (!handler) throw new Error(`unexpected fetch ${url}`);
    const { status, body } = handler(init);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetch: fetchImpl as typeof fetch };
}

class FakeEventSource implements EventSourceLike {
  static opened: FakeEventSource[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  readyState = 0;
  closed = false;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.opened.push(this);
  }
  close(): void { this.closed = true; }
  connect(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  /** A dropped connection the browser retries itself (CONNECTING), or one it gave up on for good (CLOSED). */
  fail(state: 'retrying' | 'closed'): void {
    this.readyState = state === 'closed' ? 2 : 0;
    this.onerror?.();
  }
}

function manualTimers() {
  const pending: Array<{ run: () => void; ms: number }> = [];
  return {
    pending,
    schedule: (run: () => void, ms: number) => { pending.push({ run, ms }); },
    async runNext(): Promise<void> {
      pending.shift()!.run();
      for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const PAUSE: CommandEnvelope<'pause_task'> = {
  requestId: 'request:1', command: 'pause_task', expectedRevision: 3, payload: { taskId: 'task:1' },
};

test('the HTTP transport posts validated envelopes with the device CSRF token and unwraps results', async () => {
  const { calls, fetch } = fakeFetch({
    '/api/session': () => ({ status: 200, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } }),
    '/api/command': () => ({ status: 200, body: { result: { acceptedRevision: 4 } } }),
  });
  const transport = createHttpTransport({ fetch, EventSource: FakeEventSource });
  const api = createNativeAIBridge(transport);
  assert.deepEqual(await api.command(PAUSE), { acceptedRevision: 4 });
  const post = calls.find(({ url }) => url === '/api/command')!;
  assert.equal(post.init?.method, 'POST');
  assert.equal(post.init?.credentials, 'same-origin');
  const headers = new Headers(post.init?.headers);
  assert.equal(headers.get('x-native-ai-csrf'), 'csrf-1');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(post.init?.body)), PAUSE);
  // The shared bridge still rejects a malformed envelope before any network call.
  const before = calls.length;
  await assert.rejects(api.command({ ...PAUSE, payload: { taskId: 'task:1', extra: true } } as never));
  assert.equal(calls.length, before);
});

test('the HTTP transport surfaces sanitized server errors and forgets the session on 401', async () => {
  let paired = true;
  const { fetch } = fakeFetch({
    '/api/session': () => paired ? { status: 200, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } } : { status: 401, body: { error: 'device is not paired' } },
    '/api/read': () => ({ status: 422, body: { error: 'read is not available on this surface: policy' } }),
    '/api/command': () => ({ status: 401, body: { error: 'device is not paired' } }),
  });
  const transport = createHttpTransport({ fetch, EventSource: FakeEventSource });
  await assert.rejects(transport.invoke('native-ai:read', { requestId: 'r', read: 'policy', params: {} }), /not available/u);
  await assert.rejects(transport.invoke('native-ai:command', PAUSE), /not paired/u);
  paired = false;
  assert.equal(await transport.session(), undefined);
});

test('the HTTP transport reports a lost pairing once, so the phone can return to the pairing screen', async () => {
  let paired = true;
  const { fetch } = fakeFetch({
    '/api/session': () => paired ? { status: 200, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } } : { status: 401, body: { error: 'device is not paired' } },
    '/api/command': () => ({ status: 401, body: { error: 'device is not paired' } }),
  });
  const transport = createHttpTransport({ fetch, EventSource: FakeEventSource });
  let lost = 0;
  const stop = transport.onUnpaired(() => { lost++; });
  paired = false;
  assert.equal(await transport.session(), undefined);
  assert.equal(lost, 0, 'a browser that was never paired is not a lost pairing');
  paired = true;
  await transport.session();
  paired = false;
  await assert.rejects(transport.invoke('native-ai:command', PAUSE), /not paired/u);
  await assert.rejects(transport.invoke('native-ai:command', PAUSE), /not paired/u);
  assert.equal(lost, 1);
  stop();
  paired = true;
  await transport.session();
  paired = false;
  await assert.rejects(transport.invoke('native-ai:command', PAUSE), /not paired/u);
  assert.equal(lost, 1, 'an unsubscribed listener is not called');
});

test('a desktop that does not answer is told apart from one that refuses, and a first check that cannot reach it is '
  + 'not a lost pairing', async () => {
  const down = createHttpTransport({ EventSource: FakeEventSource,
    fetch: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch });
  await assert.rejects(down.session(), DesktopUnreachable, 'no session held: the check says it could not reach it');
  await assert.rejects(down.invoke('native-ai:command', PAUSE), DesktopUnreachable);
  const gateway = createHttpTransport({ EventSource: FakeEventSource,
    fetch: (async () => new Response('Bad Gateway', { status: 502 })) as typeof fetch });
  await assert.rejects(gateway.session(), DesktopUnreachable, 'a gateway answering for the app is not the app');
  const { fetch } = fakeFetch({
    '/api/session': () => ({ status: 200, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } }),
    '/api/read': () => ({ status: 422, body: { error: 'read is not available on this surface: policy' } }),
  });
  const refusing = createHttpTransport({ fetch, EventSource: FakeEventSource });
  await assert.rejects(refusing.invoke('native-ai:read', { requestId: 'r', read: 'policy', params: {} }),
    (error: unknown) => !(error instanceof DesktopUnreachable) && /not available/u.test(String(error)),
    'the app\'s own refusal keeps its words');
  let reachable = true;
  const flaky = createHttpTransport({ EventSource: FakeEventSource, fetch: (async (input: string | URL | Request) => {
    if (!reachable) throw new TypeError('Failed to fetch');
    return fetch(input);
  }) as typeof fetch });
  assert.deepEqual(await flaky.session(), { deviceId: 'device-1', csrfToken: 'csrf-1' });
  reachable = false;
  assert.deepEqual(await flaky.session(), { deviceId: 'device-1', csrfToken: 'csrf-1' },
    'once paired, a check that cannot reach the desktop keeps the session, so the stream retries');
});

test('the phone counts its desktop out of reach only on the transport\'s own failure: a refusal is an answer',
  async () => {
    const links: string[] = [];
    let failure: Error | undefined;
    const watched = watchLink(fakeApi(async () => {
      if (failure) throw failure;
      return { acceptedRevision: 2 };
    }, async (request) => {
      if (failure) throw failure;
      return emptyRead(request);
    }), (link) => links.push(link));
    await watched.command(PAUSE);
    failure = new Error('task revision conflict: expected 3, current 4');
    await assert.rejects(watched.command(PAUSE), /revision conflict/, 'the refusal passes on unchanged');
    await assert.rejects(watched.read({ requestId: 'r', read: 'bootstrap', params: {} }), /revision conflict/);
    failure = new DesktopUnreachable('Failed to fetch');
    await assert.rejects(watched.read({ requestId: 'r', read: 'bootstrap', params: {} }), DesktopUnreachable);
    assert.deepEqual(links, ['live', 'live', 'live', 'unreachable']);
  });

test('a task list row says the one thing its task waits on in a sentence, and several by kind and count', () => {
  const summary = (attention: TaskSummary['attention']): TaskSummary => ({ taskId: 'task:1',
    workspaceId: 'workspace:1', goal: 'Goal', status: 'active', instructionRevision: 1,
    folder: '.native-ai/tasks/2026-10-16-0a1b2c3d',
    attention, stopping: false });
  assert.equal(attentionLine(summary([{ kind: 'question', count: 1 }]), []), 'The planner has a question for you');
  assert.equal(attentionLine(summary([{ kind: 'outcome_unknown', count: 2 }]), []), '2 outcomes are unknown');
  assert.equal(attentionLine(summary([{ kind: 'paused', count: 1 }]), []), 'Paused until you look');
  assert.equal(attentionLine(summary([{ kind: 'approval', count: 1 }, { kind: 'question', count: 1 }]), []),
    '2 things need you: an approval and a question');
  assert.equal(attentionLine(summary([]), []), undefined);
  // The one approval is the planner's request to send a step: the planner asks, and nobody else needs approval.
  const asking = { approvalId: 'dispatch-approval:1', taskId: 'task:1', decision: 'pending',
    asker: { displayName: 'ChatGPT' } } as unknown as ApprovalSummary;
  assert.equal(attentionLine(summary([{ kind: 'approval', count: 1 }]), [asking]), 'An approval needs you');
  assert.equal(attentionLine(summary([{ kind: 'approval', count: 1 }]),
    [{ ...asking, target: { displayName: 'Claude Cowork' } } as ApprovalSummary]),
  'The planner asks before sending a step to Claude Cowork');
});

test('pairing posts the one-time code and stores the returned CSRF token', async () => {
  const { calls, fetch } = fakeFetch({
    '/api/pair': () => ({ status: 200, body: { deviceId: 'device-2', csrfToken: 'csrf-2' } }),
    '/api/command': () => ({ status: 200, body: { result: { acceptedRevision: 4 } } }),
  });
  const transport = createHttpTransport({ fetch, EventSource: FakeEventSource });
  assert.deepEqual(await transport.pair('ABCDEFGH23', 'Phone'), { deviceId: 'device-2', csrfToken: 'csrf-2' });
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { pairingCode: 'ABCDEFGH23', label: 'Phone' });
  await transport.invoke('native-ai:command', PAUSE);
  assert.equal(new Headers(calls[1]!.init?.headers).get('x-native-ai-csrf'), 'csrf-2');
  assert.equal(calls.some(({ url }) => url === '/api/session'), false);
});

test('event subscriptions share one EventSource, drop malformed frames, and close with the last listener', () => {
  FakeEventSource.opened = [];
  const { fetch } = fakeFetch({});
  const api = createNativeAIBridge(createHttpTransport({ fetch, EventSource: FakeEventSource }));
  const seen: string[] = [];
  const offState = api.subscribe('state_changed', (event) => seen.push(`state:${event.cursor}`));
  const offJob = api.subscribe('job_changed', (event) => seen.push(`job:${event.cursor}`));
  assert.equal(FakeEventSource.opened.length, 1);
  const source = FakeEventSource.opened[0]!;
  assert.equal(source.url, '/api/events');
  source.onmessage?.({ data: 'not json' });
  source.onmessage?.({ data: JSON.stringify({ event: 'state_changed', cursor: 1, payload: { scope: 'task', entityId: 'task:1', content: 'x' } }) });
  source.onmessage?.({ data: JSON.stringify({ event: 'state_changed', cursor: 2, payload: { scope: 'task', entityId: 'task:1' } }) });
  source.onmessage?.({ data: JSON.stringify({ event: 'job_changed', cursor: 3, payload: { jobId: 'job:1' } }) });
  assert.deepEqual(seen, ['state:2', 'job:3']);
  offState();
  assert.equal(source.closed, false);
  offJob();
  assert.equal(source.closed, true);
});

test('a stream the browser gave up on is reopened with backoff and every reconnect is reported for a refresh', async () => {
  FakeEventSource.opened = [];
  let sessionStatus = 200;
  const { fetch } = fakeFetch({
    '/api/session': () => sessionStatus === 200
      ? { status: 200, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } }
      : { status: sessionStatus, body: { error: sessionStatus === 401 ? 'device is not paired' : 'bad gateway' } },
  });
  const timers = manualTimers();
  const transport = createHttpTransport({ fetch, EventSource: FakeEventSource, schedule: timers.schedule });
  let reconnects = 0;
  let lost = 0;
  transport.onReconnect(() => { reconnects++; });
  transport.onUnpaired(() => { lost++; });
  await transport.session();
  const api = createNativeAIBridge(transport);
  const seen: number[] = [];
  api.subscribe('state_changed', (event) => seen.push(event.cursor));
  FakeEventSource.opened[0]!.connect();
  assert.equal(reconnects, 0, 'the first connection is covered by the initial load');

  FakeEventSource.opened[0]!.fail('retrying');
  assert.equal(timers.pending.length, 0, 'a connection the browser is still retrying is left to the browser');
  FakeEventSource.opened[0]!.connect();
  assert.equal(reconnects, 1, 'a browser-driven reconnect is reported');

  FakeEventSource.opened[0]!.fail('closed');
  assert.deepEqual(timers.pending.map(({ ms }) => ms), [1_000]);
  sessionStatus = 502;
  await timers.runNext();
  assert.equal(lost, 0, 'an unreachable desktop is not a lost pairing');
  assert.equal(FakeEventSource.opened.length, 2, 'the stream is reopened while the device is still paired');
  FakeEventSource.opened[1]!.fail('closed');
  assert.deepEqual(timers.pending.map(({ ms }) => ms), [2_000], 'repeated failures back off');
  sessionStatus = 200;
  await timers.runNext();
  FakeEventSource.opened[2]!.connect();
  assert.equal(reconnects, 2);
  FakeEventSource.opened[2]!.onmessage?.({ data: JSON.stringify({ event: 'state_changed', cursor: 7, payload: { scope: 'task', entityId: 'task:1' } }) });
  assert.deepEqual(seen, [7], 'the reopened stream delivers to the existing subscription');

  FakeEventSource.opened[2]!.fail('closed');
  assert.deepEqual(timers.pending.map(({ ms }) => ms), [1_000], 'a successful open resets the backoff');
  sessionStatus = 401;
  await timers.runNext();
  assert.equal(lost, 1, 'a revoked device returns the phone to pairing');
  assert.equal(FakeEventSource.opened.length, 3, 'no stream is reopened for a revoked device');
});

test('a paired phone the desktop refuses with 403 keeps its pairing and retries the stream, doubling up to 30 s',
  async () => {
    FakeEventSource.opened = [];
    let sessionStatus = 200;
    const { calls, fetch } = fakeFetch({
      '/api/session': () => sessionStatus === 200
        ? { status: 200, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } }
        : { status: sessionStatus, body: { error: sessionStatus === 401 ? 'device is not paired' : 'forbidden' } },
    });
    const sessionChecks = () => calls.filter(({ url }) => url === '/api/session').length;
    const timers = manualTimers();
    const transport = createHttpTransport({ fetch, EventSource: FakeEventSource, schedule: timers.schedule });
    let lost = 0;
    transport.onUnpaired(() => { lost++; });
    await transport.session();
    createNativeAIBridge(transport).subscribe('state_changed', () => {});
    FakeEventSource.opened[0]!.connect();

    sessionStatus = 403;
    const delays: number[] = [];
    for (let refusal = 0; refusal < 10; refusal += 1) {
      FakeEventSource.opened.at(-1)!.fail('closed');
      delays.push(...timers.pending.map(({ ms }) => ms));
      await timers.runNext();
    }
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000]);
    assert.equal(lost, 0, 'a refusal is not a lost pairing');
    assert.equal(sessionChecks(), 11, 'each retry checks the session first');
    assert.equal(FakeEventSource.opened.length, 11, 'every retry reopens the stream');

    FakeEventSource.opened.at(-1)!.fail('closed');
    sessionStatus = 401;
    await timers.runNext();
    assert.equal(lost, 1, 'a revoked device returns the phone to pairing once');
    assert.equal(sessionChecks(), 12);
    assert.equal(FakeEventSource.opened.length, 11, 'no stream is opened for a revoked device');
    assert.equal(timers.pending.length, 0, 'and no retry is scheduled');
  });

test('once the desktop accepts this phone again, an answered read reopens the stream at once, without waiting out its '
  + '30 s backoff, and the backoff starts over', async () => {
  FakeEventSource.opened = [];
  let status = 200;
  const { fetch } = fakeFetch({
    '/api/session': () => status === 200 ? { status, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } }
      : { status, body: { error: 'forbidden' } },
    '/api/read': () => status === 200 ? { status, body: { result: { revision: 1 } } }
      : { status, body: { error: 'forbidden' } },
  });
  const timers = manualTimers();
  const transport = createHttpTransport({ fetch, EventSource: FakeEventSource, schedule: timers.schedule });
  const api = createNativeAIBridge(transport);
  const bootstrap = { requestId: 'r', read: 'bootstrap', params: {} } as const;
  let reconnects = 0;
  transport.onReconnect(() => { reconnects++; });
  await transport.session();
  await api.read(bootstrap);
  assert.equal(FakeEventSource.opened.length, 0, 'a read with nobody listening opens no stream');
  api.subscribe('state_changed', () => {});
  FakeEventSource.opened[0]!.connect();

  status = 403;
  for (let refusal = 0; refusal < 6; refusal += 1) {
    FakeEventSource.opened.at(-1)!.fail('closed');
    await timers.runNext();
  }
  FakeEventSource.opened.at(-1)!.fail('closed');
  assert.deepEqual(timers.pending.map(({ ms }) => ms), [30_000], 'refused, the stream waits its 30 s ceiling');
  await assert.rejects(api.read(bootstrap));
  const streams = FakeEventSource.opened.length;
  assert.equal(streams, 7, 'a refused read reopens nothing');

  status = 200;
  await api.read(bootstrap);
  assert.equal(FakeEventSource.opened.length, streams + 1, 'an answered read reopens the stream at once');
  FakeEventSource.opened.at(-1)!.fail('closed');
  assert.equal(timers.pending.at(-1)!.ms, 1_000, 'and its backoff starts over from 1 s');

  await api.read(bootstrap);
  assert.equal(FakeEventSource.opened.length, streams + 2);
  FakeEventSource.opened.at(-1)!.connect();
  assert.equal(reconnects, 1, 'the stream back, the phone is told to read what it missed');
  await api.read(bootstrap);
  assert.equal(FakeEventSource.opened.length, streams + 2, 'a read while the stream is up opens no other');
  while (timers.pending.length > 0) await timers.runNext();
  assert.equal(FakeEventSource.opened.length, streams + 2, 'a retry still due once the stream is back opens no other');
});

test('a stream retry whose session check is answered after a read has reopened the stream opens no second one',
  async () => {
    FakeEventSource.opened = [];
    let release: (() => void) | undefined;
    let holdSession = false;
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/session' && holdSession) await new Promise<void>((resolve) => { release = resolve; });
      return new Response(JSON.stringify(url === '/api/read' ? { result: { revision: 1 } }
        : { deviceId: 'device-1', csrfToken: 'csrf-1' }), { status: 200 });
    }) as typeof globalThis.fetch;
    const timers = manualTimers();
    const transport = createHttpTransport({ fetch, EventSource: FakeEventSource, schedule: timers.schedule });
    const api = createNativeAIBridge(transport);
    await transport.session();
    api.subscribe('state_changed', () => {});
    FakeEventSource.opened[0]!.connect();
    FakeEventSource.opened[0]!.fail('closed');

    holdSession = true;
    await timers.runNext();
    assert.ok(release, 'the retry waits on its session check');
    await api.read({ requestId: 'r', read: 'bootstrap', params: {} });
    assert.equal(FakeEventSource.opened.length, 2, 'an answered read reopens the stream meanwhile');
    release!();
    for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(FakeEventSource.opened.length, 2, 'the retry answered after it opens no second stream, which would '
      + 'deliver every event twice');
  });

test('a desktop that refuses this phone at its address (403) is told apart from one out of reach and from a lost '
  + 'pairing: reads and the stream\'s check say so, and an answer later is live again', async () => {
  const refusal = (error: unknown) => error instanceof Error && error.name === 'DesktopRefused'
    && !(error instanceof DesktopUnreachable) && !/forbidden/u.test(error.message);
  const refusing = createHttpTransport({ EventSource: FakeEventSource,
    fetch: (async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })) as typeof fetch });
  await assert.rejects(refusing.session(), refusal, 'a first check refused is not a browser that was never paired');
  const pairing = createHttpTransport({ EventSource: FakeEventSource, fetch: (async () => new Response(
    JSON.stringify({ error: 'pairing code is invalid or expired' }), { status: 403 })) as typeof fetch });
  await assert.rejects(pairing.pair('ABCDEFGH23', 'Phone'), (error: unknown) => !refusal(error)
    && /invalid or expired/u.test(String(error)), 'a refused pairing code keeps its words');

  FakeEventSource.opened = [];
  let status = 200;
  const { fetch } = fakeFetch({
    '/api/session': () => status === 200 ? { status, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } }
      : { status, body: { error: 'forbidden' } },
    '/api/read': () => status === 200 ? { status, body: { result: { revision: 1 } } }
      : { status, body: { error: 'forbidden' } },
  });
  const timers = manualTimers();
  const transport = createHttpTransport({ fetch, EventSource: FakeEventSource, schedule: timers.schedule });
  const links: string[] = [];
  const api = watchLink(createNativeAIBridge(transport), (link) => links.push(link));
  const bootstrap = { requestId: 'r', read: 'bootstrap', params: {} } as const;
  let lost = 0;
  transport.onUnpaired(() => { lost++; });
  await transport.session();
  api.subscribe('state_changed', () => {});
  FakeEventSource.opened[0]!.connect();

  status = 403;
  await assert.rejects(api.read(bootstrap), refusal, 'a refused read says so in the phone\'s words');
  assert.deepEqual(links, ['refused'], 'and the link is not live');
  let refused = 0;
  transport.onRefused(() => { refused++; });
  FakeEventSource.opened[0]!.fail('closed');
  await timers.runNext();
  assert.equal(refused, 1, 'the stream\'s session check, refused, tells the phone without any read');
  assert.equal(lost, 0, 'a refusal is not a lost pairing');
  assert.equal(FakeEventSource.opened.length, 2, 'and the stream still retries');

  status = 200;
  await api.read(bootstrap);
  assert.deepEqual(links, ['refused', 'live'], 'an answer later is live again');
});

test('a pending stream retry is dropped once the last listener unsubscribes', async () => {
  FakeEventSource.opened = [];
  const { calls, fetch } = fakeFetch({
    '/api/session': () => ({ status: 200, body: { deviceId: 'device-1', csrfToken: 'csrf-1' } }),
  });
  const timers = manualTimers();
  const api = createNativeAIBridge(createHttpTransport({ fetch, EventSource: FakeEventSource, schedule: timers.schedule }));
  const off = api.subscribe('state_changed', () => {});
  FakeEventSource.opened[0]!.fail('closed');
  off();
  await timers.runNext();
  assert.equal(FakeEventSource.opened.length, 1);
  assert.equal(calls.length, 0, 'no session check is made for a stream nobody listens to');
});

test('the phone lists every workspace\'s tasks, and choosing one moves new tasks to its workspace', async () => {
  const bootstrap = {
    revision: 1, workspaceId: 'workspace:a',
    workspaces: [{ workspaceId: 'workspace:a', displayName: 'Alpha' }, { workspaceId: 'workspace:b', displayName: 'Beta' }],
    tasks: [
      { taskId: 'task:a', workspaceId: 'workspace:a', goal: 'Old work', status: 'completed', instructionRevision: 1,
        folder: '.native-ai/tasks/2026-10-16-0a1b2c3d', attention: [], stopping: false },
      { taskId: 'task:b', workspaceId: 'workspace:b', goal: 'New work', status: 'active', instructionRevision: 1,
        folder: '.native-ai/tasks/2026-10-16-0a1b2c3d', attention: [], stopping: false },
    ],
    sessions: [],
  };
  const listed = (groups: ReturnType<typeof phoneGroups>) => [...groups.needs, ...groups.working, ...groups.finished]
    .map(({ taskId, workspaceName }) => [taskId, workspaceName]);
  assert.deepEqual(listed(phoneGroups(bootstrap, [])), [['task:b', 'Beta'], ['task:a', 'Alpha']],
    'a task started in another desktop workspace still reaches the phone');
  assert.deepEqual(listed(phoneGroups({ ...bootstrap, workspaces: bootstrap.workspaces.slice(0, 1),
    tasks: bootstrap.tasks.slice(0, 1) }, [])), [['task:a', undefined]], 'a single workspace needs no label');
  assert.deepEqual(listed(phoneGroups(undefined, [])), []);

  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    return { taskId: 'task:c', acceptedRevision: 2 };
  }, async (request) => {
    if (request.read === 'bootstrap') return bootstrap;
    if (request.read === 'task') return { ...task(), taskId: 'task:b', workspaceId: 'workspace:b', goal: 'New work' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds(), 'remote');
  await controller.start();
  assert.equal(remoteWorkspaceName(controller.getState().bootstrap), 'Alpha');
  await controller.selectTask('task:b');
  assert.equal(remoteWorkspaceName(controller.getState().bootstrap), 'Beta');
  await controller.createTask('Follow up', '.');
  assert.equal((commands.find(({ command }) => command === 'create_task')?.payload as { workspaceId?: string }).workspaceId,
    'workspace:b');
});

function task(revision = 1) {
  return {
    revision, taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status: 'active', sessions: [],
  };
}

test('the remote controller surface issues only Drive tasks reads and commands', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const reads: AnyReadEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (!isRemoteCommand(request.command)) throw new Error(`remote surface sent ${request.command}`);
    if (request.command === 'create_task') return { taskId: 'task:1', acceptedRevision: 2 };
    if (request.command === 'decide_approval') return { acceptedRevision: 3 };
    if (request.command === 'refresh_subscription_resource') return { acceptedRevision: 1, detail: 'Refreshed.' };
    return { acceptedRevision: 2 };
  }, async (request) => {
    reads.push(request);
    if (!isRemoteRead(request.read)) throw new Error(`remote surface read ${request.read}`);
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
      tasks: [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status: 'active', instructionRevision: 1 }],
    };
    if (request.read === 'task') return task();
    if (request.read === 'approvals') return {
      revision: 1, items: [{ approvalId: 'approval:1', taskId: 'task:1', summary: 'Run',
        decision: 'pending', revision: 4, actionDigest: 'a'.repeat(64) }],
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds(), 'remote');
  await controller.start();
  assert.equal(controller.getState().error, undefined);
  assert.equal(controller.getState().task?.taskId, 'task:1');
  await controller.selectTask('task:1');
  await controller.refresh();
  await controller.reread('task');
  await controller.addInstruction('Keep going.');
  await controller.changeTaskState('pause_task');
  await controller.decideApproval('approval:1', 'allow_once');
  assert.deepEqual(commands.find(({ command }) => command === 'decide_approval')?.payload, {
    taskId: 'task:1', approvalId: 'approval:1', choice: 'allow_once', approvalRevision: 4, actionDigest: 'a'.repeat(64),
  }, 'the decision carries the exact approval revision and digest the producer supplied');
  await controller.refreshSubscriptionResource('target:1');
  await controller.createTask('Another goal', '.');
  await controller.stopTask();
  assert.equal(controller.getState().error, undefined);
  assert.deepEqual([...new Set(reads.map(({ read }) => read))].sort(), [
    'activity', 'approvals', 'bootstrap', 'subscription_resources', 'task', 'usage',
  ]);
  assert.ok(commands.length >= 6);
});

test('desktop remote-control actions pin the settings revision and reload status after each change', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let status = {
    revision: 0, enabled: false, port: 47615, ownerLogin: '', tailnetHost: '', state: 'stopped' as const,
    serveCommand: 'tailscale serve --bg 47615', devices: [] as Array<{ deviceId: string; label: string; pairedAt: string }>,
  };
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'configure_remote_control') {
      status = { ...status, ...request.payload, revision: status.revision + 1,
        devices: [{ deviceId: 'device-a', label: 'Phone', pairedAt: '2026-01-01T00:00:00.000Z' }] };
      return { acceptedRevision: status.revision, state: 'running' };
    }
    if (request.command === 'create_remote_pairing_code') return { pairingCode: 'ABCDEFGHJK', expiresAt: 'soon' };
    if (request.command === 'revoke_remote_device') {
      status = { ...status, revision: status.revision + 1, devices: [] };
      return { acceptedRevision: status.revision };
    }
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'remote_control') return status;
    throw new Error(`unexpected read ${request.read}`);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.loadRemoteControl();
  assert.equal(controller.getState().remoteControl?.revision, 0);
  await controller.configureRemoteControl({
    enabled: true, port: 47615, ownerLogin: 'me@example.com', tailnetHost: 'box.tail1.ts.net',
  });
  assert.equal(controller.getState().error, undefined);
  assert.match(controller.getState().notice ?? '', /this computer only/);
  assert.equal(controller.getState().remoteControl?.revision, 1);
  await controller.createRemotePairingCode();
  assert.equal(controller.getState().remotePairing?.pairingCode, 'ABCDEFGHJK');
  await controller.revokeRemoteDevice('device-a');
  assert.equal(controller.getState().error, undefined);
  assert.deepEqual(controller.getState().remoteControl?.devices, []);
  assert.deepEqual(commands.map(({ command, expectedRevision }) => [command, expectedRevision]), [
    ['configure_remote_control', 0], ['create_remote_pairing_code', 1], ['revoke_remote_device', 1],
  ]);
  assert.deepEqual(commands[2]!.payload, { deviceId: 'device-a' });
});

test('a phone pairing while the code is shown clears the used code and refreshes the settings revision quietly', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let status = {
    revision: 3, enabled: true, port: 47615, ownerLogin: 'me@example.com', tailnetHost: 'box.tail1.ts.net',
    state: 'running' as const, serveCommand: 'tailscale serve --bg 47615',
    devices: [] as Array<{ deviceId: string; label: string; pairedAt: string }>,
  };
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'create_remote_pairing_code') return { pairingCode: 'ABCDEFGHJK', expiresAt: 'soon' };
    if (request.command === 'revoke_remote_device') return { acceptedRevision: status.revision };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'remote_control') return status;
    throw new Error(`unexpected read ${request.read}`);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.loadRemoteControl();
  await controller.createRemotePairingCode();

  await controller.pollRemotePairing();
  assert.equal(controller.getState().remotePairing?.pairingCode, 'ABCDEFGHJK', 'no device yet, the code stays');
  status = { ...status, revision: 4, devices: [{ deviceId: 'device-b', label: 'Phone', pairedAt: '2026-01-01T00:00:00.000Z' }] };
  await controller.pollRemotePairing();
  assert.equal(controller.getState().remotePairing, undefined);
  assert.equal(controller.getState().busy, false, 'polling never marks the page busy');
  assert.match(controller.getState().notice ?? '', /paired/);
  await controller.revokeRemoteDevice('device-b');
  assert.deepEqual(commands.at(-1)?.expectedRevision, 4);
});
