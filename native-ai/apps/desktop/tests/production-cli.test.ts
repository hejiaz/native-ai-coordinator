import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  NativeAccountUnusableError, observeSubscriptionResources, type CodexControlExchange, type NativeAdapter,
  type RecordedTurn,
} from '@native-ai/endpoint/sdk';
import { runCli } from '@native-ai/endpoint/official-client';
import {
  createWorkerTurnRequest, PENDING_NATIVE_LOCATOR, type AccountBindingRecord, type ResolvedTarget,
} from '@native-ai/shared';

import {
  installFakeClient, type FakeBehaviour, type FakeClientKind,
} from '../../../packages/endpoint/tests/official-client-fakes.js';
import { createProductionCliRuntime, type ProductionCliOptions } from '../main/providers/official-client.ts';
import type { ProductionBridgeRuntime } from '../main/providers/bridge-runtime.ts';
import { createProductionProviders } from '../main/providers/endpoint-runtime.ts';
import { codesignTeamWith, resolveExecutableIdentity, signingTeamOf } from '../main/security/executable-identity.ts';

type ClientBinding = Extract<AccountBindingRecord, { method: 'official_client' }>;

const NOW = () => new Date('2026-09-19T00:00:00.000Z');
const CLAUDE_SIGNED_IN = '{"loggedIn":true,"authMethod":"claude.ai","email":"person@example.com"}';
/** The help of a client a turn may run in: it lists auto mode. */
const AUTO_HELP = '--permission-mode <mode>  (choices: "auto")';

/** A workspace may sit inside app data; the reverse would expose app data to the native client. */
async function workspaceInside(userDataDir: string): Promise<string> {
  const workspace = join(userDataDir, 'workspace');
  await mkdir(workspace, { recursive: true });
  return workspace;
}

async function offlineExecutable(t: TestContext, prefix: string, name: string, script = '#!/bin/sh\nexit 0\n') {
  const userDataDir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const executable = join(userDataDir, name);
  await writeFile(executable, script, { mode: 0o700 });
  await chmod(executable, 0o700);
  return { userDataDir, executable };
}

/** A runtime over exactly `saved`, as the coordinator database would hold them. */
function cliRuntime(userDataDir: string, saved: () => AccountBindingRecord[], options: ProductionCliOptions = {}) {
  return createProductionCliRuntime(userDataDir, {
    listAccountBindings: async () => saved(),
    readAccountObservation: async () => null,
    readSession: async () => null,
  }, { now: NOW, environment: {}, ...options });
}

function target(binding: AccountBindingRecord, modelId = 'provider_default', effortId = 'provider_default') {
  const surfaceId = `${binding.providerId}/coding_agent/${binding.bindingId}/${modelId}`;
  const key = { providerId: binding.providerId, accountBindingId: binding.bindingId, nativeModeId: 'coding_agent' };
  const resolved: ResolvedTarget = {
    targetId: `${surfaceId}#${effortId}`, surfaceId, key: { ...key, modelId, effortId },
  };
  return resolved;
}

/** A turn with no input files or output, as a preflight reads it. */
const turnRequest = (attemptId = 'attempt-1') => createWorkerTurnRequest({
  agentFolder: '.',
  attemptId, taskId: 'task-1', assignmentId: 'assignment-1', instructionRevision: 1,
  objective: 'Answer.',
  instructions: [{ instructionId: 'instruction-1', revision: 1, text: 'Answer.',
    createdAt: '2026-11-04T00:00:00.000Z' }],
  inputArtifactRevisions: {}, inputArtifactIds: [],
  taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
});

const context = (workspaceRoot: string) => ({
  workspaceId: 'workspace:one', workspaceRoot, additionalWorkspaceRoots: [], resolveArtifact: async () => undefined,
});

/** A scratch app data directory holding one fake official client. */
async function fakeClientIn(t: TestContext, kind: FakeClientKind, behaviour: FakeBehaviour) {
  const userDataDir = await mkdtemp(join(tmpdir(), `native-ai-fake-${kind}-`));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  return { userDataDir, executable: await installFakeClient(userDataDir, kind, behaviour) };
}

test('a client that cannot report its account is refused as unidentifiable', async (t) => {
  const unreadable = await offlineExecutable(t, 'native-ai-production-cli-', 'offline-codex',
    '#!/bin/sh\nprintf "offline-codex 1.0\\n"\n');
  const runtime = cliRuntime(unreadable.userDataDir, () => []);
  await assert.rejects(runtime.connect('openai', unreadable.executable), (error: Error) =>
    /does not report which account is signed in/.test(error.message) && !/sign in to it/.test(error.message));
  await assert.rejects(runtime.connect('not-a-provider', unreadable.executable),
    /no registered official client: not-a-provider/);
  await assert.rejects(runtime.connect('google', unreadable.executable), /does not report which account is signed in/);
});

