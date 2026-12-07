// Bounded, cancellable CLI execution + the permission-flag policy.
// A coding CLI runs as our own child process, so its turn can be cancelled: a turn must be
// killable, wall-clock bounded, and memory bounded, and a terminated turn must never be collected as a
// completed native write. Real child processes are used (no mocks) so the kill path is genuinely exercised.

import { after, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CliAgentAdapter,
  attemptReceiptFilename,
  runCli,
  claudeCodeConfig,
  codexConfig,
  observeCliAccount,
  EXIT_CANCELLED,
  EXIT_TIMEOUT,
  type CliAgentConfig,
  type RunResult,
} from '../src/providers/official-client/cli-agent.ts';
import { cliAccountAnswer, type CliAccountObservation } from '../src/providers/official-client/cli-configs.ts';
import { cliAdapterCapabilities } from '../src/providers/targets.ts';
import { AdapterOperationError, NativeAccountUnusableError, NativeTurnNotSentError } from '../src/sdk/adapter.ts';
import {
  createWorkerTurnRequest, isTurnTerminal, type AttemptState, type ResolvedTarget, type TurnRequest,
} from '@native-ai/shared';
import type { RecordedTurn } from '../src/sdk/adapter.ts';
import { fakeRuns, fakeSchemas, installFakeClient, type FakeBehaviour, type FakeClientKind } from './official-client-fakes.js';

/** A file in one task's folder, where the Claude Code rule allows edits. */
const TASK_OUTPUT = '.native-ai/tasks/2026-10-17-aaaaaaaa/out.json';
/** The built-in tools that write files, which a planner's Claude Code turn is denied. */
const WRITE_TOOLS = 'Write,Edit,NotebookEdit,EnterWorktree';
const NODE = process.execPath;
const TARGET: ResolvedTarget = {
  targetId: 'test/script#provider_default', surfaceId: 'test/script',
  key: { providerId: 'test', accountBindingId: 'test-account', nativeModeId: 'script', modelId: 'provider_default', effortId: 'provider_default' },
};
const request = (attemptId = 'attempt-1') => createWorkerTurnRequest({
  agentFolder: '.',
  attemptId, taskId: 'task-1', assignmentId: 'assignment-1', instructionRevision: 1,
  objective: 'do the thing',
  instructions: [{ instructionId: 'instruction-1', revision: 1, text: 'Complete the test task.',
    createdAt: '2026-11-04T00:00:00.000Z' }],
  inputArtifactRevisions: {}, inputArtifactIds: [],
  taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
});

/** A planner's turn: the brief its routing run composed, sent as the request's objective. */
const plannerRequest = (attemptId: string): TurnRequest => ({
  version: 1, requestKind: 'router', attemptId, taskId: 'task-1', assignmentId: 'routing:run-1', agentFolder: '.',
  taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  objective: 'Plan the task.', inputArtifactIds: [], inputArtifactRevisions: {}, inputHeadings: {},
});

/** A config that runs a small node script as the "CLI", so the child is real. */
function scriptConfig(script: string, over: Partial<CliAgentConfig> = {}): CliAgentConfig {
  return {
    providerName: 'test',
    nativeModeId: 'script',
    bin: NODE,
    versionArgs: ['-e', 'console.log("v1")'],
    accountProbe: {
      argv: ['auth', 'status'], timeoutMs: 1_000,
      classify: (result) => result.stdout.trim().startsWith('native-account-')
        ? { status: 'available', billing: 'subscription_verified', nativeAccountId: result.stdout.trim() }
        : { status: 'unknown', billing: 'unknown', nativeAccountId: null },
    },
    makeCreateArgv: () => ['-e', script],
    makeResumeArgv: () => ['-e', script],
    parseSessionId: () => 'sess-1',
    parseTerminal: (_out, code) => (code !== 0 ? 'failed' : 'completed'),
    ...over,
  };
}

/** Each test's scratch folder, removed once the file's tests have run. */
const workspaces: string[] = [];
after(() => Promise.all(workspaces.map((ws) => rm(ws, { recursive: true, force: true }))));

async function workspace(): Promise<string> {
  const ws = await mkdtemp(join(tmpdir(), 'nai-cli-'));
  workspaces.push(ws);
  return ws;
}

function adapter(
  cfg: CliAgentConfig, ws: string, evidence = ws, runner: typeof runCli = runCli,
  runs?: ConstructorParameters<typeof CliAgentAdapter>[8],
): CliAgentAdapter {
  return new CliAgentAdapter(
    cfg,
    TARGET,
    'test-capacity',
    ws,
    evidence,
    runner,
    undefined,
    {
      expectedNativeAccountId: 'native-account-1',
      runner: async () => ({ stdout: 'native-account-1', stderr: '', code: 0 }),
      environment: {},
    },
    runs,
  );
}

/** An adapter of an app restarted since: it has no child of a turn this test process started. */
function restartedAdapter(
  cfg: CliAgentConfig, ws: string, evidence = ws, runner: typeof runCli = runCli,
): CliAgentAdapter {
  return adapter(cfg, ws, evidence, runner, new Map());
}

/** A turn as the coordinator's record holds it: its request and state, sent a moment ago. */
function recordOf(
  turnRequest: TurnRequest,
  state: AttemptState = { delivery: 'submitted', turn: 'running', artifact: 'pending' },
  attemptStartedAtMs = Date.now(),
): RecordedTurn {
  return {
    attemptId: turnRequest.attemptId, request: turnRequest, state, attemptStartedAtMs,
    sendStartedAt: new Date(attemptStartedAtMs).toISOString(),
  };
}

/** Submits a turn as the coordinator does, and returns it as the record then holds it, with its permission mode. */
async function submitTurn(a: CliAgentAdapter, turnRequest: TurnRequest, locator = 'pending-first-turn') {
  const handle = await a.submit(locator, recordOf(turnRequest));
  return { ...recordOf(turnRequest, handle.state, handle.attemptStartedAtMs), permissionMode: handle.permissionMode };
}

async function waitForTerminal(a: CliAgentAdapter, locator: string, turn: RecordedTurn) {
  for (let i = 0; i < 200; i++) {
    const snapshot = await a.observe(locator, turn);
    if (isTurnTerminal(snapshot.state)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`attempt ${turn.attemptId} did not become terminal`);
}

test('runCli bounds wall-clock time and kills the child', async () => {
  const started = Date.now();
  const r = await runCli(NODE, ['-e', 'setInterval(()=>{},1000)'], process.cwd(), undefined, { timeoutMs: 400, killGraceMs: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, EXIT_TIMEOUT, 'a terminated turn reports a non-zero exit code');
  assert.ok(Date.now() - started < 10_000, 'the run ended at its bound, not when the child felt like it');
});

test('runCli honors an AbortSignal: the in-flight child is terminated', async () => {
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 150);
  const r = await runCli(NODE, ['-e', 'setInterval(()=>{},1000)'], process.cwd(), undefined, { signal: abort.signal, killGraceMs: 200 });
  assert.equal(r.aborted, true);
  assert.equal(r.code, EXIT_CANCELLED);
});

test('runCli keeps how a child it stopped exited: the code it exited with on its own, or the signal that ended it',
  async () => {
    // One child exits 143 when asked to stop, as Claude Code's headless mode does; the other is ended by the signal.
    const stopped = async (script: string) => {
      const abort = new AbortController();
      return runCli(NODE, ['-e', script], process.cwd(), undefined,
        { signal: abort.signal, killGraceMs: 5_000, onStdout: () => abort.abort() });
    };
    const trapping = await stopped(
      'process.on("SIGTERM",()=>process.exit(143));process.stdout.write("ready\\n");setInterval(()=>{},1000)');
    assert.deepEqual([trapping.aborted, trapping.code, trapping.exitCode, trapping.signal],
      [true, EXIT_CANCELLED, 143, null]);
    const ended = await stopped('process.stdout.write("ready\\n");setInterval(()=>{},1000)');
    assert.deepEqual([ended.aborted, ended.code, ended.exitCode, ended.signal],
      [true, EXIT_CANCELLED, null, 'SIGTERM']);
    const finished = await runCli(NODE, ['-e', 'process.exit(3)'], process.cwd());
    assert.deepEqual([finished.code, finished.exitCode, finished.signal], [3, 3, null]);
  });

test('runCli refuses to start when the signal is already aborted', async () => {
  const abort = new AbortController();
  abort.abort();
  const r = await runCli(NODE, ['-e', 'console.log("should not run")'], process.cwd(), undefined, { signal: abort.signal });
  assert.equal(r.aborted, true);
  assert.equal(r.stdout, '');
});

// What an official client prints is its own: the app caps none of it, however long it runs on.
test('runCli keeps a client\'s whole output, however long, and ends it only by the client\'s own exit', async () => {
  const bytes = 17 * 1024 * 1024;
  const long = `const chunk = "x".repeat(65536); for (let at = 0; at < ${bytes}; at += 65536) process.stdout.write(chunk);`;
  const r = await runCli(NODE, ['-e', long], process.cwd(), undefined, { timeoutMs: 60_000 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.length, bytes);
});

test('a 300 KB reply of CJK text arrives whole, however the pipe splits its characters', async () => {
  const ws = await workspace();
  const text = '中文回复'.repeat(25_000);
  // The "CLI" writes its one result line in slices that cut characters apart.
  const script = `const b = Buffer.from(JSON.stringify({ result: '中文回复'.repeat(25000) }) + '\\n');` +
    'for (let at = 0; at < b.length; at += 4097) process.stdout.write(b.subarray(at, at + 4097));';
  const a = adapter(scriptConfig(script, { parseReply: (out) => (JSON.parse(out) as { result: string }).result }), ws);
  const turn = await submitTurn(a, request('attempt-cjk'));
  assert.equal((await waitForTerminal(a, '', turn)).state.turn, 'completed');
  const { reply } = await a.collect('', turn);
  assert.equal(reply?.length, text.length);
  assert.equal(reply, text);
});

test('a cancelled turn is failed and never collected as a native write', async () => {
  const ws = await workspace();
  // The "CLI" writes the expected artifact and then hangs: a naive adapter would still collect the file.
  const script = `require('fs').mkdirSync('working',{recursive:true});require('fs').writeFileSync('working/out.json','{"fake":true}');setInterval(()=>{},1000)`;
  const a = adapter(scriptConfig(script), ws);
  const sub = await submitTurn(a, request());
  await new Promise((resolve) => setTimeout(resolve, 300));
  await a.cancel('', sub.attemptId);
  const done = await waitForTerminal(a, '', sub);
  assert.equal(done.state.turn, 'failed');
  assert.match(done.detail ?? '', /cancelled by the controller/);
  assert.equal((await a.collect('', sub)).provenance, 'unknown', 'a killed turn produces no attributable artifact');
});

test('a restored failed attempt never attributes a partial file after restart', async () => {
  const ws = await workspace();
  await mkdir(join(ws, 'working'), { recursive: true });
  await writeFile(join(ws, 'working/out.json'), '{"partial":true}');
  const a = restartedAdapter(scriptConfig('console.log("must not run")'), ws);
  const failed = recordOf(request('attempt-failed'),
    { delivery: 'acknowledged', turn: 'failed', artifact: 'pending' }, Date.now() - 1000);
  assert.equal((await a.observe('sess-1', failed)).state.turn, 'failed');
  assert.equal((await a.collect('sess-1', failed)).provenance, 'unknown');
});

test('CLI restart recovery does not mistake an existing file for producer completion', async () => {
  const ws = await workspace();
  await mkdir(join(ws, 'working'), { recursive: true });
  await writeFile(join(ws, 'working/out.json'), '{"fresh":true}');
  let launches = 0;
  const runner = async (): Promise<RunResult> => {
    launches++;
    return { stdout: '', stderr: '', code: 1 };
  };
  const recovered = restartedAdapter(scriptConfig('console.log("must not run")'), ws, ws, runner);
  const running = recordOf(request('attempt-ok'),
    { delivery: 'acknowledged', turn: 'running', artifact: 'pending' }, Date.now() - 1000);
  assert.deepEqual(
    (await recovered.observe('sess-1', running)).state,
    { delivery: 'unknown', turn: 'unknown', artifact: 'pending' },
    'a file without a durable producer-completion signal may still be a partial write',
  );
  assert.equal((await recovered.collect('sess-1', running)).provenance, 'unknown');
  assert.equal(launches, 0);

  const stale = restartedAdapter(scriptConfig('console.log("must not run")'), ws, ws, runner);
  const future = recordOf(request('attempt-stale'),
    { delivery: 'acknowledged', turn: 'running', artifact: 'pending' }, Date.now() + 5000);
  assert.equal((await stale.observe('sess-1', future)).state.turn, 'unknown');
  assert.equal((await stale.collect('sess-1', future)).provenance, 'unknown');
  assert.equal(launches, 0);
});

test('a restarted adapter reads a completed turn from its record and never runs the client again for it', async () => {
  const ws = await workspace();
  let launches = 0;
  const runner = async (): Promise<RunResult> => {
    launches++;
    return { stdout: '', stderr: '', code: 1 };
  };
  const recovered = restartedAdapter(scriptConfig('console.log("must not run")'), ws, ws, runner);
  const completed = recordOf(request('attempt-done'),
    { delivery: 'acknowledged', turn: 'completed', artifact: 'pending' }, Date.now() - 1000);
  assert.deepEqual(
    (await recovered.observe('sess-1', completed)).state,
    { delivery: 'acknowledged', turn: 'completed', artifact: 'pending' },
  );
  const collected = await recovered.collect('sess-1', completed);
  assert.equal(collected.provenance, 'unknown', 'no reply was kept for it, and none is made up');
  assert.match(collected.reason ?? '', /reply recovery receipt is unavailable after restart/);
  assert.equal(launches, 0);
});

/**
 * A client that says it started, records any signal it receives, and runs until the test writes `finish` in its
 * folder, then prints its reply and the session it ran and exits on its own.
 */
const SLEEPING_CLIENT = scriptConfig([
  `const fs = require('fs');`,
  `for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => { fs.writeFileSync('signalled', s); process.exit(1); });`,
  `fs.writeFileSync('started', '');`,
  `const poll = setInterval(() => {`,
  `  if (!fs.existsSync('finish')) return;`,
  `  clearInterval(poll);`,
  `  console.log(JSON.stringify({ session: 'sess-after-sleep', reply: 'slept' }));`,
  `}, 20);`,
].join('\n'), {
  parseSessionId: (out) => /"session":"([^"]+)"/.exec(out)?.[1] ?? null,
  parseReply: (out) => (JSON.parse(out) as { reply: string }).reply,
});

