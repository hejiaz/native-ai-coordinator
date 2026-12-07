import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CoordinatorService, type CreateTaskCommand } from '../src/index.ts';
import { RouterAdapter, nativeRouter, setup } from './native-router-support.ts';
import {
  sendDecision, FakeClock, FakeEndpoint, finishDecision, policy, SequentialIds, TARGET, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

/** A started service over one workspace holding A/A1, a link out of it, and a file. */
async function harness(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-agent-folder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(join(workspaceDir, 'A', 'A1'), { recursive: true });
  await mkdir(join(root, 'outside'));
  await symlink(join(root, 'outside'), join(workspaceDir, 'out'));
  await writeFile(join(workspaceDir, 'notes.md'), 'notes');
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock: new FakeClock(), ids: new SequentialIds(),
    instanceId: 'agent-folder',
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'write it', artifactIds: [],
        }, input)
      : finishDecision() },
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { database, endpoint, service, workspaceDir };
}

const command = (agentFolder: string): CreateTaskCommand => ({ workspaceId: 'workspace-1', goal: 'write it', agentFolder });

test('a task keeps the folder its sessions start in, and one that is unsafe, linked, missing or a file creates no task',
  async (t) => {
    const { database, service } = await harness(t);
    for (const [folder, reason] of [
      ['../outside', /not a relative path inside the workspace/],
      ['/tmp', /not a relative path inside the workspace/],
      ['out', /through a link/],
      ['A/A2', /is missing/],
      ['notes.md', /is not a folder/],
    ] as const) {
      await assert.rejects(() => service.createTask(command(folder)), reason, folder);
    }
    assert.deepEqual(await database.listTasks(), [], 'a refused folder creates no task');

    const atRoot = await service.createTask(command('.'));
    const below = await service.createTask(command('A/A1'));
    assert.equal((await database.readTask(atRoot.taskId))?.agentFolder, '.');
    assert.equal((await database.readTask(below.taskId))?.agentFolder, 'A/A1');
  });

test('a worker turn and an Ask in its session both carry the folder their task starts its sessions in', async (t) => {
  const { database, endpoint, service } = await harness(t);
  const task = await service.createTask(command('A/A1'));
  await service.runUntilIdle();
  const [worker] = endpoint.submittedRequests;
  assert.equal(worker?.requestKind, 'worker');
  assert.equal(worker?.agentFolder, 'A/A1');

  const [session] = await database.listSessions('workspace-1');
  await service.sendSessionInput({
    taskId: task.taskId, sessionId: session!.sessionId, content: 'What did you find?', mode: 'ask',
    expectedSessionRevision: session!.controlRevision,
  });
  await service.runUntilIdle();
  const ask = endpoint.submittedRequests.find(({ requestKind }) => requestKind === 'session_input');
  assert.equal(ask?.agentFolder, 'A/A1');
});

test('the planner\'s turn carries the folder its task starts its sessions in', async (t) => {
  const { database, workspaceRoot } = await setup(t, false);
  await mkdir(join(workspaceRoot, 'A'));
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const router = nativeRouter({ database, endpointResolver, instanceId: 'native-router' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: 'A' });
  await service.runUntilIdle();
  const [{ routingRunId }] = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed');
  const turn = await database.readRouterTurn(routingRunId);
  assert.equal(turn?.request.agentFolder, 'A');
});