test('a signed-out client is asked to sign in', async (t) => {
  for (const [kind, providerId] of [['claude', 'anthropic'], ['codex', 'openai']] as const) {
    const { userDataDir, executable } = await fakeClientIn(t, kind, { account: null });
    const runtime = cliRuntime(userDataDir, () => [], { runner: runCli });
    await assert.rejects(runtime.connect(providerId, executable), /reports no signed-in account; sign in to it/, kind);
  }
});

test('the account a client reports is its binding, its id derived from provider and account alone', async (t) => {
  const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-production-cli-rebind-', 'offline-claude');
  let email = 'first@example.com';
  const calls: Array<{ argv: string[]; options: Record<string, unknown> }> = [];
  const runtime = cliRuntime(userDataDir, () => [], {
    runner: async (_bin, argv, _cwd, _env, options = {}) => {
      calls.push({ argv, options: { ...options } });
      return { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email }), stderr: '', code: 0 };
    },
  });
  const first = await runtime.connect('anthropic', executable);
  const identity = await resolveExecutableIdentity(executable);
  assert.deepEqual(first, {
    method: 'official_client', providerId: 'anthropic', accountId: 'first@example.com', bindingId: first.bindingId,
    executable: identity, createdAt: NOW().toISOString(),
  });
  assert.deepEqual(calls[0], { argv: ['auth', 'status', '--json'], options: { timeoutMs: 10_000 } },
    'the account read is bounded by time alone, never by how much the client prints');
  assert.equal((await runtime.connect('anthropic', executable)).bindingId, first.bindingId,
    'the same account, the same binding');
  email = 'second@example.com';
  assert.notEqual((await runtime.connect('anthropic', executable)).bindingId, first.bindingId);
});

test('a client is observed signed in only to its own account, with the billing it reports', async (t) => {
  const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-cli-identity-', 'offline-claude');
  let stdout: string = CLAUDE_SIGNED_IN;
  // Its help lists auto mode, as the help of a client a turn may run in does.
  let help = '--permission-mode <mode>  (choices: "auto")';
  const runtime = cliRuntime(userDataDir, () => [], {
    runner: async (_bin, argv) => ({ stdout: argv[0] === '--help' ? help : stdout, stderr: '', code: 0 }),
  });
  const binding = await runtime.connect('anthropic', executable);
  const observation = (answer: Record<string, unknown>) => ({
    bindingId: binding.bindingId, observedAt: NOW().toISOString(), models: {}, ...answer,
  });

  assert.deepEqual(await runtime.observe(binding), observation({ state: 'signed_in', billing: 'subscription' }));
  stdout = JSON.stringify({ loggedIn: true, authMethod: 'api_key', email: 'person@example.com' });
  assert.deepEqual(await runtime.observe(binding), observation({ state: 'signed_in', billing: 'api' }));
  stdout = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone-else@example.com' });
  assert.deepEqual(await runtime.observe(binding), observation({
    state: 'signed_out', billing: 'unknown', reason: 'The official client is signed in to another account.',
  }));
  stdout = '{"loggedIn":false}';
  assert.deepEqual(await runtime.observe(binding), observation({
    state: 'signed_out', billing: 'unknown', reason: 'The official client reports no signed-in account.',
  }));
  stdout = '{"loggedIn":true,"authMethod":"claude.ai"}';
  assert.deepEqual(await runtime.observe(binding), observation({
    state: 'unreachable', billing: 'unknown', reason: 'The official client did not report its account.',
  }));
  stdout = CLAUDE_SIGNED_IN;
  help = '--permission-mode <mode>  (choices: "default")';
  assert.deepEqual(await runtime.observe(binding), observation({
    state: 'unreachable', billing: 'unknown', reason: 'The official client does not offer auto mode; update it.',
  }));
  // An account a turn could not use answers that first, as a turn's preflight refuses it before reading the help.
  stdout = JSON.stringify({ loggedIn: true, authMethod: 'api_key', email: 'person@example.com' });
  assert.deepEqual(await runtime.observe(binding), observation({ state: 'signed_in', billing: 'api' }));
});

