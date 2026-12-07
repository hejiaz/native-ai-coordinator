import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { command, fakeBackend, privilegedFacade, readDirectory, sha256 } from './privileged-test-support.ts';
import type { InternalFileAuthority } from '../main/coordinator/internal-contracts.ts';

// Generated-file and application-record deletion, and privileged file access, through the privileged facade.
test('generated-file and application-record deletion execute separately while provider deletion stays unsupported', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-delete-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'outputs'));
  const source = join(root, 'outputs', 'generated.txt');
  await writeFile(source, 'generated');
  const revisionHash = createHash('sha256').update('generated').digest('hex');
  let tombstoneCalls = 0;
  const recordDeletionOrder: string[] = [];
  const backend = fakeBackend(async (request) => {
    if (request.kind === 'delete_workspace_records') {
      recordDeletionOrder.push('records');
      return { workspaceId: 'workspace:1', fingerprint: 'records:1', counts: { workspace: 1 }, blockers: [] };
    }
    if (request.kind === 'mark_artifacts_unavailable') {
      tombstoneCalls++;
      assert.deepEqual(request.artifactIds, ['artifact:1']);
      return { workspaceId: request.workspaceId, artifactIds: request.artifactIds };
    }
    assert.equal(request.kind, 'deletion_plan');
    return {
      workspaceId: 'workspace:1', revision: 3,
      generatedFiles: [{
        workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root,
        absolutePath: source, relativePath: 'outputs/generated.txt', revisionHash,
      }],
      applicationRecords: { fingerprint: 'records:1', counts: { workspace: 1 }, blockers: [] },
    };
  });
  const facade = privilegedFacade(backend, {
    removeWorkspaceBridgeAuthority: async () => {
      recordDeletionOrder.push('bridge-authority');
      return { removed: 1, rollback: async () => { recordDeletionOrder.push('rollback'); } };
    },
  });
  const preview = await facade.read({
    requestId: 'request:delete-preview', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });
  assert.deepEqual(preview.scopes.map(({ scope, supported }) => ({ scope, supported })), [
    { scope: 'application_records', supported: true },
    { scope: 'generated_files', supported: true },
    { scope: 'provider_content', supported: false },
  ]);

  const providerDeletion = await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['provider_content'],
  }, preview.revision));
  assert.equal(providerDeletion.status, 'unsupported');
  assert.equal((await stat(source)).isFile(), true);

  const deleted = await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision));
  assert.deepEqual(deleted, { status: 'completed', deletedArtifactIds: ['artifact:1'], acceptedRevision: 3 });
  await assert.rejects(() => stat(source), /ENOENT/);
  assert.equal(tombstoneCalls, 1, 'durable artifact state must be tombstoned after generated-file deletion');

  const recordsPreview = await facade.read({
    requestId: 'request:record-delete-preview', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });
  const recordsDeleted = await facade.command(command('execute_deletion', {
    previewId: recordsPreview.previewId, scopes: ['application_records'],
  }, recordsPreview.revision));
  assert.deepEqual(recordsDeleted, {
    status: 'completed', acceptedRevision: 3, deletedArtifactIds: [], deletedRecordCounts: { workspace: 1 },
  });
  assert.deepEqual(recordDeletionOrder, ['bridge-authority', 'records']);
});

test('application-record deletion restores bridge authority if the durable delete fails', async () => {
  const order: string[] = [];
  const backend = fakeBackend(async (request) => {
    if (request.kind === 'deletion_plan') return {
      workspaceId: 'workspace:one', revision: 1, generatedFiles: [],
      applicationRecords: { fingerprint: 'records:one', counts: { workspace: 1 }, blockers: [] },
    };
    if (request.kind === 'delete_workspace_records') {
      order.push('records');
      throw new Error('database write failed');
    }
    throw new Error(`unexpected internal request ${request.kind}`);
  });
  const facade = privilegedFacade(backend, {
    removeWorkspaceBridgeAuthority: async () => {
      order.push('bridge-authority');
      return { removed: 1, rollback: async () => { order.push('rollback'); } };
    },
  });
  const preview = await facade.read({
    requestId: 'request:record-delete-rollback', read: 'deletion_preview',
    params: { workspaceId: 'workspace:one' },
  });

  await assert.rejects(() => facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['application_records'],
  }, preview.revision)), /database write failed/);
  assert.deepEqual(order, ['bridge-authority', 'records', 'rollback']);
});

