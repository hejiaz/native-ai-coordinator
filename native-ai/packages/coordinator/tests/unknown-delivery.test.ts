import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';

import {
  NativeSessionBusyError, NativeTurnNotSentError, type AttemptSnapshot, type RecordedTurn,
} from '@native-ai/endpoint';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { renderFullBrief, type PlannerDecision, type RouterInput } from '@native-ai/routing';
import { PENDING_NATIVE_LOCATOR } from '@native-ai/shared';

import { CoordinatorService } from '../src/index.ts';
import { NativeSessionRuntime } from '../src/runtime/native-session-runtime.ts';
import { FakeClock, FakeEndpoint, SequentialIds, TARGET, finishDecision, policy, sendDecision, targets } from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// A turn whose delivery stays unknown past the retries the policy allows never pauses its
// task. A chat with its conversation is loaded again and its transcript read once: the turn's own message there is
// delivery acknowledged, and the turn is read on; neither the message nor a reply there proves it unsent, and it is
// tried again as any unsent turn is. Where that cannot tell (a new chat with no conversation yet, a read that fails or
// still cannot tell), the step is blocked and routed to the planner, which is told the turn may have been sent and
// was not sent again. A turn that may have been sent is never sent again.

/** What the sending page showed of the turn, each read before the conversation is loaded again. */
const SHOWN = 'this turn\'s message not seen 200 s after the turn started (this page loaded after the turn started)';
/** What a transcript read that proves the turn unsent says (the adapter's answer for it). */
/** Why a read was refused before its page was shown (the extension's busy answer for a deadline passed first). */
const BUSY = 'the native session is busy: the operation\'s deadline passed before its turn to show a page began';
const ABSENT = 'observe unknown: the turn was not sent: the conversation loaded again shows neither this turn\'s ' +
  'message nor a reply';

/**
 * What the conversation loaded again shows: the turn's message, the turn delivered and still running, the turn
 * delivered with its reply unreadable, a read that fails as the owner pauses the task, an unreadable page read as the
 * owner stops the task, neither it nor a reply, an unreadable page, a read that fails, a read refused busy some times
 * (then the message) or every time.
 */
type Transcript =
  'present' | 'running' | 'delivered' | 'paused' | 'stopped' | 'absent' | 'ambiguous' | 'fails' | 'busy' | 'alwaysBusy';

/** The step the planner sends until a step replied or was blocked, and then its finish. */
function sendOnce(input: RouterInput): PlannerDecision {
  return input.outcomeContext.length > 0 ? finishDecision() : sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Write the one-page report.', artifactIds: [],
  }, input);
}

/**
 * A task whose one step's first turn is sent but whose delivery its page never shows: each read of it answers unknown
 * (or fails, where `throws`), and a read of its conversation loaded again answers as `transcript` says. A chat with no
 * `url` keeps no conversation. A surface with `reloadAfterMs` says how long after its send a turn's conversation
 * loaded again can tell (at once by default); one with `surfaceReloads` false, as an official client's, cannot load a
 * conversation again at all. The first `hostDownReads` reads after the send find no adapter (its host unreachable).
 * A read of the conversation loaded again is refused busy `busyReads` times first (once for
 * `busy`). With `reloadWriteFails`, a `running` read of it is followed by the owner raising the retries to 3 and by the
 * write of what it read failing once. The policy's turn-time limit is `turnMinutes` where
 * given; with `policyGone`, no policy is saved while a read before the reload is handled. The clock moves to each wake, as
 * time passes, for up to `rounds` wakes.
 */