test('a client whose environment could select API billing is never asked, and is refused by name', async (t) => {
  const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-production-cli-api-env-', 'offline-claude');
  const identity = await resolveExecutableIdentity(executable);
  const binding: ClientBinding = {
    method: 'official_client', providerId: 'anthropic', accountId: 'person@example.com', bindingId: 'unused',
    executable: identity, createdAt: NOW().toISOString(),
  };
  let invoked = false;
  const runtime = cliRuntime(userDataDir, () => [binding], {
    runner: async () => { invoked = true; return { stdout: CLAUDE_SIGNED_IN, stderr: '', code: 0 }; },
    environment: { ANTHROPIC_API_KEY: 'must-fail-closed' },
  });
  const named = /inherited ANTHROPIC_API_KEY could select API billing/;
  await assert.rejects(runtime.connect('anthropic', executable), named);
  const observed = await runtime.observe(binding);
  assert.equal(observed.state, 'unreachable');
  assert.match(observed.reason ?? '', named);
  assert.equal(invoked, false);
});

const chatgpt = (email: string) => ({ type: 'chatgpt', email, planType: 'plus' });

async function codexAccountRuntime(prefix: string, t: TestContext, script?: string) {
  const { userDataDir, executable } = await offlineExecutable(t, prefix, 'offline-codex', script);
  // Each app-server session records the control methods it served, in order.
  const state: { account: unknown; sessions: string[][] } = { account: null, sessions: [] };
  const exchange: CodexControlExchange = () => {
    const methods: string[] = [];
    state.sessions.push(methods);
    return {
      request: async (method, params) => {
        methods.push(method);
        if (method === 'account/read' && params?.refreshToken === false) {
          return { account: state.account, requiresOpenaiAuth: true };
        }
        if (method === 'account/rateLimits/read' && params === null) {
          return {
            accountId: 'backend-account', ordinaryUsageAllowed: true,
            rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 18 }, secondary: null },
          };
        }
        throw new Error('unexpected control request');
      },
      close: () => {},
    };
  };
  let saved: AccountBindingRecord[] = [];
  const runtime = cliRuntime(userDataDir, () => saved, {
    runner: async () => ({ stdout: 'offline-codex 1.0\n', stderr: '', code: 0 }), exchange,
  });
  const connect = async () => {
    const binding = await runtime.connect('openai', executable);
    saved = [binding];
    return binding;
  };
  const resolve = async (binding: AccountBindingRecord, resolved = target(binding)) =>
    runtime.endpointResolver.resolve(resolved, context(await workspaceInside(userDataDir)));
  return { state, runtime, connect, resolve, executable };
}

test('a Codex ChatGPT login binds to the email account/read reports and becomes dispatchable', async (t) => {
  const { state, runtime, connect, resolve } = await codexAccountRuntime('native-ai-production-cli-codex-', t);
  state.account = chatgpt('person@example.com');
  const binding = await connect();
  assert.equal(binding.accountId, 'person@example.com');
  assert.deepEqual(await runtime.observe(binding as ClientBinding), {
    bindingId: binding.bindingId, observedAt: NOW().toISOString(), billing: 'subscription', state: 'signed_in',
    models: {},
  });
  const adapter = await resolve(binding) as NativeAdapter;
  assert.equal('status' in adapter, false, JSON.stringify(adapter));
  assert.equal(adapter.transportId, 'official_client');
  const identity = await adapter.identify();
  assert.equal(identity.evidence, 'control_observed');
  // Connecting reads the account; a check reads it and then the model picker on the same session; nothing else runs.
  assert.deepEqual(state.sessions, [['account/read'], ['account/read', 'model/list']]);
});

test('an observation reads account and models on one session', async (t) => {
  const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-codex-one-session-', 'codex');
  const binding: ClientBinding = {
    method: 'official_client', providerId: 'openai', accountId: 'a@example.com', bindingId: 'b',
    executable: await resolveExecutableIdentity(executable), createdAt: NOW().toISOString(),
  };
  // Each app-server loads the login current at its start; here the login changes after the first one.
  const observe = async (logins: string[]) => {
    const sessions: string[][] = [];
    const exchange: CodexControlExchange = () => {
      const login = logins[Math.min(sessions.length, logins.length - 1)]!;
      const methods: string[] = [];
      sessions.push(methods);
      return {
        request: async (method) => {
          methods.push(method);
          if (method === 'account/read') return { account: chatgpt(login), requiresOpenaiAuth: true };
          if (method === 'model/list') {
            return { data: [{ model: `model-for-${login[0]}`, supportedReasoningEfforts: [] }], nextCursor: null };
          }
          throw new Error(`unexpected ${method}`);
        },
        close: () => {},
      };
    };
    const runtime = cliRuntime(userDataDir, () => [binding], {
      runner: async () => { throw new Error('Codex checks run no CLI command'); }, exchange,
    });
    return { sessions, observation: await runtime.observe(binding) };
  };
  const matched = await observe(['a@example.com', 'b@example.com']);
  assert.deepEqual(matched.sessions, [['account/read', 'model/list']]);
  assert.deepEqual(matched.observation.models, { coding_agent: [{ model: 'model-for-a', efforts: [] }] });
  const other = await observe(['b@example.com', 'a@example.com']);
  assert.deepEqual(other.sessions, [['account/read']], 'models are read only on a session whose account matched');
  assert.equal(other.observation.state, 'signed_out');
  assert.deepEqual(other.observation.models, {});
});

