// Where an official client starts a turn: its task's agent folder, a subfolder of the workspace or the root itself. Only
// the client's starting directory moves; its inputs, outputs and the tasks' folders stay at the workspace root.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWorkerTurnRequest, isTurnTerminal, sha256, type ReadyFileArtifactRef, type ResolvedTarget, type TurnRequest,
} from '@native-ai/shared';
import { sessionOutputFolder } from '@native-ai/workspace';
import {
  CliAgentAdapter, claudeCodeConfig, codexConfig, type CliAgentConfig, type RunResult,
} from '../src/providers/official-client/cli-agent.ts';
import {
  formatTurnRequest, NativeTurnInputRefusedError, NativeTurnNotSentError, type RecordedTurn, type ArtifactResolver,
} from '../src/sdk/adapter.ts';

const TARGET: ResolvedTarget = {
  targetId: 'test/client#provider_default', surfaceId: 'test/client',
  key: { providerId: 'test', accountBindingId: 'test-account', nativeModeId: 'coding_agent',
    modelId: 'provider_default', effortId: 'provider_default' },
};
const HELP = '  --permission-mode <mode>  Permission mode (choices: "acceptEdits", "auto", "default", "plan")\n';
const CLAUDE_DONE = [
  { type: 'system', subtype: 'init', session_id: 's1', permissionMode: 'auto' },
  { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'done', session_id: 's1' },
].map((event) => JSON.stringify(event)).join('\n');
const TASK_FOLDER = '.native-ai/tasks/2026-10-20-0a1b2c3d';

