import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import type { TaskRecord } from '@native-ai/shared';
import { taskFolder } from '@native-ai/workspace';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { taskAuthority } from './canonical-fixtures.ts';
import { command, fakeBackend, privilegedFacade, sha256 } from './privileged-test-support.ts';

const at = '2026-09-19T00:00:00.000Z';

async function createTask(database: CoordinatorDatabase, taskId: string, state: TaskRecord['state']) {
  await database.createTask({
    ...taskAuthority(1), taskId, workspaceId: 'workspace:one', goal: taskId, instructionRevision: 1,
    policyRevision: 0, state, remainingTurnBudget: 0, createdAt: at, updatedAt: at,
  }, { instructionId: `instruction:${taskId}`, taskId, revision: 1, text: taskId, createdAt: at }, {
    eventId: `event:${taskId}`, taskId, source: 'user', correlationId: taskId, type: 'instruction', payload: {},
    receivedAt: at,
  }, {
    queueItemId: `queue:${taskId}`, taskId, kind: 'route', urgency: 1, availableAt: at, leaseOwner: null,
    leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
  });
}

async function file(root: string, relativePath: string, bytes: string): Promise<string> {
  await mkdir(dirname(join(root, relativePath)), { recursive: true });
  await writeFile(join(root, relativePath), bytes);
  return sha256(bytes);
}

const artifact = (artifactId: string, relativePath: string, revisionHash: string, provenance = 'native_write') => ({
  artifactId, workspaceId: 'workspace:one', relativePath, readiness: 'ready' as const,
  revisionHash, sourceTimestamp: at, producerAttemptId: 'attempt:one',
  provenance: provenance as 'native_write', accessMethod: 'live' as const,
});

test("a task's deletion plan lists every file in its folder, recorded or not, and only that task's", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-task-plan-'));
  const root = await mkdtemp(join(tmpdir(), 'native-ai-task-plan-workspace-'));
  t.after(() => Promise.all([userDataDir, root].map((path) => rm(path, { recursive: true, force: true }))));
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: root, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  await createTask(database, 'task:one', 'completed');
  await createTask(database, 'task:two', 'completed');
  const one = taskFolder({ taskId: 'task:one', createdAt: at });
  const two = taskFolder({ taskId: 'task:two', createdAt: at });
  await database.putArtifact('task:one', artifact('artifact:out', `${one}/out.md`,
    await file(root, `${one}/out.md`, 'out')), at);
  await database.putArtifact('task:one', artifact('artifact:edit', 'notes.md', await file(root, 'notes.md', 'mine')),
    at);
  await database.putArtifact('task:two', artifact('artifact:two', `${two}/x.md`, await file(root, `${two}/x.md`, 'x')),
    at);
  const scratch = await file(root, `${one}/drafts/scratch.txt`, 'scratch');
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  const plan = await runtime.internal({ kind: 'deletion_plan', workspaceId: 'workspace:one', taskId: 'task:one' });
  assert.ok('generatedFiles' in plan);
  assert.deepEqual(plan.generatedFiles.map(({ artifactId }) => artifactId), ['artifact:out'],
    "an edit outside the task's folder and another task's file are not listed");
  assert.deepEqual(plan.task, {
    taskId: 'task:one', workspaceRoot: root, folder: one,
    unrecordedFiles: [{
      workspaceRoot: root, absolutePath: join(root, one, 'drafts', 'scratch.txt'),
      relativePath: `${one}/drafts/scratch.txt`, revisionHash: scratch,
    }],
  });
  assert.deepEqual(plan.applicationRecords.blockers, []);
  assert.equal(plan.applicationRecords.counts.tasks, 1);
});

test("a task whose folder holds a file another task uses is not deleted", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-task-plan-shared-'));
  const root = await mkdtemp(join(tmpdir(), 'native-ai-task-plan-shared-workspace-'));
  t.after(() => Promise.all([userDataDir, root].map((path) => rm(path, { recursive: true, force: true }))));
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: root, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [],
  }, at);
  await createTask(database, 'task:one', 'completed');
  await createTask(database, 'task:two', 'completed');
  const one = taskFolder({ taskId: 'task:one', createdAt: at });
  const hash = await file(root, `${one}/out.md`, 'out');
  await database.putArtifact('task:one', artifact('artifact:out', `${one}/out.md`, hash), at);
  await database.putArtifact('task:two', artifact('artifact:attached', `${one}/out.md`, hash, 'user_supplied'), at);
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  const plan = await runtime.internal({ kind: 'deletion_plan', workspaceId: 'workspace:one', taskId: 'task:one' });
  assert.ok('applicationRecords' in plan);
  assert.deepEqual(plan.applicationRecords.blockers, [`another task uses ${one}/out.md`]);
});

