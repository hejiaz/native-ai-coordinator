import {
  NativeAccountUnusableError, NativeSetupBlockedError, type NativeAdapter, type NativeSessionBusyError,
} from '@native-ai/endpoint';
import type {
  AssignmentRecord,
  EventRecord,
  NativeSessionRecord,
  ResolvedTarget,
  TaskRecord,
} from '@native-ai/shared';
import {
  QUEUE_URGENCY, ResourceBusyError, TURN_BUDGET_EXHAUSTED, type CoordinatorDatabase, type NativeTurnRecord,
  type QueueItemRecord, type QueueKind, type TurnLeaseKind,
} from '../database.ts';
import type {
  Clock,
  CoordinatorEvent,
  CoordinatorRouter,
  CoordinatorServiceOptions,
  CoordinatorSubscriber,
  EndpointResolver,
  IdGenerator,
} from './contracts.ts';
import { capacityWait, queueRetryCount, readPayload, requireString } from './queue-payload.ts';
import { readsHeldTurn } from './queue-retry.ts';
import { boundedPollDelay, busyPastTurnLimit, HELD_TURN_POLL_MS, retriesSpent, type BusyWait } from './retry-policy.ts';

export interface CoordinatorProcessorState {
  database: CoordinatorDatabase;
  endpointResolver: EndpointResolver;
  router: CoordinatorRouter;
  clock: Clock;
  ids: IdGenerator;
  instanceId: string;
  adapters: Map<string, NativeAdapter>;
  subscribers: Set<CoordinatorSubscriber>;
}

export function createProcessorState(options: CoordinatorServiceOptions): CoordinatorProcessorState {
  return {
    database: options.database,
    endpointResolver: options.endpointResolver,
    router: options.router,
    clock: options.clock ?? new SystemClock(),
    ids: options.ids ?? new RandomIds(),
    instanceId: options.instanceId,
    adapters: new Map(),
    subscribers: new Set(),
  };
}

export abstract class CoordinatorProcessorBase {
  protected readonly runtime: CoordinatorProcessorState;

  protected constructor(runtime: CoordinatorProcessorState) {
    this.runtime = runtime;
  }

  protected get database(): CoordinatorDatabase { return this.runtime.database; }
  protected get endpointResolver(): EndpointResolver { return this.runtime.endpointResolver; }
  protected get router(): CoordinatorRouter { return this.runtime.router; }
  protected get clock(): Clock { return this.runtime.clock; }
  protected get instanceId(): string { return this.runtime.instanceId; }
  protected get adapters(): Map<string, NativeAdapter> { return this.runtime.adapters; }
  protected get subscribers(): Set<CoordinatorSubscriber> { return this.runtime.subscribers; }

  protected assignment(
    task: TaskRecord,
    objective: string,
    sessionId: string | null,
    deliveryFingerprint: string,
    at: string,
    worktreeId: string | undefined,
    planning: AssignmentRecord['planning'],
  ): AssignmentRecord {
    const assignmentId = this.id('assignment');
    return {
      assignmentId, taskId: task.taskId, sessionId, objective, deliveryFingerprint,
      instructionRevision: task.instructionRevision,
      ...(worktreeId ? { worktreeId } : {}),
      planning: structuredClone(planning),
      state: 'queued', createdAt: at, updatedAt: at,
    };
  }

  protected queue(
    kind: QueueKind,
    taskId: string | null,
    payload: Record<string, unknown>,
    at: string,
    urgency = QUEUE_URGENCY[kind],
  ): QueueItemRecord {
    return {
      queueItemId: this.id(`queue-${kind}`), taskId, kind, urgency, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload, createdAt: at, updatedAt: at,
    };
  }

  protected async enqueuePendingRoute(taskId: string): Promise<void> {
    const [task, events] = await Promise.all([
      this.database.readTask(taskId),
      this.database.listEvents(taskId),
    ]);
    if (task?.state === 'active' && events.some((event) => event.handledAt === undefined)) {
      const at = this.clock.now();
      await this.database.enqueue(this.queue('route', taskId, { reason: 'pending_event_after_route' }, at, 70));
    }
  }

