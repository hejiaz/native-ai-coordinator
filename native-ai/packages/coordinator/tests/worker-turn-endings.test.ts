// How a worker turn ends, for every way an adapter operation can keep failing: the operation (preflight, submit,
// observe, collect, cancel), the error the adapter answers, and the task's state when the failures start. The table in
// fixtures/worker-turn-endings.json is what the app did on 2026-12-10, recorded before the turn processor's error
// handling is restructured; a cell that changes is a behaviour change and must be chosen, not slipped in.
// An account's own answer (NativeAccountUnusableError) is left out: what it records and ends at each operation is
// pinned in derived-targets.test.ts; the ending rule then takes the input-refused row's path.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  AdapterOperationError, NativeSessionBusyError, NativeSessionLostError,
  NativeSetupBlockedError, NativeTurnFailedError, NativeTurnInputRefusedError, NativeTurnNotSentError,
  NativeUsageLimitError, type RecordedTurn,
} from '@native-ai/endpoint';
import type { PlannerDecision, RouterInput } from '@native-ai/routing';

import { CoordinatorService } from '../src/index.ts';
import { FakeClock, FakeEndpoint, SequentialIds, TARGET, finishDecision, policy, sendDecision, targets } from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

const ERRORS: Record<string, () => Error> = {
  not_sent: () => new NativeTurnNotSentError('the page shows no such turn'),
  made_nothing: () => new AdapterOperationError('the bridge made nothing', { madeNothing: true }),
  unknown: () => new AdapterOperationError('the bridge answer was lost'),
  lost: () => new NativeSessionLostError('the conversation is gone'),
  lost_made_nothing: () => new NativeSessionLostError('the conversation is gone, nothing pressed', { madeNothing: true }),
  busy: () => new NativeSessionBusyError('another reply is streaming'),
  turn_failed: () => new NativeTurnFailedError('the page says something went wrong'),
  usage_limit: () => new NativeUsageLimitError('usage limit reached'),
  setup_blocked: () => new NativeSetupBlockedError('the mode is not offered'),
  input_refused: () => new NativeTurnInputRefusedError('the file is refused'),
  plain: () => new Error('a plain error'),
};

type Phase = 'preflight' | 'submit' | 'observe' | 'collect' | 'cancel';
type TaskState = 'active' | 'paused' | 'stopped';

class ScriptedEndpoint extends FakeEndpoint {
  failing?: { phase: Phase; error: () => Error };
  private fail(phase: Phase): void {
    if (this.failing?.phase === phase) throw this.failing.error();
  }
  override async preflight() { this.fail('preflight'); return super.preflight(); }
  override async submit(locator: string, turn: RecordedTurn) {
    if (this.failing?.phase === 'submit') { this.submissions++; this.fail('submit'); }
    return super.submit(locator, turn);
  }
  override async observe(locator: string, turn: RecordedTurn) { this.fail('observe'); return super.observe(locator, turn); }
  override async collect(locator: string, turn: RecordedTurn) { this.fail('collect'); return super.collect(locator, turn); }
  override async cancel() { this.fail('cancel'); return super.cancel(); }
}

function oneStep(input: RouterInput): PlannerDecision {
  return input.outcomeContext.length > 0 ? finishDecision() : sendDecision({
    kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Write the report.', artifactIds: [],
  }, input);
}

