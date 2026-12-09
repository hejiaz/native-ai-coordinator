import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createWorkerTurnRequest, type ReadyFileArtifactRef } from '@native-ai/shared';
import { publishArtifact, sessionOutputFolder } from '@native-ai/workspace';

import { browserTurn } from '../src/providers/browser/native-bridge-adapter.ts';
import { formatTurnRequest } from '../src/sdk/adapter.ts';

// The consequential-action constraint, a red line every worker turn carries verbatim.
const CONSTRAINT = 'Do not perform purchases, send messages, trades, transfers, treatment changes, application ' +
  'submissions, or destructive external operations without an exact provider-owned confirmation that the user ' +
  'explicitly approves. If no such native confirmation is available, stop before execution and report the action as ' +
  'blocked.';

// A worker's turn opens with its step alone: the user's goal, addressed to the whole team, is no second copy of its job
// (owner, 2026-11-28). Expected independently of the production formatter.
const workerOpening = (objective: string) => `Your assigned worker step:\n${objective}\n\n`;

// The line a turn carries when the planner hands the step the task's instructions file.
const taskContext = (path: string) => `${path} is the user's request for the whole task, given for context; the step ` +
  'above is your job.';

// What a folder worker's reply ends with, so the planner judges the next step from it rather than from the step's
// files (owner, 2026-12-09). A reply that is itself the deliverable (a chat's answer, a save_as file) carries none.
const REPORT = 'End your reply with at most three short lines: files written, criteria not met, open issues.';

// The one statement of what a folder worker's step hands on. A file the step names, by a path or as a project in the
// working folder, comes first and stays where named (a step's bare path read as a file "produced" went to the
// output folder); every other file goes to its session output folder, and its reply.
const folderHandoff = (output: string) => 'A deliverable the step names, such as a file at a path it gives or a ' +
  'project in your working folder, goes where the step names it, as its one copy; name its path in your reply. ' +
  `Put any other files you produce in ${output}/; they and your reply are this step's result and are handed on. ` +
  REPORT;

// A step whose reply is its deliverable (save_as) has the reply saved as that file of the working folder, its one copy
// (owner, 2026-12-01): the worker answers with the deliverable itself and does not write the file too.
const savedAsHandoff = (path: string, output: string) => `Your reply is saved as ${path} in your working folder, so ` +
  'answer with the deliverable itself and do not write that file yourself. Put other files you produce in ' +
  `${output}/; they and your reply are this step's result and are handed on.`;

const readme = (revisionHash = `ced3ecae${'0'.repeat(56)}`): ReadyFileArtifactRef => ({
  artifactId: 'artifact:user:readme', workspaceId: 'workspace-1', relativePath: 'README.md', revisionHash,
  readiness: 'ready', sourceTimestamp: '2026-11-04T21:44:00.000Z', provenance: 'user_supplied',
  accessMethod: 'controller',
});

// A planner's one step to Claude Code, an official client bound to the folder, rendered on a synthetic state. The
// worker is pointed at its input by path, never sent it, and at neither task.md nor plan.md; the workspace tool binding
// line comes after the constraint, as the one carrier of the selectors the bridge resolves a call's turn by.
test('a worker turn on an official client bound to the folder is the instruction, its input\'s path and the ' +
  'constraint', () => {
  const taskFolder = '.native-ai/tasks/2026-11-04-7d4b3b82';
  const instruction = 'Read the user\'s README.md in the task folder. Answer both questions it contains, fully and ' +
    'directly, quoting the relevant requirements. If README.md contains no questions, report exactly what it does ' +
    'contain and state that there are no questions to answer.';
  const input = readme();
  const request = createWorkerTurnRequest({
    agentFolder: '.', workspaceToolSessionId: 'session:client-worker', attemptId: 'attempt:client-worker',
    taskId: 'task:client', assignmentId: 'assignment:client-step-1', instructionRevision: 1, objective: instruction,
    taskFolder,
    instructions: [{ instructionId: 'instruction:client-1', revision: 1, createdAt: '2026-11-04T21:44:23.170Z',
      text: 'Read README.md and answer both questions in it.' }],
    constraints: [CONSTRAINT],
    inputArtifactIds: [input.artifactId], inputArtifactRevisions: { [input.artifactId]: input.revisionHash },
  });
  const output = sessionOutputFolder(taskFolder, 'session:client-worker');
  assert.equal(formatTurnRequest(request, [input], 'official_client', '/workspace'),
    workerOpening(instruction) +
    `Your input: README.md. ${folderHandoff(output)}\n\n` +
    `${CONSTRAINT}\n\n` +
    'Workspace tool binding: every workspace or job tool call for this turn must include the nonsecret selectors ' +
    'attemptId "attempt:client-worker" and sessionId "session:client-worker". The authenticated bridge, not these ' +
    'selectors, authorizes access.');
});

