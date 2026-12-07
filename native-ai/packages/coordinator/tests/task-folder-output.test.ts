import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordWorkspaceFile, sha256 } from '@native-ai/shared';
import { stepReplyPath, taskFolder } from '@native-ai/workspace';

import { CoordinatorService, type CoordinatorRouter } from '../src/index.ts';
import {
  sendDecision, FakeClock, FakeEndpoint, finishDecision, policy, SequentialIds, TARGET, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test("a worker's reply is saved in its task's folder, in a self-ignoring app folder",
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-task-folder-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const endpoint = new FakeEndpoint();
    const router: CoordinatorRouter = {
      decide: async (input) => {
        return input.outcomeContext.length === 0
          ? sendDecision({
              kind: 'create_assignment', targetId: TARGET.targetId, objective: 'produce the answer', artifactIds: [],
            }, input)
          : finishDecision();
      },
    };
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => endpoint }, router, clock: new FakeClock(),
      ids: new SequentialIds(), instanceId: 'controller-a',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Create a result', agentFolder: '.' });
    await service.runUntilIdle();

    const folder = taskFolder(task);
    const [assignment] = await database.listAssignments(task.taskId);
    const [artifact] = await database.listArtifacts(task.taskId);
    assert.equal(artifact.relativePath, stepReplyPath(folder, {
      actionId: assignment!.planning.actionId, assignmentId: assignment!.assignmentId,
    }));
    assert.ok(artifact.relativePath.startsWith(`${folder}/`));
    assert.equal(await readFile(join(workspaceDir, '.native-ai', '.gitignore'), 'utf8'), '*\n');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

/**
 * A task in `agentFolder` whose one step is sent with `saveAs`, the folder holding `existing` at each `taken` name first,
 * if given, and handed to the step as its input when `handedIn`; with `rounds` 2, a second step in the same session revises
 * the report under the same name. Resolves once the task is idle.
 */
async function savedAsRun(
  t: import('node:test').TestContext, saveAs: string, existing?: string, handedIn = false, rounds = 1,
  taken: readonly string[] = ['final-report.md'], downloaded?: { name: string; bytes: string; unwritable?: true },
) {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-save-as-'));
  const workspaceDir = join(root, 'workspace');
  // Hooks run in the order they were added: a folder made unwritable below takes its mode back before the removal.
  t.after(async () => {
    if (downloaded?.unwritable) await chmod(join(workspaceDir, 'reports'), 0o755);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(workspaceDir, 'reports'), { recursive: true });
  for (const name of existing === undefined ? [] : taken) await writeFile(join(workspaceDir, 'reports', name), existing!);
  const endpoint = new FakeEndpoint();
  // A document the product wrote and the browser downloaded, as the bridge names it beside the reply's own text.
  const exportedFile = downloaded && join(root, 'Downloads', downloaded.name);
  if (downloaded) {
    await mkdir(join(root, 'Downloads'));
    await writeFile(exportedFile!, downloaded.bytes);
    endpoint.collectOverride = { provenance: 'native_export_to_local', reply: NOTE, exportedFile };
  }
  // A working folder that takes no file, so a save_as name found free cannot be written.
  if (downloaded?.unwritable) await chmod(join(workspaceDir, 'reports'), 0o555);
  const router: CoordinatorRouter = {
    decide: async (input) => {
      if (input.outcomeContext.length >= rounds) return finishDecision();
      const decision = sendDecision(input.outcomeContext.length === 0
        ? { kind: 'create_assignment', targetId: TARGET.targetId, objective: 'write the report', artifactIds: [] }
        : { kind: 'continue_session', sessionId: input.activeSessions[0]!.sessionId, instruction: 'revise the report',
          artifactIds: [] }, input);
      return decision.kind === 'send'
        ? { ...decision, steps: decision.steps.map((step) => ({
          ...step, save_as: saveAs, ...handedIn ? { inputs: ['reports/final-report.md'] } : {},
        })) } : decision;
    },
  };
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock: new FakeClock(),
    ids: new SequentialIds(), instanceId: 'controller-a',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Write the report', agentFolder: 'reports' });
  await service.runUntilIdle();
  const [assignment] = await database.listAssignments(task.taskId);
  const outcomes = await database.listOutcomes(task.taskId);
  const stepFile = stepReplyPath(taskFolder(task), {
    actionId: assignment!.planning.actionId, assignmentId: assignment!.assignmentId,
  });
  const [outcome] = await database.listOutcomes(task.taskId);
  const reply = (await database.listArtifacts(task.taskId)).find(({ artifactId }) =>
    artifactId === outcome!.replyArtifactId)!;
  return { workspaceDir, stepFile, outcome: outcome!, outcomes, reply, task: (await database.readTask(task.taskId))!,
    exportedFile };
}

const REPLY = 'native result for write the report\n';
const NOTE = 'I wrote the report as a document.';
const DOCUMENT = '# Final report\n\nThe whole deliverable, longer than any reply.\n';
const REVISED = '# Plan, revised in a later turn\n';

// A deliverable is an ordinary file in the task's working folder (owner, 2026-12-01): a step whose reply is the
// deliverable names the file, and its reply is saved there instead of as its step file.
test("a step sent with save_as has its reply saved as that file in the task's working folder", async (t) => {
  const { workspaceDir, stepFile, reply, task } = await savedAsRun(t, 'final-report.md');
  assert.equal(reply.relativePath, 'reports/final-report.md');
  assert.equal(await readFile(join(workspaceDir, 'reports', 'final-report.md'), 'utf8'), REPLY);
  await assert.rejects(readFile(join(workspaceDir, stepFile), 'utf8'), { code: 'ENOENT' }, 'no second copy');
  assert.equal(task.state, 'completed');
});

// Every path the planner writes is from the workspace root, save_as too (owner, 2026-12-02): a working folder
// "house" sent save_as "house/expansion-research-handoff.md" saved it in house/house/.
test("a step sent with save_as naming the working folder from the workspace root saves it there, not nested again",
  async (t) => {
    const { workspaceDir, outcome, reply } = await savedAsRun(t, 'reports/final-report.md');
    assert.equal(reply.relativePath, 'reports/final-report.md');
    assert.equal(await readFile(join(workspaceDir, 'reports', 'final-report.md'), 'utf8'), REPLY);
    await assert.rejects(readFile(join(workspaceDir, 'reports', 'reports', 'final-report.md'), 'utf8'),
      { code: 'ENOENT' });
    assert.ok(!outcome.conciseFinding.startsWith('The reply was saved as'), outcome.conciseFinding);
  });

// The working folder is the user's: a file this task did not write there is never overwritten, and a name that is not a
// file of the working folder is not used. The reply is still saved in the working folder, under a free name beside the
// taken one, or under its file name alone; its result says where and why, and the task goes on (owner, 2026-12-01).
const USERS = 'The user\'s own report.\n';
for (const [saveAs, taken, saved, why] of [
  ['final-report.md', ['final-report.md'], 'reports/final-report (2).md', 'that name is taken or could not be written'],
  ['final-report.md', ['final-report.md', 'final-report (2).md'], 'reports/final-report (3).md',
    'that name is taken or could not be written'],
  ['../final-report.md', [], 'reports/final-report.md', "it is not a file in the task's working folder"],
  ['/tmp/final-report.md', [], 'reports/final-report.md', "it is not a file in the task's working folder"],
  ['../.native-ai/final-report.md', [], 'reports/final-report.md', "it is not a file in the task's working folder"],
] as const)
test(`a step sent with save_as ${saveAs}${taken.length ? ` over ${taken.join(' and ')}, which the task did not ` +
  'write,' : ''} has its reply saved as ${saved} and says so, and the task goes on`, async (t) => {
  const { workspaceDir, outcome, reply, task } = await savedAsRun(t, saveAs, taken.length ? USERS : undefined, false, 1,
    taken);
  assert.equal(reply.relativePath, saved);
  assert.equal(await readFile(join(workspaceDir, saved), 'utf8'), REPLY);
  for (const name of taken) {
    assert.equal(await readFile(join(workspaceDir, 'reports', name), 'utf8'), USERS, `${name} left as it was`);
  }
  assert.ok(outcome.conciseFinding.startsWith(`The reply was saved as ${saved}, not as ${saveAs}: ${why}.`),
    outcome.conciseFinding);
  assert.equal(outcome.reportedStatus, 'candidate_ready');
  assert.equal(task.state, 'completed');
});

// No name the planner writes ever blocks the step (owner, 2026-12-01: "If the save is refused, then the task shouldn't
// be paused"): a name the disk cannot take, through a file, too long or unsafe, still saves the reply, as its step file
// when no name of the working folder will do, and the step is done.
const LONG = `${'r'.repeat(248)}.md`;
for (const [saveAs, taken, saved] of [
  ['reports/final-report.md/summary.md', ['final-report.md'], 'step'],
  [LONG, [LONG], 'step'],
  [LONG, [], 'step'],
  ['a\\b.md', [], 'step'],
  ['dir/', [], 'reports/dir'],
] as const)
test(`a step sent with save_as ${saveAs.length > 40 ? 'a 251-byte name' : saveAs}${taken.length ? ', taken,' : ''} ` +
  'still saves its reply, and the step is done', async (t) => {
  const { workspaceDir, stepFile, outcome, reply, task } = await savedAsRun(t, saveAs,
    taken.length ? USERS : undefined, false, 1, taken);
  const path = saved === 'step' ? stepFile : saved;
  assert.equal(reply.relativePath, path);
  assert.equal(await readFile(join(workspaceDir, path), 'utf8'), REPLY);
  for (const name of taken) assert.equal(await readFile(join(workspaceDir, 'reports', name), 'utf8'), USERS);
  assert.equal(outcome.reportedStatus, 'candidate_ready');
  assert.equal(task.state, 'completed');
});

// A name with no file name of the working folder in it leaves the reply as its step file, and the task still goes on.
test('a step sent with save_as naming no file keeps its reply as its step file, and the task goes on', async (t) => {
  const { workspaceDir, stepFile, outcome, reply, task } = await savedAsRun(t, '..');
  assert.equal(reply.relativePath, stepFile);
  assert.equal(await readFile(join(workspaceDir, stepFile), 'utf8'), REPLY);
  assert.ok(outcome.conciseFinding.startsWith(`The reply was saved as ${stepFile}, not as ..: it is not a file in ` +
    "the task's working folder."), outcome.conciseFinding);
  assert.equal(task.state, 'completed');
});

// Every step's result stays on disk: a later step sent with the name an earlier step saved under saves beside it, so a
// reply that is only a summary of the deliverable never replaces it (owner, 2026-12-02).
test('a later step sent with save_as keeps the file an earlier step of the task saved, and saves beside it',
  async (t) => {
    const { workspaceDir, outcomes, task } = await savedAsRun(t, 'final-report.md', undefined, false, 2);
    assert.equal(outcomes.length, 2);
    assert.equal(await readFile(join(workspaceDir, 'reports', 'final-report.md'), 'utf8'), REPLY, 'the first is kept');
    assert.equal(await readFile(join(workspaceDir, 'reports', 'final-report (2).md'), 'utf8'),
      'native result for revise the report\n');
    const revised = outcomes.find(({ conciseFinding }) => conciseFinding.startsWith('The reply was saved as'));
    assert.ok(revised?.conciseFinding.startsWith('The reply was saved as reports/final-report (2).md, not as ' +
      'final-report.md: that name is taken or could not be written.'), outcomes.map(({ conciseFinding }) =>
      conciseFinding).join('\n'));
    assert.equal(task.state, 'completed');
  });

// A chat product writes a long deliverable as its own document beside a short note; the document is the step's file
// (owner, 2026-12-02: "It should write the doc separately, but you should be able to find it and save it").
test('a step whose reply wrote its own document saves that document as its save_as file, not the note', async (t) => {
  const { workspaceDir, outcome, reply, task, exportedFile } = await savedAsRun(t, 'final-report.md', undefined, false,
    1, [], { name: 'final-report (1).md', bytes: DOCUMENT });
  assert.equal(await readFile(join(workspaceDir, 'reports', 'final-report.md'), 'utf8'), DOCUMENT);
  assert.equal(reply.relativePath, 'reports/final-report.md');
  assert.equal(reply.provenance, 'native_export_to_local');
  await assert.rejects(readFile(exportedFile!), { code: 'ENOENT' }, 'the download is moved, not copied');
  assert.ok(!outcome.conciseFinding.startsWith('The reply was saved as'), outcome.conciseFinding);
  assert.equal(task.state, 'completed');
});

test('a document of another type than the step\'s file is saved beside the reply, under the step\'s own name',
  async (t) => {
    const { workspaceDir, stepFile, reply } = await savedAsRun(t, 'final-report.md', undefined, false, 1, [],
      { name: 'final-report.docx', bytes: DOCUMENT });
    assert.equal(await readFile(join(workspaceDir, 'reports', 'final-report.md'), 'utf8'), NOTE);
    assert.equal(reply.relativePath, 'reports/final-report.md');
    assert.equal(await readFile(join(workspaceDir, stepFile.replace(/\.md$/, '.docx')), 'utf8'), DOCUMENT);
  });

// The note's own name failing, it is saved in the task's folder, never over the document saved there under the step's name.
test('a document saved under the step\'s name is never replaced by its note when the save_as name cannot be written',
  async (t) => {
    const { workspaceDir, stepFile, reply } = await savedAsRun(t, 'notes.txt', undefined, false, 1, [],
      { name: 'plan.md', bytes: DOCUMENT, unwritable: true });
    assert.equal(await readFile(join(workspaceDir, stepFile), 'utf8'), DOCUMENT);
    assert.notEqual(reply.relativePath, stepFile);
    assert.equal(await readFile(join(workspaceDir, reply.relativePath), 'utf8'), NOTE);
  });

// A file this task read is not one it wrote: the user's own report, handed to the step as its input, is recorded at
// its bytes, and still stays the user's.
test('a step sent with save_as over the user file it was handed as input saves its reply beside it', async (t) => {
  const { workspaceDir, outcome, reply, task } = await savedAsRun(t, 'final-report.md', USERS, true);
  assert.equal(await readFile(join(workspaceDir, 'reports', 'final-report.md'), 'utf8'), USERS, 'left as it was');
  assert.equal(reply.relativePath, 'reports/final-report (2).md');
  assert.ok(outcome.conciseFinding.startsWith('The reply was saved as reports/final-report (2).md, not as ' +
    'final-report.md: that name is taken or could not be written.'), outcome.conciseFinding);
  assert.equal(task.state, 'completed');
});

// A finish names its final files (owner, 2026-12-02): the user sees them first as the task's result, each at the bytes it
// holds when the task finishes, and every other file as a working file. A named path that holds no file is said so
// beside the result; the finish is still the planner's, never refused.
/**
 * A task in house/ whose one step writes the report, as an official client does in the folder, or has its reply saved as
 * the report (`saveAs`), the step's reply then rewritten when `rewrite`; the planner then finishes naming `files`. With
 * `required`, it is a second task, given the first task's final file as a required input. With `late`, a record of the
 * report's bytes the task's step made lands while the planner decides its finish. With `attached`, the report is in
 * house/ before the task runs and the user attaches it, so the task's own record of it is also a required input.
 */
async function finalFilesRun(t: import('node:test').TestContext, options: {
  saveAs?: string; files?: readonly string[]; steps?: number; rewrite?: boolean; required?: boolean; late?: boolean;
  attached?: boolean; namesStep?: (stepFile: string) => string | string[]; editStep?: boolean; taken?: boolean;
  revised?: boolean;
} = {}) {
  const { saveAs, files = ['house/report.md', 'house/missing.md'], steps = 1, rewrite = false } = options;
  const root = await mkdtemp(join(tmpdir(), 'native-ai-final-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(join(workspaceDir, 'house'), { recursive: true });
  const endpoint = new FakeEndpoint();
  let running: string | undefined;
  const router: CoordinatorRouter = {
    decide: async (input) => {
      if (input.outcomeContext.length < steps) {
        const decision = sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'write the report', artifactIds: [],
        }, input);
        return decision.kind === 'send' && saveAs
          ? { ...decision, steps: decision.steps.map((step) => ({ ...step, save_as: saveAs })) } : decision;
      }
      if (options.namesStep) {
        // The finish names the step's reply, kept as its step file, as the planner was shown it.
        const stepFile = input.artifacts.find(({ artifactId }) =>
          artifactId === input.outcomeContext[0]!.replyArtifactId)!.relativePath;
        const name = stepFile.slice(stepFile.lastIndexOf('/') + 1);
        if (options.taken) await writeFile(join(workspaceDir, 'house', name), 'the user\'s own file\n');
        if (options.editStep) await writeFile(join(workspaceDir, stepFile), 'edited after the step\n');
        if (options.revised) {
          // A later turn of the step's session revised the file at the same path, as a reused output folder's is.
          await writeFile(join(workspaceDir, stepFile), REVISED);
          const reply = input.artifacts.find(({ artifactId }) => artifactId === input.outcomeContext[0]!.replyArtifactId)!;
          const file = await recordWorkspaceFile(workspaceDir, 'workspace-1', running!, stepFile);
          await database.putArtifact(running!, { ...reply, artifactId: 'artifact:revised:reply',
            revisionHash: file.revisionHash, byteSize: file.byteSize } as typeof file, '2026-12-05T00:00:00.000Z');
        }
        return { kind: 'finish', files: [options.namesStep(stepFile)].flat(), answer: 'Plan written.' };
      }
      if (!saveAs || rewrite) await writeFile(join(workspaceDir, 'house', 'report.md'), DOCUMENT);
      if (options.late && running) {
        const file = await recordWorkspaceFile(workspaceDir, 'workspace-1', running, 'house/report.md');
        await database.putArtifact(running, { ...file, artifactId: 'artifact:late:reply' }, '2026-12-02T00:00:00.000Z');
      }
      return { kind: 'finish', files: [...files], answer: 'Report written.' };
    },
  };
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router, clock: new FakeClock(),
    ids: new SequentialIds(), instanceId: 'controller-a',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const finishOf = async (taskId: string) => (await database.listEvents(taskId)).find(({ type }) =>
    type === 'goal_finished' || type === 'direct_answer');
  let earlier: string | undefined;
  if (options.required) {
    const first = await service.createTask({ workspaceId: 'workspace-1', goal: 'Write the report', agentFolder: 'house' });
    await service.runUntilIdle();
    earlier = ((await finishOf(first.taskId))?.payload as { files: string[] }).files[0];
  }
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the report', agentFolder: 'house',
    ...earlier ? { constraints: { requiredArtifactIds: [earlier] } } : {},
  });
  running = task.taskId;
  if (options.attached) {
    await writeFile(join(workspaceDir, 'house', 'report.md'), DOCUMENT);
    const file = await recordWorkspaceFile(workspaceDir, 'workspace-1', task.taskId, 'house/report.md');
    await service.attachUserArtifacts(task.taskId, [{ ...file, artifactId: 'artifact:attached' }], task.instructionRevision);
  }
  await service.runUntilIdle();
  const finished = await finishOf(task.taskId);
  const artifacts = await database.listArtifacts(task.taskId);
  return {
    task: (await database.readTask(task.taskId))!, artifacts, earlier, workspaceDir,
    type: finished?.type, outcomes: await database.listOutcomes(task.taskId),
    payload: finished?.payload as { files: string[]; artifactIds: string[]; limitations: string[] },
    pathOf: (id: string) => artifacts.find(({ artifactId }) => artifactId === id)?.relativePath,
  };
}

