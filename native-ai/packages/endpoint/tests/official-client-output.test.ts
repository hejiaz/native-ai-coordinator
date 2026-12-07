// Each official client's turn output as the client printed it, sanitized and trimmed to what the product reads, read by
// the client's own config and replayed through a turn: what the client reports it ran in and refused decides the turn.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkerTurnRequest, isTurnTerminal, type ResolvedTarget, type TurnRequest } from '@native-ai/shared';
import {
  CliAgentAdapter, claudeCodeConfig, type CliAgentConfig, type RunResult,
} from '../src/providers/official-client/cli-agent.ts';
import type { RecordedTurn } from '../src/sdk/adapter.ts';

const lines = (...events: object[]) => `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;

/**
 * Claude Code 2.1.296 asked for a reply in auto mode, printing every event, and exited 0: its init event names `model`,
 * the model it was asked for, and `mode`, and its message names `ran`, the model that answered (`model` unless given).
 */
function claudeReply(model: string, mode: string, session: string, ran = model): string {
  return lines(
    { type: 'system', subtype: 'init', cwd: '/private/var/folders/T/native-ai-client-turn', session_id: session,
      model, permissionMode: mode, apiKeySource: 'none', claude_code_version: '2.1.296', output_style: 'default' },
    { type: 'assistant', message: { model: ran, type: 'message', role: 'assistant',
      content: [{ type: 'text', text: 'ready and waiting' }] }, parent_tool_use_id: null, session_id: session },
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' },
      session_id: session },
    { type: 'result', subtype: 'success', is_error: false, api_error_status: null, num_turns: 1,
      result: 'ready and waiting', stop_reason: 'end_turn', session_id: session, permission_denials: [],
      terminal_reason: 'completed' },
  );
}

/** claude-haiku-4-5 asked for auto mode: its init event names default, and its result says nothing of it. */
const HAIKU_DEFAULT = claudeReply('claude-haiku-4-5', 'default', 'session-haiku');
const SONNET_AUTO = claudeReply('claude-sonnet-5', 'auto', 'session-sonnet');

const HELP = '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "default", "plan")\n';
const TARGET: ResolvedTarget = {
  targetId: 'test/client#provider_default', surfaceId: 'test/client',
  key: { providerId: 'test', accountBindingId: 'test-account', nativeModeId: 'coding_agent',
    modelId: 'provider_default', effortId: 'provider_default' },
};

function request(attemptId: string): TurnRequest {
  return createWorkerTurnRequest({
    agentFolder: '.',
    attemptId, taskId: 'task-1', assignmentId: 'assignment-1', instructionRevision: 1,
    objective: 'do the thing',
    instructions: [{ instructionId: 'instruction-1', revision: 1, text: 'Complete the test task.',
      createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactRevisions: {}, inputArtifactIds: [],
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  });
}

/** A planner's turn: the brief its routing run composed, sent as the request's objective. */
function plannerRequest(attemptId: string): TurnRequest {
  return { version: 1, requestKind: 'router', attemptId, taskId: 'task-1', assignmentId: 'routing:run-1',
    agentFolder: '.', taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d', objective: 'Plan the task.', inputArtifactIds: [], inputArtifactRevisions: {}, inputHeadings: {} };
}

/**
 * A turn of `config` whose client prints `output` as it did and exits with its `code`: whole where the product asks for
 * every event as a line, and where it asks for json, its last line, the result object the client prints alone in that
 * format. The output is handed over one line at a time, as the client prints it; once the adapter stops the client, no
 * further line comes and the run reads as one the adapter terminated. `delivered` counts the lines handed over. With
 * `cancelledFirst`, the owner cancels the turn before its first line and the client still prints every line as it
 * exits, as a stopped client hands over what it had already printed.
 */
async function replayedTurn(
  t: TestContext, config: CliAgentConfig,
  output: { stdout: string; stderr?: string; code?: number; cancelledFirst?: boolean }, turnRequest: TurnRequest,
) {
  const ws = await mkdtemp(join(tmpdir(), 'nai-client-output-'));
  t.after(() => rm(ws, { recursive: true, force: true }));
  const turns: string[][] = [];
  let delivered = 0;
  const runner = async (
    _bin: string, argv: string[], _cwd: string, _env?: Record<string, string>,
    options: { signal?: AbortSignal; onStdout?(text: string): void } = {},
  ): Promise<RunResult> => {
    if (argv[0] === '--help') return { stdout: HELP, stderr: '', code: 0 };
    turns.push(argv);
    const json = argv[argv.indexOf('--output-format') + 1] === 'json';
    const printed = json ? `${output.stdout.trim().split('\n').at(-1)}\n` : output.stdout;
    const stderr = output.stderr ?? '';
    const stopped = (stdout: string): RunResult => ({ stdout, stderr, code: 130, aborted: true, signal: 'SIGTERM' });
    if (output.cancelledFirst) await native.cancel('pending-first-turn', turnRequest.attemptId);
    let stdout = '';
    for (const line of printed.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (options.signal?.aborted && !output.cancelledFirst) return stopped(stdout);
      delivered++;
      stdout += line;
      options.onStdout?.(line);
    }
    return options.signal?.aborted ? stopped(stdout) : { stdout, stderr, code: output.code ?? 0 };
  };
  const native = new CliAgentAdapter(config, TARGET, 'test-capacity', ws, ws, runner);
  const startedAt = Date.now();
  const recorded = (state: RecordedTurn['state']): RecordedTurn => ({
    attemptId: turnRequest.attemptId, request: turnRequest, state, attemptStartedAtMs: startedAt,
    sendStartedAt: new Date(startedAt).toISOString(),
  });
  const handle = await native.submit('pending-first-turn', recorded({
    delivery: 'submitted', turn: 'running', artifact: 'pending',
  }));
  const turn = recorded(handle.state);
  for (let polls = 0; polls < 300; polls++) {
    const observed = await native.observe('pending-first-turn', turn);
    if (isTurnTerminal(observed.state)) return { native, turn, observed, turns, delivered };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`attempt ${turnRequest.attemptId} did not become terminal`);
}

const REFUSED = 'the client refused this turn\'s actions under its permission mode: ';

test('Claude Code prints every event of a turn, and its config reads the result event', () => {
  const claude = claudeCodeConfig('/bin/claude');
  for (const argv of [claude.makeCreateArgv('prompt', 'worker'), claude.makeResumeArgv('session', 'prompt', 'worker')]) {
    const at = argv.indexOf('--output-format');
    assert.deepEqual(argv.slice(at, at + 3), ['--output-format', 'stream-json', '--verbose'], argv.join(' '));
  }
  assert.equal(claude.parseTerminal(SONNET_AUTO, 0), 'completed');
  assert.equal(claude.parseSessionId(SONNET_AUTO), 'session-sonnet');
  assert.equal(claude.parseReply?.(SONNET_AUTO), 'ready and waiting');
  assert.equal(claude.parsePermissionDenials?.(SONNET_AUTO), null);
  // The mode a turn ran in is judged as the client reports it, not read again from the finished output.
  assert.equal(claude.parsePermissionDenials?.(HAIKU_DEFAULT), null, 'its result event names no refused action');
});

test('a Claude Code turn whose init event names default mode is stopped at that event, before any reply or tool event',
  async (t) => {
    const haiku = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-haiku-4-5' }),
      { stdout: HAIKU_DEFAULT }, request('attempt-haiku-default'));
    const [argv] = haiku.turns;
    assert.equal(argv![argv!.indexOf('--permission-mode') + 1], 'auto', 'the turn asked for auto mode');
    assert.equal(haiku.delivered, 1, 'the client is stopped once it printed its init event');
    assert.equal(haiku.observed.state.turn, 'failed');
    assert.equal(haiku.observed.detail, `${REFUSED}it ran in default mode, not auto`);
    assert.equal(haiku.observed.classification, 'capability_changed', 'the router may pick another target');
    assert.equal(haiku.observed.boundLocator, undefined, 'a stopped turn reported no result, so binds no session');
    assert.equal((await haiku.native.collect('', haiku.turn)).provenance, 'unknown');

    // The same reply from a model that ran in auto mode runs to its end and completes, with its reply and session.
    const sonnet = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-sonnet-5' }),
      { stdout: SONNET_AUTO }, request('attempt-sonnet-auto'));
    assert.equal(sonnet.delivered, 4);
    assert.equal(sonnet.observed.state.turn, 'completed', sonnet.observed.detail);
    assert.equal(sonnet.observed.boundLocator, 'session-sonnet');
    assert.equal((await sonnet.native.collect('', sonnet.turn)).reply, 'ready and waiting');
  });

test('a Claude Code turn whose init event names any mode but auto is stopped there, as a refusal naming that mode',
  async (t) => {
    for (const mode of ['acceptEdits', 'plan', 'bypassPermissions', 'default', 'dontAsk']) {
      const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude'),
        { stdout: claudeReply('claude-sonnet-5', mode, `session-${mode}`) }, request(`attempt-${mode}`));
      assert.equal(ran.delivered, 1, mode);
      assert.equal(ran.observed.state.turn, 'failed', mode);
      assert.equal(ran.observed.detail, `${REFUSED}it ran in ${mode} mode, not auto`);
      assert.equal(ran.observed.classification, 'capability_changed', mode);
    }
  });

test('a planner\'s Claude Code turn asks for auto mode with no edit rule, and is held to it as a worker\'s is',
  async (t) => {
    const planned = await replayedTurn(t, claudeCodeConfig('/bin/claude'),
      { stdout: claudeReply('claude-sonnet-5', 'auto', 'session-plan') }, plannerRequest('attempt-plan'));
    const [argv] = planned.turns;
    assert.equal(argv![argv!.indexOf('--permission-mode') + 1], 'auto', argv!.join(' '));
    assert.equal(argv!.includes('--allowedTools'), false, 'a planner is pre-approved no edit');
    assert.equal(planned.observed.state.turn, 'completed', planned.observed.detail);
    assert.equal(planned.observed.permissionMode, 'auto', 'the mode it ran with is reported for the resume command');
    assert.equal(planned.observed.boundLocator, 'session-plan');
    assert.equal((await planned.native.collect('', planned.turn)).reply, 'ready and waiting');

    for (const mode of ['plan', 'default', 'acceptEdits']) {
      const left = await replayedTurn(t, claudeCodeConfig('/bin/claude'),
        { stdout: claudeReply('claude-sonnet-5', mode, `session-${mode}`) }, plannerRequest(`attempt-planner-${mode}`));
      assert.equal(left.delivered, 1, mode);
      assert.equal(left.observed.state.turn, 'failed', mode);
      assert.equal(left.observed.detail, `${REFUSED}it ran in ${mode} mode, not auto`);
      assert.equal(left.observed.classification, 'capability_changed', mode);
    }

    // Asked to write nothing, a planner that tries a write the client refuses fails as that refusal, naming the write,
    // whatever it then replied: it does not pass as a plan.
    const writing = claudeReply('claude-sonnet-5', 'auto', 'session-write').replace('"permission_denials":[]',
      '"permission_denials":[{"tool_name":"Write","tool_use_id":"toolu_1","tool_input":{"file_path":"plan.md"}}]');
    const wrote = await replayedTurn(t, claudeCodeConfig('/bin/claude'), { stdout: writing },
      plannerRequest('attempt-planner-write'));
    assert.equal(wrote.observed.state.turn, 'failed');
    assert.equal(wrote.observed.detail, `${REFUSED}Write plan.md`);
    assert.equal((await wrote.native.collect('', wrote.turn)).provenance, 'unknown');
  });

test('a Claude Code turn whose stream reports no mode it ran in is stopped as a named permission refusal, not as auto',
  async (t) => {
    const [, ...afterInit] = SONNET_AUTO.trim().split('\n');
    const result = afterInit.at(-1)!;
    const reported = {
      // Stopped at the assistant event, the first that is neither a startup event nor the init event.
      'no init event': `${afterInit.join('\n')}\n`,
      'an init event naming no mode': SONNET_AUTO.replace('"permissionMode":"auto",', ''),
      'an init event naming no readable mode': SONNET_AUTO.replace('"permissionMode":"auto"', '"permissionMode":7'),
      // A completed result cannot show the mode its turn ran in, even as the stream's last line, left unended.
      'a completed result event alone': `${result}\n`,
      'a completed result event alone, its line unended': result,
      // The mode refusal is named over the actions the result lists as refused, which it explains.
      'a completed result event alone, listing a refused action': `${result.replace('"permission_denials":[]',
        '"permission_denials":[{"tool_name":"Write","tool_input":{"file_path":"/tmp/out.json"}}]')}\n`,
      // Only a result reporting the client's own failure is read by it; any other cannot show the mode either.
      'a result event alone that reports no failure': `${result.replace('"is_error":false,', '')}\n`,
    };
    for (const [name, stdout] of Object.entries(reported)) {
      assert.notEqual(stdout, SONNET_AUTO, name);
      const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude'), { stdout },
        request(`attempt-${name.replaceAll(/\W+/g, '-')}`));
      assert.equal(ran.delivered, 1, name);
      assert.equal(ran.observed.state.turn, 'failed', name);
      assert.equal(ran.observed.detail, `${REFUSED}it did not report running in auto mode`, name);
      assert.equal(ran.observed.classification, 'capability_changed', name);
      assert.equal((await ran.native.collect('', ran.turn)).provenance, 'unknown', name);
    }
    // A client that reported no turn at all, as one whose sign-in expired, is read by its exit and its words instead.
    assert.equal(claudeCodeConfig('/bin/claude').parsePermissionDenials?.(''), null);
  });

test('startup events before the init event are waited through', async (t) => {
  // A SessionStart hook's events, in the shapes Claude Code's SDK reference gives them, print before the init event.
  const hook = { hook_id: 'hook-1', hook_name: 'SessionStart:startup', hook_event: 'SessionStart',
    session_id: 'session-sonnet' };
  const stdout = lines(
    { type: 'system', subtype: 'hook_started', ...hook, uuid: 'event-1' },
    { type: 'system', subtype: 'hook_progress', ...hook, stdout: 'loading', stderr: '', output: 'loading',
      uuid: 'event-2' },
    { type: 'system', subtype: 'hook_response', ...hook, output: 'loaded', stdout: 'loaded', stderr: '', exit_code: 0,
      outcome: 'success', uuid: 'event-3' },
  ) + SONNET_AUTO;
  const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude'), { stdout }, request('attempt-hooked'));
  assert.equal(ran.delivered, 7, 'every line was handed over');
  assert.equal(ran.observed.state.turn, 'completed', ran.observed.detail);
  assert.equal((await ran.native.collect('', ran.turn)).reply, 'ready and waiting');
});

test('a failed result printed before any init event is read as the client\'s own failure, not as a permission refusal',
  async (t) => {
    // Claude Code refused to start: a resume whose conversation a background session holds ends in this result alone.
    const stdout = lines({ type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ['the conversation is held by a session running in the background'],
      startup_failure_reason: 'session_held_by_background', session_id: 'session-held', permission_denials: [] });
    const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude'), { stdout, code: 1 },
      request('attempt-refused-start'));
    assert.equal(ran.observed.state.turn, 'failed');
    assert.notEqual(ran.observed.classification, 'capability_changed');
    // Its reason is the errors list such a result carries in place of a reply.
    assert.equal(ran.observed.detail,
      'native turn failed: the conversation is held by a session running in the background');
  });

test('a Claude Code turn that leaves auto mode after its init event is stopped at the event that says so',
  async (t) => {
    // A status event, in the shape Claude Code's SDK reference gives it, names the mode the turn runs in from then on.
    const [init, ...rest] = SONNET_AUTO.trim().split('\n');
    const withStatus = (fields: object) => `${[init!, JSON.stringify({ type: 'system', subtype: 'status',
      ...fields, uuid: 'event-status', session_id: 'session-sonnet' }), ...rest].join('\n')}\n`;
    const left = await replayedTurn(t, claudeCodeConfig('/bin/claude'),
      { stdout: withStatus({ status: null, permissionMode: 'default' }) }, request('attempt-left-auto'));
    assert.equal(left.delivered, 2, 'the client is stopped once it printed the status event');
    assert.equal(left.observed.state.turn, 'failed');
    assert.equal(left.observed.detail, `${REFUSED}it ran in default mode, not auto`);
    assert.equal(left.observed.classification, 'capability_changed');
    assert.equal(left.observed.boundLocator, undefined);

    // A status event that names auto, or no mode, leaves the turn running.
    for (const fields of [{ status: null, permissionMode: 'auto' }, { status: 'compacting' }]) {
      const kept = await replayedTurn(t, claudeCodeConfig('/bin/claude'), { stdout: withStatus(fields) },
        request(`attempt-status-${fields.status ?? 'auto'}`));
      assert.equal(kept.delivered, 5, JSON.stringify(fields));
      assert.equal(kept.observed.state.turn, 'completed', kept.observed.detail);
    }
  });

test('an owner\'s cancel keeps its own reason though the client prints an event the mode check refuses as it stops',
  async (t) => {
    const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-haiku-4-5' }),
      { stdout: HAIKU_DEFAULT, cancelledFirst: true }, request('attempt-cancelled'));
    assert.equal(ran.delivered, 4, 'the client printed every line as it stopped');
    assert.equal(ran.observed.state.turn, 'failed');
    assert.equal(ran.observed.detail, 'turn was cancelled by the controller and the CLI process was terminated');
    assert.equal(ran.observed.classification, undefined);
  });

test('a Claude Code turn is bound to the session its result event names, the event its outcome is read from',
  async (t) => {
    // Every event names the session; where the init event names another, the result event's report decides.
    const [init, ...rest] = SONNET_AUTO.trim().split('\n');
    const stdout = `${[init!.replace('session-sonnet', 'session-started'), ...rest].join('\n')}\n`;
    assert.equal(claudeCodeConfig('/bin/claude').parseSessionId(stdout), 'session-sonnet');
    const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude'), { stdout }, request('attempt-session'));
    assert.equal(ran.delivered, 4);
    assert.equal(ran.observed.state.turn, 'completed', ran.observed.detail);
    assert.equal(ran.observed.boundLocator, 'session-sonnet');
  });

test('a Claude Code turn reports as its model the one its own messages name, not the one it was asked for',
  async (t) => {
    // Asked for claude-haiku-4-5, the client's init event repeated that name and its messages named the exact model
    // claude-haiku-4-5-20251001. That turn ran in default mode; here it runs in auto, so it runs to its end.
    const exact = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-haiku-4-5' }),
      { stdout: claudeReply('claude-haiku-4-5', 'auto', 'session-exact', 'claude-haiku-4-5-20251001') },
      request('attempt-exact-model'));
    assert.equal(exact.observed.state.turn, 'completed', exact.observed.detail);
    assert.equal(exact.observed.observedModel, 'claude-haiku-4-5-20251001');

    // Asked for the alias haiku, Claude Code 2.1.308's messages named claude-haiku-5-5. What its init event names for an
    // alias is not known, and is not read.
    const alias = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'haiku' }),
      { stdout: claudeReply('haiku', 'auto', 'session-alias', 'claude-haiku-5-5') }, request('attempt-alias-model'));
    const [argv] = alias.turns;
    assert.equal(argv![argv!.indexOf('--model') + 1], 'haiku', 'the turn asked for the alias');
    assert.equal(alias.observed.state.turn, 'completed', alias.observed.detail);
    assert.equal(alias.observed.observedModel, 'claude-haiku-5-5');

    // A turn stopped at its init event printed no message, so it reports no model, whatever it was asked for.
    const stopped = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-haiku-4-5' }),
      { stdout: HAIKU_DEFAULT }, request('attempt-stopped-model'));
    assert.equal(stopped.delivered, 1);
    assert.equal(stopped.observed.state.turn, 'failed');
    assert.equal(stopped.observed.observedModel, undefined);
  });

test('a message a subagent printed inside a Claude Code turn does not name the model the turn ran', async (t) => {
  // A subagent's message names the tool use that started it, in the shape Claude Code's SDK reference gives it (no
  // recorded turn shows one); the owner cancelled the turn while the subagent ran.
  const [init, own] = claudeReply('claude-opus-5-5', 'auto', 'session-subagent').trim().split('\n');
  const subagent = JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-5-5', type: 'message',
    role: 'assistant', content: [{ type: 'text', text: 'searching' }] }, parent_tool_use_id: 'toolu_1',
    session_id: 'session-subagent' });
  const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-opus-5-5' }),
    { stdout: `${[init, own, subagent].join('\n')}\n`, cancelledFirst: true }, request('attempt-subagent-model'));
  assert.equal(ran.delivered, 3);
  assert.equal(ran.observed.state.turn, 'failed');
  assert.equal(ran.observed.observedModel, 'claude-opus-5-5');
});

/**
 * Claude Code 2.1.310 printing a turn that ended on an API error, its message objects as its own transcripts recorded
 * them (sanitized): its model's message calling a tool, then the message the client writes itself for the error. That
 * message names the client's marker `<synthetic>` as its model; the client prints it as the session's own assistant
 * event, and its result event reports the failure with the error's text.
 */
const RATE_LIMITED = 'API Error: Request rejected (429) · [{"error":{"code":429,"message":"Resource exhausted. Please try '
  + 'again later.","status":"RESOURCE_EXHAUSTED"}}]';
const OPUS_TOOL_CALL = { model: 'claude-opus-5-5', id: 'msg_1', type: 'message', role: 'assistant',
  content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls', description: 'List files' } }],
  container: null, stop_reason: 'tool_use', stop_sequence: null, stop_details: null };
const API_ERROR_MESSAGE = { diagnostics: null, id: 'msg_2', container: null, model: '<synthetic>', role: 'assistant',
  stop_details: null, stop_reason: 'stop_sequence', stop_sequence: '', type: 'message',
  usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text: RATE_LIMITED }],
  context_management: null };

function claudeApiError(session: string, ...messages: object[]): string {
  return lines(
    { type: 'system', subtype: 'init', cwd: '/workspace/project', session_id: session, model: 'claude-opus-5-5',
      permissionMode: 'auto', apiKeySource: 'none', claude_code_version: '2.1.310' },
    ...messages.flatMap((message) => [
      { type: 'assistant', message, parent_tool_use_id: null, session_id: session,
        ...message === API_ERROR_MESSAGE ? { error: 'rate_limit' } : {} },
      ...message === OPUS_TOOL_CALL ? [{ type: 'user', message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'README.md' }] },
      parent_tool_use_id: null, session_id: session }] : [],
    ]),
    { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, num_turns: 2,
      result: RATE_LIMITED, stop_reason: 'stop_sequence', session_id: session, permission_denials: [] },
  );
}

test('a message Claude Code writes itself for an API error does not name the model the turn ran', async (t) => {
  // The model's own message names the model that ran, though the client's error message comes after it.
  const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-opus-5-5' }),
    { stdout: claudeApiError('session-api-error', OPUS_TOOL_CALL, API_ERROR_MESSAGE) },
    request('attempt-api-error-model'));
  assert.equal(ran.observed.state.turn, 'failed');
  assert.equal(ran.observed.detail, `native turn failed: ${RATE_LIMITED}`);
  assert.equal(ran.observed.observedModel, 'claude-opus-5-5');

  // A turn whose only messages are the client's own names no model that ran.
  const errorOnly = claudeApiError('session-api-error-only', API_ERROR_MESSAGE, API_ERROR_MESSAGE);
  assert.equal(claudeCodeConfig('/bin/claude').parseModel?.(errorOnly), null);
  const unknown = await replayedTurn(t, claudeCodeConfig('/bin/claude', { model: 'claude-opus-5-5' }),
    { stdout: errorOnly }, request('attempt-api-error-only-model'));
  assert.equal(unknown.observed.state.turn, 'failed');
  assert.equal(unknown.observed.detail, `native turn failed: ${RATE_LIMITED}`);
  assert.equal(unknown.observed.observedModel, undefined);
});

test('a completed Claude Code turn hands back the usage its own rate-limit event reports, each window by its reset',
  async (t) => {
    // Claude Code prints a rate_limit_event in every turn's stream (kept 2026-10-18): the share of each window used and
    // when it resets. The last one printed is the account's state when the turn ended.
    const [init, message, , result] = claudeReply('claude-opus-5-5', 'auto', 'session-usage').trim().split('\n');
    const usage = (fiveHour: number) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: {
      status: 'allowed', resetsAt: 1792375200, rateLimitType: 'five_hour', overageStatus: 'rejected',
      isUsingOverage: false, unifiedWindows: {
        five_hour: { utilization: fiveHour, resetsAt: 1792375200 },
        seven_day: { utilization: 0.02, resetsAt: 1792897200 },
      } }, session_id: 'session-usage' });
    const ran = await replayedTurn(t, claudeCodeConfig('/bin/claude'),
      { stdout: `${[init, usage(0.09), message, usage(0.21), result].join('\n')}\n` }, request('attempt-usage'));
    assert.equal(ran.observed.state.turn, 'completed', ran.observed.detail);
    const collected = await ran.native.collect('pending-first-turn', { ...ran.turn, state: ran.observed.state });
    const resource = collected.subscriptionResource;
    assert.ok(resource, 'the turn hands back its usage');
    assert.deepEqual(resource.windows, [
      { windowId: 'five_hour', usedPercent: 21, resetsAt: '2026-10-19T02:00:00.000Z', durationMinutes: 300 },
      { windowId: 'seven_day', usedPercent: 2, resetsAt: '2026-10-25T03:00:00.000Z', durationMinutes: 10_080 },
    ]);
    assert.equal(resource.ordinaryUsageAllowed, true);
    assert.equal(resource.source, 'completion_metadata');
    assert.equal(resource.confidence, 'reported');
    assert.equal(resource.state, 'fresh');
    assert.equal(resource.providerId, TARGET.key.providerId);
    assert.equal(resource.accountBindingId, TARGET.key.accountBindingId);
    assert.equal(resource.quotaPoolId, 'test/coding_agent', 'the manifest names the pool the turn spent');

    // A turn whose events report no window hands back none.
    const bare = await replayedTurn(t, claudeCodeConfig('/bin/claude'), { stdout: SONNET_AUTO }, request('attempt-bare'));
    const none = await bare.native.collect('pending-first-turn', { ...bare.turn, state: bare.observed.state });
    assert.equal(none.subscriptionResource, undefined);
  });
