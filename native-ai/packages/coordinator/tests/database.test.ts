import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  bindingIdOf,
  type AssignmentRecord,
  type JobRecord,
  type JobTemplateRecord,
  type NativeSessionRecord,
  type ResolvedTarget,
  type ReadyFileArtifactRef,
} from '@native-ai/shared';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { LocalJobManager } from '@native-ai/workspace';
import { CoordinatorDatabase, CoordinatorLockError, ResourceBusyError, RevisionConflictError } from '../src/index.ts';

import { policy, writeTask } from './database-test-support.ts';
import { assignmentAuthority, taskAuthority } from './canonical-fixtures.ts';

test('the canonical database schema is the sole WAL/foreign-key owner and persists optimistic policy revisions', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-db-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());

  assert.deepEqual(database.health(), {
    journalMode: 'wal',
    foreignKeys: true,
    busyTimeoutMs: 5_000,
  });
  assert.equal(await database.readPolicy(), null);
  const preview = await database.previewPolicy(policy(), 0);
  assert.equal(preview.currentRevision, 0);
  assert.equal(preview.nextRevision, 1);
  assert.deepEqual(preview.eligibleTargetIds, []);
  assert.deepEqual(preview.errors, [], 'with no saved account nothing is eligible, and nothing is wrong');
  assert.equal(await database.readPolicy(), null, 'preview must not write');

  const saved = await database.savePolicy(policy(), 0, '2026-09-19T00:00:00.000Z');
  assert.equal(saved.revision, 1);
  assert.deepEqual(
    JSON.parse(JSON.stringify((await database.readPolicy())?.policy)),
    JSON.parse(JSON.stringify(policy())),
  );
  await assert.rejects(() => database.savePolicy(policy(), 0), RevisionConflictError);
});

test('the database\'s folder is made owner-only before it opens, and a link in its place is refused', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-db-folder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userDataDir = join(root, 'user-data');
  await mkdir(userDataDir);
  await chmod(userDataDir, 0o750);
  (await CoordinatorDatabase.open({ userDataDir })).close();
  assert.equal((await stat(userDataDir)).mode & 0o777, 0o700);
  await symlink(userDataDir, join(root, 'linked'));
  await assert.rejects(CoordinatorDatabase.open({ userDataDir: join(root, 'linked') }), /is not a directory/);
});

test('a saved policy permits one browser account and one official client per provider, never two of one kind', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-policy-accounts-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  const browser = (accountId: string) => {
    const identity = { method: 'browser', providerId: 'openai', browserProfileId: 'profile', accountId } as const;
    return { ...identity, bindingId: bindingIdOf(identity), createdAt: at };
  };
  const clientIdentity = { method: 'official_client', providerId: 'openai', accountId: 'cli@example.com' } as const;
  const [webOne, webTwo, cli] = [browser('one@example.com'), browser('two@example.com'), {
    ...clientIdentity, bindingId: bindingIdOf(clientIdentity), createdAt: at,
    executable: { path: '/usr/local/bin/codex', sha256: 'a'.repeat(64) },
  }];
  for (const binding of [webOne, webTwo, cli]) await database.saveAccountBinding(binding);
  const permitting = (...bindings: string[]) => ({
    ...policy(),
    providers: { openai: { accounts: Object.fromEntries(bindings.map((binding) => [binding, { enabled: true, modes: {} }])) } },
  });

  assert.deepEqual((await database.previewPolicy(permitting(webOne.bindingId, cli.bindingId), 0)).errors, []);
  const saved = await database.savePolicy(permitting(webOne.bindingId, cli.bindingId), 0, at);
  assert.equal(saved.revision, 1);

  for (const bindings of [[webOne.bindingId, webTwo.bindingId], [webOne.bindingId, 'unsaved']]) {
    const preview = await database.previewPolicy(permitting(...bindings), 1);
    assert.equal(preview.errors.length, 1, bindings.join());
    assert.match(preview.errors[0]!, /provider "openai" permits .* not two accounts of one kind/);
    await assert.rejects(() => database.savePolicy(permitting(...bindings), 1, at), /not two accounts of one kind/);
  }
  assert.equal((await database.readPolicy())?.revision, 1, 'a refused policy is not written');
});

test('control revisions and the renderer change cursor advance with durable writes', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-control-revisions-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  const initialCursor = database.currentChangeCursor();
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/granted/root', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  const writtenCursor = database.currentChangeCursor();
  assert.ok(writtenCursor > initialCursor);
  await database.markArtifactsUnavailable('workspace', [], at);
  assert.equal(database.currentChangeCursor(), writtenCursor, 'a write that changes no rows leaves readers current');
  await database.savePolicy(policy(), 0, at);
  await database.createTask(
    {
      ...taskAuthority(4),
      taskId: 'task', workspaceId: 'workspace', goal: 'Track progress', controlRevision: 1,
      instructionRevision: 1, policyRevision: 1, state: 'active',
      remainingTurnBudget: 4, createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'Start', createdAt: at },
    {
      eventId: 'event', taskId: 'task', source: 'user', correlationId: 'instruction',
      type: 'instruction', payload: { revision: 1 }, receivedAt: at,
    },
    {
      queueItemId: 'queue', taskId: 'task', kind: 'route', urgency: 90, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
    },
  );
  const task = await database.readTask('task');
  assert.equal(task?.controlRevision, 1);
  task!.state = 'paused';
  task!.pauseReason = 'you paused it';
  await writeTask(database, task!);
  assert.equal((await database.readTask('task'))?.controlRevision, 2);
  await database.appendEvent({
    eventId: 'event:2', taskId: 'task', source: 'native', correlationId: 'turn:2',
    type: 'progress', payload: {}, receivedAt: '2026-09-19T00:00:01.000Z',
  });
  await database.appendEvent({
    eventId: 'event:3', taskId: 'task', source: 'native', correlationId: 'turn:3',
    type: 'progress', payload: {}, receivedAt: '2026-09-19T00:00:02.000Z',
  });
  const firstPage = await database.listEventPage('task', { limit: 2 });
  assert.deepEqual(firstPage.events.map(({ eventId }) => eventId), ['event:3', 'event:2']);
  assert.equal(firstPage.hasMore, true);
  const secondPage = await database.listEventPage('task', { limit: 2, before: firstPage.nextCursor! });
  assert.deepEqual(secondPage.events.map(({ eventId }) => eventId), ['event']);
  assert.equal(secondPage.hasMore, false);
});

