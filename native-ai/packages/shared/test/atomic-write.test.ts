import assert from 'node:assert/strict';
import { promises as fs, type PathLike } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  atomicCreate, atomicWrite, atomicWritePrivate, ensurePrivateDirectory, RefusedFileError, readOwnerOnlyFile,
} from '../src/index.ts';

test('atomicWrite supports protected text and byte writes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-atomic-write-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'nested', 'state');

  await atomicWritePrivate(path, 'first');
  await atomicWritePrivate(path, Buffer.from('second'));

  assert.equal(await readFile(path, 'utf8'), 'second');
  assert.equal((await stat(join(root, 'nested'))).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('a private write makes an existing parent owner-only, and refuses a link in its place', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-atomic-parent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, 'existing');
  await mkdir(parent, { mode: 0o755 });
  await chmod(parent, 0o755);

  await atomicWritePrivate(join(parent, 'state'), 'private');

  assert.equal((await stat(parent)).mode & 0o777, 0o700);
  await symlink(parent, join(root, 'linked'));
  await assert.rejects(atomicWritePrivate(join(root, 'linked', 'state'), 'through the link'), { code: 'REFUSED_FILE' });
  assert.equal(await readFile(join(parent, 'state'), 'utf8'), 'private');
});

test('a private directory is made owner-only; a loose one is refused by name unless repaired', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-private-directory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const created = join(root, 'nested', 'state');
  await ensurePrivateDirectory(created, { label: 'state' });
  assert.equal((await stat(created)).mode & 0o777, 0o700);
  // Open to the group alone, or to others alone.
  for (const mode of [0o750, 0o705]) {
    const loose = join(root, `loose-${mode.toString(8)}`);
    await mkdir(loose);
    await chmod(loose, mode);
    await assert.rejects(ensurePrivateDirectory(loose, { label: 'state' }),
      { code: 'REFUSED_FILE', message: 'state directory must be owner-only' });
    assert.equal((await stat(loose)).mode & 0o777, mode);
    await ensurePrivateDirectory(loose, { label: 'state', repair: true });
    assert.equal((await stat(loose)).mode & 0o777, 0o700);
  }
  await writeFile(join(root, 'file'), '');
  await symlink(created, join(root, 'link'));
  for (const name of ['file', 'link']) {
    await assert.rejects(ensurePrivateDirectory(join(root, name), { label: 'state', repair: true }),
      { code: 'REFUSED_FILE', message: 'state is not a directory' }, name);
  }
});

test('atomicWrite preserves the old destination until rename', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-atomic-replace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'state');
  await atomicWrite(path, 'old');
  const rename = fs.rename.bind(fs);
  const renameMock = t.mock.method(fs, 'rename', async (source: PathLike, destination: PathLike) => {
    assert.equal(destination, path);
    assert.equal(await readFile(path, 'utf8'), 'old');
    await rename(source, destination);
  });

  await atomicWrite(path, 'new');

  assert.equal(renameMock.mock.callCount(), 1);
  assert.equal(await readFile(path, 'utf8'), 'new');
});

test('atomicWrite removes its temporary file after replacement failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-atomic-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'state');
  await mkdir(path);

  await assert.rejects(atomicWritePrivate(path, 'cannot replace a directory'));

  assert.deepEqual((await readdir(root)).filter((name) => name.startsWith('state.tmp-') ||
    (name.startsWith('state.') && name.endsWith('.tmp'))), []);
});

test('atomicCreate publishes once without clobbering an existing destination', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-atomic-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'nested', 'state');

  await atomicCreate(path, 'first');
  await assert.rejects(atomicCreate(path, 'second'));

  assert.equal(await readFile(path, 'utf8'), 'first');
  assert.deepEqual((await readdir(join(root, 'nested'))).filter((name) => name.includes('.tmp-')), []);
});

test('readOwnerOnlyFile reads through one no-follow handle and rejects unsafe files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-private-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const privatePath = join(root, 'private');
  const publicPath = join(root, 'public');
  await writeFile(privatePath, 'private', { mode: 0o600 });
  await writeFile(publicPath, 'public', { mode: 0o644 });
  assert.equal(await readOwnerOnlyFile(privatePath, 'utf8'), 'private');
  await assert.rejects(readOwnerOnlyFile(publicPath, 'utf8'), RefusedFileError);
  const linkPath = join(root, 'link');
  await symlink(privatePath, linkPath);
  await assert.rejects(readOwnerOnlyFile(linkPath, 'utf8'), RefusedFileError);
  const dirPath = join(root, 'dir');
  await mkdir(dirPath, { mode: 0o700 });
  await assert.rejects(readOwnerOnlyFile(dirPath, 'utf8'), RefusedFileError);
});