test('deletion refuses stale previews and application-record blockers without destructive calls', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-delete-guards-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'generated.txt');
  await writeFile(source, 'generated');
  let revision = 1;
  let blockers: string[] = [];
  let recordDeleteCalls = 0;
  const backend = fakeBackend(async (request) => {
    if (request.kind === 'delete_workspace_records') {
      recordDeleteCalls++;
      return { workspaceId: 'workspace:1', fingerprint: 'records:1', counts: {}, blockers: [] };
    }
    return {
      workspaceId: 'workspace:1', revision,
      generatedFiles: [{
        workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root,
        absolutePath: source, relativePath: 'generated.txt',
      }],
      applicationRecords: { fingerprint: 'records:1', counts: {}, blockers },
    };
  });
  const facade = privilegedFacade(backend, {
    revealFile: async () => {}, openFile: async () => {},
  });

  const stalePreview = await facade.read({
    requestId: 'request:stale-deletion', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });
  revision = 2;
  assert.deepEqual(await facade.command(command('execute_deletion', {
    previewId: stalePreview.previewId, scopes: ['generated_files'],
  }, stalePreview.revision)), {
    status: 'stale', detail: 'deletion preview changed; review it again before deleting files',
  });
  assert.equal((await stat(source)).isFile(), true);

  blockers = ['one native session is active'];
  const blockedPreview = await facade.read({
    requestId: 'request:blocked-deletion', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });
  assert.deepEqual(await facade.command(command('execute_deletion', {
    previewId: blockedPreview.previewId, scopes: ['application_records'],
  }, blockedPreview.revision)), {
    status: 'blocked', detail: 'one native session is active',
  });
  assert.equal(recordDeleteCalls, 0);
});

test('generated-file deletion preflights every target before deleting any file', async (t) => {
  const cases = [
    {
      name: 'stale revision',
      prepare: async (root: string) => {
        const absolutePath = join(root, 'stale.txt');
        await writeFile(absolutePath, 'changed');
        return { absolutePath, relativePath: 'stale.txt', revisionHash: sha256('approved') };
      },
      error: /revision hash mismatch/,
    },
    {
      name: 'missing revision',
      prepare: async (root: string) => {
        const absolutePath = join(root, 'unversioned.txt');
        await writeFile(absolutePath, 'content');
        return { absolutePath, relativePath: 'unversioned.txt' };
      },
      error: /revision hash is required/,
    },
    {
      name: 'path outside workspace',
      prepare: async () => ({
        absolutePath: '/etc/hosts', relativePath: 'escaped.txt', revisionHash: sha256('irrelevant'),
      }),
      error: /escapes workspace/,
    },
    {
      name: 'non-regular file',
      prepare: async (root: string) => {
        const absolutePath = join(root, 'directory');
        await mkdir(absolutePath);
        return { absolutePath, relativePath: 'directory', revisionHash: sha256('irrelevant') };
      },
      error: /not a regular file/,
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const root = await mkdtemp(join(tmpdir(), 'native-ai-delete-preflight-'));
      t.after(() => rm(root, { recursive: true, force: true }));
      const first = join(root, 'first.txt');
      await writeFile(first, 'first');
      const second = await scenario.prepare(root);
      const tombstoned: string[] = [];
      const plan = {
        workspaceId: 'workspace:1', revision: 5,
        generatedFiles: [
          {
            workspaceId: 'workspace:1', artifactId: 'artifact:first', workspaceRoot: root,
            absolutePath: first, relativePath: 'first.txt', revisionHash: sha256('first'),
          },
          { workspaceId: 'workspace:1', artifactId: 'artifact:second', workspaceRoot: root, ...second },
        ],
        applicationRecords: { fingerprint: 'records:1', counts: {}, blockers: [] },
      };
      const backend = fakeBackend(async (request) => {
        if (request.kind === 'mark_artifacts_unavailable') {
          tombstoned.push(...request.artifactIds);
          return { workspaceId: request.workspaceId, artifactIds: request.artifactIds };
        }
        return plan;
      });
      const facade = privilegedFacade(backend);
      const preview = await facade.read({
        requestId: `request:preflight-${scenario.name}`, read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
      });

      await assert.rejects(() => facade.command(command('execute_deletion', {
        previewId: preview.previewId, scopes: ['generated_files'],
      }, preview.revision)), scenario.error);
      assert.equal((await stat(first)).isFile(), true);
      assert.deepEqual(tombstoned, []);
    });
  }
});

