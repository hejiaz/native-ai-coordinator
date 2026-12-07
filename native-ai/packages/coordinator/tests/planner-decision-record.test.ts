// The planner's decision is the one decision contract: the harness acts on it as the planner made it and records it so,
// adding only what it resolved each step to.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as routing from '@native-ai/routing';

import { CoordinatorService } from '../src/index.ts';
import { TARGET, targets, FakeClock, FakeEndpoint, policy, SequentialIds } from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('a routing run records the planner\'s decision as it made it, beside the action each sent step resolved to',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-decision-record-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    const sent = { kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Answer briefly.' }], plan: 'One step.' };
    let routed = false;
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => endpoint },
      router: { decide: async () => (routed ? { kind: 'finish' } : (routed = true, sent)) as never },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'decision-record',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({
      agentFolder: '.', workspaceId: 'workspace-1', goal: 'Give me a concise answer.',
      constraints: { pinProviders: ['fake'] },
    });

    await service.runUntilIdle();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    const [assignment] = await database.listAssignments(task.taskId);
    assert.equal(assignment?.objective, 'Answer briefly.');
    const runs = await database.listRoutingRuns(task.taskId);
    const decided = runs.map(({ payload }) => payload.decision).filter(Boolean);
    assert.deepEqual(decided, [sent, { kind: 'finish' }]);
    const [first] = runs.filter(({ payload }) => payload.decision);
    assert.deepEqual((first?.payload.actions as { kind: string; targetId: string; objective: string }[])
      .map(({ kind, targetId, objective }) => ({ kind, targetId, objective })),
    [{ kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Answer briefly.' }]);
  });

test('the routing package exports no second decision contract beside the planner\'s', () => {
  for (const name of ['isPlanningDecision', 'compilePlannerDecision', 'validatePlanningDecision']) {
    assert.equal(name in routing, false, `${name} is still exported`);
  }
});