test('a Codex check through its own app-server starts it once and lists the login\'s models', async (t) => {
  const { userDataDir, executable } = await fakeClientIn(t, 'codex', {
    account: 'person@example.com', models: [{ model: 'gpt-5.6-sol', efforts: ['low', 'high'] }],
  });
  let saved: AccountBindingRecord[] = [];
  const runtime = cliRuntime(userDataDir, () => saved, { runner: runCli });
  const binding = await runtime.connect('openai', executable) as ClientBinding;
  saved = [binding];
  await rm(`${executable}.starts`);
  const observation = await runtime.observe(binding);
  assert.equal(observation.state, 'signed_in');
  assert.deepEqual(observation.models, { coding_agent: [{ model: 'gpt-5.6-sol', efforts: ['low', 'high'] }] });
  assert.equal(await readFile(`${executable}.starts`, 'utf8'), '1');
});

test('a resolved Codex adapter reads usage on the same app-server that just reported the bound email', async (t) => {
  const { state, connect, resolve } = await codexAccountRuntime('native-ai-production-cli-codex-usage-', t);
  state.account = chatgpt('person@example.com');
  const adapter = await resolve(await connect()) as NativeAdapter;
  state.sessions.length = 0;
  const usage = await observeSubscriptionResources(adapter);
  assert.equal(usage.status, 'supported');
  if (usage.status === 'supported') assert.equal(usage.value.windows[0]?.usedPercent, 18);
  assert.deepEqual(state.sessions, [['account/read', 'account/rateLimits/read']]);

  state.account = chatgpt('someone-else@example.com');
  state.sessions.length = 0;
  assert.equal((await observeSubscriptionResources(adapter)).status, 'failed');
  assert.deepEqual(state.sessions, [['account/read']]);
});

test('a target served by another provider\'s or another method\'s binding opens no client', async (t) => {
  const { state, connect, resolve } = await codexAccountRuntime('native-ai-production-cli-codex-mismatch-', t);
  state.account = chatgpt('person@example.com');
  const binding = await connect();
  const mismatch = { status: 'failed', operation: 'open', detail: 'the account binding does not match the target' };
  const other = target(binding);
  assert.deepEqual(await resolve(binding, { ...other, key: { ...other.key, providerId: 'anthropic' } }), mismatch);
  assert.deepEqual(await resolve(binding, { ...other, key: { ...other.key, nativeModeId: 'chat' } }), mismatch);
});

test('a Codex binding refuses dispatch when account/read reports another email, API billing, or no login', async (t) => {
  const { state, runtime, connect, resolve } = await codexAccountRuntime('native-ai-production-cli-codex-changed-', t);
  state.account = chatgpt('person@example.com');
  const binding = await connect();
  state.sessions.length = 0;

  state.account = chatgpt('someone-else@example.com');
  const adapter = await resolve(binding) as NativeAdapter;
  assert.deepEqual(state.sessions, [], 'resolution reads no account');
  assert.equal((await runtime.observe(binding as ClientBinding)).state, 'signed_out');
  for (const account of [chatgpt('someone-else@example.com'), null, { type: 'apiKey' }]) {
    state.account = account;
    await assert.rejects(adapter.preflight!('pending-first-turn', turnRequest()),
      (error) => error instanceof NativeAccountUnusableError && error.answer.state !== 'signed_in',
      JSON.stringify(account));
  }
  assert.equal(state.sessions.length, 4, 'the check and each preflight read the account once');
  // A signed-out Codex connects nothing; once signed in, it connects as the account it reports.
  state.account = null;
  await assert.rejects(connect(), /reports no signed-in account/);
});

