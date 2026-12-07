import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { utimesSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import {
  type AttemptRecord, type NativeSessionRecord, type SurfaceKey, type TaskRecord, type WorkspaceRecord,
} from '@native-ai/shared';
import { createDefaultPolicy, updatePolicyToggle } from '@native-ai/policy';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { policyImpact } from '../main/coordinator/policy-impact.ts';
import { userFileArtifacts } from '../main/coordinator/user-file-attachments.ts';
import { taskAuthority } from './canonical-fixtures.ts';

// Policy-impact projection and late-lifecycle desktop guards.
const PERMITTED_KEY: SurfaceKey = {
  providerId: 'openai', accountBindingId: 'account:openai',
  nativeModeId: 'chat', modelId: 'gpt', effortId: 'default',
};
const DENIED_KEY: SurfaceKey = {
  providerId: 'blocked', accountBindingId: 'account:blocked',
  nativeModeId: 'chat', modelId: 'gpt', effortId: 'default',
};

function permittingPolicy(key: SurfaceKey) {
  return updatePolicyToggle(createDefaultPolicy(), {
    providerId: key.providerId, accountBindingId: key.accountBindingId,
    nativeModeId: key.nativeModeId, modelId: key.modelId, effortId: key.effortId,
  }, true);
}

/** A turn in a session of its own, which requests `key`. */
function seededAttempt(fields: {
  attemptId: string;
  sessionId: string;
  key: SurfaceKey;
  delivery: AttemptRecord['state']['delivery'];
  turn: AttemptRecord['state']['turn'];
  sendStartedAt?: string;
}): { attempt: AttemptRecord; session: NativeSessionRecord } {
  const requested = {
    targetId: `${fields.key.providerId}#default`, surfaceId: `${fields.key.providerId}/surface`, key: fields.key,
  };
  return {
    attempt: {
      attemptId: fields.attemptId,
      sessionId: fields.sessionId,
      state: { delivery: fields.delivery, turn: fields.turn, artifact: 'not_expected' },
      ...(fields.sendStartedAt ? { sendStartedAt: fields.sendStartedAt } : {}),
    } as unknown as AttemptRecord,
    session: { sessionId: fields.sessionId, requested } as unknown as NativeSessionRecord,
  };
}

function attemptsDatabase(seeded: Array<ReturnType<typeof seededAttempt>>): CoordinatorDatabase {
  return {
    listAttempts: async () => seeded.map(({ attempt }) => attempt),
    listSessions: async () => seeded.map(({ session }) => session),
  } as unknown as CoordinatorDatabase;
}

test('policy impact collects the exact policy-denied attempts and excludes still-permitted ones', async () => {
  const at = '2026-09-19T00:00:00.000Z';
  const impact = await policyImpact(permittingPolicy(PERMITTED_KEY), attemptsDatabase([
    seededAttempt({ attemptId: 'attempt:permit-queued', sessionId: 'session:permit-queued', key: PERMITTED_KEY, delivery: 'prepared', turn: 'not_started' }),
    seededAttempt({ attemptId: 'attempt:deny-queued', sessionId: 'session:deny-queued', key: DENIED_KEY, delivery: 'prepared', turn: 'not_started' }),
    seededAttempt({ attemptId: 'attempt:permit-active', sessionId: 'session:permit-active', key: PERMITTED_KEY, delivery: 'unknown', turn: 'running', sendStartedAt: at }),
    seededAttempt({ attemptId: 'attempt:deny-active', sessionId: 'session:deny-active', key: DENIED_KEY, delivery: 'unknown', turn: 'running', sendStartedAt: at }),
  ]));
  assert.deepEqual(impact.affectedQueuedAttemptIds, ['attempt:deny-queued']);
  assert.deepEqual(impact.affectedActiveSessionIds, ['session:deny-active']);
});

test('policy impact reports queued denied attempts distinctly from ones already sent', async () => {
  const at = '2026-09-19T00:00:00.000Z';
  const impact = await policyImpact(createDefaultPolicy(), attemptsDatabase([
    seededAttempt({ attemptId: 'attempt:queued', sessionId: 'session:queued', key: DENIED_KEY, delivery: 'prepared', turn: 'not_started' }),
    seededAttempt({ attemptId: 'attempt:sent', sessionId: 'session:sent', key: DENIED_KEY, delivery: 'unknown', turn: 'running', sendStartedAt: at }),
  ]));
  assert.deepEqual(impact.affectedQueuedAttemptIds, ['attempt:queued']);
  assert.deepEqual(impact.affectedActiveSessionIds, ['session:sent']);
});

test('policy impact active-session set keeps in-flight turns and drops terminated ones', async () => {
  const at = '2026-09-19T00:00:00.000Z';
  const impact = await policyImpact(createDefaultPolicy(), attemptsDatabase([
    seededAttempt({ attemptId: 'attempt:running', sessionId: 'session:running', key: DENIED_KEY, delivery: 'unknown', turn: 'running', sendStartedAt: at }),
    seededAttempt({ attemptId: 'attempt:completed', sessionId: 'session:completed', key: DENIED_KEY, delivery: 'unknown', turn: 'completed', sendStartedAt: at }),
  ]));
  assert.deepEqual(impact.affectedActiveSessionIds, ['session:running']);
});

test('internal plan operations reject an unregistered workspace id', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-ghost-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  await assert.rejects(
    () => runtime.internal({ kind: 'export_plan', workspaceId: 'workspace:ghost' }),
    /unknown workspace: workspace:ghost/,
  );
});