test('the database keeps no command receipts: each command is checked once against the fact it changes', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-no-command-receipts-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  (await CoordinatorDatabase.open({ userDataDir })).close();
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => raw.close());
  const tables = raw.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(({ name }) => name);
  assert.equal(tables.includes('desktop_command_receipts'), false);
  assert.equal('beginDesktopCommand' in CoordinatorDatabase.prototype, false);
});
test('job templates persist privileged launch authority with optimistic revisions', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-job-templates-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/granted/root', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, '2026-09-19T00:00:00.000Z');
  const template: JobTemplateRecord = {
    version: 1, templateId: 'template:one', workspaceId: 'workspace', label: 'Tool',
    executable: '/trusted/tool', executableSha256: 'a'.repeat(64), fixedArgs: ['--safe'],
    allowUserArgs: false, timeoutMs: 5_000, revision: 1,
    createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z',
  };
  await database.saveJobTemplate(template, 0);
  assert.deepEqual(await database.listJobTemplates('workspace'), [template]);
  await assert.rejects(() => database.saveJobTemplate({ ...template, revision: 2 }, 0), RevisionConflictError);
});

test('a database with another schema id is refused unmodified, never upgraded', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-other-schema-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  await (await CoordinatorDatabase.open({ userDataDir })).close();
  // Another schema id. This build neither reads nor migrates a database it did not create.
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  raw.exec("UPDATE schema_metadata SET schema_id = 'native-ai-coordinator-other'");
  raw.close();
  await assertRejectedUnchanged(userDataDir, ['coordinator.sqlite']);
});

test('a database of this build\'s schema id, every record readable, opens whatever version number it stores',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-schema-version-'));
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const identity = { method: 'browser', providerId: 'openai', browserProfileId: 'p', accountId: 'a@b.c' } as const;
    const binding = { ...identity, bindingId: bindingIdOf(identity), createdAt: '2026-10-13T00:00:00.000Z' };
    const created = await CoordinatorDatabase.open({ userDataDir });
    await created.saveAccountBinding(binding);
    created.close();
    // Its schema id and its records decide whether this build reads it; SQLite's user_version is not consulted.
    for (const version of [4, 99]) {
      const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
      raw.exec(`PRAGMA user_version=${version};`);
      raw.close();
      const database = await CoordinatorDatabase.open({ userDataDir });
      assert.deepEqual(await database.listAccountBindings(), [binding], `user_version ${version}`);
      database.close();
    }
  });

test('a database whose records this build cannot read is refused unmodified', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-unreadable-record-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const identity = { method: 'browser', providerId: 'openai', browserProfileId: 'p', accountId: 'a@b.c' } as const;
  const database = await CoordinatorDatabase.open({ userDataDir });
  const createdAt = '2026-10-13T00:00:00.000Z';
  await database.saveAccountBinding({ ...identity, bindingId: bindingIdOf(identity), createdAt });
  database.close();
  // The tables are this build's; one record holds a field this build does not know.
  const path = join(userDataDir, 'coordinator.sqlite');
  const raw = new DatabaseSync(path);
  raw.exec(`UPDATE account_bindings SET payload_json=json_set(payload_json, '$.surfaces', json('[{"id":"a"}]'))`);
  raw.close();
  const before = await readFile(path);
  const entries = (await readdir(userDataDir)).sort();

  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }), (error: Error) =>
    error.message.includes(path) && error.message.includes('account binding.surfaces is not recognized') &&
    error.message.includes('it was left unmodified'));
  assert.deepEqual(await readFile(path), before);
  assert.deepEqual((await readdir(userDataDir)).sort(), entries, 'no journal, WAL or lock file is left behind');
});

test('workspace account participation is the workspace record alone, and rejects stale revisions', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-participation-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/granted/root', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, '2026-09-19T00:00:00.000Z');
  const participation = (...ids: string[]) => ids.map(accountBindingId => ({ accountBindingId, accountGroupId: 'account' }));
  const initial = await database.readWorkspaceParticipation('workspace');
  assert.deepEqual(initial.accountParticipation, []);

  const selected = await database.setWorkspaceAccountParticipation(
    'workspace', participation('account-b', 'account-a'), initial.revision, '2026-09-19T00:01:00.000Z',
  );
  assert.deepEqual(selected.accountParticipation, participation('account-a', 'account-b'));
  assert.deepEqual((await database.readWorkspace('workspace'))?.accountParticipation, participation('account-a', 'account-b'));
  assert.equal((await database.setWorkspaceAccountParticipation(
    'workspace', participation('account-a', 'account-b'), selected.revision, '2026-09-19T00:01:30.000Z',
  )).revision, selected.revision, 'one set of accounts has one revision, in whatever order it is given');
  assert.deepEqual(await database.listGrants('workspace'), [], 'no grant copies the participation');
  await assert.rejects(
    () => database.setWorkspaceAccountParticipation('workspace', [], initial.revision),
    RevisionConflictError,
  );
  const removed = await database.setWorkspaceAccountParticipation(
    'workspace', participation('account-b'), selected.revision, '2026-09-19T00:02:00.000Z',
  );
  assert.deepEqual(removed.accountParticipation, participation('account-b'));
  assert.deepEqual((await database.readWorkspace('workspace'))?.accountParticipation, participation('account-b'));
  assert.deepEqual(await database.listGrants('workspace'), []);

  // The workspace schema checks the ids it is given, and nothing is written when it refuses them.
  for (const [ids, message] of [
    [participation('account-a', 'account-a'), /workspace\.accountParticipation must not repeat an account group/],
    [participation('account-a', ' '), /workspace\.accountParticipation\[\d\]\.accountBindingId must be a non-empty string/],
  ] as const) {
    await assert.rejects(() => database.setWorkspaceAccountParticipation('workspace', [...ids], removed.revision),
      message);
  }
  assert.deepEqual((await database.readWorkspace('workspace'))?.accountParticipation, participation('account-b'));
});