async function unknownDelivery(t: TestContext, transcript: Transcript, options: {
  url?: boolean; throws?: boolean; reloadAfterMs?: number; busyReads?: number; turnMinutes?: number; rounds?: number;
  policyGone?: boolean; reloadWriteFails?: boolean; surfaceReloads?: boolean; hostDownReads?: number;
} = {}) {
  const {
    url = true, throws = false, busyReads = transcript === 'busy' ? 1 : 0, turnMinutes, rounds = 12,
    policyGone = false, reloadWriteFails = false, surfaceReloads = true, hostDownReads = 0,
  } = options;
  const reloadAfterMs = options.reloadAfterMs ?? (surfaceReloads ? 0 : undefined);
  const root = await mkdtemp(join(tmpdir(), `native-ai-unknown-delivery-${transcript}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  const saved = policy();
  if (turnMinutes !== undefined) saved.autonomy.max_native_turn_minutes = turnMinutes;
  await database.savePolicy(saved, 0);
  offerTargets(database, targets());
  const readPolicy = database.readPolicy.bind(database);
  let noPolicy = false;
  let retriesRaised = false;
  database.readPolicy = async (revision?: number) => {
    if (revision !== undefined) return readPolicy(revision);
    if (noPolicy) return null;
    const current = await readPolicy();
    return current && retriesRaised ? { ...current, policy: { ...current.policy,
      autonomy: { ...current.policy.autonomy, max_retries_per_attempt: 3 } } } : current;
  };
  const updateAttempt = database.updateAttempt.bind(database);
  let failNextWrite = false;
  database.updateAttempt = (async (...args: Parameters<typeof updateAttempt>) => {
    if (failNextWrite) {
      failNextWrite = false;
      throw new Error('database is locked');
    }
    return updateAttempt(...args);
  }) as typeof updateAttempt;
  /** The payload of each read of the turn as it was leased, and whether it loaded the conversation again. */
  const readPayloads: { reload: boolean; payload: Record<string, unknown> }[] = [];
  const leasedRead = () => {
    const raw = new DatabaseSync(database.databasePath, { readOnly: true });
    try {
      const row = raw.prepare("SELECT payload_json FROM queue_items WHERE kind IN ('observe', 'reconcile') AND " +
        "state='leased'").get() as { payload_json: string } | undefined;
      return row ? JSON.parse(row.payload_json) as Record<string, unknown> : {};
    } finally {
      raw.close();
    }
  };
  const clock = new FakeClock();
  const endpoint = new FakeEndpoint();
  endpoint.submitAsRunning = true;
  if (reloadAfterMs !== undefined) Object.assign(endpoint, { reloadAfterMs });
  if (!url) {
    endpoint.createLocator = PENDING_NATIVE_LOCATOR;
    endpoint.identityLocator = null;
  }
  const adapterFor = NativeSessionRuntime.prototype.adapterFor;
  if (hostDownReads > 0) {
    let down = hostDownReads;
    NativeSessionRuntime.prototype.adapterFor = function (...args: Parameters<typeof adapterFor>) {
      if (endpoint.submissions >= 1 && down > 0) {
        down--;
        return Promise.reject(new Error('native host unreachable: the browser extension is reloading'));
      }
      return adapterFor.apply(this, args);
    };
    t.after(() => { NativeSessionRuntime.prototype.adapterFor = adapterFor; });
  }
  const submit = endpoint.submit.bind(endpoint);
  let sentAt = 0;
  endpoint.submit = async (locator, turn) => {
    const handle = await submit(locator, turn);
    if (endpoint.submissions > 1) return handle;
    sentAt = Date.parse(clock.now());
    return { ...handle, state: { ...handle.state, delivery: 'unknown' }, attemptStartedAtMs: sentAt };
  };
  const observe = endpoint.observe.bind(endpoint);
  const reloads: string[] = [];
  const reloadedAt: number[] = [];
  let readsAfterReload = 0;
  const unknown = (turn: RecordedTurn, detail: string): AttemptSnapshot => ({
    attemptId: turn.attemptId, state: { ...turn.state, delivery: 'unknown', turn: 'unknown' }, detail,
    attemptStartedAtMs: sentAt,
  });
  const running = (turn: RecordedTurn): AttemptSnapshot => ({
    attemptId: turn.attemptId, state: { ...turn.state, delivery: 'acknowledged', turn: 'running' },
    attemptStartedAtMs: sentAt,
  });
  endpoint.observe = async (locator: string, turn: RecordedTurn, read?: { reload?: boolean }) => {
    if (turn.attemptId !== endpoint.submittedAttemptIds[0]) return observe(locator, turn);
    noPolicy = policyGone && !read?.reload;
    readPayloads.push({ reload: read?.reload === true, payload: leasedRead() });
    if (!read?.reload) {
      if (reloads.length > 0) return readsAfterReload++ < 2 ? running(turn) : observe(locator, turn);
      if (throws) throw new Error('observe unknown: the page did not answer');
      return unknown(turn, SHOWN);
    }
    reloads.push(locator);
    reloadedAt.push(Date.parse(clock.now()));
    if (reloads.length <= busyReads || transcript === 'alwaysBusy') {
      throw new NativeSessionBusyError(`observe unknown: ${BUSY}`);
    }
    if (transcript === 'present' || transcript === 'busy') return observe(locator, turn);
    if (transcript === 'running') {
      if (reloadWriteFails) {
        retriesRaised = true;
        failNextWrite = true;
      }
      return running(turn);
    }
    if (transcript === 'delivered') {
      return { ...unknown(turn, 'more than one reply follows the turn message'),
        state: { ...turn.state, delivery: 'acknowledged', turn: 'unknown' } };
    }
    if (transcript === 'absent') throw new NativeTurnNotSentError(ABSENT);
    if (transcript === 'paused') {
      await pause();
      throw new Error('observe unknown: the conversation did not finish loading');
    }
    if (transcript === 'fails') throw new Error('observe unknown: the conversation did not finish loading');
    if (transcript === 'stopped') await stop();
    return unknown(turn, 'the page shows a busy control but not this turn\'s message 260 s after the turn started ' +
      '(this page loaded after the turn started)');
  };
  const asked: { input: RouterInput; taskState: string | undefined }[] = [];
  let taskId = '';
  let pause = async () => {};
  let stop = async () => {};
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input: RouterInput) => {
      asked.push({ input: structuredClone(input), taskState: (await database.readTask(taskId))?.state });
      return sendOnce(input);
    } },
    clock, ids: new SequentialIds(), instanceId: `unknown-delivery-${transcript}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
  taskId = task.taskId;
  pause = async () => { await service.pauseTask(task.taskId); };
  stop = async () => { await service.stopTask(task.taskId); };
  for (let round = 0; round < rounds; round++) {
    await service.runUntilIdle();
    const wake = await database.nextQueueWakeAt();
    if (!wake) break;
    if (Date.parse(wake) > Date.parse(clock.now())) clock.advanceTo(wake);
  }
  const events = (await database.listEvents(task.taskId)).map(({ type }) => type);
  return {
    database, task, endpoint, reloads, reloadedAt, readPayloads, asked, events, sentAt: () => sentAt,
    paused: events.filter((type) => ['reconciliation_required', 'operation_failed', 'routing_blocked'].includes(type)),
  };
}

/** The lines of the planner's brief that say how each step ended. */
function resultLines(input: RouterInput): string[] {
  return renderFullBrief(input, SEED_MODEL_NOTES).text.split('\n').filter((line) => /^- step-\d+, /.test(line));
}

test('a turn whose delivery stays unknown, its conversation showing its message, is read on as delivered', async (t) => {
  const { database, task, endpoint, reloads, asked, paused } = await unknownDelivery(t, 'present');

  assert.deepEqual(reloads, ['fake-session'], 'its conversation is loaded again and read, once');
  assert.deepEqual(paused, [], 'the task never pauses');
  assert.equal(endpoint.submissions, 1, 'nothing is sent again');
  const [turn, ...others] = await database.listAttempts(task.taskId);
  assert.equal(others.length, 0);
  assert.deepEqual([turn?.state.delivery, turn?.state.turn], ['acknowledged', 'completed']);
  assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['candidate_ready']);
  assert.equal(asked.length, 2);
  assert.match(resultLines(asked[1]!.input)[0]!, /: replied in /);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('a turn whose delivery stays unknown, its conversation showing neither it nor a reply, is tried again unsent',
  async (t) => {
    const { database, task, endpoint, reloads, asked, events, paused } = await unknownDelivery(t, 'absent');

    assert.deepEqual(reloads, ['fake-session']);
    assert.deepEqual(paused, [], 'the task never pauses');
    assert.equal(endpoint.submissions, 2, 'the turn proved unsent is sent once more');
    assert.ok(events.includes('operation_retrying'), 'the retry is announced');
    const [first, second, ...others] = await database.listAttempts(task.taskId);
    assert.equal(others.length, 0);
    assert.equal(first?.state.delivery, 'failed', 'the first turn ended unsent');
    assert.equal(second?.state.turn, 'completed');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['candidate_ready']);
    assert.equal(asked.length, 2, 'the planner is asked nothing about a turn the retry sent');
    const lines = resultLines(asked[1]!.input);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /: replied in /);
  });

for (const [label, transcript, url] of [
  ['its chat has no conversation yet', 'present', false],
  ['its conversation loaded again cannot be read', 'fails', true],
  ['its conversation loaded again cannot tell', 'ambiguous', true],
] as const) {
  test(`a turn whose delivery stays unknown and ${label} blocks its step for the planner, possibly sent, not resent`,
    async (t) => {
      const { database, task, endpoint, reloads, asked, events, paused } = await unknownDelivery(t, transcript, { url });

      assert.equal(reloads.length, url ? 1 : 0, url ? 'its conversation is loaded again and read, once'
        : 'a chat with no conversation is never loaded again');
      assert.deepEqual(paused, [], 'the task never pauses');
      assert.equal(endpoint.submissions, 1, 'a turn that may have been sent is never sent again');
      assert.equal((await database.listAttempts(task.taskId)).length, 1);
      assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
      assert.ok(events.includes('worker_blocked'), 'the step is routed to the planner');
      assert.equal(asked.length, 2);
      assert.equal(asked[1]!.taskState, 'active', 'the planner decides while the task is active');
      const lines = resultLines(asked[1]!.input);
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /blocked; /);
      assert.match(lines[0]!, /may have been sent/, 'the brief says the turn may have been sent');
      assert.match(lines[0]!, /not sent again/, 'and that it was not sent again');
    });
}