  /**
   * Whether a `kind` turn would be refused its lease now, by the rule acquisition applies. Work that would come before
   * such a turn asks it first and waits; the lease still decides.
   */
  protected async turnLeaseRefused(kind: TurnLeaseKind): Promise<boolean> {
    return await this.database.turnLeaseRefusal(kind) !== null;
  }

  /**
   * The busy rule for `item`, an open, a send or a read whose session answered busy (`busy`) at any of its operations:
   * nothing was pressed or read, and it waits, by the one wait rule, and is tried again, until it has waited since it
   * was queued past the turn-time limit. Returns why it goes no further then; while it waits, throws ResourceBusyError,
   * which defers `item`.
   */
  protected async busyPastLimit(
    item: QueueItemRecord, busy: NativeSessionBusyError, waiting: BusyWait,
  ): Promise<string> {
    const over = busyPastTurnLimit({
      since: item.createdAt, waiting, now: this.clock.now(), shown: busy.message,
      autonomy: (await this.database.readPolicy())?.policy.autonomy,
    });
    if (!over) throw new ResourceBusyError(busy.message);
    return over;
  }

  /** Requeues `item` to check again, by the one wait rule, for what another turn holds. */
  protected async waitForTurn(item: QueueItemRecord): Promise<true> {
    const { delayMs, payload } = capacityWait(item.payload);
    await this.database.requeue(item.queueItemId, this.clock.after(delayMs), this.clock.now(), payload);
    return true;
  }

  /** Queues the next route of `taskId`, with `payload`, after route `item`'s wait by the one wait rule (to `capMs`). */
  protected async routeAfterWait(
    item: QueueItemRecord, taskId: string, payload: Record<string, unknown>, capMs?: number,
  ): Promise<void> {
    const { delayMs, payload: { capacityWaitCount } } = capacityWait(item.payload, capMs);
    await this.database.enqueue(
      this.queue('route', taskId, { ...payload, capacityWaitCount }, this.clock.after(delayMs), 60),
    );
  }

  /**
   * Retries `item` within the policy's retry ceiling, telling the app: it is requeued after the bounded poll delay of
   * its retries while its task is active, a read without its one read's fields (readPayload). A paused task's read of a
   * held turn is read on slowly instead (requeueHeldRead), and nothing else of a paused or stopped task is retried. At
   * the ceiling `item` is left to its caller, which ends it; nothing here pauses a task. Returns whether `item` was
   * requeued.
   */
  protected async retryWithinPolicy(item: QueueItemRecord): Promise<boolean> {
    const retryCount = queueRetryCount(item.payload);
    if (!item.taskId || retryCount === null) return false;
    const [task, policy] = await Promise.all([this.database.readTask(item.taskId), this.database.readPolicy()]);
    if (task?.state === 'paused' && readsHeldTurn(item)) return this.requeueHeldRead(item);
    const autonomy = policy?.policy.autonomy;
    if (task?.state !== 'active' || retriesSpent(retryCount, autonomy)) return false;
    // Retries are left only under a saved policy (retriesSpent).
    const ceiling = autonomy!.max_retries_per_attempt;
    const payload = readsHeldTurn(item) ? readPayload(item.payload) : item.payload;
    await this.database.requeue(item.queueItemId, this.clock.after(boundedPollDelay(retryCount)),
      this.clock.now(), { ...payload, retryCount: retryCount + 1 });
    this.emit({
      type: 'operation_retrying', taskId: item.taskId, detail: `${item.kind} retry ${retryCount + 1} of ${ceiling}`,
    });
    return true;
  }

  /**
   * Reads a held turn again in about a minute, with `payload`'s counts: the turn holds its capacity pool until a read
   * shows it ended, so it is watched slowly rather than abandoned. Its page is read as it is, never loaded again, and it
   * waits for no turn (readPayload).
   */
  protected async requeueHeldRead(item: QueueItemRecord, payload = item.payload): Promise<true> {
    await this.database.requeue(item.queueItemId, this.clock.after(HELD_TURN_POLL_MS), this.clock.now(),
      readPayload(payload));
    return true;
  }

