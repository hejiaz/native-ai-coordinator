// Smoke test: prove the endpoint module's public API resolves across the three workspace packages
// (@native-ai/shared, @native-ai/workspace, @native-ai/endpoint) under Node type-stripping, and that a target
// resolves and an official client opens and runs a turn the way production does, against an offline fake client.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CliAgentAdapter,
  manifestCapacityPoolId,
  resolveTargetSurface,
  runCli,
  type RecordedTurn,
} from './src/index.ts';
import {
  AGENT_FOLDER_ROOT, bindingIdOf, createWorkerTurnRequest, isTurnTerminal, type AccountBindingRecord,
} from '@native-ai/shared';
import { sessionOutputFolder, taskFolder, WorkspaceMcpServer } from '@native-ai/workspace';
import { installFakeClient } from './tests/official-client-fakes.js';

const root = await mkdtemp(join(tmpdir(), 'nai-smoke-'));
const folder = taskFolder({ taskId: 'task-1', createdAt: new Date().toISOString() });
const sessionId = 'session:smoke';
const outputFolder = sessionOutputFolder(folder, sessionId);
try {
  // 1) Seat lookup is data-driven, no provider branch in the caller.
  assert.equal(manifestCapacityPoolId('openai', 'work'), 'openai-work');
  assert.equal(manifestCapacityPoolId('anthropic', 'cowork'), 'anthropic-cowork');
  assert.equal(manifestCapacityPoolId('xai', 'chat'), 'xai-chat');
  assert.equal(manifestCapacityPoolId('nope', 'chat'), undefined);

  // 2) A target resolves only through the saved binding it names; an unknown provider or surface fails closed.
  const executable = await installFakeClient(root, 'codex', {
    account: 'person@example.com', turn: { write: `${outputFolder}/answer.md`, reply: 'The answer.' },
  });
  const identity = { method: 'official_client', providerId: 'openai', accountId: 'person@example.com' } as const;
  const binding: AccountBindingRecord = {
    ...identity, bindingId: bindingIdOf(identity), createdAt: new Date().toISOString(),
    executable: { path: executable, sha256: '0'.repeat(64) },
  };
  const target = (providerId: string, nativeModeId: string) => ({
    targetId: `${providerId}/${nativeModeId}#provider_default`, surfaceId: `${providerId}/${nativeModeId}`,
    key: {
      providerId, accountBindingId: binding.bindingId, nativeModeId,
      modelId: 'provider_default', effortId: 'provider_default',
    },
  });
  assert.equal((resolveTargetSurface(target('nope', 'chat'), [binding]) as { status: string }).status, 'unsupported');
  assert.equal((resolveTargetSurface(target('openai', 'chat'), [binding]) as { status: string }).status, 'failed');

  // 3) An official client opens as production opens it, its turn writes its files, and it hands back its reply.
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const codex = target('openai', 'coding_agent');
  const served = resolveTargetSurface(codex, [binding]);
  assert.ok(!('status' in served) && served.family === 'official_client');
  const adapter = new CliAgentAdapter(served.config, codex, served.surface.capacityPoolId, workspace,
    join(root, 'evidence'), runCli, undefined,
    { expectedNativeAccountId: binding.accountId, runner: runCli, environment: {} });
  const request = createWorkerTurnRequest({
    attemptId: 'attempt-1', taskId: 'task-1', assignmentId: 'assignment-1', instructionRevision: 1,
    objective: 'Write the answer.',
    instructions: [{ instructionId: 'instruction-1', revision: 1, text: 'Write the answer.',
      createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactRevisions: {}, inputArtifactIds: [],
    taskFolder: folder,
    agentFolder: AGENT_FOLDER_ROOT,
  });
  await adapter.preflight('pending-first-turn', request);
  const handle = await adapter.submit('pending-first-turn', {
    attemptId: request.attemptId, request, sendStartedAt: new Date().toISOString(),
    state: { delivery: 'unknown', turn: 'not_started', artifact: 'pending' },
  });
  const turn: RecordedTurn = {
    attemptId: request.attemptId, request, state: handle.state, attemptStartedAtMs: handle.attemptStartedAtMs,
  };
  let observed = await adapter.observe('pending-first-turn', turn);
  for (let polls = 0; !isTurnTerminal(observed.state); polls++) {
    assert.ok(polls < 500, 'the client turn ends');
    await new Promise((resolve) => setTimeout(resolve, 10));
    observed = await adapter.observe('pending-first-turn', turn);
  }
  assert.equal(observed.state.turn, 'completed', observed.detail);
  assert.equal((await adapter.collect('pending-first-turn', turn)).reply, 'The answer.');
  assert.equal(await readFile(join(workspace, outputFolder, 'answer.md'), 'utf8'), 'The answer.');

  // 4) The authorized workspace bridge writes only in the task's folder and reports native_write provenance.
  const working = join(workspace, folder);
  const writes: string[] = [];
  const server = new WorkspaceMcpServer({ workspace, working }, (rec) => { writes.push(rec.relPath); }, 'smoke');
  const ok = await server.callTool('workspace_write', { path: 'out.json', content: '{"ok":true}' });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(writes, [`${folder}/out.json`]);
  assert.equal(JSON.parse(await readFile(join(working, 'out.json'), 'utf8')).ok, true);
  // Traversal out of the task's folder is rejected.
  const bad = await server.callTool('workspace_write', { path: '../../escape.json', content: 'x' });
  assert.equal(bad.isError, true);
} finally {
  await rm(root, { recursive: true, force: true });
}

console.log('endpoint smoke: OK (cross-package resolution, target resolution, official client turn, workspace bridge)');
