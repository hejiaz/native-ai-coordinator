import assert from 'node:assert/strict';
import test from 'node:test';

import { createDefaultPolicy } from '@native-ai/policy/policy';

import { clockTime } from '../renderer/format.ts';
import { canSendInstruction, readPolicy, stopLine, threadContext } from '../renderer/views/task/conversation-model.ts';

test('readPolicy returns the exact validated policy for a well-formed, non-default draft', () => {
  // A non-default field distinguishes a genuine parse from a silent fall-back to the default policy: the
  // default has router.reuse_session === true, so a parsed `false` proves the draft itself was read.
  const custom = structuredClone(createDefaultPolicy());
  custom.router.reuse_session = false;
  const parsed = readPolicy(JSON.stringify(custom));
  assert.equal(parsed.router.reuse_session, false);
  // JSON round-trip normalizes the prototype (validatePolicy returns null-prototype records) so the deep
  // comparison is by value: every other field must still match the supplied draft, not the default.
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), custom);
});

test('readPolicy falls back to the default policy for malformed or policy-invalid drafts', () => {
  const fallback = createDefaultPolicy();
  assert.deepEqual(readPolicy('{ not json'), fallback); // unparseable JSON
  assert.deepEqual(readPolicy(''), fallback); // empty draft
  assert.deepEqual(readPolicy('null'), fallback); // parses to null, fails policy validation
  assert.deepEqual(readPolicy('{}'), fallback); // parses but is not a complete policy
});

test('an instruction can be sent only with text, while idle, to a task that has not been stopped', () => {
  const task = (status: string) => ({ status }) as never;
  assert.equal(canSendInstruction({ busy: false, task: task('active') }, 'More detail.'), true);
  assert.equal(canSendInstruction({ busy: false, task: task('paused') }, 'More detail.'), true);
  assert.equal(canSendInstruction({ busy: true, task: task('active') }, 'More detail.'), false);
  assert.equal(canSendInstruction({ busy: false, task: task('active') }, '  \n '), false);
  assert.equal(canSendInstruction({ busy: false, task: task('stopped') }, 'More detail.'), false);
});

test('the stop line says when the owner stopped the task and how many queued steps the stop cancelled', () => {
  const at = '2026-09-20T18:05:00.000Z';
  const task = (status: string, phase: string, stop: { stoppedAt?: string; queuedStepsCancelled?: number } = {}) =>
    ({ status, progress: { summary: { phase } }, ...stop }) as never;
  const kept = 'Files made so far are kept.';
  assert.equal(stopLine(task('stopped', 'stopped', { stoppedAt: at, queuedStepsCancelled: 1 })),
    `You stopped the task at ${clockTime(at)}. 1 queued step was cancelled. ${kept}`);
  assert.equal(stopLine(task('stopped', 'stopping', { stoppedAt: at, queuedStepsCancelled: 2 })),
    `You stopped the task at ${clockTime(at)}. 2 queued steps were cancelled. ${kept}`);
  assert.equal(stopLine(task('stopped', 'stopped', { stoppedAt: at, queuedStepsCancelled: 0 })),
    `You stopped the task at ${clockTime(at)}. ${kept}`, 'a stop that cancelled none says nothing of it');
  assert.equal(stopLine(task('active', 'stopping')), `You stopped the task. ${kept}`,
    'a stop asked of a running task\'s turns has no stop time');
  assert.equal(stopLine(task('active', 'working')), undefined);
  assert.equal(stopLine(task('paused', 'paused')), undefined);
});

// A finished task's final file is its result (owner, 2026-12-02): the thread shows it by its own name, though four more
// files share its folder and show as that folder.
test('the thread shows a finish\'s final file by its own name beside its folder\'s other files', () => {
  const output = (artifactId: string, label: string) => ({
    artifactId, label, revisionHash: null, readiness: 'ready', producerSessionId: 'session:a',
    producerAssignmentId: 'assignment:a', userSupplied: false, at: null,
  });
  const task = {
    sessions: [], planning: {}, status: 'completed', progress: { summary: { phase: 'completed' } },
    team: { members: [], outputs: [
      output('final', 'house/report.md'), output('a', 'house/a.md'), output('b', 'house/b.md'),
      output('c', 'house/c.md'), output('d', 'house/d.md'),
    ], handoffs: [] },
    conversation: [{ kind: 'completion', id: 'event:finish', timestamp: '2026-12-02T00:00:00.000Z', replies: [],
      files: ['final'], artifactIds: [], limitations: [] }],
  } as unknown as Parameters<typeof threadContext>[0];
  const { files } = threadContext(task, undefined);
  assert.equal(files.get('final')?.name, 'report.md');
  assert.equal(files.get('a')?.name, 'house/');
});