// Only a surface that declares when a conversation loaded again can tell (reloadAfterMs) can load one again: an official
// client's turn whose delivery stays unknown settles at once, and nothing claims its conversation was loaded again.
test('a turn whose delivery stays unknown on a surface that cannot load its conversation again settles at once',
  async (t) => {
    const { database, task, endpoint, reloads, asked, paused } = await unknownDelivery(t, 'present', {
      surfaceReloads: false,
    });

    assert.deepEqual(reloads, [], 'no read loads its conversation again');
    assert.deepEqual(paused, [], 'the task never pauses');
    assert.equal(endpoint.submissions, 1, 'a turn that may have been sent is never sent again');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    const [line] = resultLines(asked[1]!.input);
    assert.match(line!, /its surface cannot load the conversation again/);
    assert.match(line!, /may have been sent/);
    assert.doesNotMatch(line!, /loaded again/, 'the brief never says a conversation was loaded again');
  });

// A read that found no adapter knows nothing of its surface: it is not one that cannot load a conversation again, so
// the turn's conversation is still loaded again and read once. Only a surface resolved without reloadAfterMs cannot,
// and then nothing claims a conversation was loaded again.
test('a turn whose reads found no adapter is still loaded again once; only a resolved surface decides it cannot',
  async (t) => {
    const browser = await unknownDelivery(t, 'present', { hostDownReads: 2 });
    assert.deepEqual(browser.reloads, ['fake-session'], 'its conversation is loaded again and read, once');
    assert.deepEqual(browser.paused, []);
    assert.equal(browser.endpoint.submissions, 1);
    assert.equal((await browser.database.readTask(browser.task.taskId))?.state, 'completed');

    const client = await unknownDelivery(t, 'present', { hostDownReads: 2, surfaceReloads: false });
    assert.deepEqual(client.reloads, [], 'a surface that cannot load a conversation again is never asked to');
    assert.deepEqual(client.paused, []);
    assert.equal(client.endpoint.submissions, 1);
    assert.deepEqual((await client.database.listAssignments(client.task.taskId)).map(({ state }) => state),
      ['blocked']);
    const [line] = resultLines(client.asked[1]!.input);
    assert.match(line!, /its surface cannot load the conversation again/);
    assert.doesNotMatch(line!, /loaded again/, 'the brief never says a conversation was loaded again');
  });

