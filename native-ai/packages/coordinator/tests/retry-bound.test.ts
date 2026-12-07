import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { manifestAccountGroup, NativeTurnNotSentError, type RecordedTurn } from '@native-ai/endpoint';
import { SEED_MODEL_NOTES, type DerivedTarget, type UserPolicy } from '@native-ai/policy';
import { renderFullBrief, type RouterInput } from '@native-ai/routing';

import { CoordinatorService, type CoordinatorDatabase } from '../src/index.ts';
import {
  SEARCH, TARGET, FakeClock, FakeEndpoint, SequentialIds, targets, targetsWithSearch, sendDecision, finishDecision,
  policy, policyWithSearch,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// N = 2: one retry, then the harness asks.
const N = 2;

async function sendsUntilIdle(t: test.TestContext, nativeFailed: boolean, wording: 'reworded' | 'same' = 'reworded') {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-retry-bound-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const configured = policy();
  configured.autonomy.max_new_assignments_per_task = 4;
  await database.savePolicy(configured, 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  if (nativeFailed) {
    endpoint.submitAsRunning = true;
    const observe = endpoint.observe.bind(endpoint);
    endpoint.observe = async (...args) => {
      const snapshot = await observe(...args);
      return { ...snapshot, state: { ...snapshot.state, turn: 'failed' }, detail: 'The native turn failed.' };
    };
  }
  let sends = 0;
  const asked: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    // Each resend is reworded, as a planner rewords it, so only the target and the owner's instruction repeat; or it
    // repeats its words exactly.
    router: { decide: async (input) => (asked.push(structuredClone(input)), sendDecision({
      kind: 'create_assignment', targetId: TARGET.targetId,
      objective: wording === 'same' ? 'Which Node.js release is current?'
        : `Which Node.js release is current? (wording ${++sends})`,
      artifactIds: [],
    }, input)) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'retry-bound',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Which Node.js?', agentFolder: '.' });
  await service.runUntilIdle();
  return { database, task, asked };
}

// A planner may send one target the same question again and again, reworded each time, on one instruction.
test('a step sent to the same target N times without a successful reply becomes a harness ask, not another send',
  async (t) => {
    const { database, task } = await sendsUntilIdle(t, true);

    assert.equal((await database.listAssignments(task.taskId)).length, N);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
    const asked = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'user_question');
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.source, 'coordinator');
    assert.match(String((asked[0]!.payload as { question: unknown }).question),
      /sent 2 times/);
  });

// The count is the bound's own: it refuses the send that reaches it, and its harness ask says the count. Until then a
// step whose option was sent before without a reply says only how it ended, as the first send's step does.
test('a step whose option was sent more than once without a reply says only how it ended, with no count of sends',
  async (t) => {
    const { asked } = await sendsUntilIdle(t, true);

    assert.equal(asked.length, N + 1);
    const stepLines = (input: RouterInput) => renderFullBrief(input, SEED_MODEL_NOTES).text.split('\n')
      .filter((line) => /^- step-\d+, /.test(line))
      .map((line) => line.replace(/^- step-\d+, .*?: /, ''));
    assert.deepEqual(stepLines(asked[1]!), ['blocked; The native turn failed.']);
    assert.deepEqual(stepLines(asked[2]!), Array(N).fill('blocked; The native turn failed.'),
      'a step after a send without a reply says what the first step says');
  });

test('a successful reply starts the count again, so steps that each answer are never stopped', async (t) => {
  const { database, task } = await sendsUntilIdle(t, false);

  assert.equal((await database.listAssignments(task.taskId)).length, 4, 'the assignment budget stops it, not the bound');
  assert.equal((await database.listEvents(task.taskId)).some(({ type }) => type === 'user_question'), false);
});

// The retry bound is the one stop for a repeat: a step re-sent in the same words is a new step, not a replay of the
// first, so it is neither dropped by its content nor left with the task active and nothing queued.
test('a step re-sent in the same words after a failed send is sent again, and the bound then asks', async (t) => {
  const { database, task } = await sendsUntilIdle(t, true, 'same');

  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ planning }) => planning.actionId),
    ['step-1', 'step-2']);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  const asked = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'user_question');
  assert.match(String((asked[0]!.payload as { question: unknown }).question), /sent 2 times/);
});

