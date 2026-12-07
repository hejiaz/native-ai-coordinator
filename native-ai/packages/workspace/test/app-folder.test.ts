import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { APP_FOLDER, deliverableName, deliverablePath, ensureAppFolder, freeName, taskFolder } from '../src/app-folder.ts';
import { WorkspaceBridge } from '../src/bridge.ts';

const task = { taskId: 'task:one', createdAt: '2026-10-17T09:30:00.000Z' };

test("a task's folder is named from its creation day and id alone, with no colon, and differs per task", () => {
  const folder = taskFolder(task);
  assert.match(folder, /^\.native-ai\/tasks\/2026-10-17-[0-9a-f]{8}$/);
  assert.equal(taskFolder({ ...task }), folder);
  assert.notEqual(taskFolder({ ...task, taskId: 'task:two' }), folder);
  assert.equal(folder.includes(':'), false);
  assert.equal(folder.startsWith(`${APP_FOLDER}/`), true);
});

test('the app folder ignores itself: written once, Git sees nothing after an output lands', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'app-folder-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  await ensureAppFolder(root);
  assert.equal(await readFile(join(root, APP_FOLDER, '.gitignore'), 'utf8'), '*\n');
  assert.match(await readFile(join(root, APP_FOLDER, 'README.md'), 'utf8'), /tasks\//);
  await writeFile(join(root, APP_FOLDER, '.gitignore'), '*\n# kept\n');
  await ensureAppFolder(root);
  assert.equal(await readFile(join(root, APP_FOLDER, '.gitignore'), 'utf8'), '*\n# kept\n', 'written once');

  const working = join(root, taskFolder(task));
  await new WorkspaceBridge({ workspace: root, working }).workerWrite(`${taskFolder(task)}/notes.md`, 'notes');
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }), '');
});

// A deliverable is an ordinary file of the task's working folder (owner, 2026-12-01): never outside it, never the folder
// itself, and never inside the app's own folder, even when the working folder is the workspace's top. Its save_as is
// read from the workspace root, as every path the planner writes is (owner, 2026-12-02); a bare file name is
// a file of the working folder.
test("a deliverable's path is a file of the task's working folder, from the workspace root, outside the app folder", () => {
  assert.equal(deliverablePath('.', 'final-report.md'), 'final-report.md');
  assert.equal(deliverablePath('reports', 'reports/out/final-report.md'), 'reports/out/final-report.md');
  assert.equal(deliverablePath('house', 'house/expansion-research-handoff.md'), 'house/expansion-research-handoff.md');
  assert.equal(deliverablePath('reports', 'final-report.md'), 'reports/final-report.md');
  for (const [folder, saveAs] of [
    ['.', '.native-ai/final-report.md'], ['.', './.native-ai/tasks/x.md'], ['.', '.native-ai'],
    ['.', '../final-report.md'], ['.', '/tmp/final-report.md'], ['.', '.'],
    ['reports', '../final-report.md'], ['reports', '.'], ['reports', '../reports-other/x.md'],
    ['reports', 'reports-other/x.md'], ['reports', 'out/final-report.md'],
  ] as const) assert.equal(deliverablePath(folder, saveAs), undefined, `${folder} + ${saveAs}`);
});

// A folder name differing only in case is the same folder on a case-insensitive disk (APFS by default), so a deliverable
// named into .NATIVE-AI/ would land in the app folder.
test('a deliverable path into the app folder is refused in any letter case', () => {
  for (const saveAs of ['.NATIVE-AI/report.md', '.Native-AI', './.native-AI/tasks/x.md']) {
    assert.equal(deliverablePath('.', saveAs), undefined, saveAs);
  }
});

// A reply is saved in the working folder wherever it can be (owner, 2026-12-01): a name outside it, or in the app
// folder, is saved under its file name alone; a name with none is not saved there.
test("a deliverable's name is its path in the working folder, else its file name there", () => {
  assert.equal(deliverableName('reports', 'reports/out/final.md'), 'reports/out/final.md');
  assert.equal(deliverableName('house', 'house/final.md'), 'house/final.md', 'never the working folder again inside it');
  for (const saveAs of ['final.md', 'out/final.md', '../final.md', '/tmp/final.md', '../.native-ai/final.md',
    '.native-ai/tasks/final.md']) {
    assert.equal(deliverableName('reports', saveAs), 'reports/final.md', saveAs);
  }
  assert.equal(deliverableName('.', '.NATIVE-AI/final.md'), 'final.md');
  for (const saveAs of ['..', '.', '/', '.native-ai', '../.NATIVE-AI']) {
    assert.equal(deliverableName('.', saveAs), undefined, saveAs);
  }
});

// A taken name gets the next free name beside it, numbered as Finder numbers a copy.
test('the free names beside a deliverable are numbered from 2 before its extension', () => {
  assert.equal(freeName('reports/final-report.md', 2), 'reports/final-report (2).md');
  assert.equal(freeName('final-report', 3), 'final-report (3)');
  assert.equal(freeName('a.b/notes.tar.gz', 2), 'a.b/notes.tar (2).gz');
  assert.equal(freeName('.env', 2), '.env (2)');
});
