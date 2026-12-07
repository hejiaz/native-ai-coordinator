import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parse, sha256 } from '@native-ai/shared';

import { artifactAuthorityRevision } from '../main/coordinator/internal-contracts.ts';
import { READ_RESULTS } from '../shared/contracts/reads.ts';
import { fakeBackend, privilegedFacade } from './privileged-test-support.ts';

test('a text preview shows the whole file, whatever its size', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-preview-bound-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'large.txt');
  await writeFile(source, 'x'.repeat(1024 * 1024 + 23));
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:large', workspaceRoot: root,
    absolutePath: source, relativePath: 'large.txt',
  };
  const facade = privilegedFacade(fakeBackend(async () => authority), {
    revealFile: async () => {}, openFile: async () => {},
  });

  const preview = await facade.read({
    requestId: 'request:large-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:large',
      expectedRevision: artifactAuthorityRevision(authority),
    },
  });
  assert.equal(preview.content, 'x'.repeat(1024 * 1024 + 23));
  assert.equal('truncated' in preview, false, 'a preview is never cut, so it says nothing of cutting');
});

test('a text preview shows the file as read, a NUL included', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-preview-nul-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'with-nul.txt');
  await writeFile(source, 'before\0after');
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:nul', workspaceRoot: root,
    absolutePath: source, relativePath: 'with-nul.txt',
  };
  const facade = privilegedFacade(fakeBackend(async () => authority), {
    revealFile: async () => {}, openFile: async () => {},
  });

  const preview = await facade.read({
    requestId: 'request:nul-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:nul', expectedRevision: artifactAuthorityRevision(authority),
    },
  });
  assert.equal(preview.mediaType, 'text');
  assert.equal(preview.content, 'before\0after');
  // The read's own contract takes the file as read too.
  assert.deepEqual(parse(READ_RESULTS.file_preview, preview, 'file_preview result'), preview);
});

test('a preview of an artifact with no pinned revision shows the whole file', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-preview-unpinned-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'growing.log');
  await writeFile(source, 'x'.repeat(8 * 1024 * 1024));
  const open = fs.open;
  let bytesRead = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (args[0] !== source) return handle;
    const read = handle.read.bind(handle) as (...readArgs: unknown[]) => ReturnType<typeof handle.read>;
    return Object.assign(handle, {
      read: async (...readArgs: unknown[]) => {
        const result = await read(...readArgs);
        bytesRead += result.bytesRead;
        return result;
      },
    });
  });
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:log', workspaceRoot: root,
    absolutePath: source, relativePath: 'growing.log',
  };
  const facade = privilegedFacade(fakeBackend(async () => authority), {
    revealFile: async () => {}, openFile: async () => {},
  });

  const preview = await facade.read({
    requestId: 'request:unpinned-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:log', expectedRevision: artifactAuthorityRevision(authority),
    },
  });
  assert.equal(preview.content, 'x'.repeat(8 * 1024 * 1024));
  assert.equal(bytesRead, 8 * 1024 * 1024, 'the file is read once, whole');
});

test('file_preview rejects a stale expectedRevision before reading any file bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-preview-conflict-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'report.md');
  await writeFile(source, '# verified report');
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root,
    absolutePath: source, relativePath: 'report.md', revisionHash: sha256('# verified report'),
  };
  let resolveCalls = 0;
  const facade = privilegedFacade(fakeBackend(async (request) => {
    resolveCalls += 1;
    assert.equal(request.kind, 'resolve_artifact');
    return authority;
  }), {
    revealFile: async () => {}, openFile: async () => {},
  });

  // The renderer's snapshot revision no longer matches the live authority revision:
  // the fail-closed guard must throw before any file byte is read or served.
  await assert.rejects(() => facade.read({
    requestId: 'request:stale-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:1',
      expectedRevision: artifactAuthorityRevision(authority) + 1,
    },
  }), /artifact revision conflict/);
  assert.equal(resolveCalls, 1);

  // The matching revision still serves the preview, proving the guard is a boundary and not a blanket refusal.
  const preview = await facade.read({
    requestId: 'request:fresh-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:1',
      expectedRevision: artifactAuthorityRevision(authority),
    },
  });
  assert.equal(preview.content, '# verified report');
});