test('a finish delivers the final files it names, read at the bytes they hold, apart from the working files',
  async (t) => {
    const { task, artifacts, payload, pathOf } = await finalFilesRun(t);
    assert.equal(task.state, 'completed');
    assert.deepEqual(payload.files.map(pathOf), ['house/report.md']);
    const report = artifacts.find(({ artifactId }) => artifactId === payload.files[0]);
    assert.equal(report?.readiness === 'ready' && report.revisionHash, sha256(DOCUMENT));
    // The step's reply is a working file.
    assert.equal(payload.artifactIds.length, 1);
    assert.ok(pathOf(payload.artifactIds[0]!)?.startsWith(`${taskFolder(task)}/`));
    assert.deepEqual(payload.limitations.filter((line) => line.includes('house/missing.md')).length, 1);
  });

test('a final file a step\'s reply was saved as is the result alone, never listed again as a working file',
  async (t) => {
    const { payload, pathOf, artifacts, outcomes } = await finalFilesRun(t, { saveAs: 'house/report.md' });
    assert.deepEqual(payload.files.map(pathOf), ['house/report.md']);
    assert.deepEqual(payload.artifactIds.map(pathOf).filter((path) => path === 'house/report.md'), []);
    // The file the step's reply was saved as is the result as recorded: it stays the step's, and is not superseded by a
    // second record of the same bytes as the user's own.
    assert.equal(payload.files[0], outcomes[0]!.replyArtifactId);
    assert.deepEqual(artifacts.filter(({ relativePath }) => relativePath === 'house/report.md')
      .map(({ readiness, provenance }) => [readiness, provenance]), [['ready', 'native_export_to_local']]);
    assert.deepEqual(payload.limitations.filter((line) => line.includes('changed after it was collected')), []);
  });