test('a pinned target resolves to an adapter of exactly that target, whose turns run its model and effort',
  async (t) => {
    // The client writes the arguments it was run with, one to a line, beside itself.
    const { state, connect, resolve, executable } = await codexAccountRuntime('native-ai-production-cli-codex-pins-',
      t, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$0.argv"\n');
    state.account = chatgpt('person@example.com');
    const binding = await connect();
    const pinned = target(binding, 'gpt-5.5', 'high');
    const adapter = await resolve(binding, pinned) as NativeAdapter;
    assert.deepEqual(adapter.target, pinned);

    const request = turnRequest();
    const turn: RecordedTurn = {
      attemptId: request.attemptId, request, sendStartedAt: NOW().toISOString(),
      state: { delivery: 'unknown', turn: 'not_started', artifact: 'not_expected' },
    };
    await adapter.preflight!(PENDING_NATIVE_LOCATOR, request);
    await adapter.submit(PENDING_NATIVE_LOCATOR, turn);
    for (let polls = 0; (await adapter.observe(PENDING_NATIVE_LOCATOR, turn)).state.turn === 'running'; polls += 1) {
      assert.ok(polls < 500, 'the client run ends');
      await sleep(10);
    }
    const argv = (await readFile(`${executable}.argv`, 'utf8')).split('\n');
    const effort = argv.indexOf('model_reasoning_effort="high"');
    assert.deepEqual(argv.slice(effort - 1, effort + 3),
      ['-c', 'model_reasoning_effort="high"', '-c', 'model="gpt-5.5"']);
  });

test('a turn is read through the adapter the runtime builds after a sleep dropped the one that sent it, while its ' +
  'client runs and once it ends', async (t) => {
  // The client's turn says it started beside the client, runs until the test writes `finish` there, then prints its
  // thread and its completion; it stops once its folder is removed after the test.
  const { state, connect, resolve, executable } = await codexAccountRuntime('native-ai-production-cli-sleep-', t, [
    '#!/bin/sh', '[ "$1" = exec ] || exit 0', ': > "$0.started"',
    'while [ -e "$0" ] && [ ! -e "$0.finish" ]; do sleep 0.02; done',
    `printf '%s\\n' '{"thread_id":"thread-slept"}' '{"type":"turn.completed"}'`, '',
  ].join('\n'));
  state.account = chatgpt('person@example.com');
  const binding = await connect();
  const request = turnRequest('attempt-slept');
  const turn: RecordedTurn = {
    attemptId: request.attemptId, request, sendStartedAt: NOW().toISOString(),
    state: { delivery: 'unknown', turn: 'not_started', artifact: 'not_expected' },
  };
  const beforeSleep = await resolve(binding) as NativeAdapter;
  await beforeSleep.preflight!(PENDING_NATIVE_LOCATOR, request);
  const sent = { ...turn, state: (await beforeSleep.submit(PENDING_NATIVE_LOCATOR, turn)).state };
  for (let polls = 0; !(await readFile(`${executable}.started`).then(() => true, () => false)); polls++) {
    assert.ok(polls < 500, 'the client started its turn');
    await sleep(10);
  }

  const afterResume = await resolve(binding) as NativeAdapter;
  assert.notEqual(afterResume, beforeSleep);
  assert.equal((await afterResume.observe(PENDING_NATIVE_LOCATOR, sent)).state.turn, 'running');
  await writeFile(`${executable}.finish`, '');
  let observed = await afterResume.observe(PENDING_NATIVE_LOCATOR, sent);
  for (let polls = 0; observed.state.turn === 'running'; polls++) {
    assert.ok(polls < 500, 'the client run ends');
    await sleep(10);
    observed = await afterResume.observe(PENDING_NATIVE_LOCATOR, sent);
  }
  assert.deepEqual([observed.state.delivery, observed.state.turn, observed.boundLocator],
    ['acknowledged', 'completed', 'thread-slept']);
});

test('an official client billed through the API resolves, and its preflight refuses it with that answer', async (t) => {
  const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-production-cli-billing-', 'offline-claude');
  let authMethod = 'claude.ai';
  let saved: AccountBindingRecord[] = [];
  const runtime = cliRuntime(userDataDir, () => saved, {
    runner: async () => ({
      stdout: JSON.stringify({ loggedIn: true, authMethod, email: 'person@example.com' }), stderr: '', code: 0,
    }),
  });
  const binding = await runtime.connect('anthropic', executable);
  saved = [binding];
  authMethod = 'api_key';
  const workspace = context(await workspaceInside(userDataDir));
  const adapter = await runtime.endpointResolver.resolve(target(binding), workspace) as NativeAdapter;
  await assert.rejects(adapter.preflight!('pending-first-turn', turnRequest()), (error) =>
    error instanceof NativeAccountUnusableError &&
    isDeepStrictEqual(error.answer, { state: 'signed_in', billing: 'api' }));
  saved = [];
  assert.deepEqual(await runtime.endpointResolver.resolve(target(binding), workspace), {
    status: 'unknown', operation: 'open', detail: 'no saved account binding is the one this target names',
  });
});

test('a session\'s client runs the executable its binding names at each turn, and a replaced one never', async (t) => {
  // Each copy of the client lists auto mode in its help, as a client a turn may run in does.
  const client = (version: string) =>
    `#!/bin/sh\n[ "$1" = --help ] && echo '--permission-mode <mode>  (choices: "auto")'\necho 'offline-claude ${version}'\n`;
  const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-production-cli-', 'offline-claude',
    client('1.0'));
  const launched: string[] = [];
  let saved: AccountBindingRecord[] = [];
  const runtime = cliRuntime(userDataDir, () => saved, {
    runner: async (bin) => {
      launched.push(bin);
      return { stdout: CLAUDE_SIGNED_IN, stderr: '', code: 0 };
    },
  });
  const binding = await runtime.connect('anthropic', executable) as ClientBinding;
  saved = [binding];
  const adapter = await runtime.endpointResolver.resolve(target(binding), context(await workspaceInside(userDataDir)));
  assert.equal('status' in adapter, false);
  // Connecting the same account through another copy of the client saves its binding again, under the same id.
  const moved = join(userDataDir, 'moved-claude');
  await writeFile(moved, client('1.1'), { mode: 0o700 });
  const reconnected = await runtime.connect('anthropic', moved) as ClientBinding;
  assert.equal(reconnected.bindingId, binding.bindingId);
  saved = [reconnected];
  launched.length = 0;
  await (adapter as NativeAdapter).preflight!('pending-first-turn', turnRequest());
  assert.deepEqual(launched, [reconnected.executable.path], 'the turn runs the client the binding names now');

  await writeFile(moved, '#!/bin/sh\nprintf "changed\\n"\n', { mode: 0o700 });
  await assert.rejects((adapter as NativeAdapter).preflight!('pending-first-turn', turnRequest()), /hash changed/);
  assert.deepEqual(launched, [reconnected.executable.path], 'a replaced client is never launched');
  await assert.rejects(runtime.observe(reconnected), /hash changed/);
  await rm(moved);
  await assert.rejects(runtime.observe(reconnected));
});

