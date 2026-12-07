import assert from 'node:assert/strict';
import test from 'node:test';

import type { AnyCommandEnvelope, AnyReadEnvelope } from '../shared/contracts.ts';
import { createDesktopAppController } from '../renderer/controller.ts';
import { createEventRefreshScheduler } from '../renderer/controller/event-refresh-model.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';

const settle = () => new Promise((resolve) => setImmediate(resolve));

function task(taskId: string, extra: Record<string, unknown> = {}) {
  return { taskId, workspaceId: 'workspace:1', revision: 1, status: 'active', sessions: [], planning: { preferenceRevision: 1 }, ...extra };
}

function bootstrap(tasks: Array<{ taskId: string; status: string; instructionRevision: number }>, revision: number) {
  return {
    revision, workspaceId: 'workspace:1', activeTaskId: tasks[0]?.taskId,
    workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
    tasks: tasks.map((item) => ({ ...item, workspaceId: 'workspace:1', goal: item.taskId })),
  };
}

test('a task change keeps the bootstrap revision current, so the next workspace command is not stale', async () => {
  // The server's bootstrap revision covers every task summary (status and instruction revision).
  const server = { status: 'active', instructionRevision: 1 };
  const serverRevision = () => server.instructionRevision * 10
    + ({ active: 0, paused: 1, completed: 2 } as Record<string, number>)[server.status]!;
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'add_instruction') { server.instructionRevision++; return { acceptedRevision: 2 }; }
    if (request.command === 'pause_task') { server.status = 'paused'; return { acceptedRevision: 2 }; }
    if (request.command === 'create_task') return { taskId: 'task:new', acceptedRevision: 1 };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return bootstrap([{ taskId: 'task:1', ...server }], serverRevision());
    if (request.read === 'task') return task(request.params.taskId, { status: server.status });
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  const expectedCreateRevision = async () => {
    controller.newTask();
    await controller.createTask('Next goal', '.');
    return commands.findLast(({ command }) => command === 'create_task')?.expectedRevision;
  };

  await controller.addInstruction('More detail.');
  assert.equal(await expectedCreateRevision(), serverRevision());

  await controller.selectTask('task:1');
  await controller.changeTaskState('pause_task');
  assert.equal(controller.getState().bootstrap?.tasks[0]?.status, 'paused', 'the task rail shows the new status');
  assert.equal(await expectedCreateRevision(), serverRevision());

  // A background completion of the selected task arrives only as a task-scoped wake-up.
  await controller.selectTask('task:1');
  server.status = 'completed';
  const scheduler = createEventRefreshScheduler(controller);
  scheduler.request({ event: 'state_changed', cursor: 9, payload: { scope: 'task', entityId: 'task:1' } });
  await settle(); await settle();
  scheduler.dispose();
  assert.equal(controller.getState().bootstrap?.revision, serverRevision());
  assert.equal(controller.getState().bootstrap?.tasks[0]?.status, 'completed', 'the rail shows the background completion');
});

