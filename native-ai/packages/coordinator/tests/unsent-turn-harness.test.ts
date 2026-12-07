import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import {
  AdapterOperationError, browserTurn, NativeSessionBusyError, NativeSetupBlockedError, NativeTurnNotSentError,
  type NativeAdapter, type RecordedTurn, type TurnRequest,
} from '@native-ai/endpoint';
import {
  createNativeBridgeEndpointComposition, type NativeBridgeOperationClient,
} from '@native-ai/endpoint/native-bridge';
import {
  SocketBridgeClient, browserProfileSockets, createInstallationKey, encodeNativeMessage, startNativeMessagingBroker,
} from '@native-ai/native-bridge';
// The answer the extension's worker makes itself, where no page step answered.
import * as bridgeContract from '@native-ai/native-bridge/protocol-contract';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { renderFullBrief, type PlannerDecision, type RouterInput } from '@native-ai/routing';
import { everyOperation } from '@native-ai/shared';
import type { LocatedFileArtifact } from '@native-ai/workspace';

import { CoordinatorService } from '../src/index.ts';
import { harnessFault } from '../src/runtime/turn-processor.ts';
import * as routerSupport from './native-router-support.ts';
import {
  FakeClock, FakeEndpoint, SequentialIds, TARGET, finishDecision, policy, sendDecision, targets,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// A Unix socket path holds at most 103 bytes on macOS, and its tmpdir() is long: socket folders go under /tmp there.
const socketTmp = process.platform === 'darwin' ? '/tmp' : tmpdir();

// A turn whose surface proved it never reached the product made nothing (owner, 2026-11-23). Its step is tried again on
// its own, a bounded number of times by the one retry ceiling; while tries remain the planner is asked nothing. Once
// they are spent the step is blocked with the fault named, and the planner, told so, routes the task again. Its task
// never pauses for it: a paused task has nothing the owner can do to push it on, and its finished steps would be lost.

/** A submit that pressed nothing because the composer does not hold the turn text. */
const COMPOSER = 'submit unknown: the turn was not sent: composer does not hold the turn text';
/** A page whose account the prepare could not read: the operation made nothing. */
const UNREAD = 'prepare turn unknown: the page shows no account';
/** A turn the page never showed by the observe deadline. */
const NEVER_SHOWN = 'observe failed: the turn was not sent: the page never showed the turn by its deadline';
/** A planner turn on a page Chrome is not drawing. */
const HIDDEN = 'submit unknown: the turn was not sent: page is hidden: Chrome is not drawing it';
/** The tries one step gets: the first and `max_retries_per_attempt` more, which the test policy sets to 1. */
const TRIES = 2;

type Fault = 'submit' | 'preflight' | 'observe';

/** The step the planner sends until a step replied, and then its finish. */
function sendUntilReplied(input: RouterInput): PlannerDecision {
  return input.outcomeContext.some(({ status }) => status === 'candidate_ready') ? finishDecision() : sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Write the one-page report.', artifactIds: [],
  }, input);
}

/**
 * A task whose one step's `fault` operation fails while its surface is broken: by default with the fault's own error,
 * else with `error` for its try `n` (from 1), which may first `stop` the task as its owner would. `decide` is the
 * planner. `restart` starts a new coordinator on the same records, as the app does after a quit.
 */
async function workerTask(t: TestContext, fault: Fault, options: {
  error?: (n: number, request: TurnRequest, workspaceRoot: string, stop: () => Promise<void>) => Promise<Error>;
  decide?: (input: RouterInput) => PlannerDecision;
  /** The surface works again once this many tries failed; by default it stays broken. */
  healAfter?: number;
  /** Run only until the first fault, as a quit right after it would leave the records. */
  untilFault?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-unsent-${fault}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.uniqueCreateLocators = true;
  endpoint.submitAsRunning = fault === 'observe';
  let broken = true;
  const heal = () => {
    broken = false;
    endpoint.submitAsRunning = false;
  };
  const failed = { preflight: 0, submit: 0, observe: 0 };
  const failure = async (request: TurnRequest, own: () => Error) => {
    failed[fault]++;
    if (failed[fault] === options.healAfter) heal();
    return options.error
      ? options.error(failed[fault], request, workspaceRoot, () => service.stopTask(request.taskId)) : own();
  };
  const preflight = endpoint.preflight.bind(endpoint);
  const failingPreflight: NonNullable<NativeAdapter['preflight']> = async (_locator, request) => {
    if (broken && fault === 'preflight') {
      throw await failure(request, () => new AdapterOperationError(UNREAD, { madeNothing: true }));
    }
    return preflight();
  };
  Object.assign(endpoint, { preflight: failingPreflight });
  const submit = endpoint.submit.bind(endpoint);
  endpoint.submit = async (locator: string, turn: RecordedTurn) => {
    if (broken && fault === 'submit') throw await failure(turn.request, () => new NativeTurnNotSentError(COMPOSER));
    return submit(locator, turn);
  };
  const observe = endpoint.observe.bind(endpoint);
  endpoint.observe = async (locator: string, turn: RecordedTurn) => {
    if (broken && fault === 'observe') throw await failure(turn.request, () => new NativeTurnNotSentError(NEVER_SHOWN));
    return observe(locator, turn);
  };
  const asked: RouterInput[] = [];
  const decide = options.decide ?? sendUntilReplied;
  const clock = new FakeClock();
  const ids = new SequentialIds();
  let started = 0;
  const coordinator = async () => {
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (input: RouterInput) => {
        asked.push(structuredClone(input));
        return decide(input);
      } },
      clock, ids, instanceId: `unsent-${fault}-${++started}`,
    });
    await service.start();
    return service;
  };
  const service = await coordinator();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  if (options.untilFault) {
    for (let step = 0; step < 50 && failed[fault] === 0; step++) await service.runUntilIdle({ maxOperations: 1 });
  } else await service.runUntilIdle();
  return { database, service, task, asked, failed, heal, restart: coordinator };
}

