import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';

import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { FIXTURE_TIME_ZONE } from '../renderer/development/visual-world-fixture.ts';
import { entryOf, folderFiles, groupFiles, groupStage } from '../renderer/views/task/file-groups.ts';
import type { StageFile, StageView } from '../renderer/views/task/team-model.ts';
import { mount, type Mounted, text } from './dom.ts';
import { openDetails, TaskScreen } from './task-screen.ts';

process.env.TZ = FIXTURE_TIME_ZONE;

const TASK = '.native-ai/tasks/2026-11-16-abcd1234';
const file = (artifactId: string, path: string, extra: Partial<StageFile> = {}): StageFile => ({
  artifactId, name: path.split('/').at(-1)!, path, userSupplied: false, readiness: 'ready', producer: 'session:a',
  at: null, ...extra,
});

test('a step\'s files show by themselves up to its output folder; a deeper folder of four or more is one entry', () => {
  const entries = groupFiles([
    file('plan', `${TASK}/plan.md`),
    file('reply', `${TASK}/step-1-aa11bb22.md`),
    file('handoff', `${TASK}/output-bba36846/HANDOFF.md`),
    file('app', `${TASK}/output-bba36846/finance-mvp/app.py`, { at: '2026-11-16T10:00:00.000Z' }),
    file('lone', `${TASK}/output-bba36846/notes/only.md`),
    file('cfg', `${TASK}/output-bba36846/finance-mvp/config.toml`),
    file('few1', `${TASK}/output-bba36846/notes/two.md`),
    file('test', `${TASK}/output-bba36846/finance-mvp/tests/test_fetch.py`),
    file('src', `${TASK}/output-bba36846/finance-mvp/src/fetch.py`,
      { readiness: 'writing', at: '2026-11-16T10:05:00.000Z' }),
    file('readme', 'README.md'),
    file('lib1', 'src/lib/one.ts'),
    file('lib2', 'src/two.ts', { producer: 'session:b' }),
    file('lib3', 'src/three.ts'),
    file('lib4', 'src/four.ts'),
  ], TASK);
  assert.deepEqual(entries.map(({ name, count }) => count === undefined ? name : `${name} ${count}`), [
    'plan.md', 'step-1-aa11bb22.md', 'HANDOFF.md', 'finance-mvp/ 4', 'only.md', 'two.md', 'README.md', 'src/ 4',
  ], 'a folder of fewer than four files shows its files; the rest stay in their first order');
  const project = entries.find(({ name }) => name === 'finance-mvp/')!;
  assert.equal(project.path, `${TASK}/output-bba36846/finance-mvp`);
  assert.equal(project.artifactId, `folder:${TASK}/output-bba36846/finance-mvp`);
  assert.equal(project.readiness, 'writing', 'a folder reads as being written while any of its files is');
  assert.equal(project.at, '2026-11-16T10:05:00.000Z', 'its latest file\'s time');
  assert.equal(project.producer, 'session:a');
  assert.equal(entries.find(({ name }) => name === 'src/')!.producer, null, 'two makers: no one maker');
  assert.deepEqual(groupFiles(['b', 'c', 'd', 'e'].map((name) => file(name, `a/${name}.md`)), undefined)
    .map(({ name }) => name), ['a/'], 'without a task folder the workspace root is where files show by themselves');
});

test('a folder opens on exactly the files its entry stands for, not the task\'s own files under it', () => {
  const files = [...['1.md', '2.md'].map((name) => file(name, `tasks/old/${name}`)), file('3', 'tasks/old3.md'),
    file('4', 'tasks/x/4.md'), ...['a', 'b', 'c', 'd'].map((name) => file(name, `tasks/mine/${name}.md`))];
  const [entry] = groupFiles(files, 'tasks/mine').filter(({ count }) => count !== undefined);
  assert.equal(entry?.count, 4);
  assert.deepEqual(folderFiles(files, entry!.path, 'tasks/mine').map(({ artifactId }) => artifactId),
    ['1.md', '2.md', '3', '4'], 'the task folder\'s own files show by themselves, not in the folder');
});

