// A task's memory: every instruction the user sent reaches each brief, a new router chat's included, and each worker
// turn, and the planner's latest plan reaches the brief once a later instruction made it stale; task.md and plan.md in
// the task's folder render them.

import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { renderFullBrief } from '@native-ai/routing';
import { type ModelNotes, type WorkerTurnRequest } from '@native-ai/shared';
import { taskFolder } from '@native-ai/workspace';

import { CoordinatorService, RouterTurnLostError, type CoordinatorRouter } from '../src/index.ts';
import { writeFolderList, writeModelProfiles } from '../src/routing/task-memory.ts';
import {
  askUserDecision, sendDecision, FakeClock, FakeEndpoint, finishDecision, policy, SequentialIds, TARGET, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const NOTES: ModelNotes = { version: 3, plannerInstructions: '', plans: {}, modes: [], vendors: [], models: [] };
const PLAN = '## Understanding\nA weekly summary for the team.\n## Next\nAsk which region.';

async function memoryService(t: TestContext, name: string, router: CoordinatorRouter) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint }, router,
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: name,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { database, endpoint, service, workspaceDir };
}

test('the brief after a lost router turn carries every instruction and the last executed plan, never a refused one',
  async (t) => {
    const briefs: string[] = [];
    let calls = 0;
    const router: CoordinatorRouter = {
      decide: async (input) => {
        calls++;
        if (calls === 1) return { ...askUserDecision('Which region?'), plan: PLAN };
        // A decision the guard refuses: its plan was never acted on.
        if (calls === 2) {
          return { ...sendDecision({
            kind: 'create_assignment', targetId: 'target:none', objective: 'Summarise.', artifactIds: [],
          }, input), plan: 'REFUSED PLAN' };
        }
        if (calls === 3) throw new RouterTurnLostError('native router turn lost: session tab is gone; never resent');
        briefs.push(renderFullBrief(input, NOTES).text);
        return finishDecision({ answer: 'A summary for Europe.' });
      },
    };
    const { database, service } = await memoryService(t, 'memory-lost-turn', router);
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
    });
    await service.runUntilIdle();
    assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the planner asked the user');
    await service.addInstruction(task.taskId, 'Europe only.', 1);
    await service.runUntilIdle();

    assert.equal(calls, 4);
    const [brief] = briefs;
    assert.match(brief!,
      /\n- Instruction 1 \([^)]+\): Write the weekly summary\.\n- Instruction 2 \([^)]+\): Europe only\.\n/);
    assert.ok(brief!.includes(`\n\nPLAN (yours, written before the latest instruction):\n${PLAN}\n\n`), brief);
    assert.doesNotMatch(brief!, /REFUSED PLAN/);
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

test('a worker turn composed at instruction 3 sends instructions 1 to 3, never a later one, under a digest of them',
  async (t) => {
    let dispatched = false;
    const router: CoordinatorRouter = {
      decide: async (input) => {
        if (dispatched || input.instructions.length !== 3) return finishDecision({ answer: 'With a chart.' });
        dispatched = true;
        return sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Draft the summary.', artifactIds: [],
        }, input);
      },
    };
    const { database, endpoint, service } = await memoryService(t, 'memory-worker-turn', router);
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
    });
    await service.addInstruction(task.taskId, 'Europe only.', 1);
    await service.addInstruction(task.taskId, 'Keep it under a page.', 2);
    // A fourth instruction arrives while the worker's chat opens, after its assignment was made under the third.
    const create = endpoint.create.bind(endpoint);
    endpoint.create = async () => {
      if (endpoint.createCalls === 0) await service.addInstruction(task.taskId, 'Add a chart.', 3);
      return create();
    };
    const composed: WorkerTurnRequest[] = [];
    const reserve = database.reserveDispatch.bind(database);
    database.reserveDispatch = async (reservation) => {
      composed.push(structuredClone(reservation.attempt.request));
      return reserve(reservation);
    };
    await service.runUntilIdle();

    assert.equal(composed.length, 1);
    const [request] = composed;
    assert.equal(request!.instructionRevision, 3);
    assert.deepEqual(request!.instructions.map(({ revision, text }) => [revision, text]),
      [[1, 'Write the weekly summary.'], [2, 'Europe only.'], [3, 'Keep it under a page.']]);
    const ids = (await database.listInstructions(task.taskId)).map(({ instructionId }) => instructionId);
    assert.deepEqual(request!.instructions.map(({ instructionId }) => instructionId), ids.slice(0, 3));
    assert.equal('objectiveDigest' in request!, false);
    assert.equal('goal' in request!, false);
    assert.match(request!.taskFolder, /^\.native-ai\/tasks\/\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/,
      'the turn names the folder its task files are in');
  });