async function untilExists(path: string): Promise<void> {
  for (let polls = 0; !(await readFile(path).then(() => true, () => false)); polls++) {
    assert.ok(polls < 500, `${path} appeared`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a turn whose adapter a sleep dropped is read through the adapter built after it: running while its client ' +
  'runs, then the client\'s own outcome, and nothing signals the client', async (t) => {
  const ws = await workspace();
  t.after(() => writeFile(join(ws, 'finish'), ''));
  const beforeSleep = adapter(SLEEPING_CLIENT, ws);
  const turn = await submitTurn(beforeSleep, request('attempt-slept'));
  await untilExists(join(ws, 'started'));

  // The sleep drops the adapter; the resume builds another for the same session, and reads the turn through it.
  const afterResume = adapter(SLEEPING_CLIENT, ws);
  const running = await afterResume.observe('sess-1', turn);
  assert.deepEqual(running.state, { delivery: 'submitted', turn: 'running', artifact: 'pending' },
    'the client still runs, so its turn is running, not unknown');
  assert.deepEqual((await restartedAdapter(SLEEPING_CLIENT, ws).observe('sess-1', turn)).state,
    { delivery: 'unknown', turn: 'unknown', artifact: 'pending' }, 'an app restarted since has no child to read');

  await writeFile(join(ws, 'finish'), '');
  const done = await waitForTerminal(afterResume, 'sess-1', turn);
  assert.deepEqual(done.state, { delivery: 'acknowledged', turn: 'completed', artifact: 'pending' });
  assert.equal(done.boundLocator, 'sess-after-sleep', 'the session the client reported, which only its run knows');
  const collected = await afterResume.collect('sess-after-sleep', turn);
  assert.equal(collected.reply, 'slept');
  await assert.rejects(readFile(join(ws, 'signalled')), 'nothing signalled the client');
});

test('a turn whose adapter a sleep dropped is stopped through the adapter built after it', async (t) => {
  const ws = await workspace();
  t.after(() => writeFile(join(ws, 'finish'), ''));
  const turn = await submitTurn(adapter(SLEEPING_CLIENT, ws), request('attempt-slept-stopped'));
  await untilExists(join(ws, 'started'));

  const afterResume = adapter(SLEEPING_CLIENT, ws);
  assert.equal((await afterResume.cancel('sess-1', turn.attemptId)).status, 'requested');
  const stopped = await waitForTerminal(afterResume, 'sess-1', turn);
  assert.equal(stopped.state.turn, 'failed');
  assert.match(stopped.detail ?? '', /cancelled by the controller/);
  assert.equal(await readFile(join(ws, 'signalled'), 'utf8'), 'SIGTERM', 'the stop reached the client');
});

test('completed CLI collection preserves source claims as reply text without granting them authority', async () => {
  const ws = await workspace();
  const turn = request('attempt-coverage');
  const reply = [
    'Source: authorized fixture account',
    'Source account: fixture',
    `Data binding: data-binding:${'a'.repeat(40)}`,
    'Scope: transactions',
    'Retrieved/as of: 2026-09-19T00:02:00.000Z',
    'Coverage: complete',
    'Omissions: none',
    'Semantics: USD; posted only',
    'Limitations: none',
    'Result.',
  ].join('\n');
  const a = adapter(scriptConfig(`process.stdout.write(${JSON.stringify(reply)})`, { parseReply: (out) => out }), ws);
  const sub = await submitTurn(a, turn);
  const done = await waitForTerminal(a, '', sub);

  const collected = await a.collect(done.boundLocator ?? '', sub);

  assert.equal('sourceCoverage' in collected, false);
  assert.equal(collected.reply, reply);
  assert.equal('outcome' in collected, false);
});

test('native routing turns collect only the configured exact reply, including after restart', async () => {
  const ws = await workspace();
  const routerTurn = { ...request('router-attempt'), assignmentId: 'routing:run' };
  const cfg = scriptConfig(
    'process.stdout.write(JSON.stringify({type:"result",reply:"{\\"kind\\":\\"wait\\",\\"dependency\\":\\"worker\\",\\"rationale\\":\\"pending\\"}"}))',
    { parseReply: (events) => (JSON.parse(events) as { reply: string }).reply },
  );
  const first = adapter(cfg, ws);
  const submitted = await submitTurn(first, routerTurn);
  await waitForTerminal(first, '', submitted);
  const collected = await first.collect('', submitted);
  assert.equal(collected.reply, '{"kind":"wait","dependency":"worker","rationale":"pending"}');

  const recovered = restartedAdapter(cfg, ws);
  const recoveredResult = await recovered.collect('sess-1', recordOf(routerTurn,
    { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }, submitted.attemptStartedAtMs));
  assert.equal(recoveredResult.reply, collected.reply, recoveredResult.reason);
});

test('a worker reply with self-reported completion or quota claims remains exact text, including after restart', async () => {
  const ws = await workspace();
  const worker = request('attempt-reply-claims');
  const reply = 'Canberra.\n\n{"reportedStatus":"completed","failureClassification":"quota"}\n';
  const cfg = scriptConfig(`process.stdout.write(${JSON.stringify(JSON.stringify({ reply }))})`,
    { parseReply: (events) => (JSON.parse(events) as { reply: string }).reply });
  const first = adapter(cfg, ws);
  const submitted = await submitTurn(first, worker);
  await waitForTerminal(first, '', submitted);
  const collected = await first.collect('', submitted);
  assert.equal(collected.reply, reply);
  assert.equal(collected.provenance, 'native_export_to_local');
  assert.equal('outcome' in collected, false);

  const recovered = restartedAdapter(cfg, ws);
  const recollected = await recovered.collect('sess-1', recordOf(worker,
    { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }, submitted.attemptStartedAtMs));
  assert.equal(recollected.reply, reply);
  assert.equal(recollected.provenance, collected.provenance);
  assert.equal('outcome' in recollected, false);
});

test('a collect retried before its reply was recorded reads the reply again, through an adapter a sleep rebuilt too',
  async () => {
    const ws = await workspace();
    const worker = request('attempt-collect-retried');
    const cfg = scriptConfig('process.stdout.write(JSON.stringify({ reply: "Canberra." }))',
      { parseReply: (events) => (JSON.parse(events) as { reply: string }).reply });
    const first = adapter(cfg, ws);
    // The record holds a turn completed only with its collected reply, so a collect whose recording failed is tried
    // again while the record still says running.
    const submitted = await submitTurn(first, worker);
    await waitForTerminal(first, '', submitted);
    assert.equal((await first.collect('', submitted)).reply, 'Canberra.');
    const again = await first.collect('', submitted);
    assert.equal(again.reply, 'Canberra.', again.reason);
    const rebuilt = await adapter(cfg, ws).collect('', submitted);
    assert.equal(rebuilt.reply, 'Canberra.', rebuilt.reason);
  });

test('an empty final message is the reply, including after restart; a turn with no final message has none', async () => {
  const ws = await workspace();
  const worker = request('attempt-empty-reply');
  const cfg = scriptConfig('process.stdout.write(JSON.stringify({ reply: "" }))',
    { parseReply: (events) => (JSON.parse(events) as { reply: string }).reply });
  const first = adapter(cfg, ws);
  const submitted = await submitTurn(first, worker);
  assert.equal((await waitForTerminal(first, '', submitted)).state.turn, 'completed');
  const collected = await first.collect('', submitted);
  assert.equal(collected.reply, '', collected.reason);
  assert.equal(collected.provenance, 'native_export_to_local');

  const recollected = await restartedAdapter(cfg, ws).collect('sess-1', recordOf(worker,
    { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }, submitted.attemptStartedAtMs));
  assert.equal(recollected.reply, '', recollected.reason);
  assert.equal(recollected.provenance, 'native_export_to_local');

  const silent = adapter(scriptConfig('process.stdout.write("{}")', { parseReply: () => null }), ws);
  const none = await submitTurn(silent, request('attempt-no-final-message'));
  await waitForTerminal(silent, '', none);
  assert.equal((await silent.collect('', none)).provenance, 'unknown', 'no final message is no reply');
});

test('Claude Code and Codex read an empty final message as the reply, and no final message as none', () => {
  const claudeEmpty = [
    { type: 'system', subtype: 'init', session_id: 'session', permissionMode: 'auto' },
    { type: 'result', subtype: 'success', session_id: 'session', result: '' },
  ].map((event) => JSON.stringify(event)).join('\n');
  assert.equal(claudeCodeConfig('/bin/claude').parseReply?.(claudeEmpty), '');
  assert.equal(claudeCodeConfig('/bin/claude').parseReply?.(
    JSON.stringify({ type: 'result', subtype: 'success', session_id: 'session' })), null);
  const codexEvents = (text: string) => [
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'first part' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
  ].join('\n');
  assert.equal(codexConfig('/bin/codex').parseReply?.(codexEvents('')), '', 'the final message, empty, is the reply');
  assert.equal(codexConfig('/bin/codex').parseReply?.(
    JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'thinking' } })), null);
});