// A file already gone needs no deleting: it keeps no workspace, and is marked unavailable with those deleted.
test('generated-file deletion removes the files present and marks a file already gone unavailable', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-delete-gone-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const present = join(root, 'present.txt');
  await writeFile(present, 'present');
  const tombstoned: string[] = [];
  const plan = {
    workspaceId: 'workspace:1', revision: 5,
    generatedFiles: [
      { workspaceId: 'workspace:1', artifactId: 'artifact:present', workspaceRoot: root, absolutePath: present,
        relativePath: 'present.txt', revisionHash: sha256('present') },
      { workspaceId: 'workspace:1', artifactId: 'artifact:gone', workspaceRoot: root,
        absolutePath: join(root, 'gone.txt'), relativePath: 'gone.txt', revisionHash: sha256('gone') },
    ],
    applicationRecords: { fingerprint: 'records:1', counts: {}, blockers: [] },
  };
  const backend = fakeBackend(async (request) => {
    if (request.kind === 'mark_artifacts_unavailable') {
      tombstoned.push(...request.artifactIds);
      return { workspaceId: request.workspaceId, artifactIds: request.artifactIds };
    }
    return plan;
  });
  const facade = privilegedFacade(backend);
  const preview = await facade.read({
    requestId: 'request:delete-gone', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });
  assert.deepEqual(await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision)), { status: 'completed', acceptedRevision: 5, deletedArtifactIds: ['artifact:present'] });
  await assert.rejects(stat(present), /ENOENT/);
  assert.deepEqual(tombstoned.sort(), ['artifact:gone', 'artifact:present']);
});

test('generated-file deletion tombstones each successfully deleted artifact separately', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-delete-tombstones-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = await Promise.all(['first', 'second'].map(async (name) => {
    const absolutePath = join(root, `${name}.txt`);
    await writeFile(absolutePath, name);
    return {
      workspaceId: 'workspace:1', artifactId: `artifact:${name}`, workspaceRoot: root,
      absolutePath, relativePath: `${name}.txt`, revisionHash: sha256(name),
    };
  }));
  const tombstoneCalls: string[][] = [];
  const backend = fakeBackend(async (request) => {
    if (request.kind === 'mark_artifacts_unavailable') {
      tombstoneCalls.push([...request.artifactIds]);
      return { workspaceId: request.workspaceId, artifactIds: request.artifactIds };
    }
    return {
      workspaceId: 'workspace:1', revision: 6, generatedFiles: files,
      applicationRecords: { fingerprint: 'records:1', counts: {}, blockers: [] },
    };
  });
  const facade = privilegedFacade(backend);
  const preview = await facade.read({
    requestId: 'request:separate-tombstones', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });

  await facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision));
  assert.deepEqual(tombstoneCalls, [['artifact:first'], ['artifact:second']]);
});