// A planner's step to ChatGPT's Deep research, a chat that reaches no folder, rendered on a synthetic state: the
// instruction, the reply rule, the constraint, then the file it is handed, in full under its path. The user's own
// instruction is not sent: the planner's step carries what the worker needs.
test('a chat worker turn is the instruction, the reply rule, the constraint and its file in full', async (t) => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-chat-worker-'));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const notes = '# My notes\n\nInsight tasks: a restructured problem representation, not just faster solving.\n';
  const file = await publishArtifact({ workspaceDir: workspaceRoot, workspaceId: 'workspace-1',
    artifactId: 'artifact:user:my-notes', relPath: 'my-notes.md', bytes: notes, producerAttemptId: 'user' });
  const instruction = 'Read the supplied my-notes.md to understand the user\'s notes, then research and write a ' +
    'one-page report answering: Does the literature distinguish representational change from behavioral improvement?';
  const user = 'Read my-notes.md. Does the literature distinguish representational change from behavioral ' +
    'improvement? One page with sources I can cite. Also provide a PDF copy.';
  const request = createWorkerTurnRequest({
    agentFolder: '.', attemptId: 'attempt:chat-worker', taskId: 'task:chat', assignmentId: 'assignment:chat-step-1',
    instructionRevision: 1, objective: instruction, taskFolder: '.native-ai/tasks/2026-11-04-3e5a9c10',
    instructions: [{ instructionId: 'instruction:chat-1', revision: 1, text: user, createdAt: '2026-11-04T20:58:41.007Z' }],
    constraints: [CONSTRAINT],
    inputArtifactIds: [file.artifactId], inputArtifactRevisions: { [file.artifactId]: file.revisionHash },
  });
  assert.deepEqual(await browserTurn(request, [{ ...file, sourceRoot: workspaceRoot }],
    { tier: 'snapshot', workspaceRoot }), {
    text: workerOpening(instruction) +
      "Your reply is saved as this step's result, so answer with the deliverable itself.\n\n" +
      `${CONSTRAINT}\n\n` +
      'The files you are given are attached to this message:\n- my-notes.md (attached)',
    attachments: [{ name: 'my-notes.md', relativePath: 'my-notes.md', text: notes }],
  });
});

const chatWorker = (instructions: Array<{ revision: number; text: string; createdAt: string }>) =>
  createWorkerTurnRequest({
    agentFolder: '.', attemptId: 'attempt-1', taskId: 'task-1', assignmentId: 'assignment-1',
    instructionRevision: instructions.at(-1)!.revision, objective: 'Draft the summary.',
    taskFolder: '.native-ai/tasks/2026-11-04-0a1b2c3d',
    instructions: instructions.map((instruction) => ({ instructionId: `instruction-${instruction.revision}`,
      ...instruction })),
    inputArtifactRevisions: {}, inputArtifactIds: [],
  });

test('a chat worker is given none of the user\'s instructions, however many there are', () => {
  const instructions = [
    { revision: 1, text: 'Write the weekly summary.', createdAt: '2026-11-03T09:00:00.000Z' },
    { revision: 2, text: 'Europe only.', createdAt: '2026-11-03T17:30:00.000Z' },
    { revision: 3, text: `Keep it under a page. ${'g'.repeat(20_000)}`, createdAt: '2026-11-04T08:15:00.000Z' },
  ];
  assert.equal(formatTurnRequest(chatWorker(instructions), [], 'browser'), workerOpening('Draft the summary.') +
    "Your reply is saved as this step's result, so answer with the deliverable itself.");
});