test('the stage draws one line per seat and folder, read lines stale when any file read was', () => {
  const view: StageView = {
    seats: [], waiting: [], past: false,
    files: [...['a', 'b', 'd', 'e'].map((name) => file(name, `${TASK}/output-1/p/${name}.py`)),
      file('c', `${TASK}/c.md`)],
    edges: [
      { id: 'made:a', seat: 'session:a', file: 'a', kind: 'made', stale: false },
      { id: 'made:b', seat: 'session:a', file: 'b', kind: 'made', stale: false },
      { id: 'read:x:a', seat: 'session:b', file: 'a', kind: 'read', stale: false },
      { id: 'read:x:b', seat: 'session:b', file: 'b', kind: 'read', stale: true },
      { id: 'made:c', seat: 'session:a', file: 'c', kind: 'made', stale: false },
    ],
  };
  const grouped = groupStage(view, TASK);
  const folder = `folder:${TASK}/output-1/p`;
  assert.deepEqual(grouped.files.map(({ artifactId }) => artifactId), [folder, 'c']);
  assert.deepEqual(grouped.edges.map(({ seat, file: id, kind, stale }) => [seat, id, kind, stale]), [
    ['session:a', folder, 'made', false], ['session:b', folder, 'read', true], ['session:a', 'c', 'made', false],
  ]);
  assert.equal(new Set(grouped.edges.map(({ id }) => id)).size, grouped.edges.length, 'each line keeps its own id');
  assert.deepEqual(view.edges.length, 5, 'the view the panels read keeps every file');
});

/** A controller stand-in that records each call by name and answers it at once. */
function recordingApp(): { app: ViewProps['app']; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]);
    return Promise.resolve();
  } }) as ViewProps['app'];
  return { app, calls };
}

const PROJECT = ['app.py', 'requirements.txt', 'src/fetch.py', 'tests/test_fetch.py'];

/** The running task after Claude Cowork's step also wrote a hand-off note and a project into its output folder. */
async function withProject(): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture('?fixture=running').api);
  await controller.start();
  const state = controller.getState();
  const folder = state.bootstrap!.tasks.find(({ taskId }) => taskId === state.task!.taskId)!.folder;
  const output = `${folder}/output-bba36846`;
  const made = [`${output}/HANDOFF.md`, ...PROJECT.map((path) => `${output}/finance-mvp/${path}`)]
    .map((label, index) => ({ artifactId: `artifact:project-${index}`, label, revisionHash: null, readiness: 'ready',
      producerSessionId: 'session:cowork', producerAssignmentId: 'assignment:draft', userSupplied: false,
      at: '2026-10-15T09:20:00.000Z' }));
  const ids = made.map(({ artifactId }) => artifactId);
  const task = state.task!;
  const answered = task.conversation.findIndex((item) => item.kind === 'native_outcome' && item.artifactIds.length);
  return { ...state, task: { ...task,
    team: { ...task.team, outputs: [...task.team.outputs, ...made] },
    conversation: task.conversation.map((item, index) => index === answered && 'artifactIds' in item
      ? { ...item, artifactIds: [...item.artifactIds, ...ids] } : item),
  } };
}

async function screen(run: (page: Mounted, calls: Array<[string, unknown[]]>) => Promise<void>,
  { details = false } = {}) {
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state: await withProject() }));
  try {
    if (details) await openDetails(page);
    await run(page, calls);
  } finally { await page.unmount(); }
}
const panel = (page: Mounted) => page.find('aside.side-panel');