test("a task's folder that is a link is not deleted through: the files it points at, and their folder, stay",
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-task-link-'));
    const root = await mkdtemp(join(tmpdir(), 'native-ai-task-link-workspace-'));
    t.after(() => Promise.all([userDataDir, root].map((path) => rm(path, { recursive: true, force: true }))));
    const database = await CoordinatorDatabase.open({ userDataDir });
    await database.putWorkspace({
      workspaceId: 'workspace:one', rootPath: root, additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: [],
    }, at);
    await createTask(database, 'task:one', 'completed');
    database.close();
    const folder = taskFolder({ taskId: 'task:one', createdAt: at });
    await file(root, 'src/keep.md', 'the owner\'s own file');
    await mkdir(join(root, 'src', 'empty'));
    await mkdir(dirname(join(root, folder)), { recursive: true });
    await symlink(join(root, 'src'), join(root, folder));

    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    t.after(() => runtime.close());
    const facade = privilegedFacade(fakeBackend((request) => runtime.internal(request)));
    const preview = await facade.read({
      requestId: 'request:task-link', read: 'deletion_preview',
      params: { workspaceId: 'workspace:one', taskId: 'task:one' },
    });
    await assert.rejects(() => facade.command(command('execute_deletion', {
      previewId: preview.previewId, scopes: ['generated_files'],
    }, preview.revision)), /reached through a link/);
    assert.equal(await readFile(join(root, 'src', 'keep.md'), 'utf8'), 'the owner\'s own file');
    await access(join(root, 'src', 'empty'));
  });

/** A task-scoped plan over real files: one recorded, one unrecorded in a subfolder, in the task's folder. */
async function taskPlanFixture(
  t: test.TestContext, blockers: string[] = [], onDeleteRecords: (root: string) => Promise<void> = async () => {},
) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-task-delete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = '.native-ai/tasks/2026-09-19-aaaaaaaa';
  const recordedHash = await file(root, `${folder}/out.md`, 'out');
  const unrecordedHash = await file(root, `${folder}/drafts/scratch.txt`, 'scratch');
  await file(root, '.native-ai/.gitignore', '*\n');
  const calls: Array<{ kind: string; [key: string]: unknown }> = [];
  const backend = fakeBackend(async (request) => {
    calls.push(request as { kind: string });
    if (request.kind === 'delete_workspace_records') {
      await onDeleteRecords(root);
      return { workspaceId: 'workspace:1', fingerprint: 'records:1', counts: { tasks: 1 }, blockers: [] };
    }
    if (request.kind === 'mark_artifacts_unavailable') {
      return { workspaceId: request.workspaceId, artifactIds: request.artifactIds };
    }
    assert.equal(request.kind, 'deletion_plan');
    return {
      workspaceId: 'workspace:1', revision: 5,
      generatedFiles: [{
        workspaceId: 'workspace:1', artifactId: 'artifact:out', workspaceRoot: root,
        absolutePath: join(root, folder, 'out.md'), relativePath: `${folder}/out.md`, revisionHash: recordedHash,
      }],
      applicationRecords: { fingerprint: 'records:1', counts: { tasks: 1 }, blockers },
      task: {
        taskId: 'task:1', workspaceRoot: root, folder,
        unrecordedFiles: [{
          workspaceRoot: root, absolutePath: join(root, folder, 'drafts', 'scratch.txt'),
          relativePath: `${folder}/drafts/scratch.txt`, revisionHash: unrecordedHash,
        }],
      },
    };
  });
  const facade = privilegedFacade(backend, {
    removeWorkspaceBridgeAuthority: async () => { throw new Error('a task deletion keeps the workspace bridge'); },
  });
  const preview = await facade.read({
    requestId: 'request:task-delete', read: 'deletion_preview',
    params: { workspaceId: 'workspace:1', taskId: 'task:1' },
  });
  return { root, folder, calls, facade, preview };
}

test("deleting a task's files removes its recorded and unrecorded files and its emptied folder", async (t) => {
  const { root, folder, calls, facade, preview } = await taskPlanFixture(t);
  assert.deepEqual(calls[0], { kind: 'deletion_plan', workspaceId: 'workspace:1', taskId: 'task:1' });
  assert.deepEqual(preview.entries, [{ artifactId: 'artifact:out', relativePath: `${folder}/out.md` }]);
  assert.deepEqual(preview.task, { taskId: 'task:1', unrecordedFiles: [`${folder}/drafts/scratch.txt`] });

  const deleted = await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision));
  assert.deepEqual(deleted, { status: 'completed', acceptedRevision: 5, deletedArtifactIds: ['artifact:out'] });
  await assert.rejects(access(join(root, folder)), /ENOENT/, 'the emptied folder goes');
  assert.deepEqual(await readdir(join(root, '.native-ai', 'tasks')), []);
  const marked = calls.filter(({ kind }) => kind === 'mark_artifacts_unavailable');
  assert.deepEqual(marked.map(({ artifactIds }) => artifactIds), [['artifact:out']]);
  assert.equal(calls.some(({ kind }) => kind === 'delete_workspace_records'), false, 'records stay');
});