// The planner names the task's instructions file in a step's inputs when the step needs the user's own words. A chat
// is handed it in full as any input is, and told what it is; a folder worker is given its path, and told the same.
test('a worker handed the task\'s instructions file is told it is the whole task\'s request, given for context',
  async (t) => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-task-file-'));
    t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
    const taskFolder = '.native-ai/tasks/2026-11-28-0a1b2c3d';
    const path = `${taskFolder}/task.md`;
    const body = '# Task\n\nThe user\'s instructions (2026-11-28): Ask DeepSeek what the capital of Egypt is.\n';
    const file = await publishArtifact({ workspaceDir: workspaceRoot, workspaceId: 'workspace-1',
      artifactId: 'artifact:task-md', relPath: path, bytes: body, producerAttemptId: 'user' });
    const request = createWorkerTurnRequest({
      ...chatWorker([{ revision: 1, text: 'Ask DeepSeek what the capital of Egypt is.',
        createdAt: '2026-11-28T03:47:00.000Z' }]),
      objective: 'What is the capital of Egypt?', taskFolder, constraints: [CONSTRAINT],
      inputArtifactIds: [file.artifactId], inputArtifactRevisions: { [file.artifactId]: file.revisionHash },
    });
    assert.deepEqual(await browserTurn(request, [{ ...file, sourceRoot: workspaceRoot }],
      { tier: 'snapshot', workspaceRoot }), {
      text: workerOpening('What is the capital of Egypt?') +
        `${taskContext(path)} Your reply is saved as this step's result, so answer with the deliverable itself.\n\n` +
        `${CONSTRAINT}\n\n` +
        `The files you are given are attached to this message:\n- ${path} (attached as task.md)`,
      attachments: [{ name: 'task.md', relativePath: path, text: body }],
    });
    const folder = formatTurnRequest({ ...request, workspaceToolSessionId: 'session:A' }, [file], 'official_client',
      '/workspace');
    assert.ok(folder.includes(`\n\nYour input: ${path}. ${taskContext(path)} ` +
      `${folderHandoff(sessionOutputFolder(taskFolder, 'session:A'))}\n\n`), folder);
    const other = formatTurnRequest({ ...request, inputArtifactIds: [readme().artifactId] }, [readme()], 'browser');
    assert.doesNotMatch(other, /request for the whole task/, 'another input carries no such line');
  });

// The coordinator binds a turn to the workspace tools exactly when its session's target reaches the folder: only that
// turn is given an output folder. Neither is sent the user's instructions or pointed at task.md or plan.md.
test('no worker is sent instruction text or pointed at the task\'s memory, and a chat worker has no output folder',
  () => {
  const request = chatWorker([{ revision: 1, text: 'Write the weekly summary.', createdAt: '2026-11-04T08:00:00.000Z' }]);
  for (const chat of [formatTurnRequest(request, [], 'browser'),
    formatTurnRequest(request, [], 'official_client', '/workspace')]) {
    assert.doesNotMatch(chat, /task\.md|plan\.md|files you produce|output-|Write the weekly summary/, chat);
  }
  const folder = formatTurnRequest({ ...request, workspaceToolSessionId: 'session:A' }, [], 'official_client',
    '/workspace');
  assert.doesNotMatch(folder, /task\.md|plan\.md|Write the weekly summary/, folder);
  assert.ok(folder.includes(`\n\n${folderHandoff(sessionOutputFolder('.native-ai/tasks/2026-11-04-0a1b2c3d',
    'session:A'))}`), 'a turn with no input names none');
  const chat = formatTurnRequest(request, [], 'browser');
  assert.doesNotMatch(chat, /handed on/, chat);
  for (const text of [folder, chat]) {
    assert.doesNotMatch(text, /Assigned part|remain authoritative|Task charter|continuations/, text);
  }
});