test('the shelf shows a project the team wrote as one folder with its count, which opens its files', async () => {
  await screen(async (page) => {
    const chips = [...page.root.querySelectorAll('.stage-shelf .file-chip')].map(text);
    assert.ok(chips.includes('finance-mvp/ 4 files'), `the project is one entry: ${chips.join(' | ')}`);
    assert.ok(chips.includes('HANDOFF.md'), 'a file in the output folder itself shows by name');
    assert.equal(chips.some((chip) => chip.startsWith('fetch.py')), false, 'none of the project\'s own files');
    await page.click([...page.root.querySelectorAll<HTMLElement>('.stage-shelf .file-chip')]
      .find((chip) => text(chip) === 'finance-mvp/ 4 files')!);
    const list = panel(page)!;
    assert.equal(text(list.querySelector('.panel-title')), 'finance-mvp/');
    assert.deepEqual([...list.querySelectorAll('.file-row-name')].map(text), PROJECT,
      'every file in the folder, by its path inside it');
    await page.click([...list.querySelectorAll<HTMLElement>('button.file-row')].find((row) => /app\.py/.test(text(row)))!);
    const folder = [...page.root.querySelectorAll('.stage-shelf .file-chip')]
      .find((chip) => text(chip) === 'finance-mvp/ 4 files')!;
    assert.match(folder.className, /\bfocused\b/, 'a file open from the folder keeps its folder chip focused');
    assert.equal(page.root.querySelectorAll('.stage-shelf .file-chip:not(.dimmed)').length, 1,
      'only the folder chip stays undimmed');
  }, { details: true });
});

test('the thread names a step\'s files with its project as one folder chip, which opens the folder', async () => {
  await screen(async (page) => {
    const answer = [...page.root.querySelectorAll('ol.thread li.msg-team')]
      .find((item) => item.querySelector('.attachments'))!;
    assert.deepEqual([...answer.querySelectorAll('.attachments .file-chip')].map(text),
      ['launch-brief.md', 'HANDOFF.md', 'finance-mvp/ 4 files']);
    await page.click(answer.querySelector('.attachments .file-chip:last-child')!);
    assert.equal(text(panel(page)!.querySelector('.panel-title')), 'finance-mvp/');
  });
});

test('the task\'s Files list groups the project too, and every file stays one click into its folder', async () => {
  await screen(async (page) => {
    await page.click(page.find('.task-header button', 'Files')!
      ?? [...page.root.querySelectorAll('.task-header button')].find((button) => /^Files/.test(text(button)))!);
    const list = panel(page)!;
    const names = [...list.querySelectorAll('.file-row-name')].map(text);
    assert.ok(names.includes('finance-mvp/'), names.join(' | '));
    assert.equal(names.includes('fetch.py'), false);
    await page.click([...list.querySelectorAll<HTMLElement>('button.file-row')].find((row) => /finance-mvp\//.test(text(row)))!);
    const folder = panel(page)!;
    await page.click([...folder.querySelectorAll<HTMLElement>('button.file-row')].find((row) => /src\/fetch\.py/.test(text(row)))!);
    assert.equal(text(panel(page)!.querySelector('.panel-title')), 'fetch.py');
    await page.click(page.find('aside.side-panel button', '‹ finance-mvp/')!);
    assert.equal(text(panel(page)!.querySelector('.panel-title')), 'finance-mvp/', 'a file goes back to its folder');
  });
});

// A finished task's final files are its result (owner, 2026-12-02): each shows by its own name, never inside its folder's
// chip, while the files beside it still group.
test('a final file shows as itself while the other files in its folder still show as one folder entry', () => {
  const files = [
    file('final', 'house/report.md'), file('audit', 'house/house/audit.md'), file('note', 'house/note.md'),
    file('handoff', 'house/handoff.md'), file('extra', 'house/extra.md'),
  ];
  const entries = entryOf(files, TASK, new Set(['final']));
  assert.equal(entries.get('final')?.name, 'report.md');
  assert.equal(entries.get('final')?.count, undefined);
  assert.equal(entries.get('note')?.artifactId, 'folder:house');
  assert.equal(entries.get('note')?.count, 4, 'the folder counts the files beside the final file, not it');
});