test('the preview shows the verified bytes', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-preview-verified-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'report.md');
  await writeFile(source, '# verified report');
  await writeFile(join(root, 'replacement.md'), '# replaced report');
  // Another writer replaces the file just after the preview first opens it.
  const open = fs.open;
  let opens = 0;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (args[0] === source && ++opens === 1) await rename(join(root, 'replacement.md'), source);
    return handle;
  });
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root,
    absolutePath: source, relativePath: 'report.md', revisionHash: sha256('# verified report'),
  };
  const facade = privilegedFacade(fakeBackend(async () => authority), {
    revealFile: async () => {}, openFile: async () => {},
  });

  const preview = await facade.read({
    requestId: 'request:verified-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:1', expectedRevision: artifactAuthorityRevision(authority),
    },
  });
  assert.equal(preview.content, '# verified report');
});

test('a preview of bytes that no longer match the pinned revision is refused', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-preview-stale-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'report.md');
  await writeFile(source, '# edited after it was recorded');
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:1', workspaceRoot: root,
    absolutePath: source, relativePath: 'report.md', revisionHash: sha256('# verified report'),
  };
  const facade = privilegedFacade(fakeBackend(async () => authority), {
    revealFile: async () => {}, openFile: async () => {},
  });

  await assert.rejects(facade.read({
    requestId: 'request:stale-bytes-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:1', expectedRevision: artifactAuthorityRevision(authority),
    },
  }), /artifact revision hash mismatch/);
});

test('a pinned artifact the preview cannot show must still match its pin', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-preview-pinned-image-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'chart.png');
  await writeFile(source, 'bytes written after the chart was recorded');
  const authority = {
    workspaceId: 'workspace:1', artifactId: 'artifact:chart', workspaceRoot: root,
    absolutePath: source, relativePath: 'chart.png', revisionHash: sha256('recorded chart bytes'),
  };
  const facade = privilegedFacade(fakeBackend(async () => authority), {
    revealFile: async () => {}, openFile: async () => {},
  });
  const preview = (revisionHash: string) => facade.read({
    requestId: 'request:pinned-image-preview', read: 'file_preview', params: {
      workspaceId: 'workspace:1', artifactId: 'artifact:chart',
      expectedRevision: artifactAuthorityRevision({ ...authority, revisionHash }),
    },
  });

  await assert.rejects(preview(authority.revisionHash), /artifact revision hash mismatch/);
  authority.revisionHash = sha256('bytes written after the chart was recorded');
  assert.equal((await preview(authority.revisionHash)).mediaType, 'unsupported');
});

test('artifactAuthorityRevision fingerprints relativePath and revisionHash, not just artifactId', () => {
  const base = { artifactId: 'artifact:1', relativePath: 'report.md', revisionHash: 'sha256:v1' };
  // A content change (new revisionHash) for the same artifactId must yield a different revision,
  // otherwise the stale-snapshot conflict guard collapses distinct content revisions to one number.
  assert.notEqual(
    artifactAuthorityRevision(base),
    artifactAuthorityRevision({ ...base, revisionHash: 'sha256:v2' }),
  );
  // A path change for the same artifactId must also change the revision.
  assert.notEqual(
    artifactAuthorityRevision(base),
    artifactAuthorityRevision({ ...base, relativePath: 'other.md' }),
  );
  // Sanity: distinct artifactIds still differ, so the fingerprint is not degenerate.
  assert.notEqual(
    artifactAuthorityRevision(base),
    artifactAuthorityRevision({ ...base, artifactId: 'artifact:2' }),
  );
});