// A worker that reaches the folder is pointed at task.md for the user's instructions, not sent them; a chat is sent
// them with the day each was given. task.md is written in the checkout the turn runs in before the turn is reserved, so
// it holds them when the turn starts.
test('a worker turn starts with task.md holding every instruction it serves, each with the day it was given',
  async (t) => {
    let dispatched = false;
    const router: CoordinatorRouter = {
      decide: async (input) => {
        if (dispatched || input.instructions.length !== 2) return finishDecision({ answer: 'A summary for Europe.' });
        dispatched = true;
        return sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Draft the summary.', artifactIds: [],
        }, input);
      },
    };
    const { database, endpoint, service, workspaceDir } = await memoryService(t, 'memory-task-file-at-send', router);
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
    });
    await service.addInstruction(task.taskId, 'Europe only.', 1);
    const started: Array<{ request: WorkerTurnRequest; taskFile: string }> = [];
    const submit = endpoint.submit.bind(endpoint);
    endpoint.submit = async (locator, turn) => {
      if (turn.request.requestKind === 'worker') {
        started.push({ request: structuredClone(turn.request),
          taskFile: await readFile(join(workspaceDir, turn.request.taskFolder, 'task.md'), 'utf8') });
      }
      return submit(locator, turn);
    };
    await service.runUntilIdle();

    assert.equal(started.length, 1);
    const [{ request, taskFile }] = started as [{ request: WorkerTurnRequest; taskFile: string }];
    assert.ok(request.workspaceToolSessionId, 'the worker reaches the folder');
    for (const { text } of request.instructions) assert.ok(taskFile.includes(text), `task.md holds "${text}"`);
    const records = await database.listInstructions(task.taskId);
    assert.deepEqual(request.instructions.map(({ revision, createdAt }) => [revision, createdAt]),
      records.map(({ revision, createdAt }) => [revision, createdAt]), 'each instruction keeps when it was given');
  });

// An assignment given its own working copy (Git isolation) runs there, and the main checkout's app folder is not in it:
// the task.md and plan.md the worker is pointed at are in the copy it runs in when its turn starts.
test('a worker in an assignment\'s working copy starts with task.md and plan.md in that copy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-memory-worktree-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  const worktreeDir = join(root, 'assignment-worktree');
  await Promise.all([mkdir(workspaceDir), mkdir(worktreeDir)]);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const worktreePolicy = policy();
  worktreePolicy.autonomy.max_parallel_native_turns = 1;
  await database.savePolicy(worktreePolicy, 0);
  offerTargets(database, targets());
  const started: Array<{ request: WorkerTurnRequest; root: string; files: Awaited<ReturnType<typeof memoryFiles>> }> =
    [];
  let routerCalls = 0;
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async (_target, context) => {
      const endpoint = new FakeEndpoint();
      const submit = endpoint.submit.bind(endpoint);
      endpoint.submit = async (locator, turn) => {
        if (turn.request.requestKind === 'worker') {
          started.push({ request: structuredClone(turn.request), root: context.workspaceRoot,
            files: await memoryFiles(join(context.workspaceRoot, turn.request.taskFolder)) });
        }
        return submit(locator, turn);
      };
      return endpoint;
    } },
    router: { decide: async (routed) => routerCalls++ === 0
      ? { ...sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Edit it in isolation.', artifactIds: [],
        }, routed), plan: PLAN }
      : finishDecision() },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'memory-worktree',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  await service.runUntilIdle({ maxOperations: 2 });
  const [assignment] = await database.listAssignments(task.taskId);
  assert.ok(assignment);
  await database.bindAssignmentWorktree({
    worktreeId: 'worktree-1', workspaceId: 'workspace-1', assignmentId: assignment.assignmentId,
    rootPath: worktreeDir, baselineCommit: 'a'.repeat(40), state: 'active',
    createdAt: '2026-09-19T00:02:00.000Z', updatedAt: '2026-09-19T00:02:00.000Z',
  });
  await service.runUntilIdle();

  assert.equal(started.length, 1);
  const [{ request, root: executionRoot, files }] = started as [typeof started[0]];
  assert.equal(executionRoot, worktreeDir, 'the turn runs in the working copy');
  assert.ok(request.workspaceToolSessionId, 'the worker reaches the folder and is pointed at task.md, not sent it');
  assert.match(files.task?.text ?? '', /\n\nThe user's instructions \(2026-09-19\): Write the weekly summary\.\n$/);
  assert.ok(files.plan?.text.endsWith(`\n\n${PLAN}\n`), files.plan?.text);
});

