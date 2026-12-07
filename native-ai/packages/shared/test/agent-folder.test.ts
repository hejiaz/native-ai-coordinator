import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  agentDirectory, createWorkerTurnRequest, parse, RouterTurnRequest, SessionInputTurnRequest, Task, WorkerTurnRequest,
} from '../src/index.ts';

async function workspace(t: TestContext): Promise<{ base: string; root: string }> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'shared-agent-folder-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'workspace');
  await mkdir(join(root, 'A', 'A1'), { recursive: true });
  return { base, root };
}

test('the agent directory is the workspace root for ".", and the subfolder itself for a folder in it', async (t) => {
  const { root } = await workspace(t);
  assert.equal(await agentDirectory(root, '.'), root);
  assert.equal(await agentDirectory(root, 'A'), join(root, 'A'));
  assert.equal(await agentDirectory(root, 'A/A1'), join(root, 'A', 'A1'));
});

test('an agent folder that is no relative path inside the workspace is refused', async (t) => {
  const { root } = await workspace(t);
  for (const folder of ['', '..', '../A', 'A/../A1', 'A/./A1', 'A//A1', '/A', 'A\\A1', './A', 'C:/A']) {
    await assert.rejects(agentDirectory(root, folder), /not a relative path inside the workspace/, folder);
  }
});

test('an agent folder reached through a link, missing, or naming a file is refused, each by its reason',
  async (t) => {
    const { base, root } = await workspace(t);
    await mkdir(join(base, 'outside'));
    await symlink(join(base, 'outside'), join(root, 'out'));
    await symlink(join(root, 'A', 'A1'), join(root, 'inner'));
    await writeFile(join(root, 'A', 'notes.md'), 'notes');

    await assert.rejects(agentDirectory(root, 'out'), /through a link/, 'a link leaving the workspace');
    await assert.rejects(agentDirectory(root, 'inner'), /through a link/, 'a link to a folder inside it');
    await assert.rejects(agentDirectory(root, 'inner/deeper'), /through a link/, 'a link on the way');
    await assert.rejects(agentDirectory(root, 'B'), /is missing/);
    await assert.rejects(agentDirectory(root, 'A/A1/A2'), /is missing/);
    await assert.rejects(agentDirectory(root, 'A/notes.md/deeper'), /is missing/, 'a file on the way');
    await assert.rejects(agentDirectory(root, 'A/notes.md'), /is not a folder/);
  });

const at = '2026-10-20T00:00:00.000Z';
const preferences = {
  planner: null, maxConcurrentWorkers: 2,
  preferredTargetIds: [], excludedTargetIds: [], maxNativeTurns: 8,
  allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 10 },
};

test('every task names where its sessions start, and every turn request carries it', () => {
  const task = {
    taskId: 'task', workspaceId: 'workspace', controlRevision: 1, goal: 'Goal', instructionRevision: 1,
    policyRevision: 0, state: 'active', remainingTurnBudget: 8, agentFolder: 'A/A1',
    planningPreferences: preferences, planningPreferenceRevision: 1, createdAt: at, updatedAt: at,
  };
  assert.deepEqual(parse(Task, task, 'task'), task);
  const { agentFolder: _task, ...unplaced } = task;
  assert.throws(() => parse(Task, unplaced, 'task'), /task\.agentFolder/);

  const worker = createWorkerTurnRequest({
    attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'write it',
    inputArtifactIds: [], instructions: [{ instructionId: 'i', revision: 1, text: 'do it',
      createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactRevisions: {}, taskFolder: '.native-ai/tasks/2026-10-20-0a1b2c3d', agentFolder: 'A/A1',
  });
  const router = {
    version: 1, requestKind: 'router', attemptId: 'router', taskId: 'task', assignmentId: 'routing:run',
    objective: 'plan', inputArtifactIds: [], inputArtifactRevisions: {}, inputHeadings: {}, agentFolder: '.',
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  };
  const input = {
    version: 1, requestKind: 'session_input', sessionInputMode: 'ask', attemptId: 'input', taskId: 'task',
    assignmentId: 'session-input:input', objective: 'why?', inputArtifactIds: [], agentFolder: 'A',
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  };
  for (const [schema, request] of [[WorkerTurnRequest, worker], [RouterTurnRequest, router],
    [SessionInputTurnRequest, input]] as const) {
    assert.deepEqual(parse(schema, request, 'request'), request);
    const { agentFolder: _request, ...unplacedRequest } = request as Record<string, unknown>;
    assert.throws(() => parse(schema, unplacedRequest, 'request'), /request\.agentFolder/);
    // A browser turn of any kind writes its attached files into its task's folder.
    const { taskFolder: _folder, ...unfiled } = request as Record<string, unknown>;
    assert.throws(() => parse(schema, unfiled, 'request'), /request\.taskFolder/);
  }
});