/** How a worker turn ends when `phase` keeps failing with `error`, its task `state` when the failure starts. */
async function workerEnding(phase: Phase, error: string, state: TaskState): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-turn-endings-'));
  try {
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    try {
      await database.savePolicy(policy(), 0);
      offerTargets(database, targets());
      const endpoint = new ScriptedEndpoint();
      const clock = new FakeClock();
      const service = new CoordinatorService({
        database, endpointResolver: { resolve: async () => endpoint },
        router: { decide: async (input) => oneStep(input) },
        clock, ids: new SequentialIds(), instanceId: 'turn-endings',
      });
      await service.start();
      await service.addWorkspace({
        workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Fixture',
        accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
      });
      const drain = async (rounds: number) => {
        for (let round = 0; round < rounds; round++) {
          await service.runUntilIdle();
          const wake = await database.nextQueueWakeAt();
          if (!wake) break;
          if (Date.parse(wake) > Date.parse(clock.now())) clock.advanceTo(wake);
        }
      };
      const early = phase === 'preflight' || phase === 'submit';
      endpoint.submitAsRunning = phase === 'observe' || phase === 'cancel';
      endpoint.observeAsRunning = endpoint.submitAsRunning;
      const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Write the report.', agentFolder: '.' });
      /** Runs one operation at a time until the task's turn is where `phase` acts on it. */
      const reached = async () => {
        const [turn] = await database.listAttempts(task.taskId);
        if (!turn) return false;
        if (early) return turn.state.delivery === 'prepared';
        // A sent turn is stored running until its reply is collected (uncollectedState); the next operation on it is
        // the collect a completed submit queued, or the observe of a running one.
        return turn.submittedAt !== undefined;
      };
      let thrown = '';
      try {
        for (let step = 0; step < 50 && !await reached(); step++) await service.runUntilIdle({ maxOperations: 1 });
        if (!await reached()) throw new Error(`the turn never reached ${phase}`);
        if (state === 'paused') await service.pauseTask(task.taskId);
        if (state === 'stopped') await service.stopTask(task.taskId);
        endpoint.failing = { phase, error: ERRORS[error]! };
        if (phase === 'cancel') {
          const [attempt] = await database.listAttempts(task.taskId);
          await service.requestSessionCancellation(attempt!.sessionId);
        }
        await drain(60);
      } catch (caught) {
        thrown = ` THROWS ${(caught as Error).constructor.name}: ${(caught as Error).message}`;
      }
      const attempts = await database.listAttempts(task.taskId);
      const after = await database.readTask(task.taskId);
      const events = [...new Set((await database.listEvents(task.taskId)).map(({ type }) => type))].sort();
      const assignments = (await database.listAssignments(task.taskId)).map(({ state: s }) => s);
      const lines = attempts.map(({ state: s, ambiguityReason, cancellation }) =>
        `${s.delivery}/${s.turn}/${s.artifact}${cancellation ? ` cancel=${cancellation.status}` : ''}` +
        `${ambiguityReason ? ` "${ambiguityReason}"` : ''}`);
      return `task=${after?.state} sends=${endpoint.submissions} steps=[${assignments.join(',')}] ` +
        `turns=[${lines.join(' | ')}] events=[${events.join(',')}]${thrown}`;
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const PHASES: readonly Phase[] = ['preflight', 'submit', 'observe', 'collect', 'cancel'];
const STATES: readonly TaskState[] = ['active', 'paused', 'stopped'];
/**
 * A task paused or stopped before its turn's prepare or submit releases the turn unsent, and no adapter is asked: those
 * cells end alike whatever the error, so the early operations are recorded in an active task only.
 */
const statesAt = (phase: Phase): readonly TaskState[] =>
  phase === 'preflight' || phase === 'submit' ? ['active'] : STATES;
const recorded = JSON.parse(
  await readFile(new URL('./fixtures/worker-turn-endings.json', import.meta.url), 'utf8'),
) as Record<string, string>;

test('the recorded table covers every operation, error and task state', () => {
  assert.deepEqual(Object.keys(recorded).sort(), PHASES.flatMap((phase) => Object.keys(ERRORS).flatMap((error) =>
    statesAt(phase).map((state) => `${phase} ${error} ${state}`))).sort());
});

for (const phase of PHASES) {
  test(`a worker turn whose ${phase} keeps failing ends as recorded, for each error and task state`, async () => {
    for (const error of Object.keys(ERRORS)) {
      for (const state of statesAt(phase)) {
        const cell = `${phase} ${error} ${state}`;
        assert.equal(await workerEnding(phase, error, state), recorded[cell], cell);
      }
    }
  });
}