test('a client that replaces itself while connect runs it is pinned to the file it left, not the one it replaced',
  async (t) => {
    // agy renamed itself aside and wrote its update the second the app first ran it (2026-12-02).
    const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-self-update-', 'agy',
      '#!/bin/sh\necho old\n');
    let updated = false;
    const runtime = cliRuntime(userDataDir, () => [], {
      signingTeam: async () => undefined,
      runner: async (_bin, argv) => {
        if (!updated) {
          updated = true;
          await writeFile(executable, '#!/bin/sh\necho new\n', { mode: 0o700 });
        }
        return { stdout: argv[0] === '--help' ? AUTO_HELP : CLAUDE_SIGNED_IN, stderr: '', code: 0 };
      },
    });
    const binding = await runtime.connect('anthropic', executable) as ClientBinding;
    assert.equal(updated, true);
    assert.equal(binding.executable.sha256, (await resolveExecutableIdentity(executable)).sha256);
    const observed = await runtime.observe(binding);
    assert.equal(observed.state, 'signed_in');
  });

test('a signed client\'s own update in place keeps its pin; another team\'s file, or an unsigned one, does not',
  async (t) => {
    // Each file prints its help, as a client a turn may run in does, and names the team that signed it, if any.
    const client = (signature: string) => `#!/bin/sh\n# ${signature}\n[ "$1" = --help ] && echo '${AUTO_HELP}'\n`;
    const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-signed-update-', 'agy',
      client('team:EQHXZ8M8AV v1'));
    const launched: string[] = [];
    let saved: AccountBindingRecord[] = [];
    // The signing team each file carries, as `codesign` reads it: none for a file that names none.
    const signingTeam = async (path: string) => /# team:(\w+)/.exec(await readFile(path, 'utf8'))?.[1];
    const runtime = cliRuntime(userDataDir, () => saved, {
      signingTeam,
      runner: async (bin, argv) => {
        launched.push(bin);
        return { stdout: argv[0] === '--help' ? AUTO_HELP : CLAUDE_SIGNED_IN, stderr: '', code: 0 };
      },
    });
    const binding = await runtime.connect('anthropic', executable) as ClientBinding;
    assert.equal(binding.executable.teamId, 'EQHXZ8M8AV');
    saved = [binding];
    const adapter = await runtime.endpointResolver.resolve(target(binding), context(await workspaceInside(userDataDir)));
    assert.equal('status' in adapter, false);

    await writeFile(executable, client('team:EQHXZ8M8AV v2'), { mode: 0o700 });
    assert.equal((await runtime.observe(binding)).state, 'signed_in', 'the client\'s own signed update is the client');
    launched.length = 0;
    await (adapter as NativeAdapter).preflight!('pending-first-turn', turnRequest());
    assert.deepEqual(launched, [binding.executable.path]);

    for (const replaced of ['team:OTHERTEAM1 v3', 'unsigned v4']) {
      await writeFile(executable, client(replaced), { mode: 0o700 });
      await assert.rejects(runtime.observe(binding), /hash changed/);
      launched.length = 0;
      await assert.rejects((adapter as NativeAdapter).preflight!('pending-first-turn', turnRequest()), /hash changed/);
      assert.deepEqual(launched, [], 'a file another team signed, or no one, is never launched');
    }
  });

