import assert from 'node:assert/strict';
import test from 'node:test';

import type { AnyCommandEnvelope, AnyReadEnvelope, ApprovalSummary } from '../shared/contracts.ts';
import { createDesktopAppController } from '../renderer/controller.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';

const approval = (approvalId: string, taskId: string, revision: number): ApprovalSummary => ({
  approvalId, taskId, summary: `Save ${approvalId}`, decision: 'pending',
  revision, actionDigest: `${approvalId}-digest`,
});

const BOOTSTRAP = {
  revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
  workspaces: [{ workspaceId: 'workspace:1', displayName: 'Studio' }],
  tasks: ['task:1', 'task:2'].map((taskId) => ({ taskId, workspaceId: 'workspace:1', goal: taskId, status: 'active',
    instructionRevision: 1, folder: '.native-ai/tasks/2026-10-16-0a1b2c3d',
    attention: [{ kind: 'approval', count: 1 }], stopping: false })),
  sessions: [],
};

/**
 * Main checks a decision against its own task's approvals, by the revision of that task's read; every task's approvals
 * read together carry another revision.
 */
function world() {
  const items = { 'task:1': [approval('approval:1', 'task:1', 4)], 'task:2': [approval('approval:2', 'task:2', 7)] };
  const reads: AnyReadEnvelope[] = [];
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    return { acceptedRevision: 2 };
  }, async (request) => {
    reads.push(request);
    if (request.read === 'bootstrap') return BOOTSTRAP;
    if (request.read === 'task') {
      return { revision: 1, taskId: request.params.taskId, workspaceId: 'workspace:1', goal: 'Goal', status: 'active',
        sessions: [] };
    }
    if (request.read === 'approvals') {
      const taskId = (request.params as { taskId?: string }).taskId as keyof typeof items | undefined;
      return taskId ? { revision: taskId === 'task:1' ? 11 : 22, items: items[taskId] }
        : { revision: 99, items: [...items['task:1'], ...items['task:2']] };
    }
    return emptyRead(request);
  });
  return { api, items, reads, commands };
}

test('every screen reads the approvals of every task at once, and keeps them with no task open', async () => {
  const { api, reads } = world();
  const controller = createDesktopAppController(api, sequentialIds(), 'remote');
  await controller.start();
  assert.deepEqual(controller.getState().approvals?.items.map(({ approvalId }) => approvalId),
    ['approval:1', 'approval:2'], 'the open task\'s and another task\'s approvals');
  assert.deepEqual(reads.filter(({ read }) => read === 'approvals').map(({ params }) => params), [{}],
    'one read of every task\'s approvals, none of the open task alone');
  controller.newTask();
  assert.equal(controller.getState().approvals?.items.length, 2, 'a new task leaves every approval in view');
  await controller.refresh();
  assert.equal(controller.getState().approvals?.items.length, 2, 'a refresh with no task open reads them again');
});

test('a decision names its approval\'s own task with that task\'s revision, with or without a task open', async () => {
  const { api, commands } = world();
  const controller = createDesktopAppController(api, sequentialIds(), 'remote');
  await controller.start();
  assert.equal(controller.getState().task?.taskId, 'task:1', 'another task is open');
  await controller.decideApproval('approval:2', 'allow_once');
  controller.newTask();
  await controller.decideApproval('approval:2', 'allow_once');
  const sent = ['decide_approval', 22, { taskId: 'task:2', approvalId: 'approval:2', choice: 'allow_once',
    approvalRevision: 7, actionDigest: 'approval:2-digest' }];
  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => [command, expectedRevision, payload]),
    [sent, sent], 'the same decision whichever task is open, and with none');
  assert.equal(controller.getState().error, undefined);
});

test('a decision is refused unsent when its task\'s approvals changed since the screen showed them', async () => {
  const { api, items, commands, reads } = world();
  const controller = createDesktopAppController(api, sequentialIds(), 'remote');
  await controller.start();
  // Another approval arrives in the task after the screen read them, so the owner decided on an older picture.
  items['task:2'] = [items['task:2'][0]!, approval('approval:3', 'task:2', 1)];
  const before = reads.length;
  await assert.rejects(controller.decideApproval('approval:2', 'allow_once'), /changed/);
  assert.deepEqual(commands, [], 'nothing is sent');
  assert.match(controller.getState().error ?? '', /changed since/);
  assert.deepEqual(controller.getState().approvals?.items.map(({ approvalId }) => approvalId),
    ['approval:1', 'approval:2', 'approval:3'], 'the approvals are read again for the owner to review');
  assert.ok(reads.slice(before).some(({ read, params }) => read === 'approvals'
    && (params as { taskId?: string }).taskId === undefined));
});

test('a decision is refused unsent when an approval the screen showed changed in place, under its same id',
  async () => {
    for (const change of ['decided', 'revised'] as const) {
      const { api, items, commands } = world();
      items['task:2'] = [items['task:2'][0]!, approval('approval:3', 'task:2', 1)];
      const controller = createDesktopAppController(api, sequentialIds(), 'remote');
      await controller.start();
      // The same two approvals, one of them since decided elsewhere or asked again at a new revision.
      const [shown, other] = items['task:2'];
      const changed = change === 'decided' ? { ...other!, decision: 'approved' } as const
        : { ...other!, revision: 2, actionDigest: 'approval:3-digest-2' };
      items['task:2'] = [shown!, changed];
      await assert.rejects(controller.decideApproval('approval:2', 'allow_once'), /changed/, change);
      assert.deepEqual(commands, [], `nothing is sent once another approval was ${change}`);
    }
  });