test('a folder worker names each input by its path alone, and a chat worker names none', () => {
  const inputs = [readme(), { ...readme(`9f00aa11${'1'.repeat(56)}`), artifactId: 'artifact:user:data',
    relativePath: 'data/debt.csv' }];
  const request = {
    ...chatWorker([{ revision: 1, text: 'Answer both questions.', createdAt: '2026-11-04T08:00:00.000Z' }]),
    inputArtifactIds: inputs.map(({ artifactId }) => artifactId),
    inputArtifactRevisions: Object.fromEntries(inputs.map(({ artifactId, revisionHash }) => [artifactId, revisionHash])),
  };
  const folder = formatTurnRequest({ ...request, workspaceToolSessionId: 'session:A' }, inputs, 'official_client',
    '/workspace');
  assert.ok(folder.includes('\n\nYour inputs: README.md, data/debt.csv. A deliverable the step names'), folder);
  const chat = formatTurnRequest(request, inputs, 'browser');
  assert.doesNotMatch(chat, /README\.md|debt\.csv|Your inputs?:/, chat);
  for (const text of [folder, chat]) {
    for (const { artifactId, revisionHash } of inputs) {
      assert.ok(!text.includes(artifactId) && !text.includes(revisionHash.slice(0, 8)), 'no artifact id or revision');
    }
  }
});

// The coordinator saves a save_as step's reply as that file, whatever the surface; a folder worker told to write the
// deliverable there too would leave two writers of one file, and its own bytes would block the reply's save.
test('a folder worker on a save_as step is told its reply is saved as that file of its working folder', () => {
  const base = { ...chatWorker([{ revision: 1, text: 'Write the report.', createdAt: '2026-11-04T08:00:00.000Z' }]),
    agentFolder: 'reports', workspaceToolSessionId: 'session:A' };
  const output = sessionOutputFolder(base.taskFolder, 'session:A');
  const saved = formatTurnRequest({ ...base, saveAs: 'final-report.md' }, [], 'official_client', '/workspace');
  assert.ok(saved.endsWith(`\n\n${savedAsHandoff('reports/final-report.md', output)}`) ||
    saved.includes(`\n\n${savedAsHandoff('reports/final-report.md', output)}\n\n`), saved);
  assert.doesNotMatch(saved, /Put any other files you produce|deliverable the step names/, saved);
  assert.ok(!saved.includes(REPORT), 'a reply saved as the deliverable carries no report');
  // A path outside the working folder is saved under its file name there, which the worker is told.
  const outside = formatTurnRequest({ ...base, saveAs: '../final-report.md' }, [], 'official_client', '/workspace');
  assert.ok(outside.includes(savedAsHandoff('reports/final-report.md', output)), outside);
  // A name with no file name in it leaves the worker the ordinary hand-off.
  const refused = formatTurnRequest({ ...base, saveAs: '..' }, [], 'official_client', '/workspace');
  assert.ok(refused.includes(folderHandoff(output)), refused);
  assert.doesNotMatch(refused, /Your reply is saved as/, refused);
  const chat = formatTurnRequest({ ...base, workspaceToolSessionId: undefined, saveAs: 'final-report.md' }, [],
    'browser');
  assert.ok(chat.includes("Your reply is saved as this step's result, so answer with the deliverable itself."), chat);
  assert.ok(!chat.includes(REPORT), 'a chat reply is the deliverable and carries no report');
});

test('a session input turn keeps its own sentence, an ask or a continuation', () => {
  const base = {
    version: 1 as const, requestKind: 'session_input' as const, attemptId: 'attempt-ask', taskId: 'task-1',
    assignmentId: 'session-input-1', agentFolder: '.', taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d', objective: 'What did you assume about the region?',
    inputArtifactIds: [],
  };
  assert.equal(formatTurnRequest({ ...base, sessionInputMode: 'ask' }, [], 'browser'),
    'What did you assume about the region?\n\nThis is a side question about the existing task context. Answer the ' +
    'question directly. Do not change task files, publish artifacts, or claim task completion.');
  assert.equal(formatTurnRequest({ ...base, sessionInputMode: 'queue' }, [], 'browser'),
    'What did you assume about the region?\n\nThis is an explicit continuation for this exact native session. Carry ' +
    'it out as the next turn. Do not claim that it changed the coordinator\'s task instruction or completion state.');
});

