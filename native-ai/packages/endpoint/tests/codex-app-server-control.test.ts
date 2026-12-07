import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CliAgentAdapter,
  codexConfig,
  probeCliAccount,
  observeSubscriptionResources,
  requestCodexAccount,
  requestCodexModels,
  withCodexControlSession,
  type CodexControlExchange,
} from '../src/index.ts';
import { createWorkerTurnRequest, type ResolvedTarget } from '@native-ai/shared';

const readAccount = (options: Parameters<typeof withCodexControlSession>[0]) =>
  withCodexControlSession(options, requestCodexAccount);

function sessionExchange(respond: (method: string, params: unknown) => unknown) {
  const log = {
    opened: 0,
    closed: 0,
    processes: [] as Parameters<CodexControlExchange>[0][],
    requests: [] as Array<{ method: string; params: unknown }>,
  };
  const exchange: CodexControlExchange = (process) => {
    log.opened++;
    log.processes.push(process);
    return {
      request: async (method, params) => {
        log.requests.push({ method, params });
        const response = respond(method, params);
        if (response instanceof Error) throw response;
        return response;
      },
      close: () => { log.closed++; },
    };
  };
  return { exchange, log };
}

test('Codex account read sends only account/read on one app-server and never asks it to refresh a token', async () => {
  const response = { account: { type: 'chatgpt', email: 'person@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
  const { exchange, log } = sessionExchange(() => response);
  const result = await readAccount({ bin: '/usr/bin/codex', cwd: '/workspace', environment: {}, exchange });
  assert.equal(result, response);
  assert.deepEqual(log.processes, [{ bin: '/usr/bin/codex', cwd: '/workspace', environment: {}, timeoutMs: 10_000 }]);
  assert.deepEqual(log.requests, [{ method: 'account/read', params: { refreshToken: false } }]);
  assert.equal(log.closed, 1);
});

const codexAccount = (response: unknown, environment: NodeJS.ProcessEnv = {}) => {
  const { exchange, log } = sessionExchange(() => response);
  const observed = probeCliAccount(
    codexConfig('/usr/bin/codex'),
    '/workspace',
    async () => { throw new Error('the Codex account probe must not run a CLI command'); },
    environment,
    exchange,
  );
  return { observed, log };
};
const UNKNOWN = { status: 'unknown', billing: 'unknown', nativeAccountId: null };

test('the Codex account probe binds a ChatGPT login to the email the app-server reports', async () => {
  const { observed, log } = codexAccount({
    account: { type: 'chatgpt', email: 'person@example.com', planType: 'pro' }, requiresOpenaiAuth: true,
  });
  assert.deepEqual(await observed, {
    status: 'available', billing: 'subscription_verified', nativeAccountId: 'person@example.com',
  });
  assert.deepEqual(log.requests, [{ method: 'account/read', params: { refreshToken: false } }]);
  assert.deepEqual(log.processes.map(({ bin, cwd }) => ({ bin, cwd })), [{ bin: '/usr/bin/codex', cwd: '/workspace' }]);
});

test('the Codex account probe reports API keys as API billing and a signed-out client as unavailable', async () => {
  assert.deepEqual(await codexAccount({ account: { type: 'apiKey' }, requiresOpenaiAuth: true }).observed, {
    status: 'available', billing: 'api_billed', nativeAccountId: null,
  });
  assert.deepEqual(await codexAccount({ account: null, requiresOpenaiAuth: true }).observed, {
    status: 'unavailable', billing: 'unknown', nativeAccountId: null,
  });
  // The account Codex names is as long as Codex makes it.
  const long = `${'p'.repeat(1_000)}@example.com`;
  assert.deepEqual(await codexAccount({ account: { type: 'chatgpt', email: long, planType: 'plus' },
    requiresOpenaiAuth: true }).observed, { status: 'available', billing: 'subscription_verified', nativeAccountId: long });
});

test('the Codex account probe fails closed on every unproven or malformed account/read result', async () => {
  for (const response of [
    { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true },
    { account: { type: 'chatgpt', email: '   ', planType: 'plus' }, requiresOpenaiAuth: true },
    { account: { type: 'chatgpt', email: 'person\0@example.com', planType: 'plus' }, requiresOpenaiAuth: true },
    { account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true },
    { account: { type: 'amazonBedrock', usesCodexManagedCredentials: true }, requiresOpenaiAuth: false },
    { account: { type: 'ChatGPT', email: 'person@example.com' }, requiresOpenaiAuth: true },
    { account: { type: 'chatgpt', email: 'person@example.com', planType: 'plus' } },
    { requiresOpenaiAuth: true },
    { account: 'chatgpt', requiresOpenaiAuth: true },
    null,
    [],
    'Logged in using ChatGPT',
    new Error('Codex control read timed out'),
  ]) {
    assert.deepEqual(await codexAccount(response).observed, UNKNOWN, JSON.stringify(response) ?? String(response));
  }
});

test('the Codex account probe never starts the app-server when inherited API billing could be selected', async () => {
  const { observed, log } = codexAccount(
    { account: { type: 'chatgpt', email: 'person@example.com', planType: 'plus' }, requiresOpenaiAuth: true },
    { OPENAI_API_KEY: 'must-fail-closed' },
  );
  await assert.rejects(observed, /inherited OPENAI_API_KEY could select API billing/);
  assert.equal(log.opened, 0);
});

test('a Codex adapter dispatches only while account/read still reports the bound email', async () => {
  const target: ResolvedTarget = {
    targetId: 'openai/coding_agent/provider_default#provider_default', surfaceId: 'openai/coding_agent/provider_default',
    key: {
      providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'coding_agent',
      modelId: 'provider_default', effortId: 'provider_default',
    },
  };
  let email = 'person@example.com';
  const adapter = new CliAgentAdapter(
    codexConfig('/usr/bin/codex'), target, 'openai-coding', '/workspace', '/evidence',
    async () => ({ stdout: 'codex-cli 0.156.0', stderr: '', code: 0 }),
    undefined,
    {
      expectedNativeAccountId: 'person@example.com',
      runner: async () => { throw new Error('the Codex account probe must not run a CLI command'); },
      exchange: sessionExchange(() => ({ account: { type: 'chatgpt', email, planType: 'plus' }, requiresOpenaiAuth: true }))
        .exchange,
      environment: {},
    },
  );
  const request = createWorkerTurnRequest({
    agentFolder: '.',
    attemptId: 'attempt-1', taskId: 'task-1', assignmentId: 'assignment-1', instructionRevision: 1,
    objective: 'Answer.',
    instructions: [{ instructionId: 'instruction-1', revision: 1, text: 'Answer.',
      createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactRevisions: {}, inputArtifactIds: [],
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  });
  await adapter.preflight('pending-first-turn', request);
  email = 'someone-else@example.com';
  await assert.rejects(
    () => adapter.preflight('pending-first-turn', {} as Parameters<CliAgentAdapter['preflight']>[1]),
    /signed in to another account/,
  );
});

const RATE_LIMITS = {
  // The backend account id is not the email the binding holds; identity comes from account/read.
  accountId: 'backend-account-7', ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex', planType: 'plus',
    primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: null }, secondary: null,
  },
  rateLimitsByLimitId: null,
};

function codexResourceAdapter(accountEmail: string, environment: NodeJS.ProcessEnv = {}) {
  const target: ResolvedTarget = {
    targetId: 'openai/codex/model#high', surfaceId: 'openai/codex/model',
    key: {
      providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'coding_agent',
      modelId: 'model', effortId: 'high',
    },
  };
  const { exchange, log } = sessionExchange((method) => method === 'account/read'
    ? { account: { type: 'chatgpt', email: accountEmail, planType: 'plus' }, requiresOpenaiAuth: true }
    : RATE_LIMITS);
  const adapter = new CliAgentAdapter(
    codexConfig('/usr/bin/codex'), target, 'openai-coding', '/workspace', '/evidence',
    async () => { throw new Error('turn runner must not be used'); },
    undefined,
    {
      expectedNativeAccountId: 'person@example.com',
      runner: async () => { throw new Error('the Codex account probe must not run a CLI command'); },
      exchange,
      environment,
    },
  );
  return { adapter, target, log };
}

test('a Codex usage read checks the login and reads rate limits on one app-server, without a model submission', async () => {
  const { adapter, target, log } = codexResourceAdapter('person@example.com');
  const result = await observeSubscriptionResources(adapter);
  assert.equal(result.status, 'supported');
  if (result.status === 'supported') assert.equal(result.value.accountBindingId, target.key.accountBindingId);
  // One process loads the login once, so the email check and the usage it reports cannot straddle an account switch.
  assert.equal(log.opened, 1);
  assert.equal(log.closed, 1);
  assert.deepEqual(log.requests, [
    { method: 'account/read', params: { refreshToken: false } },
    { method: 'account/rateLimits/read', params: null },
  ]);
});

// The client's ids are its own: their shape is checked, never their length.
test('a Codex model list holds each model and effort id to the durable alphabet, of whatever length', async () => {
  const list = (model: string, effort = 'low') => requestCodexModels({
    request: async () => ({ data: [{ model, supportedReasoningEfforts: [{ reasoningEffort: effort }] }] }),
    close() {},
  });
  assert.deepEqual(await list('m'.repeat(300), 'e'.repeat(300)),
    [{ modelId: 'm'.repeat(300), efforts: ['e'.repeat(300)] }]);
  for (const [model, effort] of [['gpt 5', 'low'], ['-gpt', 'low'], ['gpt-5', 'high effort']]) {
    await assert.rejects(list(model, effort), /Codex model list is malformed/, `${model} ${effort}`);
  }
});

// The client's list is read to its end, however many pages it spans; only a cursor the server already gave, which
// would never end, stops the read.
test('a Codex model list is read across every page the app-server offers, and a repeating cursor fails it',
  async () => {
    const pages = 12;
    const asked: unknown[] = [];
    const models = await requestCodexModels({
      request: async (_method, params) => {
        asked.push(params);
        const page = Number((params as { cursor?: string }).cursor ?? 0);
        return { data: [{ model: `model-${page}`, supportedReasoningEfforts: [] }],
          nextCursor: page + 1 < pages ? String(page + 1) : null };
      },
      close() {},
    });
    assert.deepEqual(models.map(({ modelId }) => modelId), Array.from({ length: pages }, (_, page) => `model-${page}`));
    assert.equal(asked.length, pages);
    await assert.rejects(requestCodexModels({
      request: async () => ({ data: [], nextCursor: 'again' }),
      close() {},
    }), /Codex model list is malformed/);
  });

test('Codex rate limits are not requested once account/read reports a different login', async () => {
  const { adapter, log } = codexResourceAdapter('someone-else@example.com');
  assert.equal((await observeSubscriptionResources(adapter)).status, 'failed');
  assert.deepEqual(log.requests.map(({ method }) => method), ['account/read']);
  assert.equal(log.closed, 1);
});

test('a Codex usage read whose environment could select API billing fails, starting no app-server', async () => {
  const { adapter, log } = codexResourceAdapter('person@example.com', { OPENAI_API_KEY: 'must-fail-closed' });
  assert.equal((await observeSubscriptionResources(adapter)).status, 'failed');
  assert.equal(log.opened, 0);
});

test('Codex control reads fail closed when either the executable or working-directory path is relative', async () => {
  const exchange: CodexControlExchange = () => {
    throw new Error('no app-server may start when a path is relative');
  };
  const message = /requires absolute executable and working-directory paths/;
  await assert.rejects(readAccount({ bin: 'codex', cwd: '/workspace', environment: {}, exchange }), message);
  await assert.rejects(readAccount({ bin: '/usr/bin/codex', cwd: 'workspace', environment: {}, exchange }), message);
});

test('a Codex app-server that closes its input settles the read without crashing', async (t) => {
  const { mkdtemp, writeFile, chmod, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'codex-epipe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'codex');
  // Close stdin, answer initialize so the client writes again, then linger briefly.
  await writeFile(bin, '#!/bin/sh\nexec 0<&-\necho \'{"id":1,"result":{}}\'\nsleep 0.3\n');
  await chmod(bin, 0o755);
  await assert.rejects(readAccount({ bin, cwd: dir, environment: {}, timeoutMs: 5_000 }), /closed before returning/);
});

test('one Codex control session sends each request on the same app-server only after initialization', async (t) => {
  const { mkdtemp, writeFile, chmod, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'codex-control-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'codex');
  const starts = join(dir, 'starts');
  // Records each start, answers initialize, then echoes its argv and every message seen so far.
  const script = [
    `#!${process.execPath}`,
    `require("node:fs").appendFileSync(${JSON.stringify(starts)}, "start\\n");`,
    'const seen = []; let buffered = "";',
    'process.stdin.on("data", (chunk) => {',
    '  buffered += chunk;',
    '  for (let at; (at = buffered.indexOf("\\n")) >= 0;) {',
    '    const message = JSON.parse(buffered.slice(0, at)); buffered = buffered.slice(at + 1);',
    '    seen.push(message);',
    '    const reply = (value) => process.stdout.write(JSON.stringify(value) + "\\n");',
    '    if (message.id === 1) reply({ id: 1, result: {} });',
    '    else if (message.id !== undefined) reply({ id: message.id, result: { argv: process.argv.slice(2), seen: [...seen] } });',
    '  }',
    '});',
  ].join('\n');
  await writeFile(bin, script);
  await chmod(bin, 0o755);
  const [account, limits] = await withCodexControlSession({ bin, cwd: dir, environment: {}, timeoutMs: 5_000 },
    async (session) => [
      await session.request('account/read', { refreshToken: false }),
      await session.request('account/rateLimits/read', null),
    ]);
  // parseStrict yields null-prototype records; compare their JSON shape.
  const shape = (value: unknown) => JSON.parse(JSON.stringify(value));
  const initialize = {
    id: 1, method: 'initialize',
    params: { clientInfo: { name: 'native-ai-coordinator', version: '1' }, capabilities: {} },
  };
  const accountRead = { id: 2, method: 'account/read', params: { refreshToken: false } };
  assert.deepEqual(shape(account), { argv: ['app-server', '--stdio'], seen: [initialize, { method: 'initialized' }, accountRead] });
  assert.deepEqual(shape(limits).seen, [
    initialize, { method: 'initialized' }, accountRead, { id: 3, method: 'account/rateLimits/read', params: null },
  ]);
  assert.doesNotMatch(JSON.stringify(shape(limits).seen), /thread|turn|prompt|submit|"refreshToken":true/i);
  assert.equal(await readFile(starts, 'utf8'), 'start\n');
});

// What the app-server answers is the client's own: the app caps none of it.
test('a Codex control session reads an app-server answer however long it is', async (t) => {
  const { mkdtemp, writeFile, chmod, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'codex-long-answer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'codex');
  const padding = 3 * 1024 * 1024;
  const script = [
    `#!${process.execPath}`,
    'let buffered = "";',
    'process.stdin.on("data", (chunk) => {',
    '  buffered += chunk;',
    '  for (let at; (at = buffered.indexOf("\\n")) >= 0;) {',
    '    const message = JSON.parse(buffered.slice(0, at)); buffered = buffered.slice(at + 1);',
    '    const reply = (value) => process.stdout.write(JSON.stringify(value) + "\\n");',
    '    if (message.id === 1) reply({ id: 1, result: {} });',
    `    else if (message.id !== undefined) reply({ id: message.id, result: { padding: "x".repeat(${padding}) } });`,
    '  }',
    '});',
  ].join('\n');
  await writeFile(bin, script);
  await chmod(bin, 0o755);
  const answer = await withCodexControlSession({ bin, cwd: dir, environment: {}, timeoutMs: 10_000 },
    (session) => session.request('account/read', { refreshToken: false })) as { padding: string };
  assert.equal(answer.padding.length, padding);
});

test('an app-server that ignores SIGTERM after a timed-out read is killed once its grace has passed', async (t) => {
  const { mkdtemp, writeFile, chmod, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'codex-ignores-term-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'codex');
  const pidFile = JSON.stringify(join(dir, 'pid'));
  await writeFile(bin, `#!/bin/sh\ntrap '' TERM\necho $$ > ${pidFile}\nwhile :; do sleep 1; done\n`);
  await chmod(bin, 0o755);
  // The read times out only once the fake is ignoring SIGTERM: macOS takes up to about 300 ms to start a script just
  // written, and a SIGTERM before its trap ends it with no pid file.
  await assert.rejects(readAccount({ bin, cwd: dir, environment: {}, timeoutMs: 2_000 }), /timed out/);
  const pid = Number(await readFile(join(dir, 'pid'), 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(), true, 'SIGTERM alone does not end it');
  for (const started = Date.now(); alive() && Date.now() - started < 10_000;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(alive(), false, 'SIGKILL followed');
});
