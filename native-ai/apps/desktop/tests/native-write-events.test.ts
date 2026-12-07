import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import type { NativeWriteRecord } from '@native-ai/workspace';

import { nativeWriteEvent } from '../main/coordinator/native-write-event.ts';
import { taskAuthority } from './canonical-fixtures.ts';

const AT = '2026-09-19T00:00:00.000Z';

async function taskDatabase(t: test.TestContext): Promise<CoordinatorDatabase> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-native-write-event-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/granted/root', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, AT);
  await database.createTask(
    {
      ...taskAuthority(1),
      taskId: 'task', workspaceId: 'workspace', goal: 'write files', instructionRevision: 1,
      policyRevision: 0, state: 'active', remainingTurnBudget: 1,
      createdAt: AT, updatedAt: AT,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'write files', createdAt: AT },
    { eventId: 'instruction-event', taskId: 'task', source: 'user', correlationId: 'instruction-event', type: 'instruction', payload: {}, receivedAt: AT },
    {
      queueItemId: 'route', taskId: 'task', kind: 'route', urgency: 1, availableAt: AT,
      leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: AT, updatedAt: AT,
    },
  );
  return database;
}

function write(writeId: string, relPath: string, hash: string): NativeWriteRecord {
  return {
    writeId, ts: AT, tool: 'workspace_write', relPath, bytes: 1, sha256: hash,
    readiness: 'writing',
    origin: 'native_write', channel: 'mcp_connector', connectionId: 'connection', attemptId: 'attempt',
  };
}

test('one attempt records multiple writes while an exact write replay is idempotent', async (t) => {
  const database = await taskDatabase(t);
  const firstWrite = write('write:one', 'working/one.txt', 'a'.repeat(64));
  const secondWrite = write('write:two', 'working/two.txt', 'b'.repeat(64));
  const first = nativeWriteEvent('task', firstWrite);
  const second = nativeWriteEvent('task', secondWrite);
  const artifact = (record: NativeWriteRecord) => ({
    artifactId: `artifact:${record.writeId}`, workspaceId: 'workspace',
    relativePath: record.relPath, revisionHash: record.sha256, producerAttemptId: 'attempt',
    readiness: record.readiness,
    provenance: 'native_write' as const, accessMethod: 'live' as const, sourceTimestamp: AT,
  });

  await database.recordNativeWrite('task', artifact(firstWrite), first, AT);
  await database.recordNativeWrite('task', artifact(secondWrite), second, AT);
  await database.recordNativeWrite('task', artifact(firstWrite), first, AT);

  const events = (await database.listEvents('task')).filter(({ type }) => type === 'native_file_write');
  assert.deepEqual(events.map(({ correlationId }) => correlationId), ['native-write:write:one', 'native-write:write:two']);
  assert.deepEqual((await database.listArtifacts('task')).map(({ artifactId }) => artifactId), [
    'artifact:write:one', 'artifact:write:two',
  ]);
});

test('a correlation replay with different native-write content is rejected', async (t) => {
  const database = await taskDatabase(t);
  await database.appendEvent(nativeWriteEvent('task', write('write:one', 'working/one.txt', 'a'.repeat(64))));
  await assert.rejects(
    () => database.appendEvent(nativeWriteEvent('task', write('write:one', 'working/changed.txt', 'b'.repeat(64)))),
    /event correlation.*different content/i,
  );
});

test('a file published while its worker turn runs queues no route and is kept as a handled event', async (t) => {
  const database = await taskDatabase(t);
  const draft = write('write:draft', 'working/report.md', 'a'.repeat(64));
  const published: NativeWriteRecord = {
    ...write('write:published', 'working/report.md', 'a'.repeat(64)),
    tool: 'workspace_publish', readiness: 'ready',
  };
  const artifact = (record: NativeWriteRecord) => ({
    artifactId: `artifact:${record.writeId}`, workspaceId: 'workspace',
    relativePath: record.relPath, revisionHash: record.sha256, producerAttemptId: 'attempt',
    readiness: record.readiness, provenance: 'native_write' as const,
    accessMethod: 'live' as const, sourceTimestamp: AT,
  });
  const draftEvent = nativeWriteEvent('task', draft);
  const publishedEvent = nativeWriteEvent('task', published);
  assert.equal(draftEvent.type, 'native_file_write');
  assert.equal(publishedEvent.type, 'native_file_published');

  await database.recordNativeWrite('task', artifact(draft), draftEvent, AT);
  await database.recordNativeWrite('task', artifact(published), publishedEvent, AT);
  await database.recordNativeWrite('task', artifact(published), publishedEvent, AT);

  assert.deepEqual((await database.listArtifacts('task')).map(({ artifactId, readiness }) =>
    [artifactId, readiness]), [
    ['artifact:write:draft', 'superseded'],
    ['artifact:write:published', 'ready'],
  ]);
  // The producing turn's own outcome follows and asks the planner; the publication stays on record only.
  assert.equal(await database.pendingQueueCount(), 0);
  const nativeEvents = (await database.listEvents('task')).filter(({ source }) => source === 'native');
  assert.deepEqual(nativeEvents.map(({ type, handledAt }) => [type, handledAt]).sort(),
    [['native_file_published', AT], ['native_file_write', AT]]);
});