/** The lines of the planner's brief that say how each step ended, and anything listed as refused. */
function resultLines(input: RouterInput): string[] {
  const lines = renderFullBrief(input, SEED_MODEL_NOTES).text.split('\n');
  return lines.filter((line, index) => /^- step-\d+, /.test(line) || lines[index - 1] === 'REFUSED:');
}

async function eventTypes(database: Awaited<ReturnType<typeof workerTask>>['database'], taskId: string) {
  return (await database.listEvents(taskId)).map(({ type }) => type);
}

async function pauseDetails(database: Awaited<ReturnType<typeof workerTask>>['database'], taskId: string) {
  return (await database.listEvents(taskId)).filter(({ type }) => type === 'operation_failed')
    .map(({ payload }) => (payload as { detail?: unknown }).detail);
}

async function pausedFor(database: Awaited<ReturnType<typeof workerTask>>['database'], taskId: string) {
  return (await database.listEvents(taskId)).filter(({ type }) =>
    type === 'operation_failed' || type === 'routing_blocked' || type === 'reconciliation_required').map(({ type }) => type);
}

/** The words of each fault that name it to the planner once its step is blocked. */
const NAMED = { submit: /composer does not hold the turn text/, preflight: /shows no account/, observe: /never showed the turn/ };

for (const [fault, reason] of [['submit', COMPOSER], ['preflight', UNREAD], ['observe', NEVER_SHOWN]] as const) {
  test(`a worker turn whose ${fault} once proved it never reached the product is tried again, and its step replies`,
    async (t) => {
      const { database, task, asked, failed } = await workerTask(t, fault, { healAfter: 1 });

      assert.equal(failed[fault], 1);
      assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the step is tried again on its own');
      assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never paused');
      assert.ok((await eventTypes(database, task.taskId)).includes('operation_retrying'), 'the retry is announced');
      const steps = await database.listAssignments(task.taskId);
      assert.deepEqual(steps.map(({ state }) => state), ['candidate_ready'], 'the planner\'s one step replied');
      assert.equal(asked.length, 2, 'the planner is asked nothing about a fault a retry mended');
      const lines = resultLines(asked[1]!);
      assert.equal(lines.length, 1, 'the brief says only that the step replied');
      assert.match(lines[0]!, /: replied in /);
      assert.ok(!lines.some((line) => /blocked|REFUSED|refused/.test(line)), 'no line says the step was blocked');
      assert.ok(!(await eventTypes(database, task.taskId)).includes('user_question'));
    });

  test(`a worker step whose ${fault} keeps proving it never reached the product is blocked and routed, never paused`,
    async (t) => {
      const decisions: RouterInput[] = [];
      const { database, task, asked, failed } = await workerTask(t, fault, {
        decide: (input) => {
          decisions.push(input);
          return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
        },
      });

      assert.equal(failed[fault], TRIES, 'the step is tried within the one retry ceiling, then no more');
      assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for a setup fault');
      assert.notEqual((await database.readTask(task.taskId))?.state, 'paused');
      const [step] = await database.listAssignments(task.taskId);
      assert.equal(step?.state, 'blocked', 'the spent step is blocked');
      assert.ok((await eventTypes(database, task.taskId)).includes('worker_blocked'), 'and routes the task');
      assert.equal(asked.length, 2, 'the planner is asked again once the tries are spent');
      const lines = resultLines(asked[1]!);
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /blocked; /);
      assert.match(lines[0]!, NAMED[fault], `the brief names the fault: ${reason}`);
      assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner\'s next decision is acted on');
      assert.ok(!(await eventTypes(database, task.taskId)).includes('user_question'),
        'nothing was delivered, so no send counts toward the two-sends bound');
    });
}