// A final file is delivered at the bytes it holds when the task finishes, so its earlier revision changing is no
// limitation beside it.
test('a final file rewritten after a step saved it is the result at its new bytes, with no changed-file limitation',
  async (t) => {
    const { payload, artifacts, pathOf } = await finalFilesRun(t, {
      saveAs: 'house/report.md', files: ['house/report.md'], rewrite: true,
    });
    assert.deepEqual(payload.files.map(pathOf), ['house/report.md']);
    const report = artifacts.find(({ artifactId }) => artifactId === payload.files[0]);
    assert.equal(report?.readiness === 'ready' && report.revisionHash, sha256(DOCUMENT));
    assert.deepEqual(payload.limitations, []);
  });

test('a final file named twice, under two spellings of its path, is delivered once', async (t) => {
  const { payload, pathOf } = await finalFilesRun(t, { files: ['house/report.md', './house/report.md'] });
  assert.deepEqual(payload.files.map(pathOf), ['house/report.md']);
});

// A finish with files is the task's result, never the planner's own answer, even with no step's reply beside it.
test('a finish naming final files with no reply beside them delivers them as the result', async (t) => {
  const { type, payload, pathOf } = await finalFilesRun(t, { files: ['house/report.md'], steps: 0 });
  assert.equal(type, 'goal_finished');
  assert.deepEqual(payload.files.map(pathOf), ['house/report.md']);
});

