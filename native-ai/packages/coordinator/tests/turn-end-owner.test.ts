import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorService, type CoordinatorRouter } from '../src/index.ts';
import {
  TARGET, sendDecision, FakeClock, FakeEndpoint, finishDecision, policy, SequentialIds, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// The product can finish a turn and the app's own write of its result then throw. A turn record left `running` would
// hold its slot for every other task, and each Resume would re-read it into the same throw. The turn record owns
// whether a turn has ended: an error in the app's handling after the product answered ends the turn, and the owner, not
// the planner, hears of it, because no planner choice fixes it.
test('a turn the product finished ends even when the app cannot record its result, frees its slot, and pauses only ' +
  'its task for the owner', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-turn-end-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const endpoint = new FakeEndpoint();
  let routes = 0;
  const router: CoordinatorRouter = {
    decide: async (input) => {
      routes += 1;
      return input.outcomeContext.length === 0
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'write the answer', artifactIds: [],
          }, input)
        : finishDecision();
    },
  };
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  // Every write of this result throws, however often it is tried.
  database.putArtifact = async () => { throw new Error('artifact immutable identity or ready revision changed'); };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock: new FakeClock(),
    ids: new SequentialIds(), instanceId: 'controller',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Write the answer', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 40 });

  const [attempt] = await database.listAttempts(task.taskId);
  assert.deepEqual([attempt?.state.turn, attempt?.state.artifact], ['completed', 'unavailable'],
    'the turn ended: the product finished it, and its result is unavailable');
  assert.match(attempt?.ambiguityReason ?? '', /artifact immutable identity or ready revision changed/);
  assert.equal((await database.turnLeaseUsage()).all, 0, 'the ended turn holds no native-turn slot');
  assert.equal(await database.readActiveTurn(attempt!.sessionId), null, 'its session takes the next turn');
  const [outcome] = await database.listOutcomes(task.taskId);
  assert.equal(outcome?.failureClassification, 'integration_failure', 'the failure is named as the app\'s');
  assert.equal(routes, 1, 'the planner is not asked to fix the app');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the owner hears of it');
  assert.equal(endpoint.submissions, 1, 'the finished turn is never resent');

  await service.resumeTask(task.taskId);
  await service.runUntilIdle({ maxOperations: 40 });
  const events = await database.listEvents(task.taskId);
  assert.equal(events.filter(({ type }) => type === 'reconciliation_required').length, 0,
    'nothing holds the ended turn for reconciliation');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'Resume goes on from the ended turn');
});
