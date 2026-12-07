// Boundary tests for the workspace bridge: traversal and symlink escape must be rejected on READS,
// not only on writes.

import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '@native-ai/shared';
import { makeFifo, settledOn } from '../../shared/test/fifo-support.ts';
import { WorkspaceBridge, WorkspaceBoundaryError } from '../src/bridge.ts';

async function makeWorkspace(): Promise<{ workspace: string; working: string; outside: string }> {
  const root = await fs.mkdtemp(join(tmpdir(), 'ws-bridge-'));
  const workspace = join(root, 'workspace');
  const working = join(workspace, 'working');
  const outside = join(root, 'outside');
  await fs.mkdir(working, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(join(workspace, 'input.txt'), 'inside bytes', 'utf8');
  await fs.writeFile(join(outside, 'secret.txt'), 'SECRET', 'utf8');
  return { workspace, working, outside };
}

const readVia = async (bridge: WorkspaceBridge, rel: string): Promise<string> =>
  fs.readFile(await bridge.resolveInsideWorkspace(rel, 'read'), 'utf8');

test('a read resolves an ordinary in-workspace file to its bytes', async () => {
  const { workspace, working } = await makeWorkspace();
  const bridge = new WorkspaceBridge({ workspace, working });
  assert.equal(await readVia(bridge, 'input.txt'), 'inside bytes');
});

test('a real workspace/ subdirectory round-trips: its listed paths resolve to its own files', async () => {
  const { workspace, working } = await makeWorkspace();
  await fs.mkdir(join(workspace, 'workspace'));
  await fs.writeFile(join(workspace, 'workspace', 'input.txt'), 'nested bytes', 'utf8');
  const bridge = new WorkspaceBridge({ workspace, working });
  assert.equal(await readVia(bridge, 'workspace/input.txt'), 'nested bytes');
  assert.equal(await readVia(bridge, 'input.txt'), 'inside bytes');
  await assert.rejects(() => bridge.workerWrite('workspace/working/x.txt', 'x'), WorkspaceBoundaryError);
});

test('a read rejects parent traversal, absolute paths and null bytes', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  const bridge = new WorkspaceBridge({ workspace, working });
  for (const bad of ['../outside/secret.txt', 'working/../../outside/secret.txt', join(outside, 'secret.txt'), 'a\0b']) {
    await assert.rejects(() => bridge.resolveInsideWorkspace(bad, 'read'), WorkspaceBoundaryError, `should reject ${JSON.stringify(bad)}`);
  }
});

test('a read rejects a symlinked FILE that resolves outside the workspace', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  await fs.symlink(join(outside, 'secret.txt'), join(workspace, 'leak.txt'));
  const bridge = new WorkspaceBridge({ workspace, working });
  await assert.rejects(() => readVia(bridge, 'leak.txt'), WorkspaceBoundaryError);
});

test('a read rejects a path THROUGH a symlinked directory that escapes the workspace', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  await fs.symlink(outside, join(workspace, 'linkdir'));
  const bridge = new WorkspaceBridge({ workspace, working });
  await assert.rejects(() => readVia(bridge, 'linkdir/secret.txt'), WorkspaceBoundaryError);
});

test('a read allows an in-workspace symlink (it does not escape)', async () => {
  const { workspace, working } = await makeWorkspace();
  await fs.symlink(join(workspace, 'input.txt'), join(workspace, 'alias.txt'));
  const bridge = new WorkspaceBridge({ workspace, working });
  assert.equal(await readVia(bridge, 'alias.txt'), 'inside bytes');
});

test('workerWrite still lands under working/ and still rejects escapes', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  const bridge = new WorkspaceBridge({ workspace, working });
  const abs = await bridge.workerWrite('working/out/blocker.json', '{"ok":true}');
  assert.equal(await fs.readFile(abs, 'utf8'), '{"ok":true}');
  await assert.rejects(() => bridge.workerWrite('input.txt', 'x'), WorkspaceBoundaryError);
  await assert.rejects(() => bridge.workerWrite('working/../input.txt', 'x'), WorkspaceBoundaryError);
  await assert.rejects(() => bridge.workerWrite(join(outside, 'x.txt'), 'x'), WorkspaceBoundaryError);
});