test('a research deliverable\'s brief carries no administrative receipt content to export into its PDF', async () => {
  const capture = JSON.parse(await readFile(new URL('./fixtures/research-deliverable.json', import.meta.url), 'utf8'));
  const brief = formatTurnRequest(createWorkerTurnRequest({
    agentFolder: '.', attemptId: 'attempt-1', taskId: 'task-1', assignmentId: 'assignment-1',
    instructionRevision: 1, objective: capture.objective,
    // The fixture's instructions carry no day, so each is given one here; the fixture file is left unchanged.
    instructions: capture.instructions.map((instruction: object) =>
      ({ ...instruction, createdAt: '2026-10-29T00:00:00.000Z' })),
    inputArtifactRevisions: {}, inputArtifactIds: [],
    taskFolder: '.native-ai/tasks/2026-10-29-5fb70acd',
  }), [], 'browser');
  assert.ok(brief.includes(capture.objective));
  assert.ok(!brief.includes(capture.instructions[0].text), 'the user\'s instruction is not sent to the worker');
  assert.doesNotMatch(brief, /NATIVE OUTCOME RECEIPT|canonical outcome receipt|Objective digest|Applicable criteria/);
  assert.doesNotMatch(brief, /even when the task asks for the answer alone|reportedStatus|conciseFinding/);
});

// A planner's carried files are named by its brief alone: a planner that reads the folder opens them by the paths it
// gives, so no planner turn lists them again, or their revisions.
test('a router turn has no output folder and lists no input files, on an official client or a chat', () => {
  const input = readme();
  const router = {
    version: 1 as const, requestKind: 'router' as const, attemptId: 'routing-1', taskId: 'task-1',
    assignmentId: 'routing:1', objective: 'Choose the next step.', inputArtifactIds: [input.artifactId],
    inputArtifactRevisions: { [input.artifactId]: input.revisionHash }, inputHeadings: {}, agentFolder: '.',
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  };
  assert.equal(formatTurnRequest(router, [input], 'official_client', '/workspace'), 'Choose the next step.');
  assert.equal(formatTurnRequest(router, [input], 'browser'), 'Choose the next step.');
});

// A chat worker sent a calculation followed by orchestration requirements meant for the planner can read them as its
// own and decline the step (2026-11-12). The worker is sent its step alone, so the planner's orchestration never
// reaches it; the fixture's constraints are kept.
test('a chat worker step carries none of the orchestration the user addressed to the planner', async () => {
  const capture = JSON.parse(await readFile(new URL('./fixtures/worker-orchestration-scope.json', import.meta.url),
    'utf8'));
  const request = createWorkerTurnRequest({
    ...chatWorker(capture.instructions), objective: capture.objective, constraints: capture.constraints,
  });
  const { text: sent, attachments } = await browserTurn(request, [], { tier: 'snapshot', workspaceRoot: '/workspace' });
  assert.deepEqual(attachments, []);
  assert.equal(sent, workerOpening(capture.objective) +
    "Your reply is saved as this step's result, so answer with the deliverable itself.\n\n" +
    capture.constraints.join('\n'));
});

test('a folder worker step carries none of the orchestration the user addressed to the planner', async () => {
  const capture = JSON.parse(await readFile(new URL('./fixtures/worker-orchestration-scope.json', import.meta.url),
    'utf8'));
  const request = createWorkerTurnRequest({
    ...chatWorker(capture.instructions), objective: capture.objective, constraints: capture.constraints,
    workspaceToolSessionId: 'session:A',
  });
  const output = sessionOutputFolder(request.taskFolder, 'session:A');
  assert.equal(formatTurnRequest(request, [], 'official_client', '/workspace'), workerOpening(capture.objective) +
    `${folderHandoff(output)}\n\n` +
    capture.constraints.join('\n') + '\n\n' +
    'Workspace tool binding: every workspace or job tool call for this turn must include the nonsecret selectors ' +
    'attemptId "attempt-1" and sessionId "session:A". The authenticated bridge, not these selectors, authorizes access.');
});