// A working copy that cannot take task.md fails the worker's open, unlike the main checkout's memory, which routing only
// reports: a turn sent anyway would point the worker at a task.md that is not there.
test('a worker whose working copy cannot take task.md is never sent, and its task pauses', async (t) => {
  let routerCalls = 0;
  const router: CoordinatorRouter = { decide: async (routed) => routerCalls++ === 0
    ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Edit it in isolation.', artifactIds: [],
    }, routed)
    : finishDecision() };
  const { database, endpoint, service } = await memoryService(t, 'memory-worktree-unwritable', router);
  const worktreeDir = await mkdtemp(join(tmpdir(), 'native-ai-memory-worktree-unwritable-'));
  t.after(() => rm(worktreeDir, { recursive: true, force: true }));
  const sent: string[] = [];
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator, turn) => {
    if (turn.request.requestKind === 'worker') sent.push(turn.request.attemptId);
    return submit(locator, turn);
  };
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  await service.runUntilIdle({ maxOperations: 2 });
  const [assignment] = await database.listAssignments(task.taskId);
  assert.ok(assignment);
  await database.bindAssignmentWorktree({
    worktreeId: 'worktree-1', workspaceId: 'workspace-1', assignmentId: assignment.assignmentId,
    rootPath: worktreeDir, baselineCommit: 'a'.repeat(40), state: 'active',
    createdAt: '2026-09-19T00:02:00.000Z', updatedAt: '2026-09-19T00:02:00.000Z',
  });
  // A folder where task.md would go in the copy: the coordinator never writes through or over it.
  await mkdir(join(worktreeDir, taskFolder(task), 'task.md'), { recursive: true });
  await service.runUntilIdle();

  assert.deepEqual(sent, [], 'no worker turn is sent pointing at a task.md its copy does not hold');
  assert.deepEqual(await database.listAttempts(task.taskId), [], 'nor reserved, for Resume to send');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.ok((await stat(join(worktreeDir, taskFolder(task), 'task.md'))).isDirectory(), 'it is left as it was');
});

// The worker's open writes the main checkout's memory as it writes a working copy's: routing reports a folder that
// cannot take it and routes on, and the open it decided fails rather than point the worker at a task.md not there.
test('a worker whose main checkout cannot take task.md is never sent, and its task pauses', async (t) => {
  let routerCalls = 0;
  const router: CoordinatorRouter = { decide: async (routed) => routerCalls++ === 0
    ? sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Draft it.', artifactIds: [],
    }, routed)
    : finishDecision() };
  const { database, endpoint, service, workspaceDir } = await memoryService(t, 'memory-main-unwritable', router);
  const sent: string[] = [];
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator, turn) => {
    if (turn.request.requestKind === 'worker') sent.push(turn.request.attemptId);
    return submit(locator, turn);
  };
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  await mkdir(join(workspaceDir, taskFolder(task), 'task.md'), { recursive: true });
  await service.runUntilIdle();

  assert.equal((await database.listAssignments(task.taskId)).length, 1, 'routing routed on and decided the worker');
  assert.deepEqual(sent, [], 'no worker turn is sent pointing at a task.md its checkout does not hold');
  assert.deepEqual(await database.listAttempts(task.taskId), [], 'nor reserved, for Resume to send');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
});