test("deleting a task's files and records removes both, and nothing of the workspace", async (t) => {
  const { root, folder, calls, facade, preview } = await taskPlanFixture(t);
  const deleted = await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files', 'application_records'],
  }, preview.revision));
  assert.deepEqual(deleted, {
    status: 'completed', acceptedRevision: 5, deletedArtifactIds: ['artifact:out'], deletedRecordCounts: { tasks: 1 },
  });
  await assert.rejects(access(join(root, folder)), /ENOENT/);
  assert.deepEqual(calls.filter(({ kind }) => kind === 'delete_workspace_records'), [{
    kind: 'delete_workspace_records', workspaceId: 'workspace:1', taskId: 'task:1', expectedFingerprint: 'records:1',
  }]);
  await access(join(root, '.native-ai', '.gitignore'));
});

// A file already gone needs no deleting, and a workspace folder gone holds nothing to delete: neither keeps a task.
test("a task whose recorded and unrecorded files were removed by hand is deleted, the gone files marked unavailable",
  async (t) => {
    const { root, folder, calls, facade, preview } = await taskPlanFixture(t);
    await rm(join(root, folder, 'out.md'));
    await rm(join(root, folder, 'drafts', 'scratch.txt'));
    assert.deepEqual(await facade.command(command('execute_deletion', {
      previewId: preview.previewId, scopes: ['generated_files'],
    }, preview.revision)), { status: 'completed', acceptedRevision: 5, deletedArtifactIds: [] });
    await assert.rejects(access(join(root, folder)), /ENOENT/, 'the emptied folder goes');
    assert.deepEqual(calls.filter(({ kind }) => kind === 'mark_artifacts_unavailable')
      .map(({ artifactIds }) => artifactIds), [['artifact:out']]);
  });

test("a task whose workspace folder is gone is deleted with its records, and nothing on disk is touched",
  async (t) => {
    const { root, calls, facade, preview } = await taskPlanFixture(t);
    await rm(root, { recursive: true, force: true });
    assert.deepEqual(await facade.command(command('execute_deletion', {
      previewId: preview.previewId, scopes: ['generated_files', 'application_records'],
    }, preview.revision)), {
      status: 'completed', acceptedRevision: 5, deletedArtifactIds: [], deletedRecordCounts: { tasks: 1 },
    });
    assert.equal(calls.filter(({ kind }) => kind === 'delete_workspace_records').length, 1);
    await assert.rejects(access(root), /ENOENT/, 'no folder is made again');
  });

test("a recorded file changed since its revision still keeps its task's files", async (t) => {
  const { root, folder, facade, preview } = await taskPlanFixture(t);
  await writeFile(join(root, folder, 'out.md'), 'edited by hand');
  await assert.rejects(facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision)), /artifact revision hash mismatch/);
  assert.equal(await readFile(join(root, folder, 'out.md'), 'utf8'), 'edited by hand');
  await access(join(root, folder, 'drafts', 'scratch.txt'));
});

test("a recorded file that is a link keeps its task's files, and the file it points at stays", async (t) => {
  const { root, folder, facade, preview } = await taskPlanFixture(t);
  const outside = await mkdtemp(join(tmpdir(), 'native-ai-task-delete-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'out.md'), 'out');
  await rm(join(root, folder, 'out.md'));
  await symlink(join(outside, 'out.md'), join(root, folder, 'out.md'));
  await assert.rejects(facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision)));
  assert.equal(await readFile(join(outside, 'out.md'), 'utf8'), 'out');
  await access(join(root, folder, 'drafts', 'scratch.txt'));
});

test("a recorded file that is a link to another file of the workspace keeps the task's files, and that file stays",
  async (t) => {
    const { root, folder, facade, preview } = await taskPlanFixture(t);
    await writeFile(join(root, 'mine.md'), 'out');
    await rm(join(root, folder, 'out.md'));
    await symlink(join(root, 'mine.md'), join(root, folder, 'out.md'));
    await assert.rejects(facade.command(command('execute_deletion', {
      previewId: preview.previewId, scopes: ['generated_files'],
    }, preview.revision)), /link/);
    assert.equal(await readFile(join(root, 'mine.md'), 'utf8'), 'out');
    await access(join(root, folder, 'drafts', 'scratch.txt'));
  });