// A planner's step to Claude Code can name a destination outside the session output folder, such as a sibling under
// an earlier session's output tree, while only the session output folder is handed on. Rendered on a synthetic state,
// the turn says which of the two destinations is the step's result.
test('a folder worker sent a destination outside its output folder is told what is handed on', () => {
  const taskFolder = '.native-ai/tasks/2026-11-10-e94529f7';
  const objective = 'Create a new sibling package corrected-code-rev3, preserving rev2 byte-for-byte.';
  const request = createWorkerTurnRequest({
    agentFolder: '.', workspaceToolSessionId: 'session:handoff', attemptId: 'attempt:handoff',
    taskId: 'task:handoff', assignmentId: 'assignment:handoff', instructionRevision: 1, objective, taskFolder,
    instructions: [{ instructionId: 'instruction:handoff-1', revision: 1, createdAt: '2026-11-10T18:00:00.000Z',
      text: 'Make a new corrected revision of the package, preserving the original.' }],
    constraints: [CONSTRAINT], inputArtifactIds: [], inputArtifactRevisions: {},
  });
  assert.equal(formatTurnRequest(request, [], 'official_client', '/workspace'), workerOpening(objective) +
    `${folderHandoff(sessionOutputFolder(taskFolder, 'session:handoff'))}\n\n` +
    `${CONSTRAINT}\n\n` +
    'Workspace tool binding: every workspace or job tool call for this turn must include the nonsecret selectors ' +
    'attemptId "attempt:handoff" and sessionId "session:handoff". The authenticated bridge, not these ' +
    'selectors, authorizes access.');
});

// A sibling package is the step's deliverable where the step asked for it; its reply names it, and no second copy is
// asked for (owner, 2026-11-16).
test('a folder worker making a sibling package leaves it there and names it, with no copy asked for', () => {
  const objective = 'Create an exact sibling copy named corrected-code-rev5, preserving corrected-code-rev4. ' +
    'Compare every relative path, entry type and file SHA-256; report PASS or FAIL.';
  const request = createWorkerTurnRequest({
    agentFolder: '.', workspaceToolSessionId: 'session:copy', attemptId: 'attempt:copy',
    taskId: 'task:copy', assignmentId: 'assignment:copy', instructionRevision: 1, objective,
    taskFolder: '.native-ai/tasks/copy',
    instructions: [{ instructionId: 'instruction:copy', revision: 1, createdAt: '2026-11-12T00:00:00.000Z',
      text: 'Make an exact sibling copy, keep the original unchanged, and give me the result.' }],
    constraints: [CONSTRAINT], inputArtifactIds: [], inputArtifactRevisions: {},
  });
  const text = formatTurnRequest(request, [], 'official_client', '/workspace');
  assert.ok(text.includes(objective), 'the assigned destination and original-preservation requirement stay intact');
  assert.ok(text.includes(folderHandoff(sessionOutputFolder('.native-ai/tasks/copy', 'session:copy'))), text);
  assert.doesNotMatch(text, /copy here/);
  assert.ok(text.includes(CONSTRAINT));
});

// The cold-start finance task, 2026-11-16: the step built its project in the working folder, as asked, then copied it
// with a zip into its output folder because the brief asked for a handoff copy; the next step's brief listed the 58
// copied files as its inputs. The brief as that step received it asks for no copy.
test('a folder worker building a project in its working folder is asked for no copy of it', () => {
  const objective = 'Using the supplied research report, implement a production-oriented MVP of the requested bot in ' +
    'the working folder. Build the actual project, not just a design document.';
  const taskFolder = '.native-ai/tasks/2026-11-16-f704003e';
  const request = createWorkerTurnRequest({
    agentFolder: 'finance', workspaceToolSessionId: 'session:build', attemptId: 'attempt:build',
    taskId: 'task:build', assignmentId: 'assignment:build', instructionRevision: 1, objective, taskFolder,
    instructions: [{ instructionId: 'instruction:build', revision: 1, createdAt: '2026-11-16T00:00:00.000Z',
      text: 'I want to implement a bot that extract daily insights on financial market.' }],
    constraints: [CONSTRAINT], inputArtifactIds: [], inputArtifactRevisions: {},
  });
  const text = formatTurnRequest(request, [], 'official_client', '/workspace');
  assert.ok(text.includes(folderHandoff(sessionOutputFolder(taskFolder, 'session:build'))), text);
  assert.doesNotMatch(text, /copy here|put a copy|for handoff/, 'nothing asks the step to copy what it built');
});