/** The task's memory files as they are now, with the inode each was written under; null when one is missing. */
async function memoryFiles(folder: string) {
  const read = async (name: string) => {
    try {
      return { text: await readFile(join(folder, name), 'utf8'), inode: (await stat(join(folder, name))).ino };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  return { task: await read('task.md'), plan: await read('plan.md') };
}

test('task.md holds every instruction verbatim and plan.md the latest plan, STALE once a newer instruction exists',
  async (t) => {
    const PLAN_2 = '## Understanding\nA weekly summary of Europe.\n## Next\nAsk for the deadline.';
    let folder = '';
    let during: Awaited<ReturnType<typeof memoryFiles>> | undefined;
    let calls = 0;
    const router: CoordinatorRouter = {
      decide: async () => {
        if (++calls === 1) return { ...askUserDecision('Which region?'), plan: PLAN };
        during = await memoryFiles(folder);
        return { ...askUserDecision('Any deadline?'), plan: PLAN_2 };
      },
    };
    const { service, workspaceDir } = await memoryService(t, 'memory-files', router);
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
    });
    folder = join(workspaceDir, taskFolder(task));
    await service.runUntilIdle();

    const first = await memoryFiles(folder);
    // The instructions read as a chat worker's turn states them (datedInstructions): a lone one inline, with its day.
    assert.equal(first.task!.text, '# Task\n\nNative AI Coordinator writes this file from the task\'s records whenever ' +
      'they change; an edit here is overwritten.\n\nThe user\'s instructions (2026-09-19): Write the weekly summary.\n');
    assert.ok(first.plan!.text.endsWith(`Written for instruction 1.\n\n${PLAN}\n`), first.plan!.text);
    assert.match(first.plan!.text, /Read it for orientation only/);
    assert.doesNotMatch(first.plan!.text, /STALE/);

    // The user's answer is a second instruction: by the next planner turn both files say so.
    await service.addInstruction(task.taskId, 'Europe only.\nNo charts.', 1);
    await service.runUntilIdle();
    assert.ok(during!.task!.text.endsWith('overwritten.\n\nThe user\'s instructions, oldest first; instruction 1 is ' +
      'the goal, and the latest wins where they conflict:\n- Instruction 1 (2026-09-19): Write the weekly summary.\n' +
      '- Instruction 2 (2026-09-19): Europe only.\nNo charts.\n'), `each instruction verbatim, with its day: ${during!.task!.text}`);
    assert.ok(during!.plan!.text.includes('Written for instruction 1.\nSTALE: instruction 2 came after it'),
      during!.plan!.text);
    assert.ok(during!.plan!.text.endsWith(`\n\n${PLAN}\n`));

    const last = await memoryFiles(folder);
    assert.ok(last.plan!.text.endsWith(`Written for instruction 2.\n\n${PLAN_2}\n`), last.plan!.text);
    assert.doesNotMatch(last.plan!.text, /STALE/);
    assert.equal(last.task!.text, during!.task!.text);
    assert.equal(last.task!.inode, during!.task!.inode, 'a file whose bytes did not change is not written again');
  });

test('a later decision that carries no plan keeps the earlier plan in the brief and plan.md', async (t) => {
  let folder = '';
  let brief = '';
  let during: Awaited<ReturnType<typeof memoryFiles>> | undefined;
  let calls = 0;
  const router: CoordinatorRouter = {
    decide: async (input) => {
      if (++calls === 1) return { ...askUserDecision('Which region?'), plan: PLAN };
      // Acted on, with no plan: the guidance asks for the plan again only when it is missing, stale or changed.
      if (calls === 2) return askUserDecision('Any deadline?');
      brief = renderFullBrief(input, NOTES).text;
      during = await memoryFiles(folder);
      return finishDecision({ answer: 'A summary of Europe by Friday.' });
    },
  };
  const { database, service, workspaceDir } = await memoryService(t, 'memory-kept-plan', router);
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  folder = join(workspaceDir, taskFolder(task));
  await service.runUntilIdle();
  await service.addInstruction(task.taskId, 'Europe only.', 1);
  await service.runUntilIdle();
  await service.addInstruction(task.taskId, 'By Friday.', 2);
  await service.runUntilIdle();

  assert.equal(calls, 3);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.ok(brief.includes(`\n\nPLAN (yours, written before the latest instruction):\n${PLAN}\n\n`), brief);
  assert.ok(during!.plan!.text.includes('Written for instruction 1.\nSTALE: instruction 3 came after it'),
    during!.plan!.text);
  assert.ok(during!.plan!.text.endsWith(`\n\n${PLAN}\n`));
});

test('a refused decision\'s plan is never written to plan.md', async (t) => {
  let folder = '';
  let during: Awaited<ReturnType<typeof memoryFiles>> | undefined;
  let calls = 0;
  const router: CoordinatorRouter = {
    decide: async (routed) => {
      if (++calls === 1) {
        return { ...sendDecision({
          kind: 'create_assignment', targetId: 'target:none', objective: 'Summarise.', artifactIds: [],
        }, routed), plan: 'REFUSED PLAN' };
      }
      during = await memoryFiles(folder);
      return { ...askUserDecision('Which region?'), plan: PLAN };
    },
  };
  const { service, workspaceDir } = await memoryService(t, 'memory-refused', router);
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  folder = join(workspaceDir, taskFolder(task));
  await service.runUntilIdle();

  assert.equal(calls, 2);
  assert.ok(during!.task, 'task.md is written before the planner is asked again');
  assert.equal(during!.plan, null, 'no executed decision has carried a plan yet');
  const { plan } = await memoryFiles(folder);
  assert.ok(plan!.text.endsWith(`\n\n${PLAN}\n`));
  assert.doesNotMatch(plan!.text, /REFUSED PLAN/);
});