test('the same-host lock excludes a second owner and is released on close', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-lock-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const first = await CoordinatorDatabase.open({ userDataDir });
  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }), CoordinatorLockError);
  first.close();
  const reopened = await CoordinatorDatabase.open({ userDataDir });
  reopened.close();
});

test('workspace path authority cannot be widened under an existing durable identity', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-workspace-authority-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const workspace = {
    workspaceId: 'workspace', rootPath: '/granted/root', additionalRootPaths: ['/granted/shared'],
    displayName: 'Workspace', accountParticipation: [],
  };
  await database.putWorkspace(workspace, '2026-09-19T00:00:00.000Z');

  await assert.rejects(
    () => database.putWorkspace({ ...workspace, rootPath: '/different/root' }),
    RevisionConflictError,
  );
  await assert.rejects(
    () => database.putWorkspace({ ...workspace, additionalRootPaths: [...workspace.additionalRootPaths, '/extra'] }),
    RevisionConflictError,
  );
  assert.deepEqual(await database.readWorkspace(workspace.workspaceId), workspace);
});

test('an incompatible nonempty database is rejected without mutation or implicit backup', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-backup-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const databasePath = join(userDataDir, 'coordinator.sqlite');
  const incompatible = new DatabaseSync(databasePath);
  incompatible.exec('CREATE TABLE unknown_marker(value TEXT)');
  incompatible.close();
  const before = await readFile(databasePath);

  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }), /incompatible.*schema|reset/i);
  assert.deepEqual(await readFile(databasePath), before);
  assert.deepEqual((await readdir(userDataDir)).sort(), ['coordinator.sqlite']);
});


test('concurrent optimistic writers serialize and exactly one revision wins', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-revision-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const results = await Promise.allSettled([
    database.savePolicy(policy(), 0, '2026-09-19T00:00:00.000Z'),
    database.savePolicy(policy(), 0, '2026-09-19T00:00:01.000Z'),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected' && result.reason instanceof RevisionConflictError).length, 1);
  assert.equal((await database.readPolicy())?.revision, 1);
});

test('queue claims preserve priority classes while ageing ordinary work fairly', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-queue-order-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());

  const now = '2026-09-19T00:30:00.000Z';
  const items = [
    { queueItemId: 'new-ordinary', kind: 'route' as const, urgency: 70, createdAt: now },
    { queueItemId: 'old-ordinary', kind: 'send' as const, urgency: 45, createdAt: '2026-09-19T00:00:00.000Z' },
    { queueItemId: 'result', kind: 'collect' as const, urgency: 65, createdAt: now },
    { queueItemId: 'recovery', kind: 'reconcile' as const, urgency: 80, createdAt: now },
    { queueItemId: 'stop', kind: 'cancel' as const, urgency: 100, createdAt: now },
  ];
  for (const item of items) {
    await database.enqueue({
      ...item,
      taskId: null,
      availableAt: item.createdAt,
      leaseOwner: null,
      leaseExpiresAt: null,
      state: 'ready',
      payload: {},
      updatedAt: item.createdAt,
    });
  }

  const claimed: string[] = [];
  for (let remaining = items.length; remaining > 0; remaining -= 1) {
    const next = await database.claimNextQueue('ordering-test', now, '2026-09-19T00:31:00.000Z');
    assert.ok(next);
    claimed.push(next.queueItemId);
    await database.finishQueue(next.queueItemId, 'done', now);
  }
  assert.deepEqual(claimed, ['stop', 'recovery', 'result', 'old-ordinary', 'new-ordinary']);
});

test('queue ageing eventually selects ordinary work under sustained non-safety priority traffic', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-queue-starvation-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const now = '2026-09-19T12:00:00.000Z';
  for (const item of [
    { queueItemId: 'old-send', kind: 'send' as const, urgency: 45, createdAt: '2026-09-19T04:00:00.000Z' },
    { queueItemId: 'new-recovery', kind: 'reconcile' as const, urgency: 80, createdAt: now },
    { queueItemId: 'new-result', kind: 'collect' as const, urgency: 65, createdAt: now },
    { queueItemId: 'new-stop', kind: 'cancel' as const, urgency: 100, createdAt: now },
  ]) {
    await database.enqueue({
      ...item, taskId: null, availableAt: item.createdAt, leaseOwner: null, leaseExpiresAt: null,
      state: 'ready', payload: {}, updatedAt: item.createdAt,
    });
  }

  const first = await database.claimNextQueue('fairness', now, '2026-09-19T12:01:00.000Z');
  assert.equal(first?.queueItemId, 'new-stop', 'fresh safety cancellation keeps absolute precedence');
  await database.finishQueue(first!.queueItemId, 'done', now);
  assert.equal(
    (await database.claimNextQueue('fairness', now, '2026-09-19T12:01:00.000Z'))?.queueItemId,
    'old-send',
    'ageing eventually crosses non-safety priority classes',
  );
});

