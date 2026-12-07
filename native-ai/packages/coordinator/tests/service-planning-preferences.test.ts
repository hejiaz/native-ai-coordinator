import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { taskPlanningPreferencesFromPolicy } from '@native-ai/policy';

import { RevisionConflictError, CoordinatorService } from '../src/index.ts';
import { askUserDecision, FakeClock, FakeEndpoint, SequentialIds, TARGET, targets, policy } from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

async function planningService(t: TestContext): Promise<CoordinatorService> {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-task-planning-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => askUserDecision('unused') },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'planning-preferences-controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return service;
}

test('tasks snapshot planning defaults and update them with an independent revision', async (t) => {
  const service = await planningService(t);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Plan this', agentFolder: '.' });
  assert.equal(task.planningPreferenceRevision, 1);
  assert.equal(task.planningPreferences.maxConcurrentWorkers, 2);
  assert.equal(task.remainingTurnBudget, task.planningPreferences.maxNativeTurns);

  const updated = await service.updateTaskPlanningPreferences(task.taskId, {
    ...task.planningPreferences!, maxConcurrentWorkers: 1, maxNativeTurns: 3,
  }, 1);
  assert.equal(updated.planningPreferenceRevision, 2);
  assert.equal(updated.planningPreferences?.maxConcurrentWorkers, 1);
  assert.equal(updated.planningPreferences.maxNativeTurns, 3);
  assert.equal(updated.remainingTurnBudget, 3);
  await assert.rejects(
    () => service.updateTaskPlanningPreferences(task.taskId, task.planningPreferences!, 1),
    RevisionConflictError,
  );
});

test('a task keeps the Turns it may spend within the Settings limit, so resubmitting them is never refused',
  async (t) => {
    const service = await planningService(t);
    const limit = policy().autonomy.max_autonomous_native_turns_per_task;
    const asked = 200;
    assert.ok(asked > limit, 'the test asks for more than the Settings limit');
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Plan this', agentFolder: '.',
      planningPreferences: { ...taskPlanningPreferencesFromPolicy(policy()), maxNativeTurns: asked },
    });
    assert.deepEqual([task.planningPreferences.maxNativeTurns, task.remainingTurnBudget], [limit, limit],
      'the Turns the Plan dialog shows are the limit the task spends under');

    const excluded = await service.updateTaskPlanningPreferences(task.taskId, {
      ...task.planningPreferences, excludedTargetIds: [TARGET.targetId],
    }, 1);
    assert.deepEqual(excluded.planningPreferences.excludedTargetIds, [TARGET.targetId],
      'an edit that resubmits the stored Turns is taken');

    const raised = await service.updateTaskPlanningPreferences(task.taskId, {
      ...excluded.planningPreferences, maxNativeTurns: asked,
    }, 2);
    assert.deepEqual([raised.planningPreferences.maxNativeTurns, raised.remainingTurnBudget], [limit, limit],
      'an edit asking for more than the limit keeps the limit');
  });