  /**
   * Pauses `taskId` for the owner and records why in one commit: a `type` event from `source` whose payload carries
   * `detail`. A `handled` event is kept for the owner, never handed to the router as a pending event; `failed` names
   * the leased queue item that paused the task, which fails with it.
   */
  protected async pauseForOwner(
    taskId: string,
    type: string,
    detail: string,
    { payload = {}, handled = false, failed, source = 'coordinator' }: {
      payload?: object; handled?: boolean; failed?: string; source?: 'coordinator' | 'router' | 'user';
    } = {},
  ): Promise<void> {
    const at = this.clock.now();
    const event = this.event(taskId, source, type, { ...payload, detail }, at);
    await this.database.pauseForOwner(handled ? { ...event, handledAt: at } : event, { failed });
  }

  /** Pauses `taskId` for the owner because its turn budget is spent; `payload` and `failed` as for pauseForOwner. */
  protected async pauseForSpentBudget(taskId: string, options: { payload?: object; failed?: string } = {}) {
    await this.pauseForOwner(taskId, 'budget_exhausted', TURN_BUDGET_EXHAUSTED, options);
    this.emit({ type: 'budget_exhausted', taskId });
  }

  /**
   * An operation on `target` whose error found its account not usable keeps that answer as the account's latest
   * observation, reading no models, so planning stops offering the account until a check finds it again. One whose
   * page, showing its account, no longer offered its pinned model keeps what the menu offered instead as the models of
   * the modes a check reading that menu answers (the observation keeps its other modes, see saveAccountObservation),
   * so planning offers the current names; the target itself is never changed to one of them.
   */
  protected async recordAccountAnswer(target: ResolvedTarget, error: unknown): Promise<void> {
    const bindingId = target.key.accountBindingId;
    const observedAt = this.clock.now();
    if (error instanceof NativeAccountUnusableError) {
      await this.database.saveAccountObservation({ bindingId, observedAt, ...error.answer, models: {} });
    } else if (error instanceof NativeSetupBlockedError && error.offeredModels) {
      await this.database.saveAccountObservation({
        bindingId, observedAt, state: 'signed_in', models: error.offeredModels,
      });
    }
  }

  protected event<P>(
    taskId: string, source: string, type: string, payload: P, at: string,
  ): EventRecord & { payload: P } {
    const eventId = this.id('event');
    return { eventId, taskId, source, correlationId: eventId, type, payload, receivedAt: at };
  }

  protected async requireTask(taskId: string): Promise<TaskRecord> {
    const task = await this.database.readTask(taskId);
    if (!task) throw new Error(`unknown task: ${taskId}`);
    return task;
  }

  protected async requireTurn(attemptId: string): Promise<NativeTurnRecord> {
    const turn = await this.database.readTurn(attemptId);
    if (!turn) throw new Error(`unknown attempt: ${attemptId}`);
    return turn;
  }

  protected async requireSession(sessionId: string): Promise<NativeSessionRecord> {
    const session = await this.database.readSession(sessionId);
    if (!session) throw new Error(`unknown session: ${sessionId}`);
    return session;
  }

  protected async requireActiveCurrentTask(item: QueueItemRecord): Promise<TaskRecord | null> {
    const task = await this.requireTask(requireString(item.taskId, `${item.kind} taskId`));
    return task.state === 'active' ? task : null;
  }

  protected id(prefix: string): string {
    return `${this.instanceId}:${this.runtime.ids.next(prefix)}`;
  }

  protected emit(event: CoordinatorEvent): void {
    for (const listener of this.subscribers) {
      try { listener(event); } catch { /* observers cannot change committed coordinator semantics */ }
    }
  }
}

class SystemClock implements Clock {
  now(): string { return new Date().toISOString(); }
  after(milliseconds: number): string { return new Date(Date.now() + milliseconds).toISOString(); }
}

class RandomIds implements IdGenerator {
  next(prefix: string): string { return `${prefix}-${crypto.randomUUID()}`; }
}