test('a recorded workspace file carries the byte size of the hashed revision', async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-size-'));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const target = join(workspaceRoot, 'notes.md');
  await writeFile(target, 'x'.repeat(1234));
  const workspace = {
    workspaceId: 'workspace:size', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'Size', accountParticipation: [],
  } as WorkspaceRecord;
  const task = { taskId: 'task:size', workspaceId: 'workspace:size' } as unknown as TaskRecord;
  const [artifact] = await userFileArtifacts(workspace, task, [target]);
  assert.equal(artifact?.byteSize, 1234);
});

test('recording a workspace file that changes mid-hash is rejected', async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-toctou-'));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const target = join(workspaceRoot, 'racing.bin');
  await writeFile(target, Buffer.alloc(16 * 1024 * 1024, 7));
  const workspace = {
    workspaceId: 'workspace:toctou', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'TOCTOU', accountParticipation: [],
  } as WorkspaceRecord;
  const task = { taskId: 'task:toctou', workspaceId: 'workspace:toctou' } as unknown as TaskRecord;
  // Advance the file's mtime concurrently (without altering its bytes, so the hashing stream still
  // reaches EOF) so the post-hash stat diverges from the pre-hash stat and the TOCTOU guard fires.
  let tick = 0;
  const writer = setInterval(() => {
    tick += 1;
    const when = new Date(Date.now() + tick * 1_000);
    try { utimesSync(target, when, when); } catch { /* file removed on cleanup */ }
  }, 0);
  t.after(() => clearInterval(writer));
  await assert.rejects(
    () => userFileArtifacts(workspace, task, [target]),
    /changed while it was being recorded/,
  );
});

test('deletion planning excludes native artifacts that are not ready', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-readiness-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-readiness-workspace-'));
  const at = '2026-09-19T00:00:00.000Z';
  const emptyHash = createHash('sha256').update('').digest('hex');
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:ready', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'Workspace', accountParticipation: [],
  }, at);
  await database.createTask({
    ...taskAuthority(1),
    taskId: 'task:ready', workspaceId: 'workspace:ready', goal: 'Test readiness', instructionRevision: 1,
    policyRevision: 0, state: 'completed', remainingTurnBudget: 0,
    createdAt: at, updatedAt: at,
  }, {
    instructionId: 'instruction:ready', taskId: 'task:ready', revision: 1, text: 'Test readiness', createdAt: at,
  }, {
    eventId: 'event:ready', taskId: 'task:ready', source: 'user', correlationId: 'instruction:ready',
    type: 'instruction', payload: {}, receivedAt: at,
  }, {
    queueItemId: 'queue:ready', taskId: 'task:ready', kind: 'route', urgency: 1, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
  });
  await database.putArtifact('task:ready', {
    artifactId: 'artifact:ready', workspaceId: 'workspace:ready', relativePath: 'ready.txt',
    readiness: 'ready', revisionHash: emptyHash, sourceTimestamp: at, producerAttemptId: 'attempt:ready',
    provenance: 'native_write', accessMethod: 'live',
  }, at);
  await database.putArtifact('task:ready', {
    artifactId: 'artifact:writing', workspaceId: 'workspace:ready', relativePath: 'writing.txt',
    readiness: 'writing', revisionHash: emptyHash, sourceTimestamp: at, producerAttemptId: 'attempt:writing',
    provenance: 'native_write', accessMethod: 'live',
  }, at);
  // The ready artifact must exist on disk so startup reconciliation keeps it 'ready' rather than marking it
  // unavailable; the 'writing' artifact stays non-ready (reconciliation ignores it) and must be excluded.
  await writeFile(join(workspaceRoot, 'ready.txt'), '', 'utf8');
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const plan = await runtime.internal({ kind: 'deletion_plan', workspaceId: 'workspace:ready' });
  assert.equal('generatedFiles' in plan, true);
  if ('generatedFiles' in plan) {
    assert.deepEqual(plan.generatedFiles.map(({ artifactId }) => artifactId), ['artifact:ready']);
  }
});