test('a slow refresh of the previous task never overwrites a newer selection, and busy spans overlapping work', async () => {
  let releaseA: (() => void) | undefined;
  let holdB: Promise<void> | undefined;
  const api = fakeApi(async (request) => {
    if (request.command === 'create_task') return { taskId: 'task:C', acceptedRevision: 2 };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request: AnyReadEnvelope) => {
    if (request.read === 'bootstrap') return bootstrap([
      { taskId: 'task:A', status: 'active', instructionRevision: 1 },
      { taskId: 'task:B', status: 'active', instructionRevision: 1 },
    ], 1);
    if (request.read === 'task') {
      if (request.params.taskId === 'task:A' && releaseA === undefined) {
        await new Promise<void>((resolve) => { releaseA = resolve; });
      }
      if (request.params.taskId === 'task:B') await holdB;
      return task(request.params.taskId);
    }
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  releaseA = () => {};
  await controller.start();
  assert.equal(controller.getState().task?.taskId, 'task:A');
  releaseA = undefined;

  const staleRefresh = controller.refresh();
  await settle();
  await controller.selectTask('task:B');
  assert.equal(controller.getState().task?.taskId, 'task:B');
  assert.equal(controller.getState().busy, true, 'the earlier refresh is still running');
  releaseA!();
  await staleRefresh;

  assert.equal(controller.getState().task?.taskId, 'task:B');
  assert.equal(controller.getState().activity?.taskId, 'task:B');
  assert.equal(controller.getState().busy, false);

  // A task created while the previous task is still refreshing stays selected.
  let releaseB!: () => void;
  holdB = new Promise<void>((resolve) => { releaseB = resolve; });
  const slowB = controller.reread('task');
  await settle();
  const created = controller.createTask('Next goal', '.');
  await settle();
  releaseB();
  await Promise.all([slowB, created]);
  assert.equal(controller.getState().task?.taskId, 'task:C');
});

test('an attempted export or deletion drops its one-use preview unless the destination was never chosen', async () => {
  const results: Record<string, unknown> = {};
  const api = fakeApi(async (request) => {
    const result = results[request.command];
    if (result instanceof Error) throw result;
    if (result === undefined) throw new Error(`unexpected command ${request.command}`);
    return result;
  }, async (request) => {
    if (request.read === 'bootstrap') return bootstrap([], 1);
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'export_preview') return { revision: 1, previewId: 'export:1', workspaceId: 'workspace:1', entries: [] };
    if (request.read === 'diagnostics_preview') return { revision: 1, previewId: 'support:1', entries: [] };
    if (request.read === 'deletion_preview') return { revision: 1, previewId: 'deletion:1', workspaceId: 'workspace:1' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  const picked = { destinationToken: 'destination:1', displayName: 'Exports' };
  const unsupported = { status: 'unsupported', operation: 'pick_export_destination', detail: 'cancelled' };

  results.pick_export_destination = unsupported;
  await controller.previewExport();
  await controller.executeExport();
  assert.ok(controller.getState().exportPreview, 'a cancelled destination leaves the preview usable');
  results.pick_export_destination = picked;
  results.execute_export = { status: 'stale', detail: 'export preview changed; review it again before exporting' };
  await controller.executeExport();
  assert.equal(controller.getState().exportPreview, undefined);
  await controller.previewExport();
  results.execute_export = new Error('disk full');
  await assert.rejects(controller.executeExport(), /disk full/u);
  assert.equal(controller.getState().exportPreview, undefined);

  results.execute_support_export = { status: 'stale', detail: 'diagnostics changed' };
  await controller.previewDiagnostics();
  await controller.executeSupportExport([]);
  assert.equal(controller.getState().diagnosticsPreview, undefined);

  results.execute_deletion = { status: 'unsupported', operation: 'execute_deletion', detail: 'no generated files' };
  await controller.previewDeletion();
  await controller.executeGeneratedFileDeletion();
  assert.ok(controller.getState().deletionPreview, 'an unsupported deletion never consumed the preview');
  results.execute_deletion = { status: 'stale', detail: 'deletion preview changed' };
  await controller.executeGeneratedFileDeletion();
  assert.equal(controller.getState().deletionPreview, undefined);
  await controller.previewDeletion();
  results.execute_deletion = { status: 'blocked', detail: 'a job is running' };
  await controller.executeApplicationRecordDeletion();
  assert.equal(controller.getState().deletionPreview, undefined);
  await controller.previewDeletion();
  results.execute_deletion = new Error('database locked');
  await assert.rejects(controller.executeGeneratedFileDeletion(), /database locked/u);
  assert.equal(controller.getState().deletionPreview, undefined);
});

test('turning remote control off sends the saved settings, never the unsaved form draft', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const saved = {
    revision: 4, enabled: true, port: 47615, ownerLogin: 'bob@example.com', tailnetHost: 'laptop.tail.ts.net',
    state: 'running', serveCommand: 'tailscale serve --bg 47615', devices: [],
  };
  const api = fakeApi(async (request) => {
    commands.push(request);
    return { acceptedRevision: 5, state: 'stopped' };
  }, async (request) => {
    if (request.read === 'remote_control') return saved;
    throw new Error(`unexpected read ${request.read}`);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.loadRemoteControl();
  await controller.turnOffRemoteControl();
  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => ({ command, expectedRevision, payload })), [{
    command: 'configure_remote_control', expectedRevision: 4,
    payload: { enabled: false, port: 47615, ownerLogin: 'bob@example.com', tailnetHost: 'laptop.tail.ts.net' },
  }]);
});

test('an approved transfer executes only the preview that matches the inputs on screen', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    return { acceptedRevision: 2, artifactId: 'artifact:copy' };
  }, async (request) => {
    if (request.read === 'bootstrap') return bootstrap([], 1);
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'workspace_transfer_preview') return {
      revision: 3, previewToken: 'transfer:1', ...request.params, sourceWorkspaceId: 'workspace:1',
      sourceRevisionHash: 'a'.repeat(64), destinationWorkspaceId: 'workspace:2', warning: 'copy',
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  await controller.previewWorkspaceTransfer('artifact:1', 'task:T1', 'working/a.md');

  await assert.rejects(controller.executeWorkspaceTransfer('artifact:1', 'task:T2', 'working/a.md'), /Preview the exact/u);
  await assert.rejects(controller.executeWorkspaceTransfer('artifact:1', 'task:T1', 'working/b.md'), /Preview the exact/u);
  await assert.rejects(controller.executeWorkspaceTransfer('artifact:2', 'task:T1', 'working/a.md'), /Preview the exact/u);
  assert.equal(commands.length, 0);
  await controller.executeWorkspaceTransfer('artifact:1', 'task:T1', 'working/a.md');
  assert.deepEqual(commands.map(({ command, payload }) => ({ command, payload })), [
    { command: 'execute_workspace_transfer', payload: { previewToken: 'transfer:1' } },
  ]);
});

test('with no task selected, start and event refreshes still load the workspace files and jobs', async () => {
  let jobStatus = 'running';
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    // Every task is completed, so bootstrap selects the workspace without an active task.
    if (request.read === 'bootstrap') return { ...bootstrap([], 1), activeTaskId: undefined };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'files') return {
      revision: 1, workspaceId: request.params.workspaceId,
      artifacts: [{ artifactId: 'artifact:1', relativePath: 'README.md', readiness: 'ready', revision: 1 }],
    };
    if (request.read === 'jobs') return {
      revision: 1, worktreeRevision: 0, availableExecutables: [], worktrees: [],
      items: [{ jobId: 'job:1', status: jobStatus, args: [], executableLabel: 'build' }],
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  assert.equal(controller.getState().task, undefined);
  assert.equal(controller.getState().files?.artifacts[0]?.artifactId, 'artifact:1');
  assert.equal(controller.getState().jobs?.items[0]?.status, 'running');

  // A workspace-scoped job finishes; with no task selected its wake-up takes the full refresh.
  jobStatus = 'succeeded';
  const scheduler = createEventRefreshScheduler(controller);
  scheduler.request({ event: 'job_changed', cursor: 3, payload: { jobId: 'job:1' } });
  await settle(); await settle();
  scheduler.dispose();
  assert.equal(controller.getState().jobs?.items[0]?.status, 'succeeded');
});

test('a printing job\'s wake-ups read its output yet leave the owner\'s error and notice, and turn no control busy',
  async () => {
    // A running job saves its output every 250 ms and each save wakes the window, so its reads are no owner operation.
    let stdout = '';
    const api = fakeApi(async (request) => {
      if (request.command === 'add_instruction') return { acceptedRevision: 2 };
      if (request.command === 'resume_task') {
        throw new Error('decide the pending dispatch confirmation before resuming this task');
      }
      throw new Error(`unexpected command ${request.command}`);
    }, async (request) => {
      if (request.read === 'bootstrap') return bootstrap([{ taskId: 'task:1', status: 'paused', instructionRevision: 1 }], 1);
      if (request.read === 'task') return task(request.params.taskId, { status: 'paused' });
      if (request.read === 'policy') return { revision: 0, policyJson: '' };
      if (request.read === 'jobs') return {
        revision: 1, worktreeRevision: 0, availableExecutables: [], worktrees: [],
        items: [{ jobId: 'job:1', status: 'running', args: [], executableLabel: 'build', stdout, stderr: '',
          outputTruncated: false }],
      };
      return emptyRead(request);
    });
    const controller = createDesktopAppController(api, sequentialIds());
    await controller.start();
    const scheduler = createEventRefreshScheduler(controller);
    let cursor = 0;
    /** The job saves each line and the window is woken for it; returns busy as each state update left it. */
    const prints = async (...lines: string[]): Promise<boolean[]> => {
      const seen: boolean[] = [];
      const stop = controller.subscribe(() => { seen.push(controller.getState().busy); });
      for (const line of lines) {
        stdout += `${line}\n`;
        scheduler.request({ event: 'job_changed', cursor: ++cursor, payload: { jobId: 'job:1' } });
        await settle(); await settle();
      }
      stop();
      return seen;
    };

    await controller.addInstruction('More detail.');
    const notice = controller.getState().notice;
    assert.ok(notice);
    let seen = await prints('compiling', 'linking');
    assert.equal(controller.getState().jobs?.items[0]?.stdout, 'compiling\nlinking\n', 'each wake-up read the output');
    assert.equal(controller.getState().notice, notice, 'the instruction\'s notice stays while the job prints');
    assert.ok(seen.length > 0 && !seen.includes(true), 'no control turns busy while the job prints');

    // The coordinator refuses Resume, and only the error says why.
    await assert.rejects(controller.changeTaskState('resume_task'), /decide the pending dispatch confirmation/u);
    const refused = controller.getState().error;
    assert.match(refused ?? '', /decide the pending dispatch confirmation/u);
    seen = await prints('testing', 'done');
    assert.equal(controller.getState().jobs?.items[0]?.stdout, 'compiling\nlinking\ntesting\ndone\n');
    assert.equal(controller.getState().error, refused, 'the refusal stays while the job prints');
    assert.ok(seen.length > 0 && !seen.includes(true));

    // With no task selected, a job's wake-up takes the full read, which leaves them as well.
    controller.newTask();
    const ready = controller.getState().notice;
    seen = await prints('again');
    assert.equal(controller.getState().jobs?.items[0]?.stdout, 'compiling\nlinking\ntesting\ndone\nagain\n');
    assert.equal(controller.getState().notice, ready);
    assert.equal(controller.getState().error, refused);
    assert.ok(seen.length > 0 && !seen.includes(true));
    scheduler.dispose();
  });

test('a slow no-task refresh never overwrites the files of a workspace selected meanwhile', async () => {
  let hold: Promise<void> | undefined;
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      ...bootstrap([], 1), activeTaskId: undefined,
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'One' }, { workspaceId: 'workspace:2', displayName: 'Two' }],
    };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'files' && request.params.workspaceId === 'workspace:1') await hold;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  let release!: () => void;
  hold = new Promise<void>((resolve) => { release = resolve; });
  const slow = controller.refresh();
  await settle(); await settle();
  await controller.selectWorkspace('workspace:2');
  release();
  await slow;
  assert.equal(controller.getState().files?.workspaceId, 'workspace:2');
});

