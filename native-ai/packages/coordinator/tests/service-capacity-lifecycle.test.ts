import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorService } from '../src/index.ts';
import {
  FakeClock,
  FakeEndpoint,
  SequentialIds,
  TARGET,
  targets,
  finishDecision,
  optionTo,
  policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('a stale task pauses on configuration change and explicit resume rebases revisions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-config-rebase-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => finishDecision({ answer: 'rebased' }) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'config-rebase',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'rebase', agentFolder: '.' });
  await database.savePolicy(policy(), 1);
  const staleRun = await service.runUntilIdle({ maxOperations: 5 });
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal(staleRun.pending, 0);

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  const completed = await database.readTask(task.taskId);
  assert.equal(completed?.state, 'completed');
  assert.equal(completed?.policyRevision, 2);
});

test('assignments sharing one capacity pool serialize at durable reservation', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-parallel-task-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const parallel = policy();
  parallel.autonomy.max_parallel_native_turns = 3;
  await database.savePolicy(parallel, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  let routes = 0;
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => ({
      kind: 'send',
      steps: [1, 2].map(() => ({ to: optionTo(routed, TARGET.targetId), instruction: `parallel-${++routes}` })),
    }) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'parallel-task',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'parallel', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 4 });
  const assignments = await database.listAssignments(task.taskId);
  assert.equal(assignments.length, 2);
  assert.equal((await database.listAttempts(task.taskId)).length, 1);
  assert.deepEqual(assignments.map(({ state }) => state).sort(), ['queued', 'queued']);
  assert.equal(endpoint.submissions, 0, 'the first reservation is durable before any native send begins');
});
