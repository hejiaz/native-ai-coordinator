// The owner's task commands, end to end through the desktop runtime and the development fake provider: each is checked
// once, by the coordinator, against the fact it changes. Background work keeps rewriting the task's record (every send
// charges its turn budget), so a command carrying that record's revision would fail exactly when the task is busiest.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { FakeDevelopmentAdapter } from '../main/development/fake-provider.ts';
import type { ReadResults } from '../shared/contracts.ts';

async function fakeRuntime(t: TestContext, name: string) {
  const userDataDir = await mkdtemp(join(tmpdir(), `native-ai-${name}-data-`));
  const workspaceRoot = await mkdtemp(join(tmpdir(), `native-ai-${name}-workspace-`));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:fake', absolutePath: workspaceRoot,
    displayName: 'Fake workspace', expectedRevision: 0,
  });
  let reads = 0;
  const readTask = (taskId: string) => runtime.facade.read({
    requestId: `request:task:${reads++}`, read: 'task', params: { taskId },
  }) as Promise<ReadResults['task']>;
  const createTask = async () => {
    const bootstrap = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} });
    return await runtime.facade.command({
      requestId: 'request:create', command: 'create_task', expectedRevision: bootstrap.revision,
      payload: { workspaceId: 'workspace:fake', goal: 'Create a fake offline result', agentFolder: '.' },
    }) as { taskId: string };
  };
  /** The task record's own revision, as the coordinator's database holds it now. */
  const controlRevision = (taskId: string) => {
    const raw = new DatabaseSync(join(userDataDir, 'coordinator.sqlite'), { readOnly: true });
    try {
      return (raw.prepare('SELECT control_revision FROM tasks WHERE task_id=?').get(taskId) as
        { control_revision: number }).control_revision;
    } finally {
      raw.close();
    }
  };
  return { runtime, readTask, createTask, controlRevision };
}

const instructions = (task: ReadResults['task']) =>
  task.conversation.flatMap((item) => item.kind === 'user_instruction' ? [item.text] : []);

/** Reads until `done` holds of the read, a bounded number of times, and returns the last read. */
async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let attempt = 0; attempt < 100 && !done(value); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    value = await read();
  }
  return value;
}

/** A command's outcome, kept as a value so a refusal is reported where the test checks it. */
const settle = (sent: Promise<unknown>) =>
  sent.then(() => 'taken', (error: unknown) => error instanceof Error ? error.message : String(error));

test('Add instruction and Pause, sent with the task as read before its worker\'s send began, are taken while that '
  + 'send runs; Resume is taken with that read too, and only a newer instruction makes it stale', async (t) => {
  const { runtime, readTask, createTask, controlRevision } = await fakeRuntime(t, 'busy-task');
  // The owner's read, while the planner's turn is collected: before the worker's send charges the task's budget.
  let seen: ReadResults['task'] | undefined;
  let sending: ReadResults['task'] | undefined;
  const recordRevisions: number[] = [];
  const outcomes: Array<Promise<string>> = [];
  const collect = FakeDevelopmentAdapter.prototype.collect;
  t.mock.method(FakeDevelopmentAdapter.prototype, 'collect', async function (
    this: FakeDevelopmentAdapter, ...args: Parameters<typeof collect>
  ) {
    const { request } = args[1];
    if (request.requestKind === 'router' && !seen) {
      seen = await readTask(request.taskId);
      recordRevisions.push(controlRevision(request.taskId));
    }
    return collect.apply(this, args);
  });
  const submit = FakeDevelopmentAdapter.prototype.submit;
  t.mock.method(FakeDevelopmentAdapter.prototype, 'submit', async function (
    this: FakeDevelopmentAdapter, ...args: Parameters<typeof submit>
  ) {
    const { request } = args[1];
    if (request.requestKind === 'worker' && seen && !sending) {
      // The worker's send has begun, so its turn is charged to the task; the owner acts on what they read before.
      const { taskId } = request;
      sending = await readTask(taskId);
      recordRevisions.push(controlRevision(taskId));
      const command = (requestId: string, name: 'add_instruction' | 'pause_task', payload: object) =>
        runtime.facade.command({ requestId, command: name, expectedRevision: seen!.revision, payload } as never);
      outcomes.push(settle(command('request:add', 'add_instruction', { taskId, text: 'Also name the source.' })));
      await eventually(() => readTask(taskId), (task) => instructions(task).length === 2);
      outcomes.push(settle(command('request:pause', 'pause_task', { taskId })));
      await eventually(() => readTask(taskId), (task) => task.status === 'paused');
    }
    return submit.apply(this, args);
  });

  const { taskId } = await createTask();
  assert.ok(seen && sending, 'the owner read the task, and its worker\'s send began');
  assert.ok(recordRevisions[1]! > recordRevisions[0]!, 'background work rewrote the task\'s record after the owner read it');
  assert.deepEqual(await Promise.all(outcomes), ['taken', 'taken'],
    'the instruction and the pause are taken while the worker\'s send runs');
  const paused = await readTask(taskId);
  assert.equal(paused.status, 'paused');
  assert.deepEqual(instructions(paused), ['Create a fake offline result', 'Also name the source.']);

  assert.equal(await settle(runtime.facade.command({
    requestId: 'request:resume', command: 'resume_task', expectedRevision: seen.revision, payload: { taskId },
  })), 'taken', 'Resume is not refused for what background work or the owner\'s own instruction wrote');
  assert.notEqual((await readTask(taskId)).status, 'paused');

  await assert.rejects(runtime.facade.command({
    requestId: 'request:add-stale', command: 'add_instruction', expectedRevision: seen.revision,
    payload: { taskId, text: 'Written before the last instruction.' },
  }), /instruction revision conflict/, 'an instruction sent with a read older than the last instruction is stale');
  assert.equal(instructions(await readTask(taskId)).length, 2, 'and adds nothing');
});

test('Replace is checked against the session it replaces, not against the task\'s record', async (t) => {
  const { runtime, readTask, createTask } = await fakeRuntime(t, 'replace-session');
  const { taskId } = await createTask();
  const task = await readTask(taskId);
  const worker = task.sessions[0];
  const report = worker?.assignments[0]?.artifacts[0];
  assert.ok(worker?.replacementSupported && report, 'the finished worker\'s session can be replaced from its report');
  const replace = (requestId: string, expectedRevision: number) => runtime.facade.command({
    requestId, command: 'replace_session', expectedRevision,
    payload: {
      taskId, sessionId: worker.sessionId, text: 'Start again from the report.', artifactIds: [report.artifactId],
    },
  });

  await assert.rejects(replace('request:replace-stale', worker.revision - 1), /session revision conflict/,
    'a replacement sent with the session as it was before its last change is refused');
  assert.equal(instructions(await readTask(taskId)).length, 1, 'and records nothing');
  assert.ok('acceptedRevision' in await replace('request:replace', worker.revision),
    'a replacement sent with the session as it is now is taken, whatever the task\'s record went through');
  assert.ok(instructions(await readTask(taskId)).at(-1)?.startsWith(`Replace native session ${worker.sessionId}`),
    'the replacement is the task\'s newest instruction');
});