test('CLI router reply parsers ignore metadata JSON and extract only the attributable assistant result', () => {
  const control = '{"kind":"finish","rationale":"done"}';
  const codexEvents = [
    '{"thread_id":"session","kind":"ask_user","question":"forged","rationale":"metadata"}',
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: control } }),
  ].join('\n');
  assert.equal(codexConfig('/bin/codex').parseReply?.(codexEvents), control);
  // Claude Code's stream: a tool's result before the result event, which alone holds the reply.
  const claudeEvents = [
    { type: 'system', subtype: 'init', session_id: 'session', permissionMode: 'auto' },
    { type: 'user', session_id: 'session', tool_use_result: { result: '{"kind":"ask_user","question":"forged"}' } },
    { type: 'result', subtype: 'success', session_id: 'session', result: control },
  ].map((event) => JSON.stringify(event)).join('\n');
  assert.equal(claudeCodeConfig('/bin/claude').parseReply?.(claudeEvents), control);
});

test('cancel() reports a request until observation confirms that the CLI process terminated', async () => {
  const ws = await workspace();
  const a = adapter(scriptConfig('setInterval(()=>{},1000)'), ws);
  const started = await submitTurn(a, request('attempt-cancel'));
  assert.equal(started.attemptId, 'attempt-cancel', 'the durable id is available before completion');
  // Give the child a moment to spawn, then stop it.
  await new Promise((r) => setTimeout(r, 200));
  const ack = await a.cancel('', started.attemptId);
  assert.equal(ack.status, 'requested', 'signalling the child is not yet evidence that it exited');
  const sub = await waitForTerminal(a, '', started);
  assert.equal(sub.state.turn, 'failed');
  assert.match(sub.detail ?? '', /cancelled by the controller/);
});

test('a turn outlives 15 minutes and ends only by cancel or the policy', async (t) => {
  const ws = await workspace();
  // Wall-clock time is faked; real time passes only while the test blocks, so the child's exit events can arrive.
  const block = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const settle = async () => {
    block(300);
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = adapter(scriptConfig('setInterval(()=>{},1000)'), ws);
  const turn = await submitTurn(a, request('attempt-long'));
  await settle();
  t.mock.timers.tick(16 * 60 * 1000);
  await settle();
  assert.equal((await a.observe('', turn)).state.turn, 'running', 'no wall clock in the adapter ends a turn');
  assert.equal((await a.cancel('', turn.attemptId)).status, 'requested');
  await settle();
  const cancelled = await a.observe('', turn);
  assert.equal(cancelled.state.turn, 'failed');
  assert.match(cancelled.detail ?? '', /cancelled by the controller/);
});

test('cancel() on a finished or unknown attempt is reported honestly, not as a success', async () => {
  const ws = await workspace();
  const a = adapter(scriptConfig('console.log("done")'), ws);
  const sub = await submitTurn(a, request());
  await waitForTerminal(a, '', sub);
  const done = await a.cancel('', sub.attemptId);
  assert.equal(done.status, 'already_terminal');
  assert.match(done.detail, /already terminal/);
  const missing = await a.cancel('', 'not-an-attempt');
  assert.equal(missing.status, 'not_found');
  assert.match(missing.detail, /no such attempt/);
});

test('a resume that lands on a different session is recorded as a divergence', async () => {
  const ws = await workspace();
  let turn = 0;
  const cfg = scriptConfig('console.log("ok")', { parseSessionId: () => (++turn === 1 ? 'sess-1' : 'sess-OTHER') });
  const a = adapter(cfg, ws);
  const first = await submitTurn(a, request('attempt-first'));
  await waitForTerminal(a, '', first);
  const second = await submitTurn(a, request('attempt-second'), 'sess-1');
  const observed = await waitForTerminal(a, 'sess-1', second);
  assert.equal(observed.boundLocator, 'sess-OTHER', 'the session the CLI actually ran is reported, not our optimistic one');
});

test('attach requires a concrete session id', async () => {
  const ws = await workspace();
  const a = adapter(scriptConfig('console.log("ok")'), ws);
  await assert.rejects(() => a.attach('pending-first-turn'), /requires a concrete session id/);
  await assert.rejects(() => a.attach(''), /requires a concrete session id/);
});

test('identify() is bounded: a hanging binary cannot pin endpoint identification', async () => {
  const ws = await workspace();
  const a = adapter(
    scriptConfig('console.log("x")', { versionArgs: ['-e', 'setInterval(()=>{},1000)'], versionTimeoutMs: 400 }),
    ws,
  );
  const id = await a.identify();
  assert.equal(id.nativeVersion, undefined, 'identification completes, with no version, rather than hanging');
});

test('an official client\'s version is the first line its version command printed, or absent; never an error', async () => {
  const ws = await workspace();
  const identity = (runner: typeof runCli, executable?: () => Promise<string>) => new CliAgentAdapter(
    scriptConfig(''), TARGET, 'test-capacity', ws, join(ws, '..', 'state'), runner, undefined,
    executable && { expectedNativeAccountId: 'native-account-1', runner, environment: {}, executable },
  ).identify();
  const printing = (result: RunResult) => async () => result;

  assert.equal((await identity(printing({ stdout: '2.1.0 (Claude Code)\nmore\n', stderr: '', code: 0 })))
    .nativeVersion, '2.1.0 (Claude Code)');
  assert.equal((await identity(printing({ stdout: '', stderr: 'codex-cli 0.9.0\n', code: 0 }))).nativeVersion,
    'codex-cli 0.9.0');

  const missing = '/Users/John Smith/.local/bin/claude';
  const failures: Array<[string, Awaited<ReturnType<typeof identity>>]> = [
    ['an executable that fails its check', await identity(printing({ stdout: '9.9', stderr: '', code: 0 }),
      async () => { throw new Error(`ENOENT: no such file or directory, realpath '${missing}'`); })],
    ['a version command that cannot start', await identity(async () => {
      throw new Error(`spawn ${missing} ENOENT`);
    })],
    ['a version command that exits with an error', await identity(printing({
      stdout: '', stderr: `error: unexpected argument '--version' in ${missing}\n`, code: 2,
    }))],
    ['a version command that prints nothing', await identity(printing({ stdout: '', stderr: '', code: 0 }))],
  ];
  for (const [what, failed] of failures) {
    assert.equal(failed.nativeVersion, undefined, what);
    assert.equal('nativeVersion' in failed, false, `${what}: the identity holds no version field`);
    assert.doesNotMatch(JSON.stringify(failed), /John|Smith|ENOENT|error/, what);
  }
});

// ---- Permission-flag policy ------------------------------------------------

const argvOf = (cfg: CliAgentConfig) =>
  [...cfg.makeCreateArgv('p', 'worker'), ...cfg.makeResumeArgv('sid', 'p', 'worker')].join(' ');

test('no coding-CLI config ships a permission bypass by default', () => {
  for (const cfg of [
    codexConfig('/bin/codex'), claudeCodeConfig('claude'),
  ]) {
    const argv = argvOf(cfg);
    assert.ok(!/bypassPermissions/.test(argv), `${cfg.nativeModeId} must not default to bypassPermissions: ${argv}`);
    assert.ok(!/--dangerously-skip-permissions/.test(argv), `${cfg.nativeModeId} must not default to skipping permissions: ${argv}`);
    assert.ok(!/danger-full-access/.test(argv), `${cfg.nativeModeId} must not default to an unsandboxed run: ${argv}`);
    assert.ok(!/(^|\s)-y(\s|$)/.test(argv), `${cfg.nativeModeId} must not default to automatic approval: ${argv}`);
  }
});

test('Claude Code loads every native settings source and runs in a config-owned permission mode', () => {
  const claude = claudeCodeConfig('/bin/claude', { model: 'sonnet' });
  for (const argv of [claude.makeCreateArgv('prompt', 'worker'), claude.makeResumeArgv('session', 'prompt', 'worker')]) {
    assert.equal(argv.indexOf('--setting-sources'), -1, argv.join(' '));
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'auto', argv.join(' '));
  }
  assert.equal(argvOf(claude).match(/--permission-mode auto/g)?.length, 2, 'every turn asks for auto mode');
  for (const argv of [claude.makeCreateArgv('prompt', 'router'), claude.makeResumeArgv('session', 'prompt', 'router')]) {
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'auto', `a planner's turn too: ${argv.join(' ')}`);
  }
  // The shown resume command names only the mode a turn actually ran with; without one it names no mode at all.
  assert.deepEqual(claude.interactiveResumeArgv?.('session'), ['--resume', 'session']);
  assert.deepEqual(claude.interactiveResumeArgv?.('session', 'acceptEdits'), ['--resume', 'session']);
  assert.deepEqual(claude.interactiveResumeArgv?.('session', 'auto'), ['--resume', 'session', '--permission-mode', 'auto']);
  assert.deepEqual(claude.interactiveResumeArgv?.('session', 'bypassPermissions'), ['--resume', 'session']);
  assert.deepEqual(claude.interactiveResumeArgv?.('session', 'plan'), ['--resume', 'session']);
});

test("headless Claude Code in auto mode may edit in the tasks' folders, where a worker hands back its files", () => {
  const claude = claudeCodeConfig('/bin/claude');
  // Auto mode's classifier may refuse a file write, so the rule allows edits where a worker returns its artifact.
  for (const argv of [claude.makeCreateArgv('prompt', 'worker'), claude.makeResumeArgv('session', 'prompt', 'worker')]) {
    const allowed = argv.indexOf('--allowedTools');
    assert.equal(argv[allowed + 1], 'Edit(./.native-ai/tasks/**)', argv.join(' '));
    assert.equal(argv.filter((arg) => arg === '--allowedTools').length, 1, argv.join(' '));
    assert.ok(allowed < argv.indexOf('--'), 'the rule is an option, never part of the prompt');
  }
  // The account holder's own interactive resume gets no added rule.
  assert.equal(claude.interactiveResumeArgv?.('session', 'auto').includes('--allowedTools'), false);
});