test('queue ageing counts only time spent ready, and never lifts work above cancel or ask', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-queue-ready-age-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const now = '2026-09-25T12:00:00.000Z';
  const enqueue = (item: { queueItemId: string; kind: Parameters<CoordinatorDatabase['enqueue']>[0]['kind']; urgency: number; createdAt: string;
    availableAt: string }) => database.enqueue({
    ...item, taskId: null, leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, updatedAt: item.createdAt,
  });
  // A turn polled since yesterday: its item was created then, but it became ready again only now.
  await enqueue({ queueItemId: 'poll', kind: 'observe', urgency: 40, createdAt: '2026-09-24T12:00:00.000Z', availableAt: now });
  await enqueue({ queueItemId: 'result', kind: 'collect', urgency: 65, createdAt: now, availableAt: now });
  const claim = async () => {
    const next = await database.claimNextQueue('ready-age', now, '2026-09-25T12:01:00.000Z');
    await database.finishQueue(next!.queueItemId, 'done', now);
    return next!.queueItemId;
  };
  assert.equal(await claim(), 'result', 'a poll that just became ready has not waited');
  assert.equal(await claim(), 'poll');

  // Work left ready for days still yields to an Ask the owner just put.
  await enqueue({ queueItemId: 'stale', kind: 'send', urgency: 45, createdAt: '2026-09-15T12:00:00.000Z',
    availableAt: '2026-09-15T12:00:00.000Z' });
  await enqueue({ queueItemId: 'owner-ask', kind: 'ask', urgency: 90, createdAt: now, availableAt: now });
  assert.equal(await claim(), 'owner-ask');
});

test('recovery releases a lease an instance that is gone left, before it expires, and keeps its own', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-lease-expiry-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const createdAt = '2026-09-19T00:00:00.000Z';
  for (const queueItemId of ['leased-before-restart', 'leased-by-recovering-instance']) {
    await database.enqueue({
      queueItemId, taskId: null, kind: 'route', urgency: 70, availableAt: createdAt, leaseOwner: null,
      leaseExpiresAt: null, state: 'ready', payload: {}, createdAt, updatedAt: createdAt,
    });
  }
  assert.ok(await database.claimNextQueue('old-owner', createdAt, '2026-09-19T00:00:10.000Z'));
  assert.ok(await database.claimNextQueue('new-owner', createdAt, '2026-09-19T00:00:10.000Z'));
  await database.recover('2026-09-19T00:00:05.000Z', 'new-owner');
  assert.equal(
    (await database.claimNextQueue('new-owner', '2026-09-19T00:00:06.000Z', '2026-09-19T00:00:20.000Z'))?.queueItemId,
    'leased-before-restart',
  );
  assert.equal(await database.claimNextQueue('new-owner', '2026-09-19T00:00:06.000Z', '2026-09-19T00:00:20.000Z'), null,
    'the recovering instance keeps what it leased itself');
});
test('the SQLite owner is the sole durable repository for local job state', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-job-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  const userDataDir = join(root, 'user-data');
  await mkdir(workspaceRoot);
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, '2026-09-19T00:00:00.000Z');

  const jobs = await LocalJobManager.open({
    store: database,
    workspaceId: 'workspace',
    workspaceRoot,
    ownerInstanceId: 'job-owner',
  });
  await jobs.start({
    jobId: 'job', executable: process.execPath, args: ['-e', 'process.stdout.write("durable")'], cwd: workspaceRoot,
  });
  assert.equal((await jobs.wait('job')).state, 'succeeded');
  assert.equal((await database.listJobs('workspace'))[0]?.stdout, 'durable');
  assert.equal((await readdir(userDataDir)).some((name) => name.startsWith('job-') && name.endsWith('.json')), false);
});

test('job ownership takeover is explicit and stale owner callbacks cannot overwrite recovery', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-job-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await CoordinatorDatabase.open({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, '2026-09-19T00:00:00.000Z');
  const base: JobRecord = {
    version: 1, jobId: 'job', workspaceId: 'workspace', ownerInstanceId: 'old-owner',
    executable: process.execPath, args: [], cwd: workspaceRoot, state: 'running', pid: 123,
    timeoutMs: 1_000, maxOutputBytesPerStream: 10, createdAt: '2026-09-19T00:00:00.000Z',
    updatedAt: '2026-09-19T00:00:01.000Z', stdout: '', stderr: '', stdoutTruncated: false,
    stderrTruncated: false,
  };
  await database.putJob(base);
  await database.putJob({
    ...base, ownerInstanceId: 'new-owner', state: 'orphaned', updatedAt: '2026-09-19T00:00:02.000Z',
    reconciliation: { required: true, priorOwnerInstanceId: 'old-owner' },
  });
  await assert.rejects(
    () => database.putJob({ ...base, state: 'cancelled', updatedAt: '2026-09-19T00:00:03.000Z' }),
    /another coordinator instance/,
  );
  assert.deepEqual((await database.readJob('job'))?.state, 'orphaned');
  assert.deepEqual((await database.readJob('job'))?.ownerInstanceId, 'new-owner');
});

