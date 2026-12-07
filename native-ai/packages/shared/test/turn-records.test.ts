import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Artifact, Attempt, createWorkerTurnRequest, Outcome, parse, RouterTurnRequest, SchemaError, WorkerTurnRequest,
} from '../src/index.ts';

const at = '2026-10-13T00:00:00.000Z';
/** Two file revisions, each a SHA-256 digest. */
const [R1, R2] = ['a'.repeat(64), 'b'.repeat(64)];
const target = {
  targetId: 'surface#high', surfaceId: 'surface',
  key: { providerId: 'p', accountBindingId: 'a', nativeModeId: 'm', modelId: 'x', effortId: 'high' },
};
const request = createWorkerTurnRequest({
  agentFolder: '.',
  attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'write it',
  inputArtifactIds: ['input'], instructions: [{ instructionId: 'i', revision: 1, text: 'do it',
    createdAt: '2026-11-04T00:00:00.000Z' }],
  inputArtifactRevisions: { input: R1 },
  taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
});
const attempt = {
  attemptId: 'attempt', request, taskId: 'task', sessionId: 'session', transport: 'fake', capacityPoolId: 'pool',
  state: { delivery: 'submitted', turn: 'running', artifact: 'pending' }, preparedAt: at, sendStartedAt: at,
  updatedAt: at, policyRevision: 0, deliveryFingerprint: 'f', resultArtifactIds: [],
};
test('a worker attempt holds its exact request and input revisions, and marks its send', () => {
  assert.deepEqual(parse(Attempt, attempt, 'attempt').request, request);
  assert.throws(() => parse(Attempt, { ...attempt, attemptId: 'other' }, 'attempt'),
    { message: 'attempt.request must name this turn\'s attemptId and taskId' });
  assert.throws(() => parse(Attempt, { ...attempt, requiredGrantRevisions: { grant: 1 } }, 'attempt'),
    { message: 'attempt.requiredGrantRevisions is not recognized' }, 'a turn pins no grant revision');
  assert.throws(() => parse(Attempt, { ...attempt, instructionRevision: 1 }, 'attempt'),
    { message: 'attempt.instructionRevision is not recognized' }, 'its request holds its instruction revision');
  assert.throws(() => parse(Attempt, { ...attempt, sendStartedAt: undefined }, 'attempt'),
    { message: 'attempt.sendStartedAt must be absent while delivery is prepared, and present once the turn was '
      + 'submitted' });
});

test('a worker request carries every instruction up to its revision, oldest first', () => {
  const [first, second, third] = [
    { instructionId: 'i1', revision: 1, text: 'the goal', createdAt: '2026-11-03T09:00:00.000Z' },
    { instructionId: 'i2', revision: 2, text: 'narrow it', createdAt: '2026-11-03T17:30:00.000Z' },
    { instructionId: 'i3', revision: 3, text: 'the latest', createdAt: '2026-11-04T08:15:00.000Z' },
  ];
  const at = (instructionRevision: number, instructions: Array<typeof first>) => createWorkerTurnRequest({
    agentFolder: '.',
    attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision, objective: 'write it',
    inputArtifactIds: [], instructions, inputArtifactRevisions: {},
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  });
  const three = at(3, [first!, second!, third!]);
  assert.deepEqual(parse(WorkerTurnRequest, three, 'request').instructions, [first, second, third]);
  // The folder where task.md and plan.md are, which a turn with no output path has no other way to know.
  const { taskFolder: _folder, ...unplaced } = three;
  assert.throws(() => parse(WorkerTurnRequest, unplaced, 'request'), { message: 'request.taskFolder is required' });
  assert.throws(() => parse(WorkerTurnRequest, at(3, [second!, first!, third!]), 'request'),
    { message: 'request.instructions must be ordered oldest first' });
  assert.throws(() => parse(WorkerTurnRequest, at(3, [first!, second!]), 'request'),
    { message: 'request.instructions must end with the instruction at instructionRevision' });
  assert.throws(() => parse(WorkerTurnRequest, at(3, []), 'request'),
    { message: 'request.instructions must not be empty' });
  for (const field of ['goal', 'currentInstruction']) {
    assert.throws(() => parse(WorkerTurnRequest, { ...three, [field]: 'x' }, 'request'),
      { message: `request.${field} is not recognized` });
  }
  const router = {
    version: 1, requestKind: 'router', attemptId: 'a', taskId: 'task', assignmentId: 'routing:run', objective: 'brief',
    inputArtifactIds: [], inputArtifactRevisions: {}, inputHeadings: {}, agentFolder: '.', taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  };
  assert.equal(parse(RouterTurnRequest, router, 'request').objective, 'brief');
  // The headings its files follow the brief under, which its one builder sets from the brief.
  const { inputHeadings: _headings, ...unheaded } = router;
  assert.throws(() => parse(RouterTurnRequest, unheaded, 'request'), { message: 'request.inputHeadings is required' });
  assert.throws(() => parse(RouterTurnRequest, { ...router, goal: 'the goal' }, 'request'),
    { message: 'request.goal is not recognized' }, 'no request carries a copy of the goal');
});

