import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { RecordedTurn } from '@native-ai/endpoint';
import type { UserPolicy } from '@native-ai/policy';
import { CoordinatorService, type CoordinatorRouter } from '../src/index.ts';
import {
  sendDecision, FakeEndpoint, finishDecision, ManualClock, policy, SequentialIds, TARGET, targets,
} from './service-test-support.ts';
import { asTargets, offerTargets, openCoordinatorDatabase } from './target-support.ts';

/** The fake account's policy and target, as one GLM account. */
function glmAccount(): { policy: UserPolicy; targets: ReturnType<typeof targets> } {
  const base = policy();
  return {
    policy: {
      ...base, providers: { zhipu: base.providers.fake! },
      router: { ...base.router, planner: { ...base.router.planner!, providerId: 'zhipu' } },
    },
    targets: asTargets(targets().map(({ entry }) => ({ ...entry, providerId: 'zhipu' }))),
  };
}

/** Three steps one after the other, each in a new chat on the GLM account; then the task finishes. */
const threeSteps: CoordinatorRouter['decide'] = async (routed) => {
  const step = routed.outcomeContext.length + 1;
  return step <= 3 ? sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: `step ${step}`,
    artifactIds: [],
  }, routed) : finishDecision();
};

// A GLM account's turns go back to back, as every other provider's do: no rate is waited out between its sends.
test('a GLM account takes each next turn right after the one before, with no wait', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-turn-spacing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const glm = glmAccount();
  await database.savePolicy(glm.policy, 0);
  offerTargets(database, glm.targets);
  const clock = new ManualClock();
  // The page answers each turn at once and notes when it was read before each send and when each was sent.
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  const sentAt: string[] = [];
  const readAt: string[] = [];
  const preflight = endpoint.preflight.bind(endpoint);
  endpoint.preflight = async () => {
    readAt.push(clock.now());
    return preflight();
  };
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator: string, turn: RecordedTurn) => {
    sentAt.push(clock.now());
    return submit(locator, turn);
  };
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, clock, ids: new SequentialIds(),
    instanceId: 'turn-spacing', router: { decide: threeSteps },
  });
  await service.start();
  const busy: string[] = [];
  service.subscribe(({ type, detail }) => { if (type === 'resource_busy') busy.push(detail ?? ''); });
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const startedAt = clock.now();
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'three steps on GLM', agentFolder: '.' });
  for (let round = 0; round < 1_000; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    clock.advanceTo(wake);
  }

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual(sentAt, [startedAt, startedAt, startedAt], 'each step was sent once, right after the one before');
  assert.deepEqual(busy, [], 'no turn waited');
  assert.equal(readAt.length, 3, `the page is read once for each send: ${readAt.join(' ')}`);
});