// Each file is resolved again just before its removal: a folder swapped for a link while an earlier file is marked
// leads no removal outside the workspace.
test('generated-file deletion refuses a file whose folder was swapped for a link after the checks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-delete-swap-'));
  const outside = await mkdtemp(join(tmpdir(), 'native-ai-delete-swap-outside-'));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  await mkdir(join(root, 'sub'));
  await writeFile(join(root, 'first.txt'), 'first');
  await writeFile(join(root, 'sub', 'second.txt'), 'second');
  await writeFile(join(outside, 'second.txt'), 'second');
  const files = [['first', 'first.txt'], ['second', join('sub', 'second.txt')]].map(([name, relativePath]) => ({
    workspaceId: 'workspace:1', artifactId: `artifact:${name}`, workspaceRoot: root,
    absolutePath: join(root, relativePath!), relativePath: relativePath!, revisionHash: sha256(name!),
  }));
  const marked: string[][] = [];
  const backend = fakeBackend(async (request) => {
    if (request.kind === 'mark_artifacts_unavailable') {
      marked.push([...request.artifactIds]);
      await rename(join(root, 'sub'), join(root, 'sub-moved'));
      await symlink(outside, join(root, 'sub'));
      return { workspaceId: request.workspaceId, artifactIds: request.artifactIds };
    }
    return {
      workspaceId: 'workspace:1', revision: 7, generatedFiles: files,
      applicationRecords: { fingerprint: 'records:1', counts: {}, blockers: [] },
    };
  });
  const facade = privilegedFacade(backend);
  const preview = await facade.read({
    requestId: 'request:swap', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });
  await assert.rejects(facade.command(command('execute_deletion', {
    previewId: preview.previewId, scopes: ['generated_files'],
  }, preview.revision)), /escapes workspace/);
  assert.equal(await readFile(join(outside, 'second.txt'), 'utf8'), 'second');
  assert.deepEqual(marked, [['artifact:first']]);
});

test('safe text preview resolves authority in the main process and stays bounded', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-preview-source-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'report.md');
  await writeFile(source, '# verified report');
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root, absolutePath: source,
    relativePath: 'report.md', revisionHash: sha256('# verified report'),
  };
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'resolve_artifact');
    return authority;
  });
  const facade = privilegedFacade(backend);
  const { artifactAuthorityRevision } = await import('../main/coordinator/internal-contracts.ts');

  const preview = await facade.read({
    requestId: 'request:file-preview', read: 'file_preview',
    params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:1',
      expectedRevision: artifactAuthorityRevision(authority),
    },
  });
  assert.deepEqual(preview, {
    revision: artifactAuthorityRevision(authority),
    artifactId: 'artifact:1', mediaType: 'markdown', content: '# verified report',
  });
});

test('export and deletion refuse files whose bytes no longer match the recorded revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-revision-source-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-revision-destination-'));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }), rm(destination, { recursive: true, force: true }),
  ]));
  const source = join(root, 'result.txt');
  await writeFile(source, 'approved bytes');
  const revisionHash = createHash('sha256').update('approved bytes').digest('hex');
  const file = {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root,
    absolutePath: source, relativePath: 'result.txt', revisionHash,
  };
  const exportPlan = {
    workspaceId: 'workspace:1', revision: 11, files: [file],
    manifest: {
      schemaVersion: 1 as const, workspaceId: 'workspace:1', taskIds: [], sessionIds: [],
      artifacts: [{ artifactId: 'artifact:1', relativePath: 'result.txt', revisionHash }],
    },
    excludedSensitiveEntries: [],
  };
  const backend = fakeBackend(async (request) => request.kind === 'deletion_plan'
    ? {
        workspaceId: 'workspace:1', revision: 11, generatedFiles: [file],
        applicationRecords: { fingerprint: 'records:1', counts: {}, blockers: [] },
      }
    : exportPlan);
  const facade = privilegedFacade(backend, {
    chooseDirectory: async () => destination,
    revealFile: async () => {}, openFile: async () => {},
  });
  const preview = await facade.read({
    requestId: 'request:export-preview', read: 'export_preview', params: { workspaceId: 'workspace:1' },
  });
  const destinationResult = await facade.command(command('pick_export_destination', {}));
  await writeFile(source, 'changed bytes');

  await assert.rejects(() => facade.command(command('execute_export', {
    previewId: preview.previewId, destinationToken: destinationResult.destinationToken,
  }, preview.revision)), /revision hash mismatch/);
  assert.deepEqual(await readDirectory(destination), []);

  const deletion = await facade.read({
    requestId: 'request:deletion-preview', read: 'deletion_preview', params: { workspaceId: 'workspace:1' },
  });
  await assert.rejects(() => facade.command(command('execute_deletion', {
    previewId: deletion.previewId, scopes: ['generated_files'],
  }, deletion.revision)), /revision hash mismatch/);
  assert.equal((await stat(source)).isFile(), true);
});