test('application-record deletion is preview-pinned and never deletes workspace files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-delete-records-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const marker = join(workspaceRoot, 'keep.txt');
  await writeFile(marker, 'user data');
  const database = await CoordinatorDatabase.open({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, '2026-09-19T00:00:00.000Z');
  const initial = await database.previewWorkspaceDeletion('workspace');
  await database.putGrant({
    grantId: 'grant', workspaceId: 'workspace', kind: 'transfer', subjectId: 'workspace:other', state: 'active',
    revision: 1, payload: { sourceArtifactId: 'artifact', destinationRelativePath: 'out.md' },
    updatedAt: '2026-09-19T00:00:01.000Z',
  });
  await assert.rejects(
    () => database.deleteWorkspaceRecords('workspace', initial.fingerprint),
    RevisionConflictError,
  );
  const current = await database.previewWorkspaceDeletion('workspace');
  assert.equal(current.counts.grants, 1);
  await database.deleteWorkspaceRecords('workspace', current.fingerprint);
  assert.equal(await database.readWorkspace('workspace'), null);
  assert.equal(await readFile(marker, 'utf8'), 'user data');
});

test('workspace deletion previews and deletes the same records, leaving no dangling references', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-delete-owned-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/delete-owned', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  await database.createTask(
    {
      ...taskAuthority(1),
      taskId: 'task', workspaceId: 'workspace', goal: 'deliberate', instructionRevision: 1,
      policyRevision: 0, state: 'completed', remainingTurnBudget: 1, createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'deliberate', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    {
      queueItemId: 'queue', taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
    },
  );
  await database.saveJobTemplate({
    version: 1, templateId: 'template', workspaceId: 'workspace', label: 'Tool', executable: '/trusted/tool',
    executableSha256: 'a'.repeat(64), fixedArgs: [], allowUserArgs: false, timeoutMs: 5_000, revision: 1,
    createdAt: at, updatedAt: at,
  }, 0);

  const preview = await database.previewWorkspaceDeletion('workspace');
  assert.equal(preview.counts.jobTemplates, 1);
  await database.deleteWorkspaceRecords('workspace', preview.fingerprint);
  assert.equal(await database.readWorkspace('workspace'), null);
  assert.deepEqual(await database.listJobTemplates('workspace'), []);
  const inspect = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
  t.after(() => inspect.close());
  assert.deepEqual(inspect.prepare('PRAGMA foreign_key_check').all(), []);
});

test('workspace deletion refuses unknown workspaces and workspaces with a live local job', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-delete-blocked-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  await assert.rejects(database.previewWorkspaceDeletion('workspace:missing'), /unknown workspace/);
  await assert.rejects(database.deleteWorkspaceRecords('workspace:missing', 'fingerprint'), /unknown workspace/);

  const job = (jobId: string, workspaceId: string, state: JobRecord['state']): JobRecord => ({
    version: 1, jobId, workspaceId, ownerInstanceId: 'prior-process', executable: process.execPath, args: [],
    cwd: '/tmp/delete-blocked', state, pid: process.pid, timeoutMs: 60_000, maxOutputBytesPerStream: 1024,
    createdAt: at, startedAt: at, updatedAt: at, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
  });
  for (const workspaceId of ['workspace:live', 'workspace:finished']) {
    await database.putWorkspace({
      workspaceId, rootPath: `/tmp/delete-blocked/${workspaceId}`, additionalRootPaths: [], displayName: workspaceId,
      accountParticipation: [],
    }, at);
  }
  await database.putJob(job('job:running', 'workspace:live', 'running'));
  await database.putJob(job('job:orphaned', 'workspace:live', 'orphaned'));
  await database.putJob({ ...job('job:done', 'workspace:finished', 'succeeded'), exitCode: 0, finishedAt: at });

  const live = await database.previewWorkspaceDeletion('workspace:live');
  assert.deepEqual(live.blockers, ['2 local job(s) are active or unresolved']);
  await assert.rejects(database.deleteWorkspaceRecords('workspace:live', live.fingerprint), /workspace deletion is blocked/);
  assert.ok(await database.readWorkspace('workspace:live'));
  assert.equal((await database.listJobs('workspace:live')).length, 2);

  const finished = await database.previewWorkspaceDeletion('workspace:finished');
  assert.deepEqual(finished.blockers, []);
  await database.deleteWorkspaceRecords('workspace:finished', finished.fingerprint);
  assert.equal(await database.readWorkspace('workspace:finished'), null);
});

test('a foreign-key failure rolls the whole create-task transaction back', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-rollback-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  await assert.rejects(() => database.createTask(
    {
      ...taskAuthority(1),
      taskId: 'task', workspaceId: 'missing-workspace', goal: 'must roll back', instructionRevision: 1,
      policyRevision: 1, state: 'active', remainingTurnBudget: 1,
      createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'test', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    {
      queueItemId: 'queue', taskId: 'task', kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at,
    },
  ), /FOREIGN KEY/);
  assert.deepEqual(await database.listTasks(), []);
  assert.equal(await database.pendingQueueCount(), 0);
});