test('codesign\'s description names a signing team only where the file has one', () => {
  // `codesign -dv` on agy 1.5.22 and on a platform binary (2026-12-02).
  assert.equal(signingTeamOf('Identifier=cli\nFormat=Mach-O thin (arm64)\nTeamIdentifier=EQHXZ8M8AV\n'), 'EQHXZ8M8AV');
  assert.equal(signingTeamOf('Identifier=com.apple.ls\nTeamIdentifier=not set\n'), undefined);
  assert.equal(signingTeamOf('/tmp/x: code object is not signed at all\n'), undefined);
});

test('a signing team counts only for a signature that chains to Apple; a self-signed or failing one names none', async () => {
  const calls: string[][] = [];
  const description = 'Identifier=cli\nTeamIdentifier=EQHXZ8M8AV\n';
  const team = codesignTeamWith(async (args) => {
    calls.push(args);
    return { stderr: description };
  });
  assert.equal(await team('/opt/agy'), 'EQHXZ8M8AV');
  // A self-signed certificate can claim any team in its subject; only Apple's chain (Developer ID) says it holds it.
  assert.deepEqual(calls[0], ['--verify', '--strict', '-R=anchor apple generic', '/opt/agy']);
  assert.deepEqual(calls[1], ['-dv', '/opt/agy']);

  calls.length = 0;
  const refused = codesignTeamWith(async (args) => {
    calls.push(args);
    if (args[0] === '--verify') throw new Error('test-requirement: code failed to satisfy specified code requirement(s)');
    return { stderr: description };
  });
  assert.equal(await refused('/opt/agy'), undefined);
  assert.equal(calls.length, 1, 'a signature that fails its check is never described');
});

test('executable identity resolution fails closed on a non-regular file before hashing it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-production-cli-nonregular-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A directory is absolute, searchable (X_OK), and openable, so it clears every check
  // ahead of the isFile() guard; only the fail-closed guard rejects it with this exact
  // message. Without the guard it would instead fail incidentally (EISDIR) inside the hash loop.
  await assert.rejects(
    () => resolveExecutableIdentity(dir),
    /selected executable is not a regular file/,
  );
});