test("an unrecorded file changed by hand keeps the task's recorded files too", async (t) => {
  const { root, folder, facade, preview } = await taskPlanFixture(t);
  await writeFile(join(root, folder, 'drafts', 'scratch.txt'), 'edited by hand');
  await assert.rejects(facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision)), /revision hash mismatch/);
  await access(join(root, folder, 'out.md'));
});

test("a file that cannot be read for want of permission keeps the task's files, and none is marked", async (t) => {
  const { root, folder, calls, facade, preview } = await taskPlanFixture(t);
  await chmod(join(root, folder, 'drafts'), 0o000);
  try {
    await assert.rejects(facade.command(command('execute_deletion', {
      previewId: preview.previewId, scopes: ['generated_files'],
    }, preview.revision)), /EACCES/);
  } finally {
    await chmod(join(root, folder, 'drafts'), 0o755);
  }
  await access(join(root, folder, 'out.md'));
  assert.equal(calls.some(({ kind }) => kind === 'mark_artifacts_unavailable'), false);
});

test("a task whose folder was replaced by a file is deleted with its records, and that file stays", async (t) => {
  const { root, folder, facade, preview } = await taskPlanFixture(t);
  await rm(join(root, folder), { recursive: true });
  await writeFile(join(root, folder), 'not a folder');
  assert.deepEqual(await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files', 'application_records'],
  }, preview.revision)), {
    status: 'completed', acceptedRevision: 5, deletedArtifactIds: [], deletedRecordCounts: { tasks: 1 },
  });
  assert.equal(await readFile(join(root, folder), 'utf8'), 'not a folder');
});

// The records go before the files; a folder swapped for a link while they go must not lead a removal outside.
test("a folder swapped for a link to elsewhere after the checks removes nothing there", async (t) => {
  const outside = await mkdtemp(join(tmpdir(), 'native-ai-task-delete-swap-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'scratch.txt'), 'scratch');
  const { root, folder, facade, preview } = await taskPlanFixture(t, [], async (workspaceRoot) => {
    const drafts = join(workspaceRoot, '.native-ai', 'tasks', '2026-09-19-aaaaaaaa', 'drafts');
    await rename(drafts, `${drafts}-moved`);
    await symlink(outside, drafts);
  });
  await assert.rejects(facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files', 'application_records'],
  }, preview.revision)));
  assert.equal(await readFile(join(outside, 'scratch.txt'), 'utf8'), 'scratch');
  assert.ok(root && folder);
});

test("a folder swapped for a link to another folder of the workspace after the checks removes nothing there",
  async (t) => {
    const { root, facade, preview } = await taskPlanFixture(t, [], async (workspaceRoot) => {
      const drafts = join(workspaceRoot, '.native-ai', 'tasks', '2026-09-19-aaaaaaaa', 'drafts');
      await mkdir(join(workspaceRoot, 'mine'));
      await writeFile(join(workspaceRoot, 'mine', 'scratch.txt'), 'scratch');
      await rename(drafts, `${drafts}-moved`);
      await symlink(join(workspaceRoot, 'mine'), drafts);
    });
    await assert.rejects(facade.command(command('execute_deletion', {
      previewId: preview.previewId, scopes: ['generated_files', 'application_records'],
    }, preview.revision)), /changed since it was checked/);
    assert.equal(await readFile(join(root, 'mine', 'scratch.txt'), 'utf8'), 'scratch');
  });

test("a task whose folder's parent was replaced by a file is deleted with its records, and that file stays",
  async (t) => {
    const { root, facade, preview } = await taskPlanFixture(t);
    await rm(join(root, '.native-ai', 'tasks'), { recursive: true });
    await writeFile(join(root, '.native-ai', 'tasks'), 'not a folder');
    assert.deepEqual(await facade.command(command('execute_deletion', {
      previewId: preview.previewId, scopes: ['generated_files', 'application_records'],
    }, preview.revision)), {
      status: 'completed', acceptedRevision: 5, deletedArtifactIds: [], deletedRecordCounts: { tasks: 1 },
    });
    assert.equal(await readFile(join(root, '.native-ai', 'tasks'), 'utf8'), 'not a folder');
  });

test("a blocked task's files are not deleted, and its records alone are not a kind", async (t) => {
  const { root, folder, facade, preview } = await taskPlanFixture(t, ['the task is active; stop it first']);
  assert.deepEqual(await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['application_records'],
  }, preview.revision)), {
    status: 'unsupported', operation: 'execute_deletion',
    detail: "Delete a task's files, or its files and its records.",
  });
  assert.deepEqual(await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision)), { status: 'blocked', detail: 'the task is active; stop it first' });
  await access(join(root, folder, 'out.md'));
  await access(join(root, folder, 'drafts', 'scratch.txt'));
});