// A final file is the finishing task's own record (owner, 2026-12-02): a record of the same bytes another task made,
// given to this one as a required input, stays that task's, which may supersede it.
test('a final file at the bytes another task\'s required file holds is recorded as the finishing task\'s own', async (t) => {
  const { payload, pathOf, earlier } = await finalFilesRun(t, { files: ['house/report.md'], steps: 0, required: true });
  assert.ok(earlier);
  assert.deepEqual(payload.files.map(pathOf), ['house/report.md']);
  assert.notEqual(payload.files[0], earlier);
});

// The finish reads the task's records when it finishes, not as they stood when its planner was briefed.
test('a final file a step recorded while the planner decided is that record, never a second one of the same bytes',
  async (t) => {
    const { payload, artifacts } = await finalFilesRun(t, { files: ['house/report.md'], late: true });
    assert.deepEqual(payload.files, ['artifact:late:reply']);
    assert.deepEqual(artifacts.filter(({ relativePath, readiness }) => relativePath === 'house/report.md' &&
      readiness === 'ready').map(({ artifactId }) => artifactId), ['artifact:late:reply']);
  });

// A task's own record stays its own when the task also names it as a required input, as an attachment or a session
// replacement does: the artifacts' task column says which task recorded it, not the task's list of required inputs.
test('a final file the task recorded itself and also requires is that record, never a second one of the same bytes',
  async (t) => {
    const { payload, artifacts } = await finalFilesRun(t, { files: ['house/report.md'], steps: 0, attached: true });
    assert.deepEqual(payload.files, ['artifact:attached']);
    assert.deepEqual(artifacts.filter(({ relativePath, readiness }) => relativePath === 'house/report.md' &&
      readiness === 'ready').map(({ artifactId }) => artifactId), ['artifact:attached']);
    assert.ok(!artifacts.some(({ artifactId }) => artifactId.startsWith('artifact:user:')));
  });