test('a dispatch whose frontier went stale before it was committed never supplies the plan', async (t) => {
  let folder = '';
  let brief = '';
  let during: Awaited<ReturnType<typeof memoryFiles>> | undefined;
  let taskId = '';
  let calls = 0;
  const { database, service, workspaceDir } = await memoryService(t, 'memory-stale-frontier', {
    decide: async (input) => {
      if (++calls === 1) {
        // An event the brief did not show arrives before the frontier commits, so the dispatch is never acted on.
        await database.appendEvent({
          eventId: 'late-event', taskId, source: 'native', correlationId: 'late-event', type: 'result_ready',
          payload: {}, receivedAt: '2026-09-19T00:01:30.000Z',
        });
        return { ...sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Draft the summary.', artifactIds: [],
        }, input), plan: 'STALE FRONTIER PLAN' };
      }
      brief = renderFullBrief(input, NOTES).text;
      during = await memoryFiles(folder);
      return finishDecision({ answer: 'A summary.' });
    },
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  taskId = task.taskId;
  folder = join(workspaceDir, taskFolder(task));
  await service.runUntilIdle();

  assert.equal(calls, 2);
  const [stale] = await database.listRoutingRuns(task.taskId);
  assert.equal(stale?.state, 'stale', 'the frontier commit was refused');
  assert.doesNotMatch(brief, /\n\nPLAN\b/, 'no plan was acted on, so the brief shows none');
  assert.doesNotMatch(brief, /STALE FRONTIER PLAN/);
  assert.equal(during!.plan, null);
  assert.equal((await memoryFiles(folder)).plan, null);
});

test('a task folder that cannot take its memory files does not stop routing, and says why', async (t) => {
  const router: CoordinatorRouter = { decide: async () => finishDecision({ answer: 'Done.' }) };
  const { database, service, workspaceDir } = await memoryService(t, 'memory-unwritable', router);
  const events: Array<{ type: string; taskId?: string; detail?: string }> = [];
  service.subscribe((event) => { events.push(event); });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  // A folder where task.md would go: the coordinator never writes through or over it.
  await mkdir(join(workspaceDir, taskFolder(task), 'task.md'), { recursive: true });
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  const unwritten = events.filter(({ type }) => type === 'task_memory_unwritten');
  assert.ok(unwritten.length > 0 && unwritten.every(({ taskId }) => taskId === task.taskId));
  assert.ok((await stat(join(workspaceDir, taskFolder(task), 'task.md'))).isDirectory(), 'it is left as it was');
});

test('a link where task.md goes is replaced by the file, never written through', async (t) => {
  const router: CoordinatorRouter = { decide: async () => finishDecision({ answer: 'Done.' }) };
  const { service, workspaceDir } = await memoryService(t, 'memory-link', router);
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Write the weekly summary.', agentFolder: '.',
  });
  const folder = join(workspaceDir, taskFolder(task));
  await mkdir(folder, { recursive: true });
  await writeFile(join(workspaceDir, 'notes.md'), 'the owner\'s notes\n');
  await symlink(join(workspaceDir, 'notes.md'), join(folder, 'task.md'));
  await service.runUntilIdle();

  assert.equal(await readFile(join(workspaceDir, 'notes.md'), 'utf8'), 'the owner\'s notes\n');
  assert.equal((await lstat(join(folder, 'task.md'))).isFile(), true);
  assert.match(await readFile(join(folder, 'task.md'), 'utf8'), /: Write the weekly summary\.\n$/);
});

// The app's own files in the working folder are written by replacing the file, as task.md is: a link put at their path
// could lead to the user's own file, which a write through it would overwrite.
for (const [name, path, write] of [
  ['folder list', '.native-ai/tasks/t/folder-files.md', (root: string, path: string) => writeFolderList(root,
    { taskId: 'task', workspaceId: 'workspace' }, path)],
  ['model profiles', '.native-ai/model-profiles.md', (root: string) => writeModelProfiles(root,
    { taskId: 'task', workspaceId: 'workspace' }, '# Profiles\n')],
] as const)
test(`a link where the ${name} goes is replaced by the file, never written through`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-own-file-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'notes.md'), 'the owner\'s notes\n');
  await mkdir(join(root, path, '..'), { recursive: true });
  await symlink(join(root, 'notes.md'), join(root, path));
  const written = await write(root, path);
  assert.equal(await readFile(join(root, 'notes.md'), 'utf8'), 'the owner\'s notes\n');
  assert.equal((await lstat(join(root, path))).isFile(), true);
  assert.equal(written.relativePath, path);
});
