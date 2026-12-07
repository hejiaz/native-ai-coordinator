import { NativeSessionBusyError, type NativeAdapter } from '@native-ai/endpoint';

import { coordinatorFault, type QueueItemRecord, type SessionInputTurnRecord } from '../database.ts';
import { NativeSessionRuntime } from './native-session-runtime.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from './processor-base.ts';
import { message, requireString } from './queue-payload.ts';
import { sessionInputRequest } from './session-input-request.ts';

/** Delivers exact-session inputs without changing the task instruction revision. */
export class SessionInputProcessor extends CoordinatorProcessorBase {
  private readonly sessions: NativeSessionRuntime;

  constructor(runtime: CoordinatorProcessorState) {
    super(runtime);
    this.sessions = new NativeSessionRuntime(runtime);
  }

  /**
   * Prepares a queued Ask or queued input as its own native turn once its exact session is free; the queued turn
   * lifecycle then sends, observes and collects it like any other turn. Its session's adapter is resolved first: a page
   * busy there pressed nothing, and the input waits by the busy rule (busyPastLimit); any other failure but the
   * coordinator's own faults (coordinatorFault), and a wait past the turn-time limit, end the input before any
   * turn of it, its owner told why. Neither pauses its task.
   */
  async process(item: QueueItemRecord): Promise<boolean> {
    const inputId = requireString(item.payload.inputId, 'inputId');
    const input = await this.database.readSessionInput(inputId);
    if (!input || input.state !== 'queued') return false;
    const [task, session] = await Promise.all([
      this.requireTask(input.taskId),
      this.requireSession(input.sessionId),
    ]);
    let adapter: NativeAdapter;
    try {
      adapter = await this.sessions.adapterFor(session, task.workspaceId);
    } catch (error) {
      if (coordinatorFault(error)) throw error;
      await this.recordAccountAnswer(session.requested, error);
      const why = error instanceof NativeSessionBusyError
        ? await this.busyPastLimit(item, error, 'turn')
        : message(error);
      await this.database.refuseSessionInput(inputId, item.queueItemId, why, this.clock.now());
      return false;
    }
    const at = this.clock.now();
    const turn: SessionInputTurnRecord = {
      attemptId: inputId,
      request: sessionInputRequest(task, input),
      taskId: input.taskId,
      sessionId: input.sessionId,
      transport: adapter.transportId,
      capacityPoolId: adapter.capacityPoolId,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
      preparedAt: at,
      updatedAt: at,
    };
    const prepared = await this.database.prepareSessionInputTurn(
      turn, item.queueItemId, this.queue('send', input.taskId, { attemptId: inputId }, at, 90),
      this.instanceId,
    );
    return prepared.status === 'waiting' && this.waitForTurn(item);
  }
}