test('native-session open intent and assignment binding commit atomically', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-session-open-transaction-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  const target: ResolvedTarget = {
    targetId: 'surface#effort', surfaceId: 'surface',
    key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model', effortId: 'effort' },
  };
  await database.createTask(
    {
      ...taskAuthority(1),
      taskId: 'task', workspaceId: 'workspace', goal: 'open exactly once', instructionRevision: 1,
      policyRevision: 0, state: 'active', remainingTurnBudget: 1,
      createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'open exactly once', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    {
      queueItemId: 'open', taskId: 'task', kind: 'open_session', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {
        purpose: 'worker', assignmentId: 'assignment', target, inputArtifactIds: [],
        inputArtifactRevisions: {},
      }, createdAt: at, updatedAt: at,
    },
  );
  const assignment: AssignmentRecord = {
    ...assignmentAuthority('session-open'),
    assignmentId: 'assignment', taskId: 'task', sessionId: null, objective: 'open',
    deliveryFingerprint: 'fingerprint', instructionRevision: 1,
    state: 'queued', createdAt: at, updatedAt: at,
  };
  await database.putAssignment(assignment);
  const session: NativeSessionRecord = {
    sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: null,
    observedModel: null, observedEffort: null, evidence: 'unknown', workspaceBindingIds: ['workspace'],
    state: 'disconnected', controllerInstanceId: 'controller', updatedAt: at,
  };
  await assert.rejects(
    () => database.beginSessionOpen('open', session, { ...assignment, sessionId: session.sessionId }),
    /open_session queue item is ready, not leased/,
  );
  assert.equal(await database.readSession(session.sessionId), null);
  assert.equal((await database.readAssignment(assignment.assignmentId))?.sessionId, null);
  assert.equal((await database.claimNextQueue('test', at, '2026-09-19T00:00:10.000Z'))?.queueItemId, 'open');

  await assert.rejects(
    () => database.beginSessionOpen('open', session, { ...assignment, sessionId: session.sessionId, objective: 'changed' },
    ),
    /immutable identity changed/,
  );
  assert.equal(await database.readSession(session.sessionId), null, 'failed assignment binding must roll back session insert');
  assert.equal((await database.readAssignment(assignment.assignmentId))?.sessionId, null);

  await database.beginSessionOpen('open', session, { ...assignment, sessionId: session.sessionId });
  assert.equal((await database.readSession(session.sessionId))?.state, 'disconnected');
  assert.equal((await database.readAssignment(assignment.assignmentId))?.sessionId, session.sessionId);
});

test('a first session waits while its working copy is being merged, and begins only in a copy in use: never in one '
  + 'merged, being removed or left blocked by a Remove cut short',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-session-open-copy-'));
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const database = await CoordinatorDatabase.open({ userDataDir });
    t.after(() => database.close());
    const at = '2026-09-19T00:00:00.000Z';
    await database.putWorkspace({
      workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: [],
    }, at);
    const target: ResolvedTarget = {
      targetId: 'surface#effort', surfaceId: 'surface',
      key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model', effortId: 'effort' },
    };
    await database.createTask(
      {
        ...taskAuthority(1),
        taskId: 'task', workspaceId: 'workspace', goal: 'open in a copy', instructionRevision: 1,
        policyRevision: 0, state: 'active', remainingTurnBudget: 1, createdAt: at, updatedAt: at,
      },
      { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'open in a copy', createdAt: at },
      { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
      {
        queueItemId: 'open', taskId: 'task', kind: 'open_session', urgency: 1, availableAt: at,
        leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {
          purpose: 'worker', assignmentId: 'assignment', target, inputArtifactIds: [], inputArtifactRevisions: {},
        }, createdAt: at, updatedAt: at,
      },
    );
    await database.putAssignment({
      ...assignmentAuthority('session-open-copy'),
      assignmentId: 'assignment', taskId: 'task', sessionId: null, objective: 'open',
      deliveryFingerprint: 'fingerprint', instructionRevision: 1,
      state: 'queued', createdAt: at, updatedAt: at,
    });
    const copy = {
      worktreeId: 'worktree', workspaceId: 'workspace', assignmentId: 'assignment', rootPath: '/tmp/worktree',
      baselineCommit: 'a'.repeat(40), state: 'active', createdAt: at, updatedAt: at,
    } as const;
    await database.bindAssignmentWorktree(copy);
    const assignment = (await database.readAssignment('assignment'))!;
    const session: NativeSessionRecord = {
      sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: target, nativeLocator: null,
      observedModel: null, observedEffort: null, evidence: 'unknown', workspaceBindingIds: ['workspace'],
      worktreeId: copy.worktreeId, worktreeBaseCommit: copy.baselineCommit,
      state: 'disconnected', controllerInstanceId: 'controller', updatedAt: at,
    };
    assert.equal((await database.claimNextQueue('test', at, '2026-09-19T00:00:10.000Z'))?.queueItemId, 'open');
    const begin = () => database.beginSessionOpen('open', session, { ...assignment, sessionId: 'session' });

    await database.putWorktree({ ...copy, state: 'integrating' });
    await assert.rejects(begin, (error: unknown) =>
      error instanceof ResourceBusyError && /being merged/.test(error.message));
    for (const state of ['integrated', 'cleanup_blocked', 'removing', 'removed'] as const) {
      await database.putWorktree({ ...copy, state });
      await assert.rejects(begin, /worktree is unavailable: worktree/);
    }
    assert.equal(await database.readSession('session'), null);
    assert.equal((await database.readAssignment('assignment'))?.sessionId, null);

    await database.putWorktree({ ...copy, state: 'active' });
    await begin();
    assert.equal((await database.readAssignment('assignment'))?.sessionId, 'session');
  });