// A finish puts the step result it names in the working folder (owner, 2026-12-05: "Finish delivers it"): two planners
// gave the step whose reply was the plan no save_as, so the plan stayed a step file under .native-ai/, and one named it
// by the name it was attached under.
for (const [how, names] of [
  ['its path', (stepFile: string) => stepFile],
  ['the name it was attached under', (stepFile: string) => stepFile.slice(stepFile.lastIndexOf('/') + 1)],
  ['its path attached as one name', (stepFile: string) => stepFile.replaceAll('/', '__')],
] as const) {
  test(`a finish naming a step's reply by ${how} saves it in the working folder as the result`, async (t) => {
    const { task, payload, pathOf, workspaceDir, outcomes } = await finalFilesRun(t, { namesStep: names });
    const reply = outcomes[0]!.replyArtifactId!;
    const stepFile = pathOf(reply)!;
    const name = stepFile.slice(stepFile.lastIndexOf('/') + 1);
    assert.equal(task.state, 'completed');
    assert.deepEqual(payload.files.map(pathOf), [`house/${name}`]);
    assert.equal(await readFile(join(workspaceDir, 'house', name), 'utf8'), REPLY);
    // The step file stays, as the step's record, and is not listed again beside the result.
    assert.equal(await readFile(join(workspaceDir, stepFile), 'utf8'), REPLY);
    assert.ok(!payload.artifactIds.includes(reply));
    assert.deepEqual(payload.limitations, []);
  });
}