function request(agentFolder: string, extra: Partial<Parameters<typeof createWorkerTurnRequest>[0]> = {}): TurnRequest {
  return createWorkerTurnRequest({
    attemptId: `attempt-${agentFolder}`, taskId: 'task-1', assignmentId: 'assignment-1', instructionRevision: 1,
    objective: 'write the summary', instructions: [{ instructionId: 'i1', revision: 1, text: 'Write the summary.',
      createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactRevisions: {}, inputArtifactIds: [], taskFolder: TASK_FOLDER,
    agentFolder, ...extra,
  });
}

/** A workspace holding A/A1, in a scratch folder removed after the test. */
async function workspace(t: TestContext): Promise<string> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'nai-agent-folder-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  await mkdir(join(root, 'A', 'A1'), { recursive: true });
  return root;
}

interface Run { argv: string[]; cwd: string }

/**
 * An official client over `config` signed in to the bound account, whose every command is recorded; a worker turn writes
 * summary.md in its session output folder, from the workspace root, and prints `printed`.
 */
function client(
  config: CliAgentConfig, root: string, printed = CLAUDE_DONE, resolve?: ArtifactResolver,
) {
  const coordinatorSessionId = `session:${randomUUID()}`;
  const runs: Run[] = [];
  let turn: TurnRequest | undefined;
  const runner = async (_bin: string, argv: string[], cwd: string): Promise<RunResult> => {
    runs.push({ argv, cwd });
    if (argv[0] === '--help') return { stdout: HELP, stderr: '', code: 0 };
    if (argv[0] === 'auth') return { stdout: 'native-account-1', stderr: '', code: 0 };
    if (turn?.requestKind === 'worker') {
      const outputFolder = sessionOutputFolder(turn.taskFolder, coordinatorSessionId);
      await mkdir(join(root, outputFolder), { recursive: true });
      await writeFile(join(root, outputFolder, 'summary.md'), 'the summary');
    }
    return { stdout: printed, stderr: '', code: 0 };
  };
  const native = new CliAgentAdapter(
    { ...config, accountProbe: {
      argv: ['auth'], timeoutMs: 1_000,
      classify: (result) => ({ status: 'available', billing: 'subscription_verified', nativeAccountId: result.stdout }),
    } },
    TARGET, 'test-capacity', root, join(root, '..', 'state'), runner, resolve,
    { expectedNativeAccountId: 'native-account-1', runner, environment: {} },
  );
  const submit = async (turnRequest: TurnRequest, locator = 'pending-first-turn') => {
    turn = turnRequest;
    await native.preflight(locator, turnRequest);
    const record = (state: RecordedTurn['state'], attemptStartedAtMs: number): RecordedTurn => ({
      attemptId: turnRequest.attemptId, request: turnRequest, state, attemptStartedAtMs,
      sendStartedAt: new Date(attemptStartedAtMs).toISOString(),
    });
    const handle = await native.submit(locator, record(
      { delivery: 'prepared', turn: 'not_started', artifact: 'pending' }, Date.now()));
    for (let i = 0; i < 200; i++) {
      const snapshot = await native.observe(locator, record(handle.state, handle.attemptStartedAtMs));
      if (isTurnTerminal(snapshot.state)) return { native, recorded: record(snapshot.state, handle.attemptStartedAtMs) };
      await new Promise((settle) => setTimeout(settle, 5));
    }
    throw new Error('the turn did not end');
  };
  const launches = () => runs.filter(({ argv }) => argv.includes('--'));
  return { native, runs, launches, submit, coordinatorSessionId };
}

test('Claude Code and Codex get the workspace root beside a subfolder start, and nothing more at the root', () => {
  const root = '/Users/owner/Studio';
  const claude = claudeCodeConfig('/bin/claude');
  const turn = ['--permission-mode', 'auto'];
  const tail = ['--output-format', 'stream-json', '--verbose', '--', 'p'];
  assert.deepEqual(claude.makeCreateArgv('p', 'worker'),
    ['-p', ...turn, '--allowedTools', 'Edit(./.native-ai/tasks/**)', ...tail]);
  assert.deepEqual(claude.makeResumeArgv('sid', 'p', 'worker'),
    ['-p', '--resume', 'sid', ...turn, '--allowedTools', 'Edit(./.native-ai/tasks/**)', ...tail]);
  assert.deepEqual(claude.makeCreateArgv('p', 'worker', root),
    ['-p', ...turn, '--add-dir', root, '--allowedTools', 'Edit(//Users/owner/Studio/.native-ai/tasks/**)', ...tail]);
  assert.deepEqual(claude.makeResumeArgv('sid', 'p', 'worker', root),
    ['-p', '--resume', 'sid', ...turn, '--add-dir', root, '--allowedTools',
      'Edit(//Users/owner/Studio/.native-ai/tasks/**)', ...tail]);

  const codex = codexConfig('/bin/codex');
  const provider = ['-c', 'model_provider="openai"'];
  const writable = ['-c', 'sandbox_workspace_write.writable_roots=["/Users/owner/Studio"]'];
  assert.deepEqual(codex.makeCreateArgv('p', 'worker'),
    ['exec', '--json', '--skip-git-repo-check', ...provider, '-s', 'workspace-write', '--', 'p']);
  assert.deepEqual(codex.makeResumeArgv('sid', 'p', 'worker'),
    ['exec', 'resume', 'sid', '--json', '--skip-git-repo-check', ...provider, '-c', 'sandbox_mode=workspace-write',
      '--', 'p']);
  assert.deepEqual(codex.makeCreateArgv('p', 'worker', root),
    ['exec', '--json', '--skip-git-repo-check', ...provider, '-s', 'workspace-write', ...writable, '--', 'p']);
  assert.deepEqual(codex.makeResumeArgv('sid', 'p', 'worker', root),
    ['exec', 'resume', 'sid', '--json', '--skip-git-repo-check', ...provider, '-c', 'sandbox_mode=workspace-write',
      ...writable, '--', 'p']);
});

test('a session input runs as a worker\'s turn does, and a planner started in a subfolder is given the root to read '
  + 'and nothing to write', () => {
  const root = '/Users/owner/Studio';
  const claude = claudeCodeConfig('/bin/claude');
  const codex = codexConfig('/bin/codex');
  // An input the user sends into a worker's session goes on with its work, in the worker's mode and sandbox.
  for (const config of [claude, codex]) {
    for (const at of [undefined, root]) {
      assert.deepEqual(config.makeCreateArgv('p', 'session_input', at), config.makeCreateArgv('p', 'worker', at));
      assert.deepEqual(config.makeResumeArgv('sid', 'p', 'session_input', at),
        config.makeResumeArgv('sid', 'p', 'worker', at));
    }
  }
  // A planner writes nothing: Claude Code has the root to read in auto mode with no rule to edit there and its write
  // tools denied, and Codex no writable root beside its read-only sandbox.
  const tail = ['--output-format', 'stream-json', '--verbose', '--', 'p'];
  const denied = ['--disallowedTools', 'Write,Edit,NotebookEdit,EnterWorktree'];
  assert.deepEqual(claude.makeCreateArgv('p', 'router', root),
    ['-p', '--permission-mode', 'auto', '--add-dir', root, ...denied, ...tail]);
  assert.deepEqual(claude.makeResumeArgv('sid', 'p', 'router', root),
    ['-p', '--resume', 'sid', '--permission-mode', 'auto', '--add-dir', root, ...denied, ...tail]);
  const provider = ['-c', 'model_provider="openai"'];
  assert.deepEqual(codex.makeCreateArgv('p', 'router', root),
    ['exec', '--json', '--skip-git-repo-check', ...provider, '-s', 'read-only', '--', 'p']);
  assert.deepEqual(codex.makeResumeArgv('sid', 'p', 'router', root),
    ['exec', 'resume', 'sid', '--json', '--skip-git-repo-check', ...provider, '-c', 'sandbox_mode=read-only',
      '--', 'p']);
});

test('a turn starts its client in its task\'s agent folder, while its inputs and its output stay at the workspace root',
  async (t) => {
    const root = await workspace(t);
    await mkdir(join(root, 'briefs'));
    await writeFile(join(root, 'briefs', 'launch.md'), 'the brief');
    const brief: ReadyFileArtifactRef = {
      artifactId: 'brief', workspaceId: 'workspace-1', relativePath: 'briefs/launch.md',
      revisionHash: sha256('the brief'), readiness: 'ready', sourceTimestamp: '2026-10-20T00:00:00.000Z',
      provenance: 'user_supplied', accessMethod: 'live',
    };
    const { runs, launches, submit, coordinatorSessionId } = client(claudeCodeConfig('/bin/claude'), root, CLAUDE_DONE,
      async () => ({ artifact: brief, sourceRoot: root }));
    const turnRequest = request('A/A1', {
      inputArtifactIds: ['brief'], inputArtifactRevisions: { brief: brief.revisionHash },
      workspaceToolSessionId: coordinatorSessionId,
    });
    const { native, recorded } = await submit(turnRequest);

    const [launch] = launches();
    assert.equal(launch?.cwd, join(root, 'A', 'A1'), 'the client starts in the agent folder');
    assert.deepEqual(runs.filter((run) => run !== launch && run.cwd !== root), [],
      'its account and help reads stay at the workspace root');
    assert.equal(launch.argv[launch.argv.indexOf('--add-dir') + 1], root);
    const prompt = launch.argv.at(-1)!;
    assert.ok(prompt.includes(`You start in A/A1/. Every path in this turn is relative to the workspace root, ${root}.`),
      'the client is told the root it was given');
    assert.ok(prompt.includes('\n\nYour input: briefs/launch.md. '), 'the input is named from the workspace root');
    const outputFolder = sessionOutputFolder(TASK_FOLDER, coordinatorSessionId);
    assert.ok(prompt.includes('A deliverable the step names, such as a file at a path it gives or a project in your ' +
      'working folder, goes where the step names it, as its one copy; name its path in your reply. Put any other ' +
      `files you produce in ${outputFolder}/; they and your reply are this step's result and are handed on.`), prompt);
    const collected = await native.collect('pending-first-turn', recorded);
    assert.equal(collected.reply, 'done');
    assert.equal(await readFile(join(root, outputFolder, 'summary.md'), 'utf8'), 'the summary');
  });

test('a turn at the workspace root starts in the root, with no added directory or rule', async (t) => {
  const root = await workspace(t);
  const claude = claudeCodeConfig('/bin/claude');
  const { launches, submit } = client(claude, root);
  await submit(request('.'));
  const [launch] = launches();
  assert.equal(launch?.cwd, root);
  const prompt = launch.argv.at(-1)!;
  assert.deepEqual(launch.argv, claude.makeCreateArgv(prompt, 'worker'));
  assert.doesNotMatch(prompt, /You start in/);

  const codex = codexConfig('/bin/codex');
  const second = client(codex, root, '{"type":"thread.started","thread_id":"t1"}\n{"type":"turn.completed"}\n');
  await second.submit(request('.'));
  const [codexLaunch] = second.launches();
  assert.equal(codexLaunch?.cwd, root);
  assert.deepEqual(codexLaunch.argv, codex.makeCreateArgv(codexLaunch.argv.at(-1)!, 'worker'));
});

test('Codex started in a subfolder keeps the workspace root writable, on its first turn and on a resume', async (t) => {
  const root = await workspace(t);
  const codex = codexConfig('/bin/codex');
  const { launches, submit, coordinatorSessionId } = client(codex, root,
    '{"type":"thread.started","thread_id":"t1"}\n{"type":"turn.completed"}\n');
  const reaching = request('A', { workspaceToolSessionId: coordinatorSessionId });
  await submit(reaching);
  await submit({ ...reaching, attemptId: 'attempt-resume', assignmentId: 'assignment-resume' }, 'thread-1');
  for (const { argv } of launches()) {
    assert.ok(argv.at(-1)!.includes(`${sessionOutputFolder(TASK_FOLDER, coordinatorSessionId)}/`),
      'new assignments in one session keep the same output scope');
  }
  const writable = `sandbox_workspace_write.writable_roots=[${JSON.stringify(root)}]`;
  assert.deepEqual(launches().map(({ argv, cwd }) => [argv[1], cwd, argv[argv.indexOf(writable) - 1]]),
    [['--json', join(root, 'A'), '-c'], ['resume', join(root, 'A'), '-c']]);
});

/** A turn refused before its client ran: nothing was sent, and the failure says why, so the task routes again. */
const refusedUnsent = (reason: RegExp) => (error: unknown) => error instanceof NativeTurnNotSentError &&
  error.classification === 'integration_failure' && reason.test(error.message);

test('a checkout without the task\'s agent folder, or one whose folder is gone by the launch, launches nothing',
  async (t) => {
    const checkout = await workspace(t);
    const { runs, native } = client(claudeCodeConfig('/bin/claude'), checkout);
    await assert.rejects(() => native.preflight('pending-first-turn', request('B')), refusedUnsent(/"B" is missing/));
    assert.equal(runs.length, 0, 'no client command ran for a checkout without the folder');

    const turnRequest = request('A/A1');
    await native.preflight('pending-first-turn', turnRequest);
    await rm(join(checkout, 'A', 'A1'), { recursive: true });
    await assert.rejects(() => native.submit('pending-first-turn', {
      attemptId: turnRequest.attemptId, request: turnRequest, attemptStartedAtMs: Date.now(),
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' },
    }), refusedUnsent(/"A\/A1" is missing/));
    assert.equal(runs.filter(({ argv }) => argv.includes('--')).length, 0, 'the launch was refused unsent');
  });

test('Claude Code\'s project settings are checked from the folder it starts in', async (t) => {
  const root = await workspace(t);
  const home = join(root, '..', 'home');
  await mkdir(home);
  const prior = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (prior === undefined) delete process.env.HOME; else process.env.HOME = prior; });
  await mkdir(join(root, 'A', 'A1', '.claude'));
  await writeFile(join(root, 'A', 'A1', '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: './key.sh' }));
  const { native, runs } = client(claudeCodeConfig('/bin/claude'), root);
  await native.preflight('pending-first-turn', request('.'));
  await assert.rejects(() => native.preflight('pending-first-turn', request('A/A1')),
    refusedUnsent(/project configuration blocked.*apiKeyHelper/));
  assert.equal(runs.filter(({ argv }) => argv.includes('--')).length, 0);
});

test('an official client started in a subfolder is told where it starts and what every path is relative to', () => {
  const root = '/Users/owner/Studio';
  const line = 'You start in A/A1/. Every path in this turn is relative to the workspace root, /Users/owner/Studio.';
  assert.ok(formatTurnRequest(request('A/A1'), [], 'official_client', root).includes(`\n\n${line}\n\n`));
  assert.doesNotMatch(formatTurnRequest(request('.'), [], 'official_client', root), /You start in/);
  assert.doesNotMatch(formatTurnRequest(request('A/A1'), [], 'browser'), /You start in/,
    'a browser chat has no starting folder');
  const ask: TurnRequest = {
    version: 1, requestKind: 'session_input', sessionInputMode: 'ask', attemptId: 'ask', taskId: 'task-1',
    assignmentId: 'session-input:ask', objective: 'What changed?', inputArtifactIds: [], agentFolder: 'A/A1', taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  };
  assert.ok(formatTurnRequest(ask, [], 'official_client', root).includes(line), 'every kind of turn is told');
});

test('official clients consume exact cross-checkout text without changing their execution or writable root', async (t) => {
  const root = await workspace(t);
  const producer = join(root, '..', 'producer');
  await mkdir(producer);
  const contents = 'The complete source report, including the final correction.\n';
  await writeFile(join(producer, 'report.md'), contents);
  await writeFile(join(root, 'report.md'), 'Different consumer-checkout bytes.');
  const artifact: ReadyFileArtifactRef = {
    artifactId: 'producer-report', workspaceId: 'workspace-1', relativePath: 'report.md',
    revisionHash: sha256(contents), readiness: 'ready', sourceTimestamp: new Date().toISOString(),
    producerAttemptId: 'producer-attempt', provenance: 'native_write', accessMethod: 'live',
    worktreeId: 'producer-worktree', baseCommit: 'a'.repeat(40),
  };
  for (const config of [claudeCodeConfig('/bin/claude'), codexConfig('/bin/codex')]) {
    const output = config.providerName === 'anthropic' ? CLAUDE_DONE
      : '{"type":"thread.started","thread_id":"t1"}\n{"type":"turn.completed"}\n';
    const { launches, submit, coordinatorSessionId } = client(config, root, output,
      async () => ({ artifact, sourceRoot: producer }));
    await submit(request('A', { inputArtifactIds: [artifact.artifactId], workspaceToolSessionId: coordinatorSessionId,
      inputArtifactRevisions: { [artifact.artifactId]: artifact.revisionHash } }));
    const [launch] = launches();
    assert.ok(launch);
    assert.equal(launch.cwd, join(root, 'A'));
    // The consumer checkout holds other bytes at the same path, so the file is handed inline and never named as an
    // input in the client's folder.
    const prompt = launch.argv.find((arg) => arg.includes(contents));
    assert.ok(prompt?.endsWith(`\n\nThe files you are given follow in full.\n--- report.md ---\n${contents}--- end ---`),
      prompt);
    assert.doesNotMatch(prompt!, /Your inputs?:|Input files/, 'the entire producer revision reaches the native turn');
    assert.ok(launch.argv.every((arg) => !arg.includes(producer)), 'no source-checkout path or write grant is added');
  }
  assert.equal(await readFile(join(root, 'report.md'), 'utf8'), 'Different consumer-checkout bytes.');
  assert.equal(await readFile(join(producer, 'report.md'), 'utf8'), contents);
});

// A worker in its own working copy is handed the task's instructions file from the main checkout, inline, as any file of
// another checkout; it is told what that file is all the same, which is what keeps its step its job (owner, 2026-11-28).
test('an official client in its own working copy handed task.md inline is told it is context', async (t) => {
  const root = await workspace(t);
  const main = join(root, '..', 'main');
  const taskFolder = TASK_FOLDER;
  await mkdir(join(main, taskFolder), { recursive: true });
  const contents = '# Task\n\nThe user\'s instructions (2026-11-28): Reply in the shape below.\n';
  await writeFile(join(main, taskFolder, 'task.md'), contents);
  const artifact: ReadyFileArtifactRef = {
    artifactId: 'task-md', workspaceId: 'workspace-1', relativePath: `${taskFolder}/task.md`,
    revisionHash: sha256(contents), readiness: 'ready', sourceTimestamp: new Date().toISOString(),
    provenance: 'user_supplied', accessMethod: 'controller',
  };
  const { launches, submit, coordinatorSessionId } = client(claudeCodeConfig('/bin/claude'), root, CLAUDE_DONE,
    async () => ({ artifact, sourceRoot: main }));
  await submit(request('A', { inputArtifactIds: [artifact.artifactId], workspaceToolSessionId: coordinatorSessionId,
    inputArtifactRevisions: { [artifact.artifactId]: artifact.revisionHash } }));
  const prompt = launches()[0]!.argv.find((arg) => arg.includes(contents))!;
  assert.ok(prompt.includes(`\n\n${taskFolder}/task.md is the user's request for the whole task, given for context; ` +
    'the step above is your job. A deliverable the step names'), prompt);
  assert.doesNotMatch(prompt, /Your inputs?:/, 'a file of another checkout is not named as one in the client\'s folder');
});

// A file the client is handed inline from another checkout is the turn's own input, which the same bounds refuse as on a
// browser surface: not text, past the per-file bound, or past the set's count or total. The turn made nothing, and
// trying again cannot change that, so it is refused as its own input, for its planner to narrow or split, never as a
// fault of the harness its task would pause on and Resume repeat.
test('a required cross-checkout binary refuses the official client\'s turn as its own input', async (t) => {
  const root = await workspace(t);
  const producer = join(root, '..', 'producer');
  await mkdir(producer);
  const bytes = Buffer.from('%PDF-1.7\n\0native binary report\n');
  await writeFile(join(producer, 'report.pdf'), bytes);
  const artifact: ReadyFileArtifactRef = {
    artifactId: 'producer-pdf', workspaceId: 'workspace-1', relativePath: 'report.pdf',
    revisionHash: sha256(bytes), readiness: 'ready', sourceTimestamp: new Date().toISOString(),
    producerAttemptId: 'producer-attempt', provenance: 'native_export_to_local', accessMethod: 'snapshot',
    worktreeId: 'producer-worktree', baseCommit: 'a'.repeat(40),
  };
  const { native, launches } = client(claudeCodeConfig('/bin/claude'), root, CLAUDE_DONE,
    async () => ({ artifact, sourceRoot: producer }));
  await assert.rejects(native.preflight('pending-first-turn', request('A', {
    inputArtifactIds: [artifact.artifactId], inputArtifactRevisions: { [artifact.artifactId]: artifact.revisionHash },
  })), (error: unknown) => error instanceof NativeTurnInputRefusedError && error.madeNothing &&
    /report\.pdf.*not text/.test(error.message));
  assert.equal(launches().length, 0);
});
