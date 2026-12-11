import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { CoordinatorDatabase } from '../src/index.ts';
import { taskAuthority } from './canonical-fixtures.ts';

const at = '2026-09-19T00:00:00.000Z';
const targets = {
  offered: [{
    targetId: 'surface:one#high', surfaceId: 'surface:one',
    key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'work', modelId: 'model', effortId: 'high' },
  }],
  unavailable: [],
};

test('runs shown the same targets store them once, each run still reads them, and they go with the workspace', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-target-snapshots-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/target-snapshots', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  await database.createTask(
    {
      ...taskAuthority(1),
      taskId: 'task', workspaceId: 'workspace', goal: 'route twice', instructionRevision: 1,
      policyRevision: 0, state: 'completed', remainingTurnBudget: 1, createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'route twice', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    {
      queueItemId: 'queue', taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
    },
  );
  for (const routingRunId of ['run:one', 'run:two']) {
    await database.beginRouting({ routingRunId, taskId: 'task', inputRevision: 1, policyRevision: 0, payload: {}, at });
    await database.recordRoutingTargets(routingRunId, targets);
    await database.finishRouting(routingRunId, 'completed', { kind: 'finish' }, at);
  }

  const inspect = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => inspect.close());
  const snapshots = () => (inspect.prepare('SELECT COUNT(*) AS n FROM routing_target_snapshots').get() as { n: number }).n;
  assert.equal(snapshots(), 1, 'one stored copy of the targets both runs were shown');
  const inlined = inspect.prepare(
    `SELECT COUNT(*) AS n FROM routing_runs WHERE json_extract(payload_json, '$.targets') IS NOT NULL`,
  ).get() as { n: number };
  assert.equal(inlined.n, 0, 'no run carries its own copy');
  for (const routingRunId of ['run:one', 'run:two']) {
    assert.deepEqual(await database.readRoutingTargets(routingRunId), targets);
  }

  const tamper = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  tamper.prepare(`UPDATE routing_target_snapshots SET targets_json=json_set(targets_json, '$.omitted', 2)`).run();
  tamper.close();
  await assert.rejects(database.readRoutingTargets('run:one'), /routing run targets\.omitted is not recognized/,
    'malformed stored evidence is refused, never shown');

  const preview = await database.previewWorkspaceDeletion('workspace');
  await database.deleteWorkspaceRecords('workspace', preview.fingerprint);
  assert.equal(snapshots(), 0, 'a snapshot no run names goes with the last run that named it');
});