test('a step reply a finish names is saved beside a file of its name in the working folder, never over it',
  async (t) => {
    const { payload, pathOf, workspaceDir, outcomes } = await finalFilesRun(t, {
      namesStep: (stepFile) => stepFile, taken: true,
    });
    const stepFile = pathOf(outcomes[0]!.replyArtifactId!)!;
    const name = stepFile.slice(stepFile.lastIndexOf('/') + 1).replace(/\.md$/, '');
    assert.deepEqual(payload.files.map(pathOf), [`house/${name} (2).md`]);
    assert.equal(await readFile(join(workspaceDir, 'house', `${name}.md`), 'utf8'), 'the user\'s own file\n');
    assert.equal(await readFile(join(workspaceDir, 'house', `${name} (2).md`), 'utf8'), REPLY);
  });

test('a step reply a finish names, edited after the step returned it, is not delivered, and the finish says so',
  async (t) => {
    const { task, payload, workspaceDir, outcomes, pathOf } = await finalFilesRun(t, {
      namesStep: (stepFile) => stepFile, editStep: true,
    });
    const stepFile = pathOf(outcomes[0]!.replyArtifactId!)!;
    assert.equal(task.state, 'completed');
    assert.deepEqual(payload.files ?? [], []);
    assert.deepEqual(payload.limitations.filter((line) => line.includes(stepFile)).length, 1);
    await assert.rejects(readFile(join(workspaceDir, 'house', stepFile.slice(stepFile.lastIndexOf('/') + 1))),
      { code: 'ENOENT' });
  });

