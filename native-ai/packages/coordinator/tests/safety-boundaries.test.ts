import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CoordinatorService } from '../src/index.ts';
import {
  targets,
  sendDecision,
  FakeClock,
  FakeEndpoint,
  finishDecision,
  policy,
  SequentialIds,
  TARGET,
  prepareSessionInputTurn,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

async function createHarness(t: TestContext, name: string, requireDispatchConfirmation = false) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const effectivePolicy = policy();
  effectivePolicy.autonomy.dispatch_without_per_step_confirmation = !requireDispatchConfirmation;
  await database.savePolicy(effectivePolicy, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => input.outcomeContext.length === 0
      ? sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Complete the task', artifactIds: [],
        }, input)
      : finishDecision() },
    clock,
    ids: new SequentialIds(),
    instanceId: name,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { clock, database, endpoint, service };
}

test('queued exact-session inputs cannot overtake an older queued input', async (t) => {
  const { clock, database, service } = await createHarness(t, 'session-input-fifo');
  const created = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Complete then continue', agentFolder: '.',
  });
  await service.runUntilIdle();
  const task = await database.readTask(created.taskId);
  const [session] = await database.listSessions('workspace-1');
  assert.ok(task && session);

  for (const content of ['First queued continuation', 'Second queued continuation']) {
    await service.sendSessionInput({
      taskId: task.taskId,
      sessionId: session.sessionId,
      content,
      mode: 'queue',
      expectedSessionRevision: session.controlRevision,
    });
  }
  const inputs = await database.listSessionInputs(task.taskId);
  assert.equal(inputs.length, 2);
  const firstQueue = await database.claimNextQueue('fifo-worker-1', clock.now(), clock.after(30_000));
  const secondQueue = await database.claimNextQueue('fifo-worker-2', clock.now(), clock.after(30_000));
  assert.equal(firstQueue?.payload.inputId, inputs[0]?.inputId);
  assert.equal(secondQueue?.payload.inputId, inputs[1]?.inputId);

  assert.deepEqual(
    await prepareSessionInputTurn(database, inputs[1]!.inputId, secondQueue!.queueItemId, clock.now()),
    { status: 'waiting' },
  );
});

test('a dispatch approval made six minutes after its proposal is approved, with no newer instruction or policy',
  async (t) => {
  const { clock, database, service } = await createHarness(t, 'dispatch-late-approval', true);
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Approve exact work', agentFolder: '.' });
  await service.runUntilIdle();
  const [proposal] = await database.listDispatchConfirmations(task.taskId);
  assert.ok(proposal);

  clock.advanceTo(new Date(Date.parse(proposal.createdAt) + 6 * 60_000).toISOString());
  const result = await service.decideDispatchConfirmation(
    task.taskId, proposal.approvalId, 'approved', proposal.revision, proposal.actionDigest,
  );

  assert.equal(result.confirmation.decision, 'approved');
  const routeItem = await database.claimNextQueue('late-approval-probe', clock.now(), clock.after(30_000));
  assert.equal(routeItem?.kind, 'route');
  assert.equal(routeItem?.payload.confirmedDispatchId, proposal.approvalId);
});

test('Stop is revision-independent and idempotent across concurrent and repeated calls', async (t) => {
  const { database, service } = await createHarness(t, 'idempotent-stop');
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Stop safely', agentFolder: '.' });
  let stoppedEvents = 0;
  service.subscribe((event) => {
    if (event.type === 'task_stopped' && event.taskId === task.taskId) stoppedEvents++;
  });

  await Promise.all([service.stopTask(task.taskId), service.stopTask(task.taskId)]);
  await service.stopTask(task.taskId);

  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  assert.equal(stoppedEvents, 1);
});