// Recovery reconciles a worker turn that ended with no outcome, which records its step's blocked outcome. A turn that
// made nothing while its step has tries left ended with none on purpose: a restart must leave it alone, or it reaches
// the planner as blocked while its retry is still queued.
test('a worker turn that made nothing with a retry pending stays the harness\'s across a restart', async (t) => {
  const { database, task, asked, failed, restart } = await workerTask(t, 'submit', { healAfter: 1, untilFault: true });
  assert.equal(failed.submit, 1);
  assert.deepEqual(await database.listOutcomes(task.taskId), [], 'an unsent turn is no outcome of its step');

  const restarted = await restart();
  await restarted.runUntilIdle();

  assert.ok(!(await eventTypes(database, task.taskId)).includes('worker_blocked'), 'recovery routes nothing');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the pending retry sends the step');
  assert.deepEqual(await pausedFor(database, task.taskId), []);
  assert.equal(asked.length, 2);
  const lines = resultLines(asked[1]!);
  assert.equal(lines.length, 1, 'the brief says only that the step replied');
  assert.match(lines[0]!, /: replied in /);
});

// Only a reading that proves its turn was never sent ends it: a sent turn whose page reads unread made nothing of that
// read, not of the turn, so it is read again and never passed on, or Resume would send the step a second time.
test('a sent worker turn whose observe finds its page unread is read again, never passed on as unsent', async (t) => {
  const unread = 'observe unknown: the page shows no account';
  const { database, task, failed } = await workerTask(t, 'observe', {
    error: async () => new AdapterOperationError(unread, { madeNothing: true }), healAfter: 2,
  });

  assert.equal(failed.observe, 2, 'the read is tried again, up to the retries');
  const [turn, next, ...others] = await database.listAttempts(task.taskId);
  assert.equal(others.length, 0);
  assert.notEqual(turn?.state.delivery, 'failed', 'the sent turn is not ended as unsent');
  assert.match(turn?.ambiguityReason ?? '', /^the provider took the turn, but its reply could not be read after 2 reads/);
  assert.notEqual(next?.request.assignmentId, turn?.request.assignmentId,
    'no successor takes the sent turn\'s request: the planner sent a new step');
  assert.deepEqual(await pausedFor(database, task.taskId), [], 'nothing pauses the task');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// A turn whose own input its surface refuses (past the snapshot bounds, a file it does not read, a text longer than one
// browser turn) made nothing too, but trying again cannot change that: it is the planner's to narrow or split.
test('a step whose input its surface refuses goes to the planner, while a fault before it is the harness\'s', async (t) => {
  const decisions: RouterInput[] = [];
  const { database, task, asked, failed } = await workerTask(t, 'preflight', {
    // The first prepare finds the page unread, a fault; its retry reaches the input bound the bridge adapter keeps.
    error: async (n, request, workspace) => {
      if (n === 1) return new AdapterOperationError(UNREAD, { madeNothing: true });
      const files: LocatedFileArtifact[] = Array.from({ length: 33 }, (_, index) => ({
        artifactId: `input-${index}`, readiness: 'ready', workspaceId: 'workspace-1', relativePath: `many/${index}.txt`,
        revisionHash: 'a'.repeat(64), sourceTimestamp: '2026-09-19T00:00:00.000Z', provenance: 'user_supplied',
        accessMethod: 'snapshot', sourceRoot: workspace,
      }));
      return browserTurn(request, files, { tier: 'snapshot', workspaceRoot: workspace })
        .then(() => new Error('the snapshot bounds took 33 files'), (error: Error) => error);
    },
    decide: (input) => {
      decisions.push(input);
      return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
    },
  });

  assert.equal(failed.preflight, 2, 'the unread page is tried again, and the retry meets the refused input');
  assert.deepEqual(await pausedFor(database, task.taskId), [], 'neither pauses the task');
  assert.equal(asked.length, 2, 'the planner is asked again with the refusal');
  const lines = resultLines(asked[1]!);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /blocked; snapshot input exceeds 32 artifacts; narrow or split/);
  assert.doesNotMatch(lines[0]!, /shows no account/, 'the fault before it never reaches the planner');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// A Stop asks every turn of its task to cancel. A send that proved it made nothing after the Stop is not passed on: no
// successor takes the step's request and holds its chat for a task that never resumes.
test('a worker turn whose submit proved it made nothing after its task was stopped is not passed on', async (t) => {
  const { database, task, failed } = await workerTask(t, 'submit', {
    error: async (_n, _request, _workspace, stop) => {
      await stop();
      return new NativeTurnNotSentError(COMPOSER);
    },
  });

  assert.equal(failed.submit, 1);
  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  const turns = await database.listAttempts(task.taskId);
  assert.equal(turns.length, 1, 'no successor takes the stopped turn\'s request');
  assert.equal(await database.readActiveTurn(turns[0]!.sessionId), null, 'and nothing holds its chat');
});

// The same holds where a reading proves the turn unsent: after the Stop it ends as unsent, read no more, and pauses
// nothing, since the stopped task has no Resume to send a successor.
test('a worker turn whose observe proved it never reached the product after its task was stopped ends, not passed on',
  async (t) => {
    const { database, task, failed } = await workerTask(t, 'observe', {
      error: async (_n, _request, _workspace, stop) => {
        await stop();
        return new NativeTurnNotSentError(NEVER_SHOWN);
      },
    });

    assert.equal(failed.observe, 1, 'the reading is not tried again');
    assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
    const turns = await database.listAttempts(task.taskId);
    assert.deepEqual(turns.map(({ state }) => state.delivery), ['failed'], 'it ends unsent, and no successor takes it');
    assert.equal(await database.readActiveTurn(turns[0]!.sessionId), null, 'and nothing holds its chat');
    assert.deepEqual(await pauseDetails(database, task.taskId), []);
  });

/**
 * A routed coordinator whose planner page fails its first `failures` submits as never sent, its task allowed `turns`
 * native turns: every send that began spends one, a send its page proved unsent included.
 */
async function plannerTask(t: TestContext, failures: number, turns?: number) {
  const { database } = await routerSupport.setup(t, false);
  if (turns !== undefined) {
    const allowed = routerSupport.policy();
    allowed.autonomy.max_autonomous_native_turns_per_task = turns;
    await database.savePolicy(allowed, 1, '2026-09-19T00:00:00.000Z');
  }
  const adapter = new routerSupport.RouterAdapter();
  let failed = 0;
  const briefs: string[] = [];
  const submit = adapter.submit.bind(adapter);
  const { service, drain, clock } = routerSupport.routedService(database, { resolve: async () => adapter });
  adapter.submit = async (locator: string, turn: RecordedTurn) => {
    briefs.push(turn.request.objective);
    if (failed < failures) {
      failed++;
      // A submit takes time to prove it pressed nothing, so a successor is prepared after its predecessor.
      clock.advanceTo(clock.after(1_000));
      throw new NativeTurnNotSentError(HIDDEN);
    }
    return submit(locator, turn);
  };
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await drain();
  const chats = async () => (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
  return { database, service, drain, task, briefs, failed: () => failed, chats };
}

test('a planner turn whose submit once proved it never reached the product is tried again, never refused',
  async (t) => {
    const { database, task, briefs, failed, chats } = await plannerTask(t, 1);

    assert.equal(failed(), 1);
    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner replies to the retry');
    assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never paused');
    const events = await eventTypes(database, task.taskId);
    assert.ok(!events.includes('router_decision_rejected'), 'a brief the planner never received is no refused decision');
    assert.ok(!events.includes('routing_rejected'));
    assert.equal(briefs.length, 2);
    assert.equal(briefs[1], briefs[0], 'the planner never read a brief, so it is sent the same full brief again');
    assert.ok(!/REFUSED|your last decision was refused/.test(briefs[1]!), 'and is told of no refusal');
    assert.equal((await chats()).length, 1, 'in the task\'s one chat');
  });

// A planner chat whose page keeps refusing its turn is given up like a lost chat: the route asks again in a new chat.
// A new chat that fails the same way leaves the planner unreachable, which only the owner can mend.
test('a planner chat whose submits keep proving nothing was sent is replaced, then the task waits for its owner',
  async (t) => {
    // Two chats of two tries each spend four turns; a budget of four would pause the task for its budget first.
    const { database, task, failed, chats } = await plannerTask(t, Number.POSITIVE_INFINITY, 2 * TRIES + 2);

    assert.equal(failed(), 2 * TRIES, 'each chat is tried within the one retry ceiling');
    assert.equal((await chats()).length, 2, 'the spent chat is replaced by a new one');
    assert.equal((await database.readTask(task.taskId))?.state, 'paused', 'the planner is unreachable');
    assert.deepEqual(await pausedFor(database, task.taskId), ['routing_blocked'], 'the pause says routing is blocked');
    const events = await eventTypes(database, task.taskId);
    assert.ok(!events.includes('router_decision_rejected'), 'no brief was received, so no decision was refused');
    assert.equal((await database.turnLeaseUsage()).all, 0, 'no spent planner turn holds a slot');
  });

// The successor of a planner turn that made nothing takes its request and pins whole, the snapshot of what its brief
// shows with them: once it replies, the chat is known to have read that brief, so its task's next turn there is a delta.
test('a planner turn passed on after its submit made nothing leaves the chat a delta brief next, once it replies',
  async (t) => {
    const { database, service, drain, task, briefs, chats } = await plannerTask(t, 1);
    const finished = (await database.readTask(task.taskId))!;
    assert.equal(finished.state, 'completed');

    await service.addInstruction(task.taskId, 'one more thing', finished.instructionRevision);
    await drain();

    assert.equal(briefs.length, 3);
    assert.equal(briefs[1], briefs[0], 'the successor sends the brief its predecessor did not');
    assert.match(briefs[2]!, /^UPDATE since your last brief\. /, 'the chat read the brief its successor sent');
    assert.match(briefs[2]!, /one more thing/);
    assert.equal((await chats()).length, 1, 'all in the task\'s one chat');
  });

// A busy page made nothing too, but it has its own rule: nothing is sent into a busy page, and the
// task routes again. The busy reading at a submit is no fault of the harness to pause on.
test('a worker turn whose submit found its session busy goes to the planner, as the busy rule says', async (t) => {
  const busy = 'submit unknown: the native session is busy: the operation\'s deadline passed before its turn to show a page began';
  const decisions: RouterInput[] = [];
  const { database, task, asked, failed } = await workerTask(t, 'submit', {
    error: async () => new NativeSessionBusyError(busy),
    decide: (input) => {
      decisions.push(input);
      return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
    },
  });

  assert.equal(failed.submit, 1);
  assert.deepEqual(await pausedFor(database, task.taskId), [], 'a busy session pauses nothing');
  assert.equal(asked.length, 2, 'the task routes again');
  const lines = resultLines(asked[1]!);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /blocked; .*the native session is busy/);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// A submit's send that began and was refused busy ends unsent, whatever the busy answer says: one that says nothing never
// defers the send into a read of a turn that was not sent.
test('a worker turn whose begun submit was refused busy with no message ends unsent and is never read', async (t) => {
  const decisions: RouterInput[] = [];
  const { database, task, asked, failed } = await workerTask(t, 'submit', {
    error: async () => new NativeSessionBusyError(''),
    decide: (input) => {
      decisions.push(input);
      return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
    },
  });

  assert.equal(failed.submit, 1);
  assert.deepEqual(await pausedFor(database, task.taskId), [], 'a busy session pauses nothing');
  const [turn, ...others] = await database.listAttempts(task.taskId);
  assert.deepEqual(others, [], 'it is not tried again');
  assert.ok(turn?.sendStartedAt, 'its send began');
  assert.equal(turn?.state.delivery, 'failed', 'it ends unsent, never delivery unknown');
  assert.match(turn?.ambiguityReason ?? '', /busy/);
  assert.equal(asked.length, 2, 'the task routes again');
  assert.match(resultLines(asked[1]!)[0]!, /blocked; .*busy/);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// A setup the page names as gone or covered (a pinned model its menu no longer offers, a sign-in drawn over the page)
// made nothing, and no other try changes it: it is no fault of the harness, so its step is blocked at once, the stage
// named in the brief its planner reads, and the task routes again without a retry or a pause.
test('a worker step whose setup the page names as gone is blocked and routed at once, naming its stage', async (t) => {
  const gone = 'prepare_turn unknown, stopped at model_gone: browser operation could not be verified: model ' +
    'selection could not be verified (menu step: model "GPT-5.5" is no longer offered: its menu lists "Latest", ' +
    '"GPT-5.5 Pro")';
  assert.equal(harnessFault(new NativeSetupBlockedError(gone)), false, 'no fault of the harness');
  assert.equal(harnessFault(new NativeTurnNotSentError(COMPOSER)), true, 'as an unsent submit is');
  const decisions: RouterInput[] = [];
  const { database, task, asked, failed } = await workerTask(t, 'preflight', {
    error: async () => new NativeSetupBlockedError(gone),
    decide: (input) => {
      decisions.push(input);
      return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
    },
  });

  assert.equal(failed.preflight, 1, 'never tried again');
  assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
  assert.ok(!(await eventTypes(database, task.taskId)).includes('operation_retrying'));
  const [step] = await database.listAssignments(task.taskId);
  assert.equal(step?.state, 'blocked');
  assert.equal(asked.length, 2, 'the planner is asked again at once');
  const lines = resultLines(asked[1]!);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /blocked, failure class capability_changed; .*stopped at model_gone/,
    'the brief names where the setup stopped');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

/**
 * What the browser adapter throws for a prepare of `request` whose bridge gave `answer`: the real adapter, reading the
 * answer through its one checked failure field, over a client that answers only that.
 */
async function preparedThrough(
  answer: Awaited<ReturnType<NativeBridgeOperationClient['invoke']>> | NativeBridgeOperationClient['invoke'],
  request: TurnRequest, workspaceRoot: string,
): Promise<Error> {
  const adapter = await bridgeAdapter(typeof answer === 'function' ? answer : async () => answer, workspaceRoot);
  try {
    await adapter.preflight!('https://chatgpt.com/c/conversation-1', request);
  } catch (error) {
    return error as Error;
  }
  return assert.fail('the prepare answered');
}

/** What the browser adapter throws for a prepared submit of `request` whose bridge client fails with `failure`. */
async function submittedThrough(failure: Error, request: TurnRequest, workspaceRoot: string): Promise<Error> {
  const adapter = await bridgeAdapter(async () => { throw failure; }, workspaceRoot);
  try {
    await adapter.submit('https://chatgpt.com/c/conversation-1', {
      attemptId: request.attemptId, request, state: { delivery: 'unknown', turn: 'not_started', artifact: 'pending' },
      nativeAttemptAnchor: 'anchor-1',
    });
  } catch (error) {
    return error as Error;
  }
  return assert.fail('the submit answered');
}

/** The real browser adapter of the test's target, its bridge client answering by `invoke`. */
async function bridgeAdapter(
  invoke: NativeBridgeOperationClient['invoke'], workspaceRoot: string,
): Promise<NativeAdapter> {
  const surface = {
    target: TARGET, capacityPoolId: 'fake-pool', source: 'maintainer_experiment' as const,
    grant: { surfaceKey: TARGET.key, providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1',
      accountId: 'native-account-1' },
    operations: everyOperation(() => ({ support: 'supported' as const, evidence: 'maintainer_experiment' as const })),
  };
  const { endpointResolver } = createNativeBridgeEndpointComposition(async () => surface, () => ({ invoke }));
  return await endpointResolver.resolve(TARGET,
    { workspaceRoot, additionalWorkspaceRoots: [], sessionId: 'session-bridge' }) as NativeAdapter;
}

// A submit whose bridge client failed other than by never reaching the browser (the host answered twice) may have been
// sent: its delivery is recorded unknown and the turn is read, never sent again by a successor.
test('a worker submit whose bridge client failed after it may have gone records delivery unknown, never resent',
  async (t) => {
    const why = 'native bridge returned multiple responses';
    const { database, service, task, failed } = await workerTask(t, 'submit', {
      error: (_n, request, workspaceRoot) => submittedThrough(new Error(why), request, workspaceRoot),
      untilFault: true,
    });

    assert.equal(failed.submit, 1);
    const [turn, ...others] = await database.listAttempts(task.taskId);
    assert.deepEqual(others, [], 'no successor takes its request');
    assert.equal(turn?.state.delivery, 'unknown', 'its delivery is unknown');
    assert.equal(turn?.ambiguityReason, why);
    await service.runUntilIdle();
    assert.equal(failed.submit, 1, 'it is never sent again');
    assert.equal((await database.listAttempts(task.taskId)).length, 1, 'no successor takes its request');
    assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
  });

// A prepare whose page proved it sent nothing, stopped at a step no other try is known to fail at, made nothing: the
// bridge says so in its one checked failure field, whatever its detail's words begin with. It is a setup fault of the
// harness, tried again within the one retry ceiling; past it, its step is blocked naming where it stopped, and the task
// routes again. It never pauses.
test('a prepare whose page proved nothing sent is retried, then blocks its step, never pausing', async (t) => {
  const answer = {
    status: 'unknown', stage: 'locate', sent: false,
    detail: 'browser operation could not be verified: native mode selection could not be verified',
  } as const;
  const decisions: RouterInput[] = [];
  const { database, task, asked, failed } = await workerTask(t, 'preflight', {
    error: (_n, request, workspaceRoot) => preparedThrough(answer, request, workspaceRoot),
    decide: (input) => {
      decisions.push(input);
      return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
    },
  });

  assert.equal(failed.preflight, TRIES, 'tried within the one retry ceiling, then no more');
  assert.ok((await eventTypes(database, task.taskId)).includes('operation_retrying'), 'the retry is announced');
  assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
  assert.deepEqual(await pauseDetails(database, task.taskId), []);
  const [step] = await database.listAssignments(task.taskId);
  assert.equal(step?.state, 'blocked', 'the spent step is blocked');
  assert.ok((await eventTypes(database, task.taskId)).includes('worker_blocked'), 'and routes the task');
  assert.equal(asked.length, 2, 'the planner is asked again once the tries are spent');
  const lines = resultLines(asked[1]!);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /blocked; .*stopped at locate/, 'the brief names where the prepare stopped');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner\'s next decision is acted on');
});

// A prepare whose page the worker could not reach ("Receiving end does not exist" until its polls ran out) is
// answered by the worker itself, as no page step answered it: it sent nothing, and says so in the same checked field,
// so its setup is the harness's fault, tried again, then blocked and routed; the task never pauses.
test('a prepare the worker answers itself, its page never reached, is retried, then blocks its step, never pausing',
  async (t) => {
    const { requestId: _answered, ...answer } = bridgeContract.failedClosed(
      { requestId: 'request-prepare', operation: 'prepare_turn' },
      'browser operation failed closed: Could not establish connection. Receiving end does not exist.');
    const decisions: RouterInput[] = [];
    const { database, task, asked, failed } = await workerTask(t, 'preflight', {
      error: (_n, request, workspaceRoot) => preparedThrough(answer as Awaited<ReturnType<
        NativeBridgeOperationClient['invoke']>>, request, workspaceRoot),
      decide: (input) => {
        decisions.push(input);
        return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
      },
    });

    assert.equal(failed.preflight, TRIES, 'tried within the one retry ceiling, then no more');
    assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
    const [step] = await database.listAssignments(task.taskId);
    assert.equal(step?.state, 'blocked', 'the spent step is blocked');
    assert.match(resultLines(asked[1]!)[0]!, /blocked; .*stopped at no_page_answer.*Receiving end does not exist/,
      'the brief names where the prepare stopped and why');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner\'s next decision is acted on');
  });

// A popup left over the page that is no sign-in, authorization or payment dialog, which Escape and its own controls did
// not close, made nothing and may leave on its own: a fault of the harness, its setup tried again within the one retry
// ceiling, then its step blocked and routed. A sign-in, authorization or payment dialog is the account-holder's to
// answer, so no other try changes it: its step is blocked at once (owner, 2026-11-24). The task never pauses for either.
for (const [stage, tries] of [['obstructed:unknown', TRIES], ['obstructed:auth', 1]] as const) {
  test(`a prepare whose page is covered at ${stage} is ${tries > 1 ? 'retried, then blocks' : 'blocked at once in'
  } its step, and its task routes again`, async (t) => {
    const answer = {
      status: 'unknown', stage, sent: false,
      detail: `browser operation could not be verified: model menu control is covered by dialog "${
        stage === 'obstructed:auth' ? 'Log in to continue' : 'Choose a workspace'}" (buttons: "Personal", "Team")`,
    } as const;
    const decisions: RouterInput[] = [];
    const { database, task, asked, failed } = await workerTask(t, 'preflight', {
      error: (_n, request, workspaceRoot) => preparedThrough(answer, request, workspaceRoot),
      decide: (input) => {
        decisions.push(input);
        return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
      },
    });

    assert.equal(failed.preflight, tries, tries > 1 ? 'tried within the one retry ceiling, then no more'
      : 'never tried again');
    assert.equal((await eventTypes(database, task.taskId)).includes('operation_retrying'), tries > 1);
    assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
    const [step] = await database.listAssignments(task.taskId);
    assert.equal(step?.state, 'blocked');
    assert.ok((await eventTypes(database, task.taskId)).includes('worker_blocked'), 'and routes the task');
    assert.equal(asked.length, 2, 'the planner, with the task still active, is asked again');
    const lines = resultLines(asked[1]!);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, new RegExp(`blocked.*; .*stopped at ${stage}`), 'the brief names where the prepare stopped');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner\'s next decision is acted on');
  });
}

/**
 * What the app's client reads for a prepare that the native host delivered to the browser and then lost: the real host
 * and client, the browser `lost` once the request reached it, by disconnecting (Chrome quit, or its extension's worker
 * died) or by never answering within the host's wait.
 */
async function hostLostPrepare(lost: 'disconnected' | 'silent'): Promise<
  Awaited<ReturnType<NativeBridgeOperationClient['invoke']>>
> {
  const directory = await mkdtemp(join(socketTmp, 'native-ai-host-'));
  const browserInput = new PassThrough();
  const browserOutput = new PassThrough();
  const key = createInstallationKey();
  const socketPath = join(directory, 'bridge.sock');
  const broker = await startNativeMessagingBroker({
    socketPath, installationKey: async () => key.publicKey, browserInput, browserOutput, responseTimeoutMs: 20,
  });
  try {
    const grant = { surfaceKey: TARGET.key, providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1',
      accountId: 'native-account-1' };
    browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
      'fromChrome'));
    while ((await browserProfileSockets(socketPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
    browserOutput.once('data', () => { if (lost === 'disconnected') browserInput.end(); });
    return await new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant })
      .invoke('prepare_turn', { attemptId: 'attempt-1' }, { conversationLocator: 'https://chatgpt.com/c/conversation-1' });
  } finally {
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  }
}

// A prepare the native host delivered and then lost, as when Chrome quits or its extension's worker dies with the
// prepare in flight, or the browser gives no answer within the host's wait, sent nothing: a prepare never sends a turn.
// It is the harness's fault, tried again within the one retry ceiling, then its step blocked and routed; the task never
// pauses.
for (const [lost, detail] of [
  ['disconnected', /browser bridge disconnected/], ['silent', /browser bridge response timed out/],
] as const) {
  test(`a prepare the native host lost (browser ${lost}) is retried, then blocks its step, never pausing`,
    async (t) => {
      const decisions: RouterInput[] = [];
      const { database, task, asked, failed } = await workerTask(t, 'preflight', {
        error: async (_n, request, workspaceRoot) =>
          preparedThrough(await hostLostPrepare(lost), request, workspaceRoot),
        decide: (input) => {
          decisions.push(input);
          return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
        },
      });

      assert.equal(failed.preflight, TRIES, 'tried within the one retry ceiling, then no more');
      assert.ok((await eventTypes(database, task.taskId)).includes('operation_retrying'), 'the retry is announced');
      assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
      const [step] = await database.listAssignments(task.taskId);
      assert.equal(step?.state, 'blocked', 'the spent step is blocked');
      assert.ok((await eventTypes(database, task.taskId)).includes('worker_blocked'), 'and routes the task');
      assert.equal(asked.length, 2, 'the planner, with the task still active, is asked again');
      assert.match(resultLines(asked[1]!)[0]!, detail, 'the brief names why the prepare failed');
      assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner\'s next decision is acted on');
    });
}

/**
 * What the app's client reads for a prepare whose native host stopped (Chrome quit, or the app was replaced) while the
 * prepare's connection waited between its challenge and its invocation, as the host read its installation key: the
 * real host and client.
 */
async function hostClosedPrepare(): Promise<Awaited<ReturnType<NativeBridgeOperationClient['invoke']>>> {
  const directory = await mkdtemp(join(socketTmp, 'native-ai-host-'));
  const browserInput = new PassThrough();
  const key = createInstallationKey();
  const socketPath = join(directory, 'bridge.sock');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let lookups = 0;
  const broker = await startNativeMessagingBroker({
    socketPath, browserInput, browserOutput: new PassThrough(),
    installationKey: async () => { lookups += 1; await held; return key.publicKey; },
  });
  try {
    const grant = { surfaceKey: TARGET.key, providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1',
      accountId: 'native-account-1' };
    browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
      'fromChrome'));
    while ((await browserProfileSockets(socketPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
    const answer = new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant })
      .invoke('prepare_turn', { attemptId: 'attempt-1' }, { conversationLocator: 'https://chatgpt.com/c/conversation-1' });
    while (lookups === 0) await new Promise((done) => setTimeout(done, 5));
    browserInput.end();
    const closing = broker.close();
    release();
    try {
      return await answer;
    } finally {
      await closing;
    }
  } finally {
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  }
}