test('workerWrite works when working/ does not exist yet (root is a legal ancestor)', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'ws-bridge-'));
  const workspace = join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  const bridge = new WorkspaceBridge({ workspace, working: join(workspace, 'working') });
  const abs = await bridge.workerWrite('working/first.json', '{}');
  assert.equal(await fs.readFile(abs, 'utf8'), '{}');
});

test('workerWrite rejects a symlinked working subdirectory pointing outside', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  await fs.symlink(outside, join(working, 'esc'));
  const bridge = new WorkspaceBridge({ workspace, working });
  await assert.rejects(() => bridge.workerWrite('working/esc/pwn.json', 'x'), WorkspaceBoundaryError);
});

test('resolveInsideWorkspace resolves the root and rejects escapes', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  const bridge = new WorkspaceBridge({ workspace, working });
  assert.equal(await bridge.resolveInsideWorkspace(''), await fs.realpath(workspace));
  assert.equal(await bridge.resolveInsideWorkspace('working'), await fs.realpath(working));
  await assert.rejects(() => bridge.resolveInsideWorkspace('..'), WorkspaceBoundaryError);
  await assert.rejects(() => bridge.resolveInsideWorkspace(outside), WorkspaceBoundaryError);
});

test('a revision check refuses a link outside the workspace, whichever hash it is given', async () => {
  const { workspace, working, outside } = await makeWorkspace();
  await fs.symlink(join(outside, 'secret.txt'), join(working, 'x'));
  const bridge = new WorkspaceBridge({ workspace, working });
  const refusals: string[] = [];
  for (const expected of [sha256('SECRET'), sha256('anything else')]) {
    await assert.rejects(bridge.assertWorkerWriteRevision('working/x', expected), (error: Error) => {
      refusals.push(error.message);
      return error instanceof WorkspaceBoundaryError;
    });
  }
  assert.equal(refusals[0], refusals[1], 'the refusal must not reveal whether the outside file matched');
  assert.match(refusals[0]!, /worker write target is a link/);
  await assert.rejects(bridge.workerWrite('working/x', 'replaced', sha256('SECRET')), WorkspaceBoundaryError);
  assert.equal(await fs.readFile(join(outside, 'secret.txt'), 'utf8'), 'SECRET');
});

test('a FIFO is refused, not waited on', async () => {
  const { workspace, working } = await makeWorkspace();
  const fifo = makeFifo(join(working, 'fifo'));
  const bridge = new WorkspaceBridge({ workspace, working });
  const check = bridge.assertWorkerWriteRevision('working/fifo', sha256(''));
  assert.equal(await settledOn(fifo, check), 'refused');
  await assert.rejects(check, (error: Error) => error instanceof WorkspaceBoundaryError &&
    /worker write target is not a regular file/.test(error.message));
});

test("a worker writes in its own task's folder only: working/, another task's folder and the app folder are refused",
  async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'ws-bridge-'));
    const own = '.native-ai/tasks/2026-10-17-aaaaaaaa';
    const bridge = new WorkspaceBridge({ workspace: root, working: join(root, own) });
    assert.equal(bridge.underWorking('notes.md'), `${own}/notes.md`);
    assert.equal(bridge.underWorking(`${own}/notes.md`), `${own}/notes.md`);
    const abs = await bridge.workerWrite(`${own}/notes.md`, 'notes');
    assert.equal(await fs.readFile(abs, 'utf8'), 'notes');
    for (const refused of ['working/a.md', '.native-ai/tasks/2026-10-17-bbbbbbbb/a.md', '.native-ai/a.md',
      '.native-ai/tasks/a.md', `${own}-x/a.md`]) {
      await assert.rejects(() => bridge.workerWrite(refused, 'x'), (error: Error) =>
        error instanceof WorkspaceBoundaryError && error.message.includes(`worker writes must target ${own}/`),
      refused);
    }
  });

test('a bridge whose writable folder is the workspace itself, or outside it, writes nothing', async () => {
  const { workspace, outside } = await makeWorkspace();
  for (const working of [workspace, outside]) {
    const bridge = new WorkspaceBridge({ workspace, working });
    await assert.rejects(() => bridge.workerWrite('a.md', 'x'), WorkspaceBoundaryError);
    await assert.rejects(() => bridge.workerWrite('/a.md', 'x'), WorkspaceBoundaryError);
  }
});