test('a newer revision at a path leaves every earlier one superseded; only a missing file reads unavailable',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-superseded-'));
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const database = await CoordinatorDatabase.open({ userDataDir });
    t.after(() => database.close());
    const at = '2026-09-19T00:00:00.000Z';
    await database.putWorkspace({
      workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: [],
    }, at);
    await database.createTask(
      {
        ...taskAuthority(1),
        taskId: 'task', workspaceId: 'workspace', goal: 'revise a file', instructionRevision: 1, policyRevision: 0,
        state: 'active', remainingTurnBudget: 1, createdAt: at, updatedAt: at,
      },
      { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'revise', createdAt: at },
      { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {},
        receivedAt: at },
      {
        queueItemId: 'queue', taskId: 'task', kind: 'route', urgency: 1, availableAt: at, leaseOwner: null,
        leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
      },
    );
    const revision = (artifactId: string, hash: string): ReadyFileArtifactRef => ({
      artifactId, workspaceId: 'workspace', relativePath: 'brief.md', revisionHash: hash,
      producerAttemptId: `attempt:${artifactId}`, readiness: 'ready', provenance: 'native_write', accessMethod: 'live',
      sourceTimestamp: at,
    });
    const readiness = async () => (await database.listArtifacts('task'))
      .map(({ artifactId, readiness: value }) => [artifactId, value]);

    await database.putArtifact('task', revision('artifact:1', 'a'.repeat(64)), at);
    await database.putArtifact('task', revision('artifact:2', 'b'.repeat(64)), at);
    assert.deepEqual(await readiness(), [['artifact:1', 'superseded'], ['artifact:2', 'ready']],
      'the earlier revision is an older version of the file, not a missing one');

    await database.markArtifactsUnavailable('workspace', ['artifact:2'], at);
    assert.deepEqual(await readiness(), [['artifact:1', 'superseded'], ['artifact:2', 'unavailable']],
      'a file found missing reads unavailable');

    // A file found changed at restart, then written again at its path (by a later turn, or attached again).
    await database.putArtifact('task', revision('artifact:3', 'c'.repeat(64)), at);
    assert.deepEqual(await readiness(), [
      ['artifact:1', 'superseded'], ['artifact:2', 'superseded'], ['artifact:3', 'ready'],
    ], 'the new revision supersedes every earlier one at its path, the one found missing included');
  });

// A task's inputs are its own files and the files of its workspace it requires, whichever task recorded them; a
// required id another workspace recorded is never one of them.
test('a task lists a required file only from its own workspace, whichever of its tasks recorded it', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-required-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  for (const workspaceId of ['workspace-1', 'workspace-2']) {
    await database.putWorkspace({
      workspaceId, rootPath: `/tmp/${workspaceId}`, additionalRootPaths: [], displayName: workspaceId,
      accountParticipation: [],
    }, at);
  }
  const create = (taskId: string, workspaceId: string, requiredArtifactIds?: string[]) => database.createTask(
    {
      ...taskAuthority(1), taskId, workspaceId, goal: taskId, instructionRevision: 1, policyRevision: 0,
      state: 'active', remainingTurnBudget: 1, createdAt: at, updatedAt: at,
      ...requiredArtifactIds ? { constraints: { requiredArtifactIds } } : {},
    },
    { instructionId: `instruction:${taskId}`, taskId, revision: 1, text: taskId, createdAt: at },
    { eventId: `event:${taskId}`, taskId, source: 'user', correlationId: `event:${taskId}`, type: 'instruction',
      payload: {}, receivedAt: at },
    {
      queueItemId: `queue:${taskId}`, taskId, kind: 'route', urgency: 1, availableAt: at, leaseOwner: null,
      leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
    },
  );
  await create('recorder', 'workspace-1');
  const notes: ReadyFileArtifactRef = {
    artifactId: 'artifact:user:notes', workspaceId: 'workspace-1', relativePath: 'notes.md', revisionHash: 'a'.repeat(64),
    readiness: 'ready', provenance: 'user_supplied', accessMethod: 'controller', sourceTimestamp: at,
  };
  await database.putArtifact('recorder', notes, at);
  await create('same-workspace', 'workspace-1', [notes.artifactId]);
  await create('other-workspace', 'workspace-2', [notes.artifactId]);
  assert.deepEqual((await database.listArtifacts('same-workspace')).map(({ artifactId }) => artifactId),
    [notes.artifactId]);
  assert.deepEqual(await database.listArtifacts('other-workspace'), [], 'another workspace\'s file is never an input');
});

test('a rejected database is preserved byte-for-byte and the error names the exact file to back up', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-preserve-rejected-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const path = join(userDataDir, 'coordinator.sqlite');
  const foreign = new DatabaseSync(path);
  foreign.exec("PRAGMA user_version=7; CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('user data');");
  foreign.close();
  const before = await readFile(path);
  const entries = await readdir(userDataDir);

  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }), (error: Error) =>
    error.message.includes('incompatible coordinator database schema') && error.message.includes(path));

  assert.deepEqual(await readFile(path), before);
  assert.deepEqual((await readdir(userDataDir)).sort(), entries.sort(), 'no journal, WAL, or lock file is left behind');
});

async function assertRejectedUnchanged(userDataDir: string, names: readonly string[]): Promise<Error> {
  const before = await Promise.all(names.map((name) => readFile(join(userDataDir, name))));
  const entries = (await readdir(userDataDir)).sort();
  let rejection: Error | undefined;
  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }), (error: Error) => {
    rejection = error;
    return error.message.includes('incompatible coordinator database schema');
  });
  assert.deepEqual(await Promise.all(names.map((name) => readFile(join(userDataDir, name)))), before);
  assert.deepEqual((await readdir(userDataDir)).sort(), entries, 'inspection leaves no new file behind');
  return rejection!;
}

test('inspecting a rejected WAL-mode database leaves no WAL or shared-memory file behind', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-preserve-wal-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const foreign = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  foreign.exec("PRAGMA journal_mode=WAL; PRAGMA user_version=7; CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('x');");
  foreign.close();
  const error = await assertRejectedUnchanged(userDataDir, ['coordinator.sqlite']);
  assert.doesNotMatch(error.message, /sqlite-(wal|shm)/);

  await writeFile(join(userDataDir, 'coordinator.sqlite-wal'), '');
  const withEmptyWal = await assertRejectedUnchanged(userDataDir, ['coordinator.sqlite', 'coordinator.sqlite-wal']);
  assert.match(withEmptyWal.message, /sqlite-wal/);
  assert.doesNotMatch(withEmptyWal.message, /sqlite-shm/);
});