// A prepare the native host never relayed, because the host stopped as Chrome quit or the app was replaced while
// its connection waited to be let in, never reached the browser: it made nothing. It is the harness's fault, tried again
// within the one retry ceiling, then its step blocked and routed; the task never pauses.
test('a prepare the native host stopped before relaying it is retried, then blocks its step, never pausing',
  async (t) => {
    const decisions: RouterInput[] = [];
    const { database, task, asked, failed } = await workerTask(t, 'preflight', {
      error: (_n, request, workspaceRoot) => preparedThrough(hostClosedPrepare, request, workspaceRoot),
      decide: (input) => {
        decisions.push(input);
        return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
      },
    });

    assert.equal(failed.preflight, TRIES, 'tried within the one retry ceiling, then no more');
    assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
    const [step] = await database.listAssignments(task.taskId);
    assert.equal(step?.state, 'blocked', 'the spent step is blocked');
    assert.ok((await eventTypes(database, task.taskId)).includes('worker_blocked'), 'and routes the task');
    assert.match(resultLines(asked[1]!)[0]!, /native host is closed/, 'the brief names why the prepare failed');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner\'s next decision is acted on');
  });

/**
 * What the app's client reads for a prepare whose native host refused its connection at authentication, before relaying
 * anything: its installation key config could not be read, as while the app replaces host.json. The real host and
 * client.
 */