test('a step reply a finish names twice, by its path and by its attached name, is saved in the working folder once',
  async (t) => {
    const { payload, pathOf, workspaceDir, outcomes } = await finalFilesRun(t, {
      namesStep: (stepFile) => [stepFile, stepFile.slice(stepFile.lastIndexOf('/') + 1)],
    });
    const stepFile = pathOf(outcomes[0]!.replyArtifactId!)!;
    const name = stepFile.slice(stepFile.lastIndexOf('/') + 1);
    assert.deepEqual(payload.files.map(pathOf), [`house/${name}`]);
    assert.deepEqual((await readdir(join(workspaceDir, 'house'))).sort(), [name]);
    assert.deepEqual(payload.limitations, []);
  });

test('a step file a later turn revised at the same path is saved in the working folder at its latest bytes',
  async (t) => {
    const { payload, pathOf, workspaceDir, outcomes } = await finalFilesRun(t, {
      namesStep: (stepFile) => stepFile, revised: true,
    });
    const stepFile = pathOf(outcomes[0]!.replyArtifactId!)!;
    const name = stepFile.slice(stepFile.lastIndexOf('/') + 1);
    assert.deepEqual(payload.files.map(pathOf), [`house/${name}`]);
    assert.equal(await readFile(join(workspaceDir, 'house', name), 'utf8'), REVISED);
    assert.ok(!payload.artifactIds.some((id) => pathOf(id) === stepFile), 'neither revision is a working file');
    assert.deepEqual(payload.limitations, []);
  });