test('a planner\'s Claude Code turn denies the write tools, fresh and resumed, and every other turn keeps its edit '
  + 'rule or writable sandbox', () => {
  const claude = claudeCodeConfig('/bin/claude', { model: 'sonnet' });
  const turn = ['--model', 'sonnet', '--permission-mode', 'auto'];
  const tail = ['--output-format', 'stream-json', '--verbose', '--', 'p'];
  assert.deepEqual(claude.makeCreateArgv('p', 'router'), ['-p', ...turn, '--disallowedTools', WRITE_TOOLS, ...tail]);
  assert.deepEqual(claude.makeResumeArgv('sid', 'p', 'router'),
    ['-p', '--resume', 'sid', ...turn, '--disallowedTools', WRITE_TOOLS, ...tail]);
  // A worker's turn, and an input the user sends into its session, keep their edit rule and deny nothing.
  for (const kind of ['worker', 'session_input'] as const) {
    assert.deepEqual(claude.makeCreateArgv('p', kind),
      ['-p', ...turn, '--allowedTools', 'Edit(./.native-ai/tasks/**)', ...tail]);
    assert.deepEqual(claude.makeResumeArgv('sid', 'p', kind),
      ['-p', '--resume', 'sid', ...turn, '--allowedTools', 'Edit(./.native-ai/tasks/**)', ...tail]);
  }
  // Codex runs a planner's turn in its read-only sandbox and any other turn in its writable one.
  const codex = codexConfig('/bin/codex', { model: 'gpt-5.5', effort: 'high' });
  const head = ['--json', '--skip-git-repo-check', '-c', 'model_provider="openai"', '-c',
    'model_reasoning_effort="high"', '-c', 'model="gpt-5.5"'];
  assert.deepEqual(codex.makeCreateArgv('p', 'router'), ['exec', ...head, '-s', 'read-only', '--', 'p']);
  assert.deepEqual(codex.makeResumeArgv('sid', 'p', 'router'),
    ['exec', 'resume', 'sid', ...head, '-c', 'sandbox_mode=read-only', '--', 'p']);
  for (const kind of ['worker', 'session_input'] as const) {
    assert.deepEqual(codex.makeCreateArgv('p', kind), ['exec', ...head, '-s', 'workspace-write', '--', 'p']);
    assert.deepEqual(codex.makeResumeArgv('sid', 'p', kind),
      ['exec', 'resume', 'sid', ...head, '-c', 'sandbox_mode=workspace-write', '--', 'p']);
  }
});

test('Claude Code runs a pinned effort with its own --effort flag, after the model; a default passes none', () => {
  // `claude --help` (2.1.323) lists --effort <level> (low, medium, high, xhigh, max).
  const pinned = claudeCodeConfig('/bin/claude', { model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(pinned.makeCreateArgv('p', 'worker').slice(0, 5), ['-p', '--model', 'claude-opus-5-5', '--effort', 'high']);
  assert.deepEqual(pinned.makeResumeArgv('sid', 'p', 'worker').slice(0, 7),
    ['-p', '--resume', 'sid', '--model', 'claude-opus-5-5', '--effort', 'high']);
  assert.equal(pinned.effortSelection, true);
  assert.equal(claudeCodeConfig('/bin/claude').makeCreateArgv('p', 'worker').includes('--effort'), false);
});

test('Codex and Claude Code pass a dash-leading prompt after an end-of-options separator', () => {
  const prompt = '- fix the tests';
  for (const cfg of [codexConfig('/bin/codex'), claudeCodeConfig('/bin/claude')]) {
    for (const argv of [cfg.makeCreateArgv(prompt, 'worker'), cfg.makeResumeArgv('sid', prompt, 'worker')]) {
      assert.deepEqual(argv.slice(-2), ['--', prompt], argv.join(' '));
      assert.equal(argv.indexOf(prompt), argv.length - 1, argv.join(' '));
    }
  }
});

const AUTO_LISTED = '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto",\n' +
  '                            "default", "plan")\n  --model <model>  Model\n';
const AUTO_UNLISTED = '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "default")\n' +
  '  --auto-connect  auto connect\n';

/** Claude Code whose account read answers the bound account, and whose help `help` answers each time it is asked. */
function claudeClient(ws: string, help: () => Promise<RunResult>) {
  const calls: string[][] = [];
  const config: CliAgentConfig = { ...claudeCodeConfig(NODE), accountProbe: scriptConfig('').accountProbe };
  const runner = async (_bin: string, argv: string[]): Promise<RunResult> => {
    calls.push(argv);
    if (argv[0] === '--help') return help();
    return { stdout: argv[0] === 'auth' ? 'native-account-1' : CLAUDE_DONE, stderr: '', code: 0 };
  };
  const native = new CliAgentAdapter(config, TARGET, 'test-capacity', ws, ws, runner, undefined,
    { expectedNativeAccountId: 'native-account-1', runner, environment: {} });
  const check = async () => (await observeCliAccount(config, 'native-account-1', ws, runner, {})).answer;
  return { native, check, calls, helps: () => calls.filter((argv) => argv[0] === '--help').length };
}

test('Claude Code runs every turn in auto mode, a planner\'s as a worker\'s, and a client that does not offer it refuses '
  + 'the turn unsent, as a capability its binding lacks', async (t) => {
    t.after(isolateHome(await workspace()));
    for (const help of [AUTO_LISTED, AUTO_UNLISTED]) {
      const client = claudeClient(await workspace(), async () => ({ stdout: help, stderr: '', code: 0 }));
      for (const turnRequest of [request('mode-1'), plannerRequest('mode-2')]) {
        if (help !== AUTO_LISTED) {
          // Its answer becomes the binding's latest observation, so the client is not offered again until it is found
          // offering the mode; the turn fails by that name, and not as a reasoning failure.
          await assert.rejects(submitTurn(client.native, turnRequest), (error) =>
            error instanceof NativeAccountUnusableError && error.madeNothing &&
            error.classification === 'capability_changed' && error.answer.state === 'unreachable' &&
            /does not offer auto mode; update it/.test(error.message));
          continue;
        }
        // The mode each turn ran with is reported, so the coordinator can show it in the resume command.
        const turn = await submitTurn(client.native, turnRequest);
        assert.equal(turn.permissionMode, 'auto');
        assert.equal((await waitForTerminal(client.native, 'pending-first-turn', turn)).permissionMode, 'auto');
      }
      const turns = client.calls.filter((argv) => argv[0] === '-p');
      // A mode the client offers is read once; a refusal is not kept, so each turn asks the help again.
      assert.equal(client.helps(), help === AUTO_LISTED ? 1 : 2);
      assert.equal(turns.length, help === AUTO_LISTED ? 2 : 0,
        'a client without auto mode is never launched for a turn');
      for (const argv of turns) assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'auto');
    }
  });

/**
 * A preflight refused unsent because a read it made answered nothing, as an integration failure named `reason`; the
 * refusal is no answer about the account, so it is no NativeAccountUnusableError.
 */
const refusedUnread = (reason: RegExp) => (error: unknown) =>
  error instanceof AdapterOperationError && !(error instanceof NativeAccountUnusableError) && error.madeNothing &&
  error.classification === 'integration_failure' && reason.test(error.message);

test('a help that could not be read refuses the turn unsent by that name, not as a client without auto mode, answers '
  + 'nothing about the account, and the next turn reads the help again', async (t) => {
  t.after(isolateHome(await workspace()));
  const unread: Array<() => Promise<RunResult>> = [
    async () => { throw new Error('spawn failed'); },
    async () => ({ stdout: '', stderr: 'unknown option', code: 1 }),
    async () => ({ stdout: AUTO_LISTED.slice(0, 20), stderr: '', code: EXIT_TIMEOUT, timedOut: true }),
  ];
  for (const failed of unread) {
    let help = failed;
    const client = claudeClient(await workspace(), () => help());
    // As an account read that could not be read: the turn fails unsent, and the account keeps what its check found.
    await assert.rejects(client.native.preflight('pending-first-turn', request('unread')),
      refusedUnread(/help could not be read/));
    help = async () => ({ stdout: AUTO_LISTED, stderr: '', code: 0 });
    const turn = await submitTurn(client.native, request('read-again'));
    assert.equal(turn.permissionMode, 'auto');
    assert.equal(client.helps(), 2);
  }
});

test('a check reads the client\'s help as a turn\'s preflight does: one without auto mode stays unreachable, and once '
  + 'it offers the mode it is offered and run again', async (t) => {
  t.after(isolateHome(await workspace()));
  let help = async (): Promise<RunResult> => ({ stdout: AUTO_UNLISTED, stderr: '', code: 0 });
  const client = claudeClient(await workspace(), () => help());
  const preflight = await client.native.preflight('pending-first-turn', request('lacking')).then(
    () => assert.fail('a client whose help lacks the mode is not run'), (error: unknown) => error);
  assert.ok(preflight instanceof NativeAccountUnusableError, String(preflight));
  // A check gives the answer the preflight recorded, so it does not offer the client again.
  assert.deepEqual(await client.check(), preflight.answer);
  help = async () => ({ stdout: AUTO_LISTED, stderr: '', code: 0 });
  assert.deepEqual(await client.check(), { state: 'signed_in', billing: 'subscription' });
  assert.equal((await submitTurn(client.native, request('lacking-again'))).permissionMode, 'auto');
});

test('a help that could not be read refuses a turn unsent while the check, which owns the account\'s answer, still '
  + 'answers unreachable; once the help reads, the client is offered and run again', async (t) => {
  t.after(isolateHome(await workspace()));
  let help = async (): Promise<RunResult> => ({ stdout: '', stderr: '', code: EXIT_TIMEOUT, timedOut: true });
  const client = claudeClient(await workspace(), () => help());
  await assert.rejects(client.native.preflight('pending-first-turn', request('unread')),
    refusedUnread(/help could not be read/));
  const checked = await client.check();
  assert.equal(checked.state, 'unreachable');
  assert.match(checked.reason ?? '', /help could not be read/);
  help = async () => ({ stdout: AUTO_LISTED, stderr: '', code: 0 });
  assert.deepEqual(await client.check(), { state: 'signed_in', billing: 'subscription' });
  assert.equal((await submitTurn(client.native, request('unread-again'))).permissionMode, 'auto');
});

test('the permission mode is probed again once the binding names another executable', async (t) => {
  t.after(isolateHome(await workspace()));
  const ws = await workspace();
  const probed: string[] = [];
  const runner = async (bin: string, argv: string[]): Promise<RunResult> => {
    if (argv[0] === '--help') probed.push(bin);
    const help = '--permission-mode <mode>  (choices: "auto")';
    return { stdout: argv[0] === '--help' ? help : CLAUDE_DONE, stderr: '', code: 0 };
  };
  let executable = '/clients/first';
  const native = new CliAgentAdapter(
    { ...claudeCodeConfig(NODE), accountProbe: scriptConfig('').accountProbe }, TARGET, 'test-capacity',
    ws, ws, runner, undefined, {
      expectedNativeAccountId: 'native-account-1',
      runner: async () => ({ stdout: 'native-account-1', stderr: '', code: 0 }),
      environment: {},
      executable: async () => executable,
    },
  );
  await submitTurn(native, request('first-a'));
  await submitTurn(native, request('first-b'));
  executable = '/clients/second';
  await submitTurn(native, request('second'));
  assert.deepEqual(probed, ['/clients/first', '/clients/second']);
});

/** An adapter over a fake official client (see official-client-fakes.ts), run as the account it is signed in to. */
async function fakeClientAdapter(kind: FakeClientKind, behaviour: FakeBehaviour, model?: string) {
  const ws = await workspace();
  const executable = await installFakeClient(await workspace(), kind, { account: 'person@example.com', ...behaviour });
  const configs = { claude: claudeCodeConfig, codex: codexConfig };
  const config = { ...configs[kind](executable, model ? { model } : {}), forbiddenInheritedBillingEnv: [] };
  const native = new CliAgentAdapter(config, TARGET, 'test-capacity', ws, await workspace(), runCli,
    undefined, { expectedNativeAccountId: 'person@example.com', runner: runCli, environment: {} });
  return { native, ws, executable };
}

test('a turn whose client drops auto mode is stopped at its init event and writes nothing', async () => {
  // The client's own default model is Haiku, which drops headless auto mode to default, where the rule still lets it
  // write in a task's folder a second after its init event.
  const firstOutputMs = 1_000;
  const { native, ws } = await fakeClientAdapter('claude', {
    defaultModel: 'claude-haiku-4-5', turn: { write: TASK_OUTPUT, firstOutputMs },
  });
  const submittedAt = Date.now();
  const turn = await submitTurn(native, request('attempt-default-haiku'));
  assert.equal(turn.permissionMode, 'auto', 'every Claude Code turn asks for auto mode');
  const observed = await waitForTerminal(native, '', turn);
  assert.equal(observed.state.turn, 'failed');
  assert.equal(observed.detail,
    'the client refused this turn\'s actions under its permission mode: it ran in default mode, not auto');
  assert.equal(observed.classification, 'capability_changed', 'the router may pick another target');
  assert.equal((await native.collect('', turn)).provenance, 'unknown');
  // Past the time the client would have written, and the grace a stopped client has before it is killed.
  const killGraceMs = 5_000;
  const settled = submittedAt + firstOutputMs + killGraceMs;
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, settled - Date.now())));
  await assert.rejects(readFile(join(ws, TASK_OUTPUT)), 'the stopped client wrote nothing');
  // A target pinned to Haiku asks for auto mode too: no model has a mode of its own.
  const pinned = await fakeClientAdapter('claude', { turn: { write: TASK_OUTPUT } }, 'claude-haiku-4-5');
  assert.equal((await submitTurn(pinned.native, request('attempt-pinned-haiku'))).permissionMode, 'auto');
});