test('privileged previews reject unsafe relative paths before renderer exposure', async () => {
  const unsafePathFacade = privilegedFacade(fakeBackend(async () => ({
    workspaceId: 'workspace:1', revision: 1,
    files: [{
      workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: '/tmp/workspace',
      absolutePath: '/etc/passwd', relativePath: '../passwd',
    }],
    manifest: { schemaVersion: 1, workspaceId: 'workspace:1', taskIds: [], sessionIds: [], artifacts: [] },
    excludedSensitiveEntries: [],
  })));
  await assert.rejects(() => unsafePathFacade.read({
    requestId: 'request:unsafe-path', read: 'export_preview', params: { workspaceId: 'workspace:1' },
  }), /relative path is unsafe/);
});

test('file access rejects stale revisions and outside files before invoking the operating system', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-access-root-'));
  const outside = await mkdtemp(join(tmpdir(), 'native-ai-access-outside-'));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]));
  const outsideFile = join(outside, 'report.txt');
  await writeFile(outsideFile, 'outside');
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root,
    absolutePath: outsideFile, relativePath: 'report.txt',
  };
  let shellCalls = 0;
  const facade = privilegedFacade(fakeBackend(async () => authority), {
    revealFile: async () => { shellCalls++; }, openFile: async () => { shellCalls++; },
  });
  const { artifactAuthorityRevision } = await import('../main/coordinator/internal-contracts.ts');

  await assert.rejects(() => facade.command(command('access_file', {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', disposition: 'open',
  }, artifactAuthorityRevision(authority) + 1)), /revision conflict/);
  await assert.rejects(() => facade.command(command('access_file', {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', disposition: 'reveal',
  }, artifactAuthorityRevision(authority))), /escapes workspace/);
  assert.equal(shellCalls, 0);
});

test('file access hands the operating system only a contained regular file whose bytes match', async (t) => {
  // File access hands the OS the canonical path (macOS tmpdir is under the /var -> /private/var symlink).
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-access-contained-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(join(workspaceRoot, 'outputs'), { recursive: true });
  const report = join(workspaceRoot, 'outputs', 'report.md');
  await writeFile(report, '# report');
  const secret = join(root, 'secret.txt');
  await writeFile(secret, 'secret');
  await symlink(secret, join(workspaceRoot, 'leak.txt'));
  const { artifactAuthorityRevision } = await import('../main/coordinator/internal-contracts.ts');
  const opened: string[] = [];
  const access = (resolved: Partial<InternalFileAuthority>, disposition: 'open' | 'reveal' = 'open') => {
    const authority: InternalFileAuthority = {
      workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot, absolutePath: '', relativePath: '', ...resolved,
    };
    const facade = privilegedFacade(fakeBackend(async () => authority), {
      revealFile: async (path) => { opened.push(`reveal:${path}`); },
      openFile: async (path) => { opened.push(`open:${path}`); },
    });
    return facade.command(command('access_file', {
      workspaceId: 'workspace:1', artifactId: 'artifact:1', disposition,
    }, artifactAuthorityRevision(authority)));
  };

  await access({ absolutePath: report, relativePath: 'outputs/report.md', revisionHash: sha256('# report') }, 'reveal');
  await access({ absolutePath: report, relativePath: 'outputs/report.md', revisionHash: sha256('# report') });
  assert.deepEqual(opened, [`reveal:${report}`, `open:${report}`]);
  await assert.rejects(() => access({ absolutePath: join(workspaceRoot, 'leak.txt'), relativePath: 'leak.txt' }), /escapes workspace/);
  await assert.rejects(() => access({ absolutePath: join(workspaceRoot, 'outputs'), relativePath: 'outputs' }), /not a regular file/);
  await assert.rejects(() => access({ absolutePath: report, relativePath: 'outputs/report.md', revisionHash: sha256('# other') }),
    /revision/);
  assert.equal(opened.length, 2);
});