// The provider may take a turn and draw or keep it some time after its send: a conversation loaded again proves nothing
// before the surface's send deadline, so its one reload is not spent before then.
test('a turn whose delivery stays unknown has its conversation loaded again no earlier than its surface can tell',
  async (t) => {
    const { reloadedAt, sentAt, paused, database, task } = await unknownDelivery(t, 'present', { reloadAfterMs: 180_000 });

    assert.equal(reloadedAt.length, 1);
    assert.ok(reloadedAt[0]! >= sentAt() + 180_000,
      `loaded again ${(reloadedAt[0]! - sentAt()) / 1000} s after its send, not before 180 s`);
    assert.deepEqual(paused, []);
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

test('a read of a conversation loaded again that finds the turn running is not loaded again at the next read',
  async (t) => {
    const { reloads, endpoint, paused, database, task } = await unknownDelivery(t, 'running');

    assert.equal(reloads.length, 1, 'the next reads read the page as it is');
    assert.equal(endpoint.submissions, 1);
    assert.deepEqual(paused, []);
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

test('a turn whose delivery is unknown and whose reads fail past the retries is loaded again, then routed, never paused',
  async (t) => {
    const { reloads, endpoint, paused, database, task, asked } = await unknownDelivery(t, 'ambiguous', { throws: true });

    assert.equal(reloads.length, 1, 'the failing reads end in one read of the conversation loaded again');
    assert.deepEqual(paused, [], 'the task never pauses');
    assert.equal(endpoint.submissions, 1);
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.match(resultLines(asked[1]!.input)[0]!, /may have been sent/);
  });

// A read refused busy before its page was shown loaded nothing: it is not the one reload, and is tried again.
test('a read of a conversation to be loaded again that is refused busy is tried again, not counted as the reload',
  async (t) => {
    const delivered = await unknownDelivery(t, 'busy');
    assert.equal(delivered.reloads.length, 2, 'the refused read is tried again');
    assert.deepEqual(delivered.paused, []);
    assert.equal((await delivered.database.readTask(delivered.task.taskId))?.state, 'completed');
  });

// A missing policy allows no retries: a thrown read with none saved has spent them, and settles as any read past them.
test('a thrown read of a turn whose delivery is unknown, with no policy saved, settles and routes, never paused',
  async (t) => {
    const { reloads, endpoint, paused, database, task, asked, events } = await unknownDelivery(t, 'fails', {
      throws: true, policyGone: true,
    });

    assert.deepEqual(paused, [], 'the task never pauses');
    assert.equal(reloads.length, 1, 'its conversation is loaded again and read, once');
    assert.equal(endpoint.submissions, 1, 'a turn that may have been sent is never sent again');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.ok(events.includes('worker_blocked'), 'the step is routed to the planner');
    assert.match(resultLines(asked[1]!.input)[0]!, /may have been sent/);
  });

// A read refused busy waits by the one busy rule every other busy wait follows: the turn-time limit, counted from when
// the read was first queued, never the policy's retries.
test('a read of a conversation to be loaded again that stays busy waits within the turn-time limit, then settles',
  async (t) => {
    const waited = await unknownDelivery(t, 'busy', { busyReads: 3 });
    assert.equal(waited.reloads.length, 4, 'refused more times than the retries allow, it still waits within the limit');
    assert.deepEqual(waited.paused, []);
    assert.equal(waited.endpoint.submissions, 1);
    assert.equal((await waited.database.readTask(waited.task.taskId))?.state, 'completed');

    const limited = await unknownDelivery(t, 'alwaysBusy', { turnMinutes: 1, rounds: 80 });
    assert.ok(limited.reloads.length > 2, 'it waits past the retries the policy allows');
    assert.ok(limited.reloadedAt.at(-1)! - limited.sentAt() >= 50_000, 'it waits until about the turn-time limit');
    assert.deepEqual(limited.paused, []);
    assert.equal(limited.endpoint.submissions, 1);
    assert.deepEqual((await limited.database.listAssignments(limited.task.taskId)).map(({ state }) => state),
      ['blocked']);
    const [line] = resultLines(limited.asked[1]!.input);
    assert.match(line!, /turn limit, so it was not read again/);
    assert.match(line!, /may have been sent/);
    assert.doesNotMatch(line!, /loaded again/, 'the brief never says a conversation was loaded again that was not');
  });

// The fields of one read (its reload, its capacity waits) belong to that read only: the reads after it carry neither,
// so a released turn lease, which brings forward what waits for a turn, does not pull them forward, and a read retried
// by the policy reads its page as it is.
test('a read after a capacity wait or a failed reload read carries neither the reload nor the capacity waits',
  async (t) => {
    const waited = await unknownDelivery(t, 'running', { busyReads: 1 });
    assert.equal(waited.reloads.length, 2, 'the refused read is tried again, then the turn read on');
    const after = waited.readPayloads.filter(({ reload }) => !reload).slice(-2);
    assert.equal(after.length, 2);
    for (const { payload } of after) {
      assert.equal(payload.capacityWaitCount, undefined, 'a later read does not wait for a turn');
      assert.equal(payload.reload, undefined);
    }
    assert.deepEqual(waited.paused, []);
    assert.equal((await waited.database.readTask(waited.task.taskId))?.state, 'completed');

    const retried = await unknownDelivery(t, 'running', { reloadWriteFails: true });
    assert.equal(retried.reloads.length, 1, 'the read retried by the policy does not load the conversation again');
    const reloadRead = retried.readPayloads.findIndex(({ reload }) => reload);
    assert.equal(retried.readPayloads[reloadRead + 1]?.payload.retryCount,
      Number(retried.readPayloads[reloadRead]!.payload.retryCount) + 1, 'the failed read is retried by the policy');
    assert.equal(retried.endpoint.submissions, 1);
    assert.deepEqual(retried.paused, []);
    assert.equal((await retried.database.readTask(retried.task.taskId))?.state, 'completed');
  });

// A turn whose conversation loaded again shows it taken, its reply still unreadable past the retries, ends as a taken
// turn whose reply stays unreadable does: its step is blocked and routed, never paused, and it is not sent again.
test('a turn its conversation loaded again shows taken, its reply unreadable, blocks its step and routes, never paused',
  async (t) => {
    const { database, task, reloads, endpoint, paused, events, asked } = await unknownDelivery(t, 'delivered');

    assert.equal(reloads.length, 1, 'the reads after it read the page as it is');
    assert.deepEqual(paused, [], 'the task never pauses');
    assert.equal(endpoint.submissions, 1, 'a turn the provider took is never sent again');
    assert.deepEqual((await database.listAssignments(task.taskId)).map(({ state }) => state), ['blocked']);
    assert.ok(events.includes('worker_blocked'), 'the step is routed to the planner');
    const [line] = resultLines(asked[1]!.input);
    assert.match(line!, /the provider took the turn, but its reply could not be read after \d+ reads/);
    assert.match(line!, /it was not sent again/);
  });

// A read of a conversation loaded again that fails as the owner pauses the task is read on slowly while the task is
// paused, its page as it is: it is never loaded again at each read.
test('a turn whose read fails as its task is paused is read on slowly, never loaded again', async (t) => {
  const { reloads, endpoint, paused, database, task } = await unknownDelivery(t, 'paused');

  assert.equal(reloads.length, 1, 'the held reads read the page as it is');
  assert.equal(endpoint.submissions, 1);
  assert.deepEqual(paused, [], 'only the owner paused it');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
});

// A read whose task the owner stops while its page is read decides by the task as it is once the read ends: a stopped
// task's turn is no longer waited on, never read on slowly as a paused task's is.
test('a turn whose unreadable read ends after its task was stopped is let go, never read on slowly', async (t) => {
  const { reloads, endpoint, paused, database, task } = await unknownDelivery(t, 'stopped');

  assert.equal(reloads.length, 1);
  assert.equal(endpoint.submissions, 1, 'it is never sent again');
  assert.deepEqual(paused, []);
  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  const turn = await database.readTurn(endpoint.submittedAttemptIds[0]!);
  assert.match(turn?.ambiguityReason ?? '', /^task stopped with the native turn unresolved; /);
  assert.match(turn?.ambiguityReason ?? '', /did not show whether the provider took it|260 s after the turn started/);
});