test('Codex is observed offering exactly the models its picker lists, with each model\'s own efforts', async (t) => {
  const { userDataDir, executable } = await offlineExecutable(t, 'native-ai-codex-models-', 'codex');
  const identity = await resolveExecutableIdentity(executable);
  const binding: ClientBinding = {
    method: 'official_client', providerId: 'openai', accountId: 'person@example.com', bindingId: 'unused',
    executable: identity, createdAt: NOW().toISOString(),
  };
  const observe = async (models: unknown) => {
    const methods: string[] = [];
    const exchange: CodexControlExchange = () => ({
      request: async (method) => {
        methods.push(method);
        if (method === 'account/read') {
          return { account: { type: 'chatgpt', email: 'person@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
        }
        if (method === 'model/list' && models instanceof Error) throw models;
        if (method === 'model/list') return models;
        throw new Error(`unexpected ${method}`);
      },
      close: () => {},
    });
    const runtime = cliRuntime(userDataDir, () => [binding], {
      runner: async () => { throw new Error('Codex checks run no CLI command'); }, exchange,
    });
    return { methods, observation: await runtime.observe(binding) };
  };
  const effort = (reasoningEffort: string) => ({ reasoningEffort, description: '' });
  const listed = await observe({ data: [
    { model: 'gpt-5.6-sol', hidden: false, supportedReasoningEfforts: [effort('low'), effort('high')] },
    { model: 'gpt-5.5', hidden: false, supportedReasoningEfforts: [] },
    { model: 'internal-preview', hidden: true, supportedReasoningEfforts: [effort('low')] },
  ], nextCursor: null });
  assert.deepEqual(listed.observation.models, {
    coding_agent: [{ model: 'gpt-5.6-sol', efforts: ['low', 'high'] }, { model: 'gpt-5.5', efforts: [] }],
  });
  assert.ok(listed.methods.includes('model/list'));
  for (const failed of [new Error('model/list unsupported'), { data: [{ model: 'gpt 5', supportedReasoningEfforts: [] }] }]) {
    assert.deepEqual((await observe(failed)).observation.models, {},
      'an unread or malformed list offers no model, never a guessed one');
  }
});

test('composite providers route each target to its family\'s transport, and each account to its owner', async () => {
  const bridgeResult = { status: 'ready' as const, operation: 'open' as const, detail: 'bridge-sentinel' };
  const cliResult = { status: 'ready' as const, operation: 'open' as const, detail: 'cli-sentinel' };
  const bridgeReleases: string[] = [];
  const observed: string[] = [];
  const answer = (owner: string) => async (binding: AccountBindingRecord) => {
    observed.push(`${owner}:${binding.bindingId}`);
    return { bindingId: binding.bindingId, observedAt: NOW().toISOString(), state: 'signed_in' as const, models: {} };
  };
  const composed = createProductionProviders({
    endpointResolver: {
      resolve: async () => bridgeResult,
      releaseSession: async ({ targetId }: { targetId: string }) => { bridgeReleases.push(targetId); },
    },
    observe: answer('extension'),
    identifyAccounts: async () => [],
  } as unknown as ProductionBridgeRuntime, {
    endpointResolver: { resolve: async () => cliResult },
    observe: answer('client'),
    connect: async () => { throw new Error('unused'); },
  } as never);
  const resolution = context('/tmp');
  const targetOf = (providerId: string, nativeModeId: string) => ({
    targetId: `${providerId}/${nativeModeId}`, surfaceId: `${providerId}/${nativeModeId}`,
    key: {
      providerId, accountBindingId: `account:${providerId}`, nativeModeId,
      modelId: 'provider_default', effortId: 'provider_default',
    },
  });

  // official-client family (anthropic/coding_agent) dispatches to the CLI transport.
  assert.deepEqual(await composed.endpointResolver.resolve(targetOf('anthropic', 'coding_agent'), resolution),
    cliResult);
  // browser family (anthropic/cowork) dispatches to the bridge transport.
  assert.deepEqual(await composed.endpointResolver.resolve(targetOf('anthropic', 'cowork'), resolution), bridgeResult);
  // unsupported family (google/spark) is neither transport; the composite fails closed.
  assert.deepEqual(await composed.endpointResolver.resolve(targetOf('google', 'spark'), resolution), {
    status: 'unsupported', operation: 'open',
    detail: 'no production adapter family is registered for google/spark',
  });
  // unknown provider has no manifest family; the composite fails closed.
  assert.deepEqual(await composed.endpointResolver.resolve(targetOf('nonexistent', 'chat'), resolution), {
    status: 'unsupported', operation: 'open',
    detail: 'no production adapter family is registered for nonexistent/chat',
  });

  // Releasing a closed session reaches only its own family's transport, and only one that holds per-session state.
  const families = [
    ['anthropic', 'cowork'], ['anthropic', 'coding_agent'], ['google', 'spark'], ['nonexistent', 'chat'],
  ];
  for (const [providerId, nativeModeId] of families) {
    await composed.endpointResolver.releaseSession!(targetOf(providerId!, nativeModeId!), resolution);
  }
  assert.deepEqual(bridgeReleases, ['anthropic/cowork']);

  // Each account is asked of its own owner: the extension for a browser account, the client for an official client.
  const createdAt = NOW().toISOString();
  await composed.accountObserver.observe({
    method: 'browser', providerId: 'openai', browserProfileId: 'profile-1', accountId: 'a', bindingId: 'browser:a',
    createdAt,
  });
  await composed.accountObserver.observe({
    method: 'official_client', providerId: 'openai', accountId: 'a', bindingId: 'client:a', createdAt,
    executable: { path: '/usr/local/bin/codex', sha256: 'a'.repeat(64) },
  });
  assert.deepEqual(observed, ['extension:browser:a', 'client:client:a']);
});