async function hostRefusedPrepare(): Promise<Awaited<ReturnType<NativeBridgeOperationClient['invoke']>>> {
  const directory = await mkdtemp(join(socketTmp, 'native-ai-host-'));
  const browserInput = new PassThrough();
  const key = createInstallationKey();
  const socketPath = join(directory, 'bridge.sock');
  const broker = await startNativeMessagingBroker({
    socketPath, browserInput, browserOutput: new PassThrough(),
    installationKey: async () => { throw new Error('EACCES: host.json is being replaced'); },
  });
  try {
    const grant = { surfaceKey: TARGET.key, providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1',
      accountId: 'native-account-1' };
    browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
      'fromChrome'));
    while ((await browserProfileSockets(socketPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
    return await new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant })
      .invoke('prepare_turn', { attemptId: 'attempt-1' }, { conversationLocator: 'https://chatgpt.com/c/conversation-1' });
  } finally {
    await broker.close();
    await rm(directory, { recursive: true, force: true });
  }
}

// A prepare its native host refused at authentication, before relaying anything, never reached the browser: it
// made nothing. It is the harness's fault, tried again within the one retry ceiling, then its step blocked and routed;
// the task never pauses.
test('a prepare the native host refused at authentication is retried, then blocks its step, never pausing',
  async (t) => {
    const decisions: RouterInput[] = [];
    const { database, task, asked, failed } = await workerTask(t, 'preflight', {
      error: (_n, request, workspaceRoot) => preparedThrough(hostRefusedPrepare, request, workspaceRoot),
      decide: (input) => {
        decisions.push(input);
        return decisions.length === 1 ? sendUntilReplied(input) : finishDecision();
      },
    });

    assert.equal(failed.preflight, TRIES, 'tried within the one retry ceiling, then no more');
    assert.deepEqual(await pausedFor(database, task.taskId), [], 'the task never pauses for it');
    const [step] = await database.listAssignments(task.taskId);
    assert.equal(step?.state, 'blocked', 'the spent step is blocked');
    assert.ok((await eventTypes(database, task.taskId)).includes('worker_blocked'), 'and routes the task');
    assert.match(resultLines(asked[1]!)[0]!, /native host config is unreadable or invalid/,
      'the brief names why the prepare failed');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner\'s next decision is acted on');
  });