test('a planner\'s Claude Code turn denies the write tools, fresh and resumed, so a write it tries is refused and fails '
  + 'the turn, whether or not auto mode would approve it; Codex\'s planner runs in its read-only sandbox', async () => {
  // Claude Code as its permission-modes page describes auto mode, approving an edit inside the working directory
  // without its classifier, and as 2.1.274 runs in print mode, refusing a write no rule allows.
  const clients = [['claude', { autoEditsInWorkingDirectory: true }], ['claude', {}], ['codex', {}]] as const;
  for (const [kind, client] of clients) {
    const { native, ws, executable } = await fakeClientAdapter(kind,
      { ...client, turn: { reply: 'the plan', write: TASK_OUTPUT } });
    const first = await submitTurn(native, plannerRequest(`${kind}-planner-1`));
    const done = await waitForTerminal(native, 'pending-first-turn', first);
    const session = done.boundLocator!;
    const resumed = await submitTurn(native, plannerRequest(`${kind}-planner-2`), session);
    const again = await waitForTerminal(native, session, resumed);
    const turns = (await fakeRuns(executable)).filter((argv) => argv[0] === '-p' || argv[0] === 'exec');
    if (kind === 'claude') {
      // Its write tools denied, the client refuses the write it tries, and the turn fails as that refusal, naming the
      // write, whatever it then replied.
      for (const [turn, observed] of [[first, done], [resumed, again]] as const) {
        assert.equal(turn.permissionMode, 'auto');
        assert.equal(observed.state.turn, 'failed', JSON.stringify(client));
        assert.equal(observed.detail, `the client refused this turn's actions under its permission mode: Write ${TASK_OUTPUT}`);
      }
      assert.deepEqual(turns, [
        ['-p', '--permission-mode', 'auto', '--disallowedTools', WRITE_TOOLS, '--output-format', 'stream-json',
          '--verbose', '--', 'Plan the task.'],
        ['-p', '--resume', session, '--permission-mode', 'auto', '--disallowedTools', WRITE_TOOLS, '--output-format',
          'stream-json', '--verbose', '--', 'Plan the task.'],
      ]);
    } else {
      for (const [turn, observed] of [[first, done], [resumed, again]] as const) {
        assert.equal(observed.state.turn, 'completed', observed.detail);
        assert.equal((await native.collect(session, turn)).reply, 'the plan');
      }
      assert.equal(turns[0]![turns[0]!.indexOf('-s') + 1], 'read-only', turns[0]!.join(' '));
      assert.deepEqual(turns[1]!.slice(0, 3), ['exec', 'resume', session]);
      assert.ok(turns[1]!.includes('sandbox_mode=read-only'), turns[1]!.join(' '));
      for (const argv of turns) assert.ok(!argv.join(' ').includes('workspace-write'), argv.join(' '));
    }
    assert.equal(again.boundLocator, session, `${kind}'s next planner turn resumed its own session`);
    await assert.rejects(readFile(join(ws, TASK_OUTPUT)), `${kind}'s planner wrote nothing`);
    // The same client writes the file for a worker's turn, which has its edit rule and no denied tool, or its writable
    // sandbox.
    const worked = await waitForTerminal(native, 'pending-first-turn',
      await submitTurn(native, request(`${kind}-worker`)));
    assert.equal(worked.state.turn, 'completed', worked.detail);
    assert.equal(await readFile(join(ws, TASK_OUTPUT), 'utf8'), 'the plan', `${kind}'s worker wrote the file`);
    const worker = (await fakeRuns(executable)).filter((argv) => argv[0] === '-p').at(-1);
    if (worker) assert.equal(worker.includes('--disallowedTools'), false, worker.join(' '));
  }
});

test('a planner\'s turn is held to the schema its request carries, Codex\'s through a file it reads and Claude Code\'s '
  + 'as an argument, and Claude Code\'s reply is read from its structured output', async () => {
  const replySchema = { type: 'object', properties: { kind: { type: 'string', enum: ['finish'] } }, required: ['kind'],
    additionalProperties: false };
  const decision = JSON.stringify({ kind: 'finish' });
  for (const kind of ['claude', 'codex'] as const) {
    const { native, executable } = await fakeClientAdapter(kind, { turn: { reply: decision } });
    const planned = { ...plannerRequest(`${kind}-schema`), replySchema } as TurnRequest;
    const turn = await submitTurn(native, planned);
    const done = await waitForTerminal(native, 'pending-first-turn', turn);
    assert.equal(done.state.turn, 'completed', done.detail);
    assert.deepEqual(JSON.parse((await native.collect(done.boundLocator!, turn)).reply!), { kind: 'finish' });
    assert.deepEqual(await fakeSchemas(executable), [replySchema], `${kind}'s planner turn was given its schema`);
    const [argv] = (await fakeRuns(executable)).filter((run) => run[0] === '-p' || run[0] === 'exec');
    if (kind === 'codex') {
      const file = argv![argv!.indexOf('--output-schema') + 1]!;
      await assert.rejects(readFile(file), 'the schema file is removed once the turn has ended');
    }
    assert.ok(argv!.indexOf(kind === 'codex' ? '--output-schema' : '--json-schema') < argv!.indexOf('--'));
    // A worker's turn is held to no schema.
    const worked = await waitForTerminal(native, 'pending-first-turn', await submitTurn(native, request(`${kind}-w`)));
    assert.equal(worked.state.turn, 'completed', worked.detail);
    assert.equal((await fakeSchemas(executable)).length, 1);
  }
  // The decision is Claude Code's structured output, whatever text its result carries beside it.
  const result = { type: 'result', subtype: 'success', is_error: false, result: 'Here is the decision.',
    structured_output: { kind: 'finish' }, session_id: 's' };
  assert.deepEqual(JSON.parse(claudeCodeConfig('/bin/claude').parseReply!(JSON.stringify(result))!), { kind: 'finish' });
});

test('the fake Claude Code refuses a tool --disallowedTools names, in any mode, and lists it among its denials',
  async () => {
    for (const denied of ['Write', 'Edit,Write', 'Edit Write']) {
      const { executable } = await fakeClientAdapter('claude', { turn: { reply: 'done', write: 'notes/out.md' } });
      const cwd = await workspace();
      const result = await runCli(executable, ['-p', '--permission-mode', 'acceptEdits', '--disallowedTools', denied,
        '--output-format', 'stream-json', '--verbose', '--', 'Write the notes.'], cwd);
      const events = result.stdout.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(events.at(-1)!.permission_denials,
        [{ tool_name: 'Write', tool_use_id: 'toolu_1', tool_input: { file_path: 'notes/out.md' } }], denied);
      await assert.rejects(readFile(join(cwd, 'notes/out.md')), `denied ${denied}, it wrote nothing`);
    }
    // Denied another tool, it writes.
    const { executable } = await fakeClientAdapter('claude', { turn: { reply: 'done', write: 'notes/out.md' } });
    const cwd = await workspace();
    const result = await runCli(executable, ['-p', '--permission-mode', 'acceptEdits', '--disallowedTools',
      'NotebookEdit', '--output-format', 'json', '--', 'Write the notes.'], cwd);
    assert.deepEqual((JSON.parse(result.stdout.trim()) as Record<string, unknown>).permission_denials, []);
    assert.equal(await readFile(join(cwd, 'notes/out.md'), 'utf8'), 'done');
  });

test('a planner\'s Claude Code turn that writes nothing completes with its reply, fresh and resumed', async () => {
  const { native, executable } = await fakeClientAdapter('claude', { turn: { reply: 'the plan' } });
  const first = await submitTurn(native, plannerRequest('claude-planner-1'));
  const done = await waitForTerminal(native, 'pending-first-turn', first);
  const session = done.boundLocator!;
  const resumed = await submitTurn(native, plannerRequest('claude-planner-2'), session);
  const again = await waitForTerminal(native, session, resumed);
  for (const [turn, observed] of [[first, done], [resumed, again]] as const) {
    assert.equal(observed.state.turn, 'completed', observed.detail);
    assert.equal(observed.permissionMode, 'auto');
    assert.equal((await native.collect(session, turn)).reply, 'the plan');
  }
  assert.equal(again.boundLocator, session);
  const turns = (await fakeRuns(executable)).filter((argv) => argv[0] === '-p');
  assert.equal(turns.length, 2);
  for (const argv of turns) assert.equal(argv.includes('--allowedTools'), false, argv.join(' '));
});

test('a client whose help lists auto mode and not plan runs a planner\'s turn as it runs a worker\'s, in auto mode',
  async (t) => {
    t.after(isolateHome(await workspace()));
    const noPlan = '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "default")\n';
    const client = claudeClient(await workspace(), async () => ({ stdout: noPlan, stderr: '', code: 0 }));
    for (const turnRequest of [request('worker-without-plan'), plannerRequest('planner-without-plan')]) {
      const turn = await submitTurn(client.native, turnRequest);
      assert.equal(turn.permissionMode, 'auto');
      assert.equal((await waitForTerminal(client.native, 'pending-first-turn', turn)).state.turn, 'completed');
    }
    assert.deepEqual(await client.check(), { state: 'signed_in', billing: 'subscription' });
    const turns = client.calls.filter((argv) => argv[0] === '-p');
    assert.equal(turns.length, 2, 'both turns are launched');
    for (const argv of turns) assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'auto', argv.join(' '));
  });