test('a rejected database with uncheckpointed WAL names every file the user must back up', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-preserve-crash-wal-'));
  const scratch = await mkdtemp(join(tmpdir(), 'native-ai-crash-source-'));
  t.after(() => Promise.all([userDataDir, scratch].map((dir) => rm(dir, { recursive: true, force: true }))));
  const writer = new DatabaseSync(join(scratch, 'coordinator.sqlite'));
  writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=7; CREATE TABLE notes (body TEXT); INSERT INTO notes VALUES ('only in the WAL');");
  for (const suffix of ['', '-wal', '-shm']) {
    await copyFile(join(scratch, `coordinator.sqlite${suffix}`), join(userDataDir, `coordinator.sqlite${suffix}`));
  }
  writer.close();
  const path = join(userDataDir, 'coordinator.sqlite');
  const error = await assertRejectedUnchanged(userDataDir, ['coordinator.sqlite', 'coordinator.sqlite-wal']);
  assert.ok(error.message.includes(path) && error.message.includes(`${path}-wal`) && error.message.includes(`${path}-shm`),
    error.message);
});

test('a foreign SQLite file and a non-SQLite file are both rejected unchanged', async (t) => {
  for (const [label, create] of [
    ['foreign schema', (path: string) => {
      const foreign = new DatabaseSync(path);
      foreign.exec('CREATE TABLE notes (body TEXT);');
      foreign.close();
    }],
    ['garbage', (path: string) => writeFile(path, 'not a database\n'.repeat(64))],
  ] as const) {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-preserve-foreign-'));
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    await create(join(userDataDir, 'coordinator.sqlite'));
    const error = await assertRejectedUnchanged(userDataDir, ['coordinator.sqlite']);
    assert.ok(error.message.includes(join(userDataDir, 'coordinator.sqlite')), label);
  }
});

// A database whose model notes this build cannot read is refused at open, by name and unchanged, as any other record
// is; it never opens to fail at the first read of the notes (a stored version 2 row after the notes became version 3).
test('a stored model notes revision this build cannot read refuses the database at open, unchanged', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-old-notes-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.saveModelNotes(SEED_MODEL_NOTES, 0, '2026-11-18T00:00:00.000Z');
  const path = database.databasePath;
  database.close();
  const raw = new DatabaseSync(path);
  raw.prepare('UPDATE model_notes_revisions SET payload_json=?').run(JSON.stringify({ ...SEED_MODEL_NOTES, version: 2 }));
  raw.close();
  const before = await readFile(path);
  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }), (error: Error) =>
    error.message.startsWith('incompatible coordinator database record (model notes.version must be 3)') &&
    error.message.includes(path));
  assert.deepEqual(await readFile(path), before);
});

test('a database refused for a stored record does not keep the same-host lock', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-corrupt-payload-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: '/tmp/workspace-one', additionalRootPaths: [],
    displayName: 'Workspace', accountParticipation: [],
  });
  const databasePath = database.databasePath;
  database.close();
  const raw = new DatabaseSync(databasePath);
  raw.prepare(`UPDATE workspaces SET payload_json=json_set(payload_json, '$.displayName', 7)`).run();
  raw.close();

  await assert.rejects(() => CoordinatorDatabase.open({ userDataDir }), /workspace\.displayName/);
  await assert.rejects(
    () => CoordinatorDatabase.open({ userDataDir }),
    /workspace\.displayName/,
    'a refused record must not leave the same-host lock held',
  );
});

test('a failed session open is requeued only from a payload the stored-record reader accepts', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-open-recovery-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await CoordinatorDatabase.open({ userDataDir });
  t.after(() => database.close());
  const at = '2026-09-19T00:00:00.000Z';
  await database.putWorkspace({
    workspaceId: 'workspace', rootPath: '/tmp/workspace', additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  const target: ResolvedTarget = {
    targetId: 'surface#effort', surfaceId: 'surface',
    key: { providerId: 'provider', accountBindingId: 'account', nativeModeId: 'mode', modelId: 'model', effortId: 'effort' },
  };
  await database.createTask(
    {
      ...taskAuthority(1),
      taskId: 'task', workspaceId: 'workspace', goal: 'open', instructionRevision: 1,
      policyRevision: 0, state: 'active', remainingTurnBudget: 1, createdAt: at, updatedAt: at,
    },
    { instructionId: 'instruction', taskId: 'task', revision: 1, text: 'open', createdAt: at },
    { eventId: 'event', taskId: 'task', source: 'user', correlationId: 'event', type: 'instruction', payload: {}, receivedAt: at },
    {
      queueItemId: 'open', taskId: 'task', kind: 'open_session', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {
        purpose: 'worker', assignmentId: 'assignment', target, inputArtifactIds: [], inputArtifactRevisions: {},
      }, createdAt: at, updatedAt: at,
    },
  );
  await database.putAssignment({
    ...assignmentAuthority('open-recovery'),
    assignmentId: 'assignment', taskId: 'task', sessionId: null, objective: 'open',
    deliveryFingerprint: 'fingerprint', instructionRevision: 1,
    state: 'queued', createdAt: at, updatedAt: at,
  });
  const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'));
  raw.prepare(`UPDATE queue_items SET state='failed', payload_json=? WHERE queue_item_id='open'`)
    .run('{"purpose":"worker","purpose":"router","assignmentId":"assignment"}');
  raw.close();

  await assert.rejects(database.recover('2026-09-19T00:00:05.000Z', 'new-owner'), /duplicate object key "purpose"/);
});