// A chat worker is shown the day each instruction was given, so the request keeps it with the instruction's words;
// a request without that day is refused.
test('a worker request keeps the day each instruction was given, and one without it is refused', () => {
  const first = { instructionId: 'i1', revision: 1, text: 'the goal', createdAt: '2026-11-03T09:00:00.000Z' };
  const latest = { instructionId: 'i2', revision: 2, text: 'the latest', createdAt: '2026-11-04T08:15:00.000Z' };
  const at = (instructions: object[]) => ({ ...request, instructionRevision: 2, instructions });
  assert.deepEqual(parse(WorkerTurnRequest, at([first, latest]), 'request').instructions.map(({ createdAt }) =>
    createdAt), [first.createdAt, latest.createdAt]);
  const { createdAt: _day, ...undated } = latest;
  assert.throws(() => parse(WorkerTurnRequest, at([first, undated]), 'request'),
    { message: 'request.instructions[1].createdAt is required' });
});

test('a worker request pins a revision for each input it names and for no other file', () => {
  const drifts: Record<string, string>[] = [{ input: R1, other: R2 }, {}];
  for (const inputArtifactRevisions of drifts) {
    const drifted = createWorkerTurnRequest({
      agentFolder: '.',
      attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'write it',
      inputArtifactIds: ['input'], instructions: [{ instructionId: 'i', revision: 1, text: 'do it',
        createdAt: '2026-11-04T00:00:00.000Z' }], inputArtifactRevisions,
      taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
    });
    assert.throws(() => parse(WorkerTurnRequest, drifted, 'request'), (error) => error instanceof SchemaError &&
      error.path === 'request.inputArtifactRevisions' &&
      error.message === 'request.inputArtifactRevisions must name exactly the inputArtifactIds');
  }
  assert.equal(parse(WorkerTurnRequest, request, 'request').inputArtifactRevisions.input, R1);
});

test('a worker request pins each input to its file\'s SHA-256 digest, the one revision rule', () => {
  const pinned = (revision: string) => createWorkerTurnRequest({
    agentFolder: '.',
    attemptId: 'attempt', taskId: 'task', assignmentId: 'assignment', instructionRevision: 1, objective: 'write it',
    inputArtifactIds: ['input'], instructions: [{ instructionId: 'i', revision: 1, text: 'do it',
      createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactRevisions: { input: revision },
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
  });
  for (const revision of ['r1', `sha256:${R1}`, R1.toUpperCase()]) {
    assert.throws(() => parse(WorkerTurnRequest, pinned(revision), 'request'),
      { message: 'request.inputArtifactRevisions.input must be a SHA-256 hex digest' }, revision);
  }
  assert.equal(parse(WorkerTurnRequest, pinned(R1), 'request').inputArtifactRevisions.input, R1);
});

test('a worker turn keeps its assignment, objective and input revisions once, in its request, and no target', () => {
  const copies = { assignmentId: 'assignment', purpose: 'write it', inputArtifactRevisions: { input: R1 }, target };
  for (const [field, value] of Object.entries(copies)) {
    assert.throws(() => parse(Attempt, { ...attempt, [field]: value }, 'attempt'),
      { message: `attempt.${field} is not recognized` }, 'its session holds its target');
  }
});

test('an outcome keeps candidate evidence and only a recognized native failure classification', () => {
  const outcome = {
    outcomeId: 'o', assignmentId: 'assignment', attemptId: 'attempt', instructionRevision: 1,
    reportedStatus: 'candidate_ready', conciseFinding: 'The native reply is available for review.',
    artifactIds: ['reply'], observedAt: at, disposition: 'incorporated',
  };
  assert.deepEqual(parse(Outcome, outcome, 'outcome'), outcome);
  for (const failureClassification of ['safety_refusal', 'authentication']) {
    const failure = { ...outcome, reportedStatus: 'blocked', failureClassification };
    assert.deepEqual(parse(Outcome, failure, 'outcome'), failure);
  }
  assert.throws(() => parse(Outcome, { ...outcome, failureClassification: 'made_up' }, 'outcome'), SchemaError);
});

test('a file artifact names a safe relative path and, once ready, a bare SHA-256 revision', () => {
  const file = {
    artifactId: 'a', readiness: 'ready', workspaceId: 'w', relativePath: 'working/out.md',
    revisionHash: 'a'.repeat(64), provenance: 'native_write', accessMethod: 'live', sourceTimestamp: at,
  };
  assert.deepEqual(parse(Artifact, file, 'artifact'), file);
  for (const relativePath of ['../out.md', 'working/./out.md', 'C:out.md', 'working\\out.md', 'working//out.md']) {
    assert.throws(() => parse(Artifact, { ...file, relativePath }, 'artifact'),
      { message: 'artifact.relativePath must be a safe relative path' }, relativePath);
  }
  for (const revisionHash of [`sha256:${'a'.repeat(64)}`, 'A'.repeat(64), 'a'.repeat(63)]) {
    assert.throws(() => parse(Artifact, { ...file, revisionHash }, 'artifact'),
      { message: 'artifact.revisionHash must be a SHA-256 hex digest' }, revisionHash);
  }
  assert.throws(() => parse(Artifact, { ...file, revisionHash: undefined }, 'artifact'),
    { message: 'artifact.revisionHash is required, with sourceTimestamp, once the file is ready' });
});