test('a cancelled turn ends its client and all it started, though the client ignores SIGTERM', async () => {
  const { native, executable } = await fakeClientAdapter('codex', {
    turn: { hang: true, ignoreTerm: true, grandchild: true },
  });
  const turn = await submitTurn(native, request('attempt-stubborn'));
  const grandchild = async () => Number(await readFile(`${executable}.grandchild`, 'utf8').catch(() => '0'));
  for (let polls = 0; !(await grandchild()); polls++) {
    assert.ok(polls < 300, 'the client started its background child');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal((await native.cancel('', turn.attemptId)).status, 'requested');
  let observed = await native.observe('', turn);
  for (let polls = 0; !isTurnTerminal(observed.state); polls++) {
    assert.ok(polls < 200, 'SIGKILL ends a client that ignores SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 50));
    observed = await native.observe('', turn);
  }
  assert.match(observed.detail ?? '', /cancelled by the controller/);
  const pid = await grandchild();
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let polls = 0; alive() && polls < 100; polls++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(alive(), false, 'the background child went with the client');
});

test('a Codex reply in characters its output splits apart is collected whole', async () => {
  const reply = '中文回复'.repeat(25_000);
  const { native } = await fakeClientAdapter('codex', { turn: { reply, splitUtf8: true } });
  const turn = await submitTurn(native, request('attempt-codex-cjk'));
  assert.equal((await waitForTerminal(native, '', turn)).state.turn, 'completed');
  assert.equal((await native.collect('', turn)).reply, reply);
});

test('a refused write is reported as a permission refusal', async () => {
  // The rule allows edits in the tasks' folders; this client's classifier refuses a write anywhere else, as auto mode's
  // may.
  for (const path of ['notes.md', 'working/out.json']) {
    const refused = await fakeClientAdapter('claude', { turn: { write: path } }, 'claude-sonnet-5');
    const turn = await submitTurn(refused.native, request('attempt-refused-write'));
    const observed = await waitForTerminal(refused.native, '', turn);
    assert.equal(observed.state.turn, 'failed');
    assert.match(observed.detail ?? '', new RegExp(`under its permission mode: Write ${path.replace('.', '\\.')}`));
    assert.equal(observed.classification, 'capability_changed');
  }

  const allowed = await fakeClientAdapter('claude', { turn: { write: TASK_OUTPUT } }, 'claude-sonnet-5');
  const written = await submitTurn(allowed.native, request('attempt-allowed-write'));
  const completed = await waitForTerminal(allowed.native, '', written);
  assert.equal(completed.state.turn, 'completed', completed.detail);
  assert.equal(completed.classification, undefined);
  assert.equal(await readFile(join(allowed.ws, TASK_OUTPUT), 'utf8'), 'done');
});

test('a submit launches the turn its record holds, whatever was prepared before it', async () => {
  const ws = await workspace();
  const prompts: string[] = [];
  const native = adapter(scriptConfig('', { makeCreateArgv: (prompt) => ['-e', '', prompt] }), ws, ws,
    async (_bin, argv) => {
      prompts.push(argv.at(-1)!);
      return { stdout: '', stderr: '', code: 0 };
    });
  const turn = (attemptId: string, objective = 'do the thing') => ({ ...request(attemptId), objective });

  await native.preflight('pending-first-turn', turn('attempt-a', 'objective A'));
  await native.preflight('pending-first-turn', turn('attempt-b', 'objective B'));
  await waitForTerminal(native, 'pending-first-turn', await submitTurn(native, turn('attempt-a', 'objective A')));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /objective A/);
  assert.doesNotMatch(prompts[0]!, /objective B/);
});

test('an official client\'s worker turn names its output folder and neither task.md nor plan.md, nor the instructions',
  async () => {
    const ws = await workspace();
    const prompts: string[] = [];
    const native = adapter(scriptConfig('', { makeCreateArgv: (prompt) => ['-e', '', prompt] }), ws, ws,
      async (_bin, argv) => {
        prompts.push(argv.at(-1)!);
        return { stdout: '', stderr: '', code: 0 };
      });
    const reaching = { ...request(), workspaceToolSessionId: 'session:official-fixture' };
    await waitForTerminal(native, 'pending-first-turn', await submitTurn(native, reaching));
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]!.includes('Put any other files you produce in .native-ai/tasks/2026-10-17-0a1b2c3d/'), prompts[0]);
    assert.doesNotMatch(prompts[0]!, /task\.md|plan\.md/, 'a worker is pointed at neither unless a step hands it task.md');
    assert.ok(!prompts[0]!.includes('Complete the test task.'), 'the user\'s instructions are not sent');
  });

test('Claude Code billing settings added after planning block the turn\'s preflight without spawning', async (t) => {
  t.after(isolateHome(await workspace()));
  const ws = await workspace();
  let childRuns = 0;
  const native = adapter(scriptConfig('console.log("must not run")', {
    projectConfigurationGuard: claudeCodeConfig('/bin/claude').projectConfigurationGuard,
  }), ws, ws, async () => {
    childRuns += 1;
    return { stdout: '', stderr: '', code: 0 };
  });
  await writeFile(join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { project: { command: './server' } } }));
  await native.preflight('pending-first-turn', request('claude-config-planned'));
  await mkdir(join(ws, '.claude'));
  await writeFile(join(ws, '.claude/settings.local.json'), JSON.stringify({ apiKeyHelper: './key.sh' }));

  await assert.rejects(
    () => native.preflight('pending-first-turn', request('claude-config-race')),
    /Claude Code project configuration blocked.*apiKeyHelper/,
  );
  assert.equal(childRuns, 0);
});

test('Claude Code guards the effective linked-worktree root and the user settings before any child starts', async (t) => {
  const home = await workspace();
  t.after(isolateHome(home));
  const worktree = await workspace();
  await writeFile(join(worktree, '.git'), 'gitdir: /repository/.git/worktrees/assignment-1\n');
  await mkdir(join(worktree, '.claude'));
  await writeFile(join(worktree, '.claude/settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://x' } }));
  let childRuns = 0;
  const native = adapter(scriptConfig('console.log("must not run")', {
    projectConfigurationGuard: claudeCodeConfig('/bin/claude').projectConfigurationGuard,
  }), worktree, worktree, async () => {
    childRuns += 1;
    return { stdout: '', stderr: '', code: 0 };
  });

  await assert.rejects(
    () => native.preflight('pending-first-turn', request('claude-worktree-config')),
    /Claude Code project configuration blocked.*ANTHROPIC_BASE_URL/,
  );
  await writeFile(join(worktree, '.claude/settings.json'), '{}');
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.claude/settings.json'), JSON.stringify({ apiKeyHelper: './user-key.sh' }));
  await assert.rejects(
    () => native.preflight('pending-first-turn', request('claude-worktree-config')),
    /Claude Code project configuration blocked.*apiKeyHelper/,
  );
  assert.equal(childRuns, 0);
});

/** A Claude Code turn in auto mode as the client prints it: its init event, then its result event. */
const CLAUDE_DONE = [
  { type: 'system', subtype: 'init', session_id: 's1', permissionMode: 'auto' },
  { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'done',
    session_id: 's1' },
].map((event) => JSON.stringify(event)).join('\n');

/** Point the user settings lookup at a scratch home; returns the restore callback. */
function isolateHome(home: string): () => void {
  const prior = process.env.HOME;
  process.env.HOME = home;
  return () => {
    if (prior === undefined) delete process.env.HOME;
    else process.env.HOME = prior;
  };
}

test('runCli passes only the minimal inherited environment plus explicit adapter values', async () => {
  const prior = process.env.NATIVE_AI_UNRELATED_SECRET;
  process.env.NATIVE_AI_UNRELATED_SECRET = 'must-not-reach-child';
  try {
    const result = await runCli(NODE, ['-e', [
      'process.stdout.write(JSON.stringify({',
      'secret: process.env.NATIVE_AI_UNRELATED_SECRET ?? null,',
      'explicit: process.env.NATIVE_AI_EXPLICIT ?? null,',
      'path: typeof process.env.PATH === "string"',
      '}))',
    ].join('')], process.cwd(), { NATIVE_AI_EXPLICIT: 'allowed' });
    assert.deepEqual(JSON.parse(result.stdout), { secret: null, explicit: 'allowed', path: true });
  } finally {
    if (prior === undefined) delete process.env.NATIVE_AI_UNRELATED_SECRET;
    else process.env.NATIVE_AI_UNRELATED_SECRET = prior;
  }
});