type SavePolicy = (change: (policy: UserPolicy) => void) => Promise<void>;

/**
 * A task whose planner sends a step to `targetId` on each of its first three turns, reworded each time, and then
 * finishes, under `configured` with `offered` targets, its database and endpoint adjusted by `before`, which is given a
 * save of the owner's policy as `change` leaves it. It runs until idle; then, each time it is paused, the owner does
 * `beforeResume` and resumes it, up to N times.
 */
async function thirdStep(t: test.TestContext, name: string, options: {
  targetId: string;
  configured?: UserPolicy;
  offered?: DerivedTarget[];
  participation?: Array<{ accountBindingId: string; accountGroupId: string }>;
  before: (database: CoordinatorDatabase, endpoint: FakeEndpoint, save: SavePolicy) => void;
  beforeResume?: (save: SavePolicy) => Promise<void>;
}) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-retry-bound-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(options.configured ?? policy(), 0);
  offerTargets(database, options.offered ?? targets());
  const save: SavePolicy = async (change) => {
    const current = (await database.readPolicy())!;
    const next = structuredClone(current.policy);
    change(next);
    await database.savePolicy(next, current.revision);
  };
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  options.before(database, endpoint, save);
  const asked: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => (asked.push(structuredClone(input)), asked.length > N + 1 ? finishDecision()
      : sendDecision({
        kind: 'create_assignment', targetId: options.targetId, objective: `Which Node.js? (wording ${asked.length})`,
        artifactIds: [],
      }, input)) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: `retry-bound-${name}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: options.participation ?? [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Which Node.js?', agentFolder: '.' });
  await service.runUntilIdle();
  for (let resumes = 0; resumes < N && (await database.readTask(task.taskId))?.state === 'paused'; resumes++) {
    await options.beforeResume?.(save);
    await service.resumeTask(task.taskId);
    await service.runUntilIdle();
  }
  return { database, task, endpoint, asked };
}

/** Whether the owner was asked anything in the task. */
async function ownerAsked(database: CoordinatorDatabase, taskId: string): Promise<boolean> {
  return (await database.listEvents(taskId)).some(({ type }) => type === 'user_question');
}

// The bound counts sends. A step whose chat its open start refused had no turn, so nothing reached its product, and a
// third step on the same option goes out rather than being put to the owner as an option "sent 2 times". Here the owner
// turns the option's account off just before each of the first two steps' chats opens, and on again before resuming.
test('steps whose chats were refused before they opened are no sends, so a third step on their option goes out',
  async (t) => {
    const search = (enabled: boolean) => (next: UserPolicy) => {
      next.providers.deepseek!.accounts[SEARCH.key.accountBindingId]!.enabled = enabled;
    };
    let turnedOff = 0;
    const { database, task, endpoint } = await thirdStep(t, 'refused-open', {
      targetId: SEARCH.targetId, configured: policyWithSearch(), offered: targetsWithSearch(),
      participation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }, {
        accountBindingId: SEARCH.key.accountBindingId,
        accountGroupId: manifestAccountGroup(SEARCH.key.providerId, SEARCH.key.nativeModeId).id,
      }],
      before: (database, _endpoint, save) => {
        const claim = database.claimNextQueue.bind(database);
        database.claimNextQueue = async (...args) => {
          const item = await claim(...args);
          if (item?.kind === 'open_session' && item.payload.purpose === 'worker' && turnedOff < N) {
            turnedOff++;
            await save(search(false));
          }
          return item;
        };
      },
      beforeResume: (save) => save(search(true)),
    });

    assert.equal(turnedOff, N);
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state),
      [...Array(N).fill('blocked'), 'candidate_ready'], 'the first two chats were refused; the third step replied');
    assert.equal(endpoint.submissions, 1, 'only the third step reached its product');
    assert.ok(!await ownerAsked(database, task.taskId), 'the owner is asked nothing');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

// A turn whose submit pressed nothing is the harness's: its successor takes its step. Here each of the first two
// steps' first submits presses nothing and the owner saves a policy before it is tried again, so the successor is
// refused at its send start: the step never reached its product, and is no send either.
test('steps whose turns made nothing and whose successors were refused at their send start are no sends',
  async (t) => {
    const pressedNothing = new Set<string>();
    const { database, task, endpoint } = await thirdStep(t, 'made-nothing', {
      targetId: TARGET.targetId,
      before: (_database, endpoint, save) => {
        const submit = endpoint.submit.bind(endpoint);
        endpoint.submit = async (locator: string, turn: RecordedTurn) => {
          const step = turn.request.assignmentId;
          if (pressedNothing.size === N || pressedNothing.has(step)) return submit(locator, turn);
          pressedNothing.add(step);
          await save((next) => { next.autonomy.keep_awake_while_working = !next.autonomy.keep_awake_while_working; });
          throw new NativeTurnNotSentError(
            'submit unknown: the turn was not sent: composer does not hold the turn text');
        };
      },
    });

    const madeNothing = (await database.listAttempts(task.taskId))
      .filter(({ sendStartedAt, state }) => sendStartedAt && state.delivery === 'failed');
    assert.equal(new Set(madeNothing.map(({ request }) => request.assignmentId)).size, N,
      'each of the first two steps had a turn that started its send and made nothing');
    assert.equal(endpoint.submissions, 1, 'only the third step reached its product');
    assert.ok(!await ownerAsked(database, task.taskId), 'the owner is asked nothing');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

// A step decided before the owner saved a policy may not be sent, so its route stops it before the bound, which stops a
// send, is counted. Here the option's first two sends came back without a reply, and the owner saves a policy between
// the planner's third decision and its step's route; the owner is not asked about a step that may not be sent.
test('a step decided before the owner saved a policy is not put to the owner by the bound: its route refuses it',
  async (t) => {
    const { database, task, endpoint, asked } = await thirdStep(t, 'decided-before', {
      targetId: TARGET.targetId,
      before: (database, endpoint, save) => {
        let routes = 0;
        const claim = database.claimNextQueue.bind(database);
        database.claimNextQueue = async (...args) => {
          const item = await claim(...args);
          if (item?.kind === 'route' && item.payload.plannedAction !== undefined && ++routes === N + 1) {
            await save((next) => { next.autonomy.keep_awake_while_working = false; });
          }
          return item;
        };
        endpoint.submitAsRunning = true;
        const observe = endpoint.observe.bind(endpoint);
        endpoint.observe = async (...args) => {
          const snapshot = await observe(...args);
          return { ...snapshot, state: { ...snapshot.state, turn: 'failed' }, detail: 'The native turn failed.' };
        };
      },
    });

    assert.ok(!await ownerAsked(database, task.taskId), 'the owner is asked nothing about a step that may not be sent');
    assert.equal(endpoint.submissions, N, 'the third step never reached its product');
    assert.equal(asked.length, N + 2);
    const lines = renderFullBrief(asked[N + 1]!, SEED_MODEL_NOTES).text.split('\n')
      .filter((line) => line.includes(`step-${N + 1}`));
    assert.deepEqual(lines, [`- the policy changed after step-${N + 1} was decided, so it was not sent`],
      'its route refused it, and the brief names it once');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

test('steps in the same words that each answer are each sent, until the assignment budget stops them', async (t) => {
  const { database, task } = await sendsUntilIdle(t, false, 'same');

  assert.equal((await database.listAssignments(task.taskId)).length, 4);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the budget pauses it; nothing is left waiting');
});
