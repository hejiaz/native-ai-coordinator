import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { publishArtifact } from '@native-ai/workspace';
import { CoordinatorService } from '../src/index.ts';
import { changedArtifacts } from '../src/routing/processing/evidence.ts';
import { assignmentAuthority } from './canonical-fixtures.ts';
import {
  TARGET, FakeClock, FakeEndpoint, SequentialIds, targets, sendDecision, finishDecision, policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// A taken turn whose reply the surface did not attribute was not read: read again within the retries, it is then a
// driver outcome, its step blocked and its task routed again, the planner told why; the task never pauses for it.
test('a claimed completion with no native reply is recorded as blocked and routed, so no finish can deliver it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-completion-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = {
    provenance: 'native_export_to_local',
  };
  let assigned = false;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => assigned
      ? finishDecision()
      : (assigned = true, sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId,
          objective: 'Produce a result', artifactIds: [],
        }, routed)) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'completion-evidence',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Produce a result', agentFolder: '.' });

  await service.runUntilIdle();

  const [outcome] = await database.listOutcomes(task.taskId);
  assert.equal(outcome?.reportedStatus, 'blocked');
  assert.equal(outcome?.conciseFinding, 'the provider took the turn, but its reply could not be read after 2 reads ' +
    '(last page: native reply is unavailable); it was not sent again');
  const events = (await database.listEvents(task.taskId)).map(({ type }) => type);
  assert.ok(events.includes('worker_blocked'), 'the planner hears why');
  assert.ok(!events.includes('routing_blocked'), 'the task never pauses for it');
});

// Availability follows the artifact's source stamp, independently of a producer assignment's execution location or a
// matching file in the main checkout.
for (const boundary of ['final delivery', 'startup'] as const) {
  for (const condition of ['valid', 'stale', 'baseline changed', 'removed'] as const) {
    test(`${boundary} checks the artifact-owned worktree source when it is ${condition}`, async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'native-ai-source-evidence-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const workspaceRoot = join(root, 'workspace');
      const sourceRoot = join(root, 'worktree');
      await Promise.all([mkdir(workspaceRoot), mkdir(sourceRoot)]);
      const database = await openCoordinatorDatabase({ userDataDir: join(root, 'data') });
      t.after(() => database.close());
      await database.savePolicy(policy(), 0);
      const clock = new FakeClock();
      const options = {
        database, endpointResolver: { resolve: async () => new FakeEndpoint() },
        router: { decide: async () => { throw new Error('availability checks do not send native turns'); } },
        clock, ids: new SequentialIds(), instanceId: 'source-evidence',
      };
      const service = new CoordinatorService(options);
      await service.start();
      await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
        accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
      const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Read exact evidence.', agentFolder: '.' });
      await database.putAssignment({ ...assignmentAuthority('source-owner'), assignmentId: 'source-owner',
        taskId: task.taskId, sessionId: null, objective: 'Own an isolated checkout.', instructionRevision: 1,
        deliveryFingerprint: 'source-owner', state: 'candidate_ready', createdAt: clock.now(), updatedAt: clock.now() });
      await database.putWorktree({ worktreeId: 'source-tree', workspaceId: 'workspace-1', assignmentId: 'source-owner',
        rootPath: sourceRoot, baselineCommit: condition === 'baseline changed' ? 'b'.repeat(40) : 'a'.repeat(40),
        state: condition === 'removed' ? 'removed' : 'active', createdAt: clock.now(), updatedAt: clock.now() });
      const artifact = { ...await publishArtifact({ workspaceDir: sourceRoot, workspaceId: 'workspace-1',
        artifactId: 'source-report', relPath: 'report.md', bytes: 'Exact source evidence.', producerAttemptId: 'source' }),
        worktreeId: 'source-tree', baseCommit: 'a'.repeat(40) };
      await database.putArtifact(task.taskId, artifact, clock.now());
      await writeFile(join(workspaceRoot, 'report.md'), condition === 'valid' ? 'Wrong checkout.' : 'Exact source evidence.');
      if (condition === 'stale') await writeFile(join(sourceRoot, 'report.md'), 'Changed source evidence.');
      if (boundary === 'startup') {
        await new CoordinatorService({ ...options, instanceId: 'restarted-source-evidence' }).start();
        assert.equal((await database.readArtifact(artifact.artifactId))?.readiness,
          condition === 'valid' ? 'ready' : 'unavailable');
      } else {
        const changed = await changedArtifacts(database, task, [artifact], [artifact.artifactId]);
        assert.deepEqual(changed.map(({ artifactId }) => artifactId), condition === 'valid' ? [] : [artifact.artifactId]);
      }
    });
  }
}

// A finish delivers a file at the revision its reply collected. The same file id published again at a new revision
// since then is not that file, though the new revision is ready and its bytes are on disk.
test('the finish\'s check names as changed a delivered file published again at a new revision since it was collected',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-republished-evidence-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceRoot = join(root, 'workspace');
    await mkdir(workspaceRoot);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    const clock = new FakeClock();
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => new FakeEndpoint() },
      router: { decide: async () => { throw new Error('the check sends no native turn'); } },
      clock, ids: new SequentialIds(), instanceId: 'republished-evidence',
    });
    await service.start();
    await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
      accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Deliver the report.', agentFolder: '.' });
    const publish = (bytes: string) => publishArtifact({ workspaceDir: workspaceRoot, workspaceId: 'workspace-1',
      artifactId: 'report', relPath: 'report.md', bytes, producerAttemptId: 'attempt' });
    const collected = await publish('First draft.');
    await database.putArtifact(task.taskId, collected, clock.now());
    // The file is found changed, and the same id is then published at the revision now on disk.
    await database.markArtifactsUnavailable('workspace-1', [collected.artifactId], clock.now());
    const republished = await publish('Second draft.');
    await database.putArtifact(task.taskId, republished, clock.now());
    const changed = async (artifact: typeof collected) =>
      (await changedArtifacts(database, task, [artifact], [artifact.artifactId])).map(({ artifactId }) => artifactId);

    assert.deepEqual(await changed(republished), [], 'the new revision is ready and on disk');
    assert.deepEqual(await changed(collected), ['report'], 'so the revision the reply collected is no longer there');
  });