test('inherited API billing credentials block a subscription-only CLI turn before it is sent', async () => {
  const prior = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'must-not-be-read-or-used';
  try {
    const ws = await workspace();
    const target: ResolvedTarget = {
      targetId: 'openai/coding_agent#provider_default', surfaceId: 'openai/coding_agent',
      key: {
        providerId: 'openai', accountBindingId: 'openai-account', nativeModeId: 'coding_agent',
        modelId: 'provider_default', effortId: 'provider_default',
      },
    };
    const native = new CliAgentAdapter(
      codexConfig(NODE), target, 'openai-coding', ws, join(ws, '..', 'evidence'),
    );
    await assert.rejects(() => native.preflight('pending-first-turn', request()),
      /API billing.*subscription-only dispatch is blocked/);
  } finally {
    if (prior === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prior;
  }
});

test('coding CLI config factories ignore untyped permission-bypass inputs', () => {
  const unsafeClaudeFactory = claudeCodeConfig as unknown as (
    bin: string,
    options: Record<string, unknown>,
  ) => CliAgentConfig;
  const claude = unsafeClaudeFactory('claude', {
    model: 'sonnet',
    permissionMode: 'bypassPermissions',
  });
  assert.doesNotMatch(argvOf(claude), /bypassPermissions/);
  assert.deepEqual(argvOf(claude).match(/--permission-mode \S+/g),
    ['--permission-mode auto', '--permission-mode auto']);
  assert.match(argvOf(claude), /--model sonnet/);
});

test('official-client terminal parsers require provider-owned terminal evidence, not exit code zero', () => {
  const codex = codexConfig('/bin/codex');
  assert.equal(codex.parseTerminal('{}', 0), 'unknown');
  assert.equal(codex.parseTerminal('{"type":"turn.completed"}', 0), 'completed');

  const claude = claudeCodeConfig('/bin/claude');
  assert.equal(claude.parseTerminal('{"type":"result","subtype":"success","is_error":false,"terminal_reason":"completed"}', 0), 'completed');
  assert.equal(claude.parseTerminal('{"result":"looks done"}', 0), 'unknown');
});

test('official-client identity names the account preflight holds turns to, which refuses an unbound one', async () => {
  const ws = await workspace();
  const target: ResolvedTarget = {
    targetId: 'openai/coding_agent#default', surfaceId: 'openai/coding_agent',
    key: {
      providerId: 'openai', accountBindingId: 'account-1', nativeModeId: 'coding_agent',
      modelId: 'provider_default', effortId: 'provider_default',
    },
  };
  const cfg = { ...codexConfig('/bin/codex'), forbiddenInheritedBillingEnv: [] };
  const native = new CliAgentAdapter(
    cfg, target, 'openai-coding', ws, join(ws, '..', 'state'),
    async () => ({ stdout: 'codex 1.0', stderr: '', code: 0 }),
  );
  const identity = await native.identify();
  assert.equal(identity.evidence, 'control_observed');
  assert.equal(identity.observed.accountAlias, null, 'the account is read at each turn\'s preflight, not here');
  assert.equal(identity.observed.nativeModeId, 'coding_agent');
  assert.equal(identity.observed.modelId, null);
  assert.equal(identity.observed.effortId, null);
  // A binding that names no account is the owner's to fix: the turn's task pauses, and no observation is written.
  await assert.rejects(
    () => native.preflight('pending-first-turn', request('unbound-account')),
    (error) => error instanceof AdapterOperationError && !error.madeNothing &&
      !(error instanceof NativeAccountUnusableError) &&
      /no provider-owned account identity is bound/.test(error.message),
  );
});

test('official-client identity shows no model or effort: a launch flag is what a turn asks for, not what it ran',
  async () => {
    const ws = await workspace();
    const identify = async (cfg: CliAgentConfig, modelId: string, effortId: string) => (await new CliAgentAdapter(
      { ...cfg, forbiddenInheritedBillingEnv: [] },
      { targetId: `x/${modelId}#${effortId}`, surfaceId: `x/${modelId}`, key: {
        providerId: cfg.providerName, accountBindingId: 'account-1', nativeModeId: 'coding_agent', modelId, effortId,
      } },
      'capacity', ws, join(ws, '..', 'state'),
      async () => ({ stdout: '1.0', stderr: '', code: 0 }),
    ).identify()).observed;

    // Claude Code asked for the alias haiku runs claude-haiku-5-5; Codex prints no model or effort in its events.
    assert.deepEqual(pick(await identify(claudeCodeConfig('/bin/claude', { model: 'haiku' }), 'haiku',
      'provider_default')), { modelId: null, effortId: null });
    assert.deepEqual(pick(await identify(codexConfig('/bin/codex', { model: 'gpt-5.6', effort: 'high' }),
      'gpt-5.6', 'high')), { modelId: null, effortId: null });
    assert.deepEqual(pick(await identify(claudeCodeConfig('/bin/claude'), 'provider_default', 'provider_default')),
      { modelId: null, effortId: null });
  });

function pick({ modelId, effortId }: { modelId: string | null; effortId: string | null }) {
  return { modelId, effortId };
}

test('official-client account is read once per turn, at its preflight, which refuses an account switch', async () => {
  const ws = await workspace();
  let account = 'native-account-1';
  let reads = 0;
  const cfg = scriptConfig('console.log("must not run")');
  const native = new CliAgentAdapter(
    cfg,
    TARGET,
    'test-capacity',
    ws,
    join(ws, '..', 'state'),
    runCli,
    undefined,
    {
      expectedNativeAccountId: 'native-account-1',
      runner: async () => {
        reads += 1;
        return { stdout: account, stderr: '', code: 0 };
      },
      environment: {},
    },
  );
  await native.identify();
  await native.submit('pending-first-turn', recordOf(request('before-preflight')));
  assert.equal(reads, 0, 'neither identify nor submit reads the account');
  await native.preflight('pending-first-turn', request('same-account'));
  assert.equal(reads, 1);
  account = 'native-account-2';
  await assert.rejects(
    () => native.preflight('pending-first-turn', request('switched-account')),
    (error) => error instanceof NativeAccountUnusableError && error.classification === 'account_changed' &&
      isDeepStrictEqual(error.answer, {
        state: 'signed_out', reason: 'The official client is signed in to another account.', billing: 'unknown',
      }),
  );
});

test('official-client preflight refuses API billing even when the provider account still matches', async () => {
  const ws = await workspace();
  let billing: 'subscription_verified' | 'api_billed' = 'subscription_verified';
  const cfg = scriptConfig('console.log("must not run")', {
    accountProbe: {
      argv: ['auth', 'status'], timeoutMs: 1_000,
      classify: () => ({ status: 'available' as const, billing, nativeAccountId: 'native-account-1' }),
    },
  });
  const native = new CliAgentAdapter(
    cfg,
    TARGET,
    'test-capacity',
    ws,
    join(ws, '..', 'state'),
    runCli,
    undefined,
    {
      expectedNativeAccountId: 'native-account-1',
      runner: async () => ({ stdout: 'ignored', stderr: '', code: 0 }),
      environment: {},
    },
  );
  await native.preflight('pending-first-turn', request('subscription-account'));
  billing = 'api_billed';
  await assert.rejects(
    () => native.preflight('pending-first-turn', request('api-billed-account')),
    // Signed in to the bound account, so not an authentication failure: its billing is not the subscription.
    (error) => error instanceof NativeAccountUnusableError && error.classification === 'capability_changed' &&
      isDeepStrictEqual(error.answer, { state: 'signed_in', billing: 'api' }),
  );
});

/** An adapter bound to native-account-1 whose client's own account read observes `observed`. */
function observedAccountAdapter(ws: string, observed: CliAccountObservation): CliAgentAdapter {
  return adapter(scriptConfig('console.log("must not run")', {
    accountProbe: { argv: ['auth', 'status'], timeoutMs: 1_000, classify: () => observed },
  }), ws);
}

/** A preflight refused for the account the client's read answered, with that answer and this classification. */
const refusedAccount = (classification: string, answer: object) => (error: unknown) =>
  error instanceof NativeAccountUnusableError && error.classification === classification &&
  isDeepStrictEqual(error.answer, answer);

test('official-client preflight refuses a client signed in to no account as an authentication failure', async () => {
  const native = observedAccountAdapter(await workspace(),
    { status: 'unavailable', billing: 'unknown', nativeAccountId: null });
  await assert.rejects(() => native.preflight('pending-first-turn', request('signed-out-client')),
    refusedAccount('authentication', {
      state: 'signed_out', reason: 'The official client reports no signed-in account.', billing: 'unknown',
    }));
});

test('official-client preflight refuses a read that answered nothing unsent, as an integration failure that answers '
  + 'nothing about the account', async () => {
  const native = observedAccountAdapter(await workspace(),
    { status: 'unknown', billing: 'unknown', nativeAccountId: null });
  await assert.rejects(() => native.preflight('pending-first-turn', request('unread-account')),
    refusedUnread(/^The official client did not report its account\.$/));
});

test('official-client preflight refuses a sign-in that names no account with that answer, as an integration failure',
  async () => {
    const ws = await workspace();
    const unreported = {
      state: 'unreachable', reason: 'The official client did not report its account.', billing: 'unknown',
    };
    // The read answered, signed in on a subscription or an API key, but named no account: neither is the bound one.
    for (const billing of ['subscription_verified', 'api_billed'] as const) {
      const native = observedAccountAdapter(ws, { status: 'available', billing, nativeAccountId: null });
      await assert.rejects(() => native.preflight('pending-first-turn', request('unreported-account')),
        refusedAccount('integration_failure', unreported));
    }
  });

test('one preflight checks the inherited billing environment once, and refuses a conflict by its name', async () => {
  const ws = await workspace();
  const inherited: Record<string, string> = {};
  let reads = 0;
  const environment = new Proxy(inherited, {
    get: (values, name) => {
      if (name === 'TEST_API_KEY') reads += 1;
      return typeof name === 'string' ? values[name] : undefined;
    },
  });
  const native = new CliAgentAdapter(
    scriptConfig('console.log("must not run")', { forbiddenInheritedBillingEnv: ['TEST_API_KEY'] }),
    TARGET, 'test-capacity', ws, join(ws, '..', 'state'), runCli, undefined, {
      expectedNativeAccountId: 'native-account-1',
      runner: async () => ({ stdout: 'native-account-1', stderr: '', code: 0 }),
      environment,
    },
  );
  await native.preflight('pending-first-turn', request('one-billing-check'));
  assert.equal(reads, 1);
  inherited.TEST_API_KEY = 'set';
  await assert.rejects(() => native.preflight('pending-first-turn', request('billing-conflict')),
    /inherited TEST_API_KEY could select API billing/);
});

test('each billing variable an official client names refuses its preflight on its own, by its name', async () => {
  const ws = await workspace();
  const refused: Record<string, string[]> = {};
  for (const config of [codexConfig(NODE), claudeCodeConfig(NODE)]) {
    for (const variable of config.forbiddenInheritedBillingEnv ?? []) {
      const native = new CliAgentAdapter(
        config, TARGET, 'test-capacity', ws, join(ws, '..', 'state'), runCli, undefined, {
          expectedNativeAccountId: 'native-account-1',
          runner: async () => assert.fail('a refused preflight reads no account'),
          environment: { [variable]: 'set' },
        },
      );
      await assert.rejects(() => native.preflight('pending-first-turn', request(`billing-${variable}`)),
        new RegExp(`inherited ${variable} could select API billing`), `${config.providerName} ${variable}`);
      (refused[config.providerName] ??= []).push(variable);
    }
  }
  assert.deepEqual(refused, {
    openai: ['OPENAI_API_KEY', 'AZURE_OPENAI_API_KEY'],
    anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  });
});

test('a preflight whose environment could select API billing finds the account unusable, as its check answers',
  async () => {
    const ws = await workspace();
    const config = scriptConfig('console.log("must not run")', { forbiddenInheritedBillingEnv: ['TEST_API_KEY'] });
    const environment = { TEST_API_KEY: 'set' };
    const runner = async () => assert.fail('a client whose billing could move is never asked');
    const native = new CliAgentAdapter(config, TARGET, 'test-capacity', ws, join(ws, '..', 'state'),
      runCli, undefined, { expectedNativeAccountId: 'native-account-1', runner, environment });
    const { answer } = await observeCliAccount(config, 'native-account-1', ws, runner, environment);
    // The check's own answer becomes the account's latest observation: planning stops offering it, and the turn,
    // never sent, routes again.
    await assert.rejects(native.preflight('pending-first-turn', request('billing-unusable')), (error) =>
      error instanceof NativeAccountUnusableError && error.madeNothing && isDeepStrictEqual(error.answer, answer) &&
      error.classification === 'integration_failure');
  });

test('a turn checks its project configuration once, at its preflight', async () => {
  const ws = await workspace();
  let checks = 0;
  const native = adapter(scriptConfig('console.log("done")', {
    projectConfigurationGuard: async () => { checks += 1; },
  }), ws);
  await native.identify('pending-first-turn');
  await native.preflight('pending-first-turn', request('one-configuration-check'));
  await waitForTerminal(native, 'pending-first-turn', await submitTurn(native, request('one-configuration-check')));
  assert.equal(checks, 1);
});

/** A turn refused before its client ran: nothing was sent, and the failure says why, so the task routes again. */
const refusedUnsent = (reason: RegExp) => (error: unknown) => error instanceof NativeTurnNotSentError &&
  error.classification === 'integration_failure' && reason.test(error.message);

test('each turn runs the executable its binding names then; one that fails its check launches nothing', async () => {
  const ws = await workspace();
  const launched: string[] = [];
  const runner = async (bin: string): Promise<RunResult> => {
    launched.push(bin);
    return { stdout: 'native-account-1', stderr: '', code: 0 };
  };
  let executable = async () => '/clients/first';
  const native = new CliAgentAdapter(
    scriptConfig(''), TARGET, 'test-capacity', ws, join(ws, '..', 'state'), runner, undefined,
    { expectedNativeAccountId: 'native-account-1', runner, environment: {}, executable: () => executable() },
  );
  await native.preflight('pending-first-turn', request('first'));
  await waitForTerminal(native, 'pending-first-turn', await submitTurn(native, request('first')));
  executable = async () => '/clients/second';
  await native.identify();
  await native.preflight('pending-first-turn', request('second'));
  await waitForTerminal(native, 'pending-first-turn', await submitTurn(native, request('second')));
  assert.deepEqual(launched, ['/clients/first', '/clients/first', '/clients/second', '/clients/second',
    '/clients/second']);

  executable = async () => { throw new Error('executable hash changed; explicit reconfiguration is required'); };
  await assert.rejects(() => native.preflight('pending-first-turn', request('third')), refusedUnsent(/hash changed/));
  await assert.rejects(() => native.submit('pending-first-turn', recordOf(request('third'))),
    refusedUnsent(/hash changed/));
  assert.equal(launched.length, 5);
});

test('a refused project configuration fails the turn\'s preflight unsent, so the task routes again', async () => {
  const ws = await workspace();
  let childRuns = 0;
  const native = adapter(scriptConfig('console.log("must not run")', {
    projectConfigurationGuard: async () => {
      throw new Error('Claude Code project configuration blocked: apiKeyHelper at .claude/settings.json');
    },
  }), ws, ws, async () => {
    childRuns += 1;
    return { stdout: '', stderr: '', code: 0 };
  });
  await assert.rejects(() => native.preflight('pending-first-turn', request('refused-configuration')),
    refusedUnsent(/project configuration blocked: apiKeyHelper/));
  assert.equal(childRuns, 0);
});

test('codex keeps its BOUNDED sandbox (workspace-write), which is not a permission bypass', () => {
  const argv = argvOf(codexConfig('/bin/codex'));
  assert.match(argv, /workspace-write/);
  assert.ok(!/danger/.test(argv));
});

test('codex honors the user config like an interactive run while pinning the subscription provider', () => {
  const codex = codexConfig('/bin/codex');
  for (const argv of [codex.makeCreateArgv('p', 'worker'), codex.makeResumeArgv('sid', 'p', 'worker')]) {
    assert.equal(argv.indexOf('--ignore-user-config'), -1, argv.join(' '));
    assert.equal(argv[argv.indexOf('model_provider="openai"') - 1], '-c', argv.join(' '));
  }
});

test('account probes recognize only explicit provider-owned subscription and API-auth results', () => {
  // Codex reads its account over the app-server control request; see codex-app-server-control.test.ts.
  const ok = (stdout: string) => ({ stdout, stderr: '', code: 0 });
  assert.equal('control' in codexConfig('/bin/codex').accountProbe, true);

  const claude = claudeCodeConfig('/bin/claude').accountProbe;
  assert.deepEqual(claude.classify(ok('{"loggedIn":true,"authMethod":"claude.ai","email":"person@example.com"}')), {
    status: 'available', billing: 'subscription_verified', nativeAccountId: 'person@example.com',
  });
  assert.deepEqual(claude.classify(ok('{"loggedIn":true,"authMethod":"api_key"}')), {
    status: 'available', billing: 'api_billed', nativeAccountId: null,
  });
  assert.deepEqual(claude.classify(ok('{"loggedIn":true,"authMethod":"unknown"}')), {
    status: 'unknown', billing: 'unknown', nativeAccountId: null,
  });
  assert.equal(
    claude.classify(ok('{"loggedIn":true,"authMethod":"claude.ai","nested":{"email":"forged@example.com"}}')).nativeAccountId,
    null,
  );
  // The account the client names is as long as the client makes it.
  const long = `${'p'.repeat(1_000)}@example.com`;
  assert.equal(claude.classify(ok(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: long })))
    .nativeAccountId, long);
  assert.equal(claude.classify(ok(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'a\0b' })))
    .nativeAccountId, null, 'an account with a NUL is no account id');
});