test('a task refresh keeps the older activity pages already loaded and their paging cursor', async () => {
  const entry = (eventId: string) => ({ eventId, source: 'coordinator', type: 'state_changed', receivedAt: eventId });
  let newest = [entry('e3'), entry('e2')];
  const api = fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return bootstrap([{ taskId: 'task:1', status: 'active', instructionRevision: 1 }], 1);
    if (request.read === 'task') return task(request.params.taskId);
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'activity') return request.params.before === 'cursor:older'
      ? { revision: 1, taskId: 'task:1', entries: [entry('e1')], hasMore: false }
      : { revision: 1, taskId: 'task:1', entries: newest, hasMore: true, nextCursor: 'cursor:older' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();
  await controller.loadMoreActivity();
  assert.deepEqual(controller.getState().activity?.entries.map(({ eventId }) => eventId), ['e3', 'e2', 'e1']);

  newest = [entry('e4'), entry('e3')];
  await controller.reread('task');
  const activity = controller.getState().activity;
  assert.deepEqual(activity?.entries.map(({ eventId }) => eventId), ['e4', 'e3', 'e2', 'e1']);
  assert.equal(activity?.hasMore, false, 'the oldest loaded page still says nothing older remains');
  assert.equal(activity?.nextCursor, undefined);

  // More than a page of new events leaves no overlap: the fresh page replaces the rest rather than hide a gap.
  newest = [entry('e6'), entry('e5')];
  await controller.reread('task');
  assert.deepEqual(controller.getState().activity?.entries.map(({ eventId }) => eventId), ['e6', 'e5']);
  assert.equal(controller.getState().activity?.nextCursor, 'cursor:older');
});
