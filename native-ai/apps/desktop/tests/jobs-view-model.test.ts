import assert from 'node:assert/strict';
import test from 'node:test';
import type { DesktopAppState } from '../renderer/controller.ts';
import {
  isolatableAssignments,
  jobCancelable,
  parseJobArguments,
  worktreeIntegratable,
  worktreeRemovable,
} from '../renderer/jobs-view-model.ts';

type Task = DesktopAppState['task'];
type WorkItem = NonNullable<Task>['progress']['workItems'][number];
type Worktree = NonNullable<DesktopAppState['jobs']>['worktrees'][number];
type Executable = NonNullable<DesktopAppState['jobs']>['availableExecutables'][number];

function workItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    assignmentId: 'assignment:one', objective: 'obj',
    lifecycle: {
      delivery: 'pending', turn: 'idle', artifact: 'none',
      assignment: 'queued', cancellation: 'none',
    },
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// isolatableAssignments only reads `task?.progress.workItems`; wrap fully-typed work items in the
// minimal task container the function actually consumes.
function taskWith(workItems: WorkItem[]): Task {
  return { progress: { workItems } } as unknown as Task;
}

function worktree(overrides: Partial<Worktree> = {}): Worktree {
  return { worktreeId: 'wt:one', assignmentId: 'assignment:one', baselineCommit: 'HEAD', state: 'active', ...overrides };
}

function ids(items: WorkItem[]): string[] {
  return items.map((item) => item.assignmentId);
}

test('offers a queued pre-session assignment with no session and no live worktree', () => {
  const item = workItem({ assignmentId: 'assignment:free' });
  assert.deepEqual(ids(isolatableAssignments(taskWith([item]), [])), ['assignment:free']);
});

test('never offers an assignment that already has a native session (source is work items, not session assignments)', () => {
  const item = workItem({ assignmentId: 'assignment:live', sessionId: 'session:x' });
  assert.deepEqual(isolatableAssignments(taskWith([item]), []), []);
});

test('never offers a queued assignment already bound to a live worktree', () => {
  const item = workItem({ assignmentId: 'assignment:bound' });
  const bound = worktree({ assignmentId: 'assignment:bound', state: 'active' });
  assert.deepEqual(isolatableAssignments(taskWith([item]), [bound]), []);
});

test('still offers an assignment whose only worktree was removed', () => {
  const item = workItem({ assignmentId: 'assignment:reusable' });
  const removed = worktree({ assignmentId: 'assignment:reusable', state: 'removed' });
  assert.deepEqual(ids(isolatableAssignments(taskWith([item]), [removed])), ['assignment:reusable']);
});

test('never offers a non-queued assignment', () => {
  const item = workItem({
    assignmentId: 'assignment:dispatched',
    lifecycle: { ...workItem().lifecycle, assignment: 'dispatched' },
  });
  assert.deepEqual(isolatableAssignments(taskWith([item]), []), []);
});

test('returns empty when there is no task', () => {
  assert.deepEqual(isolatableAssignments(undefined, []), []);
});

test('parseJobArguments splits non-empty lines only for arg-taking executables', () => {
  const argTaking: Executable = { executableId: 'exec:one', label: 'One', allowUserArgs: true };
  const fixed: Executable = { executableId: 'exec:two', label: 'Two', allowUserArgs: false };
  assert.deepEqual(parseJobArguments(argTaking, 'a\n\nb\n'), ['a', 'b']);
  assert.deepEqual(parseJobArguments(fixed, 'a\nb'), []);
  assert.deepEqual(parseJobArguments(undefined, 'a\nb'), []);
});

test('jobCancelable only while starting or running', () => {
  assert.equal(jobCancelable('starting'), true);
  assert.equal(jobCancelable('running'), true);
  assert.equal(jobCancelable('completed'), false);
  assert.equal(jobCancelable('failed'), false);
});

test('worktreeIntegratable only while active', () => {
  assert.equal(worktreeIntegratable('active'), true);
  assert.equal(worktreeIntegratable('integrated'), false);
  assert.equal(worktreeIntegratable('removing'), false);
  assert.equal(worktreeIntegratable('removed'), false);
});

test('worktreeRemovable while the copy is on disk and neither being merged nor already being removed', () => {
  assert.equal(worktreeRemovable('active'), true);
  assert.equal(worktreeRemovable('integrated'), true);
  assert.equal(worktreeRemovable('cleanup_blocked'), true);
  assert.equal(worktreeRemovable('integrating'), false);
  assert.equal(worktreeRemovable('removing'), false);
  assert.equal(worktreeRemovable('removed'), false);
});