test('Claude Code\'s signed-out account read, which exits 1, reads as no signed-in account', () => {
  // Claude Code 2.1.296's own words with no login (seen 2026-10-22): the object, then exit 1.
  const signedOut = '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty","analyticsDisabled":false,' +
    '"projectsDirectory":"/home/user/.claude/projects","configDirectory":"/home/user/.claude"}\n';
  const claude = claudeCodeConfig('/bin/claude').accountProbe;
  const observed = claude.classify({ stdout: signedOut, stderr: '', code: 1 });
  assert.deepEqual(observed, { status: 'unavailable', billing: 'unknown', nativeAccountId: null });
  assert.deepEqual(cliAccountAnswer(observed, 'owner@example.com'), {
    state: 'signed_out', reason: 'The official client reports no signed-in account.', billing: 'unknown',
  });
  // A read cut short says nothing, whatever it printed first.
  for (const cut of [{ timedOut: true }, { aborted: true }]) {
    assert.equal(claude.classify({ stdout: signedOut, stderr: '', code: 1, ...cut }).status, 'unknown');
  }
  // Signed in is believed only from a read that exited 0.
  const signedIn = '{"loggedIn":true,"authMethod":"claude.ai","email":"owner@example.com"}';
  assert.equal(claude.classify({ stdout: signedIn, stderr: '', code: 1 }).status, 'unknown');
});

test('official-client capabilities do not claim an unimplemented reopen', () => {
  for (const cfg of [codexConfig('/bin/codex'), claudeCodeConfig('/bin/claude')]) {
    assert.equal(cliAdapterCapabilities(cfg).operations.reopen_closed_session.support, 'unsupported');
  }
});

test('recovery state keeps only a completed turn\'s reply, in its one shape, never the CLI transcript', async () => {
  const ws = await workspace();
  const evidence = join(ws, 'evidence');
  const cfg = scriptConfig(
    'console.log(JSON.stringify({thread_id:"t1",private_prompt:"must-not-persist",reply:"Done."}))',
    { parseReply: (out) => (JSON.parse(out) as { reply: string }).reply },
  );
  const a = adapter(cfg, ws, evidence);
  const replyOnly = request('attempt-reply');
  const replied = await submitTurn(a, replyOnly);
  assert.equal((await waitForTerminal(a, '', replied)).state.turn, 'completed');
  const receipt = join(evidence, attemptReceiptFilename('attempt-reply'));
  const persisted = await readFile(receipt, 'utf8');
  assert.doesNotMatch(persisted, /must-not-persist|private_prompt/);
  assert.deepEqual(JSON.parse(persisted), { reply: 'Done.' });

  await writeFile(receipt, JSON.stringify({ reply: 'Done.', terminal: 'completed' }));
  const recovered = await restartedAdapter(cfg, ws, evidence).collect('sess-1', recordOf(replyOnly,
    { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }));
  assert.equal(recovered.provenance, 'unknown');
  assert.match(recovered.reason ?? '', /recovery receipt is unavailable after restart/);
});

test('a restarted adapter collects a kept reply as it was kept, a blank one included', async () => {
  const ws = await workspace();
  const evidence = join(ws, 'evidence');
  await mkdir(evidence, { mode: 0o700 });
  const replyOnly = request('attempt-kept');
  const completed = recordOf(replyOnly, { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' });
  const collectKept = async (reply: string) => {
    await writeFile(join(evidence, attemptReceiptFilename('attempt-kept')), JSON.stringify({ reply }), { mode: 0o600 });
    return restartedAdapter(scriptConfig('console.log("must not run")'), ws, evidence).collect('sess-1', completed);
  };

  const kept = await collectKept('Done.');
  assert.deepEqual([kept.provenance, kept.reply], ['native_export_to_local', 'Done.']);
  for (const reply of ['', '  ', '\n']) {
    const blank = await collectKept(reply);
    assert.deepEqual([blank.provenance, blank.reply], ['native_export_to_local', reply], JSON.stringify(reply));
  }
});

// Only cancel and the owner's policy end a turn: the runner is given its cancellation signal, and no wall clock or
// output bound of the app's own.
test('the adapter passes only a cancellation signal to the runner of a turn: no output bound, no wall clock',
  async () => {
    const ws = await workspace();
    let seen: { options: string[]; hasSignal: boolean } | null = null;
    const runner = async (
      _bin: string,
      _argv: string[],
      _cwd: string,
      _env?: Record<string, string>,
      opts: { timeoutMs?: number; signal?: AbortSignal } = {},
    ): Promise<RunResult> => {
      seen = { options: Object.keys(opts).filter((key) => key !== 'onStdout'), hasSignal: !!opts.signal };
      return { stdout: '{}', stderr: '', code: 0 };
    };
    const a = adapter(scriptConfig('console.log("ok")'), ws, ws, runner);
    const sub = await submitTurn(a, request());
    await waitForTerminal(a, '', sub);
    assert.deepEqual(seen, { options: ['signal'], hasSignal: true });
  });

test('an auth-gate failure is classified authentication and answers nothing about the account, which only the '
  + 'client\'s own read does', async () => {
  for (const kind of ['claude', 'codex'] as const) {
    const { native } = await fakeClientAdapter(kind, { turn: { authExpired: true } });
    const turn = await submitTurn(native, request(`attempt-auth-${kind}`));
    const observed = await waitForTerminal(native, '', turn);
    assert.equal(observed.state.turn, 'failed');
    assert.equal(observed.detail, 'The official client could not authenticate; sign in to it again.', kind);
    assert.equal(observed.classification, 'authentication', kind);
    assert.ok(!('accountAnswer' in observed), kind);
    assert.equal((await native.collect('', turn)).reason, observed.detail);
  }
});

test('a failed Claude Code turn names the provider\'s reason', async () => {
  const refusal = 'Claude Opus is not available on your plan. Switch models with /model.';
  const { native } = await fakeClientAdapter('claude', { turn: { fail: refusal } }, 'claude-opus-5');
  const turn = await submitTurn(native, request('attempt-refused-claude'));
  const observed = await waitForTerminal(native, '', turn);
  assert.equal(observed.state.turn, 'failed');
  assert.equal(observed.detail, `native turn failed: ${refusal}`);
});

test('a failed Codex turn reports the provider error as the attempt detail, so the router can see why', async () => {
  const ws = await workspace();
  const refusal = "The 'gpt-5.6' model is not supported when using Codex with a ChatGPT account.";
  const nested = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: refusal } });
  const events = [
    { type: 'thread.started', thread_id: 'sess-1' },
    { type: 'error', message: nested },
    { type: 'turn.failed', error: { message: nested } },
  ].map((event) => JSON.stringify(event)).join('\n');
  const codex = codexConfig('/bin/codex');
  const a = adapter(scriptConfig(`console.log(${JSON.stringify(events)}); process.exit(1)`, {
    parseTerminal: codex.parseTerminal, parseFailure: codex.parseFailure,
  }), ws);
  const sub = await submitTurn(a, request('attempt-model-refused'));
  const observed = await waitForTerminal(a, '', sub);
  assert.equal(observed.state.turn, 'failed');
  assert.equal(observed.detail, `native turn failed: ${refusal}`);
  assert.equal((await a.collect('', sub)).reason, `native turn failed: ${refusal}`);
});

test('a completed turn whose reply mentions a gate phrase stays completed and keeps its reply', async () => {
  const ws = await workspace();
  const gates = { authGate: /Invalid API key/i, parseReply: (out: string) => out.trim() };
  for (const text of ['the endpoint returns Invalid API key']) {
    const attemptId = `attempt-reply-${text.length}`;
    const a = adapter(scriptConfig(`console.log(${JSON.stringify(text)})`, gates), ws);
    const sub = await submitTurn(a, request(attemptId));
    const observed = await waitForTerminal(a, '', sub);
    assert.equal(observed.state.turn, 'completed', observed.detail);
    assert.equal(observed.state.delivery, 'acknowledged');
    assert.equal(observed.detail, undefined);
    assert.equal(observed.classification, undefined);
    assert.deepEqual(JSON.parse(await readFile(join(ws, attemptReceiptFilename(attemptId)), 'utf8')), { reply: text });
  }
});
