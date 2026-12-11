import { extname } from 'node:path';

import {
  AdapterOperationError, NativeAccountUnusableError, NativeSessionBusyError, NativeSessionLostError,
  NativeSetupBlockedError, NativeTurnFailedError, NativeTurnInputRefusedError, NativeTurnNotCompletedError,
  NativeTurnNotSentError, NativeUsageLimitError, isConcreteLocator, manifestQuotaPoolId, resolveReadyFileInputs, turnStartedAtMs, validateResourceObservation,
} from '@native-ai/endpoint';
import type { NativeAdapter, SubscriptionResourceObservation } from '@native-ai/endpoint';
import { artifactMatchesExecutionLocation, boundedText, isTurnTerminal, sha256 } from '@native-ai/shared';
import type {
  AttemptRecord, NativeSessionRecord, OutcomeRecord, ReadyFileArtifactRef, ResolvedTarget,
} from '@native-ai/shared';
import {
  deliverableName, deliverablePath, filesChangedSince, firstFreeName, freeName, landArtifact, moveExportedFile, sessionOutputFolder, stepReplyPath,
} from '@native-ai/workspace';
import {
  completesWithoutReply, ConversationChangedError, coordinatorFault, ResourceBusyError, type NativeTurnRecord,
  type QueueItemRecord, type QueueKind,
} from '../database.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from './processor-base.ts';
import { boundedPollDelay, heldTurn, retriesSpent } from './retry-policy.ts';
import { INVALID_STORED_TURN, storedTurnPhase, uncollectedState, type StoredTurnPhase } from './stored-turn.ts';
import {
  message,
  queuePollCount,
  queueRetryCount,
  readPayload,
  requireString,
} from './queue-payload.ts';
import { persistSubscriptionResourceObservation } from '../routing/resource-observer.ts';
import { observedCancellation } from './cancellation-evidence.ts';
import type { NativeSessionRuntime } from './native-session-runtime.ts';
import { assignmentExecutionLocation, stampArtifactLocation } from './workspace-location.ts';
import { artifactSourceResolver } from './input-artifact-authority.ts';
import {
  type CollectResult,
  failLostTurn,
  readReply,
  recordUnknownUsage,
  TURN_KINDS,
  type TurnFailure,
  type TurnKindContext,
  turnCollected,
} from './turn-kinds.ts';

const STOPPED_TURN_OPERATIONS = new Set<QueueKind>(['observe', 'reconcile', 'cancel']);

/** The file a worker turn's reply is saved as, which its outcome names as the step's reply. */
const replyArtifactId = (attemptId: string) => `artifact:${attemptId}:reply`;

export class TurnProcessor extends CoordinatorProcessorBase {
  private readonly sessions: NativeSessionRuntime;

  constructor(runtime: CoordinatorProcessorState, sessions: NativeSessionRuntime) {
    super(runtime);
    this.sessions = sessions;
  }

  async processSend(item: QueueItemRecord): Promise<boolean> {
    const attemptId = requireString(item.payload.attemptId, 'attemptId');
    let attempt = await this.requireTurn(attemptId);
    // Once the native send has started, only observation may decide the outcome.
    if (attempt.sendStartedAt) {
      await this.database.enqueue(this.queue('reconcile', attempt.taskId, { attemptId }, this.clock.now(), 80));
      return false;
    }
    // A turn cancelled before its send is settled by its cancel item; it must not reach the native product.
    if (attempt.cancellation || attempt.state.delivery !== 'prepared') return false;
    const task = await this.requireTask(attempt.taskId);
    // Every other authority of a turn is checked once, where its send begins; its input files are read here.
    const inputError = await resolveReadyFileInputs(
      attempt.request, artifactSourceResolver(this.database, task.workspaceId),
    ).then(() => null, message);
    if (inputError) {
      await this.failTurn(attempt, inputError, { unsent: true });
      return false;
    }
    const session = await this.requireSession(attempt.sessionId);
    let adapter: NativeAdapter;
    let locator: string;
    let prepared: Awaited<ReturnType<NonNullable<NativeAdapter['preflight']>>>;
    try {
      // A chat with no conversation is the coordinator's own fault (adapterFor), known before the send begins.
      adapter = await this.sessions.adapterFor(session, task.workspaceId);
      locator = requireString(session.nativeLocator, 'native locator');
      prepared = await adapter.preflight?.(locator, attempt.request);
    } catch (error) {
      return this.endOnAdapterError(item, attempt, session, error);
    }
    if (prepared?.nativeAttemptAnchor) {
      attempt = await this.database.updateAttempt(attemptId, {
        state: attempt.state,
        updatedAt: this.clock.now(),
        nativeAttemptAnchor: prepared.nativeAttemptAnchor,
      });
    }
    const begun = await this.database.beginAttemptSend(attemptId, item.queueItemId, this.clock.now());
    if (begun.status === 'rejected') {
      this.emit({ type: 'configuration_changed', taskId: attempt.taskId, detail: begun.reason });
      return true;
    }
    attempt = begun.attempt;
    try {
      const result = await adapter.submit(locator, attempt);
      if (!await this.bindObservedSession(attempt, result)) return false;
      await this.database.updateAttempt(attemptId, {
        state: uncollectedState(result.state),
        updatedAt: this.clock.now(),
        submittedAt: this.clock.now(),
        nativeTurnId: result.nativeTurnId,
        attemptStartedAtMs: result.attemptStartedAtMs,
      });
      await this.database.enqueue(this.queue(
        result.state.turn === 'completed' ? 'collect' : 'observe', attempt.taskId, { attemptId }, this.clock.now(),
      ));
    } catch (error) {
      return this.endOnAdapterError(item, attempt, session, error);
    }
    return false;
  }

  async processObserve(item: QueueItemRecord): Promise<boolean> {
    const attemptId = requireString(item.payload.attemptId, 'attemptId');
    const attempt = await this.requireTurn(attemptId);
    const phase = storedTurnPhase(attempt, turnCollected(attempt));
    if (phase === 'collected' || phase === 'invalid') {
      await this.database.enqueue(this.queue('collect', attempt.taskId, { attemptId }, this.clock.now(), 65));
      return false;
    }
    if (phase === 'failed') {
      await TURN_KINDS[attempt.request.requestKind].settle(this.kinds, attempt, phase);
      return false;
    }
    // A turn left prepared is sent again by a send queued as of its prepare, so a wait on a busy page counts from there
    // (busyPastTurnLimit), across the pause or restart that held it.
    if (phase === 'unsent') {
      const send = this.queue('send', attempt.taskId, { attemptId }, this.clock.now());
      await this.database.enqueue({ ...send, createdAt: attempt.preparedAt });
      return false;
    }
    const session = await this.requireSession(attempt.sessionId);
    const task = await this.requireTask(attempt.taskId);
    // A read that loads the turn's conversation again (see unreadableTurn) is made once; the reads after it do not.
    const payload = readPayload(item.payload);
    const reload = item.payload.reload === true;
    let observed: Awaited<ReturnType<NativeAdapter['observe']>>;
    let adapter: NativeAdapter | undefined;
    try {
      adapter = await this.sessions.adapterFor(session, task.workspaceId);
      observed = await adapter.observe(requireString(session.nativeLocator, 'native locator'), attempt, {
        reload: reload && surfaceReloads(adapter) === true,
      });
    } catch (error) {
      return this.endOnAdapterError(item, attempt, session, error, adapter);
    }
    if (!await this.bindObservedSession(attempt, observed)) return false;
    const cancellation = attempt.cancellation?.status === 'requested'
      ? observedCancellation(attempt.cancellation.requestedAt, observed.state.turn, this.clock.now())
      : attempt.cancellation;
    const updated = await this.database.updateAttempt<NativeTurnRecord>(attemptId, {
      state: uncollectedState(observed.state),
      updatedAt: this.clock.now(),
      nativeTurnId: observed.nativeTurnId,
      attemptStartedAtMs: observed.attemptStartedAtMs,
      ...(cancellation ? { cancellation } : {}),
    });
    if (observed.state.turn !== 'running' && observed.state.turn !== 'unknown' &&
        attempt.request.requestKind === 'worker' && await this.database.hasOutcomeForAttempt(attemptId)) {
      await this.endWait(updated, `the turn ${observed.state.turn === 'completed' ? 'ended' : 'failed'} after its ` +
        'step was blocked; its reply was not collected');
    } else if (observed.state.turn === 'completed') {
      await this.database.enqueue(this.queue('collect', attempt.taskId, { attemptId }, this.clock.now(), 65));
    } else if (observed.state.turn === 'failed') {
      // A refused tier, model or permission routes again elsewhere.
      await this.failTurn(attempt, observed.detail ?? 'native turn failed',
        { classification: observed.classification });
    } else {
      // retryCount counts consecutive unknown reads, so polls of a running turn never spend the retry an unknown may
      // take; pollCount only spaces the polls out.
      const retryCount = observed.state.turn === 'unknown' ? queueRetryCount(item.payload) ?? 0 : 0;
      const pollCount = queuePollCount(item.payload);
      const held = heldTurn({
        turn: observed.state.turn, detail: observed.detail, retryCount, sendStartedAt: attempt.sendStartedAt,
        now: this.clock.now(), autonomy: (await this.database.readPolicy())?.policy.autonomy,
      });
      // A turn whose state stays unknown ends by its kind in unreadableTurn; one past the turn-time limit, in
      // pastTurnLimit.
      if (held && !held.unknown) return this.pastTurnLimit(item, updated, held, { ...payload, retryCount, pollCount });
      if (held) {
        return this.unreadableTurn(item, updated, session.nativeLocator, adapter, {
          why: held.detail, unread: false, reads: retryCount + 1, payload: { ...payload, retryCount, pollCount },
        });
      }
      await this.database.requeue(item.queueItemId, this.clock.after(boundedPollDelay(pollCount)), this.clock.now(), {
        ...payload,
        retryCount: observed.state.turn === 'unknown' ? retryCount + 1 : 0,
        pollCount: pollCount + 1,
      });
      return true;
    }
    return false;
  }

  async processCollect(item: QueueItemRecord): Promise<boolean> {
    const attemptId = requireString(item.payload.attemptId, 'attemptId');
    const turn = await this.requireTurn(attemptId);
    const phase = storedTurnPhase(turn, turnCollected(turn));
    if (phase === 'open' || phase === 'unsent') return this.collectTurn(item, turn);
    await TURN_KINDS[turn.request.requestKind].settle(this.kinds, turn, phase);
    return false;
  }

  /** Records the outcome a worker turn a later read finds ended still owes: blocked unless its result is usable. */
  private async settleOutcome(attempt: AttemptRecord, phase: StoredTurnPhase): Promise<void> {
    if (phase === 'collected' && attempt.state.artifact !== 'unavailable') {
      await this.recordCompletedOutcome(attempt, attempt.resultArtifactIds, this.clock.now());
      await recordUnknownUsage(this.kinds, attempt);
      return;
    }
    await this.failWorker(attempt, phase === 'invalid' ? INVALID_STORED_TURN : attempt.ambiguityReason ??
      (phase === 'collected' ? 'native result is unavailable' : 'native turn failed before recovery completed'));
  }

  /**
   * Reads a turn's result from the page and hands it, with its reply (readReply), to the record of its kind. A reply
   * the surface did not attribute to the turn was not read: like any failed read it is read again within the policy,
   * then ends as an unreadable turn does (unreadableTurn), never sent again.
   */
  private async collectTurn(item: QueueItemRecord, turn: NativeTurnRecord): Promise<boolean> {
    const { attemptId } = turn;
    const session = await this.requireSession(turn.sessionId);
    const task = await this.requireTask(turn.taskId);
    let collected: CollectResult;
    let adapter: NativeAdapter | undefined;
    try {
      adapter = await this.sessions.adapterFor(session, task.workspaceId);
      collected = await adapter.collect(requireString(session.nativeLocator, 'native locator'), turn);
    } catch (error) {
      if (!(error instanceof NativeTurnNotCompletedError)) {
        return this.endOnAdapterError(item, turn, session, error, adapter);
      }
      // The page shows the turn still going, so it goes back to being observed; it is never resent.
      await this.database.enqueue(this.queue('observe', turn.taskId, { attemptId }, this.clock.now(), 65));
      return false;
    }
    if (collected.subscriptionResource) {
      await this.recordResourceObservation(turn, collected.subscriptionResource);
    }
    const read = readReply(collected, completesWithoutReply(turn));
    if ('unread' in read) {
      if (await this.retryWithinPolicy(item)) return true;
      return this.unreadableTurn(item, turn, session.nativeLocator, adapter, {
        why: read.unread, unread: true, reads: (queueRetryCount(item.payload) ?? 0) + 1,
      });
    }
    await TURN_KINDS[turn.request.requestKind].consume(this.kinds, turn, collected, read.reply);
    return false;
  }

  /**
   * The one outcome for `turn`, read by `item`, once it has run past the owner's turn-time limit since its send began
   * (`held`), whether its page read it running or refused the read busy. A router turn, which only proposes, is lost.
   * A worker turn of an active task blocks its step once, and the task's planner decides what follows: a stall never
   * pauses the task. An Ask's tells the owner of an active task once, the task waiting for them. A stopped task stops
   * waiting on it. Otherwise the turn is still read about once a minute, with `payload`, so its pool is freed as soon as
   * its page shows it ended (see endWait). It is never resent.
   */
  private async pastTurnLimit(
    item: QueueItemRecord, turn: NativeTurnRecord, held: { detail: string; notice: string },
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    if (TURN_KINDS[turn.request.requestKind].onLost === 'fail') {
      await failLostTurn(this.kinds, turn, held.detail);
      return false;
    }
    const task = await this.requireTask(turn.taskId);
    if (task.state === 'active' && turn.request.requestKind === 'worker') {
      if (!await this.database.hasOutcomeForAttempt(turn.attemptId)) {
        await this.recordBlocked(turn as AttemptRecord, held.detail, this.clock.now(), 'blocked', 'worker_blocked');
      }
    } else if (task.state === 'active') {
      await this.pauseForOwner(task.taskId, 'reconciliation_required', held.detail,
        { payload: { attemptId: turn.attemptId } });
      this.emit({ type: 'reconciliation_required', taskId: task.taskId, detail: held.notice });
    }
    return this.heldReadOutsideActiveTask(item, turn, held.detail, payload);
  }

  /**
   * The one end of `item`, a read of held `turn` in a task that is not active, decided by the task as it is now: a
   * stopped task's turn is no longer waited on (`why` says what the last read found); any other's is read on slowly,
   * with `payload`, so its pool is freed as soon as its page shows it ended. Answers whether `item` was queued again.
   */
  private async heldReadOutsideActiveTask(
    item: QueueItemRecord, turn: NativeTurnRecord, why: string, payload = item.payload,
  ): Promise<boolean> {
    if ((await this.requireTask(turn.taskId)).state === 'stopped') {
      await this.stopWaitingOnStoppedTurn(turn, why);
      return false;
    }
    return this.requeueHeldRead(item, payload);
  }

  /** Records a worker turn's collected result and its `reply`, or ends the turn when the app cannot. */
  private async consumeResult(attempt: AttemptRecord, collected: CollectResult, reply: string): Promise<void> {
    try {
      await this.recordCollected(attempt, collected, reply);
    } catch (error) {
      if ((await this.requireTurn(attempt.attemptId)).state.turn === 'failed') throw error;
      await this.failCollected(attempt, `the app could not record the result the product returned: ${message(error)}`);
    }
  }

  /**
   * Records a worker turn's collected result. Its `reply`, or the file the product exported of the reply's type, is
   * saved as the file its step's `saveAs` names in the task's working folder where savedAsPath allows, else in its
   * task's folder as its step's file, whatever the surface. Optional files changed in the native session's output directory are recorded at their exact revision;
   * an already recorded source revision, including a bridge write, is not recorded again. Nothing requested has to exist.
   */
  private async recordCollected(attempt: AttemptRecord, collected: CollectResult, reply: string): Promise<void> {
    const { attemptId, request } = attempt;
    const task = await this.requireTask(attempt.taskId);
    const assignment = await this.database.readAssignment(request.assignmentId);
    if (!assignment) throw new Error(`unknown assignment: ${request.assignmentId}`);
    const location = await assignmentExecutionLocation(this.database, task.workspaceId, assignment);
    const startedAtMs = turnStartedAtMs(attempt);
    const land = async (artifactId: string, outRel: string, reply?: string) => {
      const landed = await landArtifact({
        tier: reply === undefined ? 'live' : 'snapshot', workspaceDir: location.rootPath, workspaceId: task.workspaceId,
        artifactId, producerAttemptId: attemptId, producerAssignmentId: request.assignmentId, outRel, reply,
        attemptStartedAtMs: startedAtMs,
      });
      return landed.artifact && stampArtifactLocation(landed.artifact, location);
    };
    const known = await this.database.listArtifacts(task.taskId);
    const recorded = (path: string, revisionHash: string) => known.some((candidate) =>
      candidate.readiness === 'ready' && candidate.relativePath === path && candidate.revisionHash === revisionHash &&
      artifactMatchesExecutionLocation(candidate, location));
    const stepFile = stepReplyPath(request.taskFolder,
      { actionId: assignment.planning.actionId, assignmentId: assignment.assignmentId });
    // No file already in the working folder is replaced, the task's own included: every step's result stays on disk.
    const replyPath = await savedAsPath(location.rootPath, request) ?? stepFile;
    const written: ReadyFileArtifactRef[] = [];
    // Exact native exports have their own attributable source; moving one does not make it a native folder write.
    const move = async (artifactId: string, outRel: string) => stampArtifactLocation(await moveExportedFile({
      workspaceDir: location.rootPath, workspaceId: task.workspaceId, source: collected.exportedFile!, outRel,
      artifactId, producerAttemptId: attemptId, producerAssignmentId: request.assignmentId,
    }), location);
    // A file the product exported of the reply's own type is the step's result in its place (a document the reply
    // wrote beside a short note); one of another type (a report's PDF) is kept beside it, under the step's own name.
    const exportedType = collected.exportedFile === undefined ? undefined : extname(collected.exportedFile).toLowerCase();
    const replaced = exportedType !== undefined && exportedType === extname(replyPath).toLowerCase();
    const beside = exportedType !== undefined && !replaced ? stepFile.replace(/\.md$/, exportedType) : undefined;
    if (beside !== undefined) written.push(await move(`artifact:${attemptId}:${sha256(beside).slice(0, 16)}`, beside));
    for (const path of await filesChangedSince(location.rootPath,
      sessionOutputFolder(request.taskFolder, attempt.sessionId), startedAtMs)) {
      const file = await land(`artifact:${attemptId}:${sha256(path).slice(0, 16)}`, path);
      if (file && !recorded(path, file.revisionHash)) written.push(file);
    }
    // A name the disk will not take keeps the reply as its step file, or beside it where the exported file took that
    // name (a document under a save_as of another type): no save_as name ever blocks its step.
    const fallback = beside === stepFile ? freeName(stepFile, 2) : stepFile;
    const saveAt = (path: string) => replaced ? move(replyArtifactId(attemptId), path)
      : land(replyArtifactId(attemptId), path, reply);
    const saved = (replyPath === stepFile ? undefined : await saveAt(replyPath).catch(() => undefined))
      ?? await saveAt(fallback);
    if (!saved) throw new Error(`the reply could not be saved as ${fallback}`);
    const at = this.clock.now();
    for (const file of [saved, ...written]) await this.database.putArtifact(task.taskId, file, at);
    const resultArtifactIds = [saved.artifactId, ...(await this.database.listArtifacts(task.taskId)).flatMap(
      (candidate) => candidate.producerAttemptId === attemptId && candidate.artifactId !== saved.artifactId &&
        candidate.readiness === 'ready' ? [candidate.artifactId] : [],
    )];
    await this.database.appendEvent({
      eventId: `native-reply:${attemptId}`,
      taskId: task.taskId,
      source: 'native',
      correlationId: `native-reply:${attemptId}`,
      type: 'native_reply',
      payload: { attemptId, assignmentId: request.assignmentId, reply, provenance: collected.provenance,
        ...(collected.incomplete ? { incomplete: true } : {}) },
      receivedAt: at,
      handledAt: at,
    });
    await this.database.updateAttempt(attemptId, {
      state: { ...attempt.state, delivery: 'acknowledged', turn: 'completed', artifact: 'ready' },
      updatedAt: at,
      resultArtifactIds,
    });
    await this.recordCompletedOutcome(attempt, resultArtifactIds, at);
    await recordUnknownUsage(this.kinds, attempt);
    this.emit({ type: 'result_ready', taskId: task.taskId });
  }

  /**
   * Where a turn's reply was saved instead of the file its step's `saveAs` names, and why, read from where its saved
   * reply is; undefined when the step named none or the reply is there.
   */
  private async notSavedAs(attempt: AttemptRecord): Promise<string | undefined> {
    const { request } = attempt;
    if (request.saveAs === undefined) return undefined;
    const target = deliverablePath(request.agentFolder, request.saveAs);
    const saved = (await this.database.listArtifacts(attempt.taskId))
      .find(({ artifactId }) => artifactId === replyArtifactId(attempt.attemptId))?.relativePath;
    if (saved === undefined || saved === target) return undefined;
    return `The reply was saved as ${saved}, not as ${request.saveAs}: ${target === undefined
      ? "it is not a file in the task's working folder" : 'that name is taken or could not be written'}.`;
  }

  private async recordCompletedOutcome(
    attempt: AttemptRecord,
    artifactIds: string[],
    at: string,
  ): Promise<void> {
    const [priorOutcomes, currentTask, assignments, events] = await Promise.all([
      this.database.listOutcomes(attempt.taskId),
      this.requireTask(attempt.taskId),
      this.database.listAssignments(attempt.taskId),
      this.database.listEvents(attempt.taskId),
    ]);
    if (priorOutcomes.some((outcome) => outcome.attemptId === attempt.attemptId)) return;
    const nativeReply = events.find(({ eventId }) => eventId === `native-reply:${attempt.attemptId}`);
    const { reply, incomplete } = (nativeReply?.payload as { reply?: string; incomplete?: true } | undefined) ?? {};
    const assignment = assignments.find(({ assignmentId }) => assignmentId === attempt.request.assignmentId);
    if (!assignment) throw new Error(`unknown assignment: ${attempt.request.assignmentId}`);
    // A reply the provider marked incomplete leaves its step partly done; the step and its outcome say so alike.
    const status = incomplete ? 'partial' : 'candidate_ready';
    const notSavedAs = await this.notSavedAs(attempt);
    assignment.state = status;
    assignment.updatedAt = at;
    const outcome: Omit<OutcomeRecord, 'disposition'> = {
      outcomeId: this.id('outcome'),
      assignmentId: attempt.request.assignmentId,
      attemptId: attempt.attemptId,
      instructionRevision: attempt.request.instructionRevision,
      reportedStatus: status,
      conciseFinding: [...notSavedAs ? [notSavedAs] : [],
        incomplete ? 'The native response offers Continue; its reply may be incomplete.'
          : reply === undefined ? 'Native result files are available.'
            : reply.trim() === '' ? 'The native reply was empty.' : `Native reply excerpt: ${boundedText(reply, 1024)}`,
      ].join(' '),
      artifactIds,
      replyArtifactId: replyArtifactId(attempt.attemptId),
      observedAt: at,
    };
    // Collection establishes candidate evidence; the planner judges the result and owns finish.
    await this.database.recordOutcome(
      outcome,
      assignment,
      currentTask.state === 'active'
        ? this.queue('route', attempt.taskId, { reason: 'result_ready', outcomeId: outcome.outcomeId }, at, 70)
        : undefined,
    );
  }

  async processCancel(item: QueueItemRecord): Promise<boolean> {
    const attemptId = requireString(item.payload.attemptId, 'attemptId');
    const attempt = await this.requireTurn(attemptId);
    if (attempt.cancellation && attempt.cancellation.status !== 'requested') return false;
    const requestedAt = attempt.cancellation?.requestedAt ?? this.clock.now();
    if (!attempt.sendStartedAt) {
      const detail = 'cancelled before native send';
      const cancellation = { requestedAt, resultAt: this.clock.now(), status: 'acknowledged' as const, detail };
      await this.failTurn(attempt, detail, { unsent: true, cancellation });
      return false;
    }
    const [session, task] = await Promise.all([
      this.requireSession(attempt.sessionId),
      this.requireTask(attempt.taskId),
    ]);
    let result: Awaited<ReturnType<NativeAdapter['cancel']>>;
    try {
      const adapter = await this.sessions.adapterFor(session, task.workspaceId);
      result = await adapter.cancel(requireString(session.nativeLocator, 'native locator'), attemptId);
    } catch (error) {
      return this.endOnAdapterError(item, attempt, session, error);
    }
    await this.recordCancel(attempt, result);
    return false;
  }

  /**
   * Records what the product answered to `attempt`'s cancel, `result`, and reads the turn on to learn whether it
   * stopped. A cancel the product could not make, or that could not reach it, ends the wait instead, unless the turn
   * already ended, whose reason stands: a stopped task's turn as a stopped task's, any other by its kind's failure, a
   * step ending cancelled and its planner planning again. What reached the product stays unknown.
   */
  private async recordCancel(
    attempt: NativeTurnRecord, result: Awaited<ReturnType<NativeAdapter['cancel']>>,
  ): Promise<void> {
    const { attemptId } = attempt;
    const requestedAt = attempt.cancellation?.requestedAt ?? this.clock.now();
    if (result.status === 'unsupported' || result.status === 'failed') {
      if (isTurnTerminal(attempt.state)) return;
      // A surface that cannot stop its turn still has it cancelled here; one whose cancel failed could not cancel it.
      const reason = result.status === 'unsupported'
        ? `cancelled here; ${result.detail}` : `the product could not cancel it: ${result.detail}`;
      const cancellation = { requestedAt, resultAt: this.clock.now(), status: result.status, detail: result.detail };
      if ((await this.requireTask(attempt.taskId)).state === 'stopped') {
        await this.stopWaitingOnStoppedTurn(attempt, reason, cancellation);
      } else {
        await this.failTurn(attempt, reason, { cancellation });
      }
      return;
    }
    await this.database.updateAttempt(attemptId, {
      state: attempt.state,
      updatedAt: this.clock.now(),
      cancellation: result.status === 'requested'
        ? { requestedAt, status: 'requested', detail: result.detail }
        : { requestedAt, resultAt: this.clock.now(), status: result.status, detail: result.detail },
    });
    await this.database.enqueue(this.queue('reconcile', attempt.taskId, { attemptId }, this.clock.after(250), 90));
  }

  /** A stopped task's read or cancel that cannot reach the product is never retried, so it ends the wait the same way. */
  async stopWaitingAfterFailedStoppedRead(item: QueueItemRecord, reason: string): Promise<void> {
    if (!STOPPED_TURN_OPERATIONS.has(item.kind) || typeof item.payload.attemptId !== 'string') return;
    const attempt = await this.database.readTurn(item.payload.attemptId);
    if (!attempt || isTurnTerminal(attempt.state)) return;
    if ((await this.database.readTask(attempt.taskId))?.state !== 'stopped') return;
    await this.stopWaitingOnStoppedTurn(attempt, reason);
  }

  /**
   * A stopped task never resumes to reconcile its turn, so a turn the product cannot cancel, or whose state stays
   * unknown, must not hold its session for good. What reached the product stays unknown and the turn may still finish
   * there; only the coordinator stops waiting on it, which frees the session for the owner to detach.
   */
  private async stopWaitingOnStoppedTurn(
    attempt: NativeTurnRecord,
    reason: string,
    cancellation?: NativeTurnRecord['cancellation'],
  ): Promise<void> {
    await this.endWait(attempt, `task stopped with the native turn unresolved; ${reason}`, cancellation);
  }

  /**
   * The one end of the wait on `turn` that records no outcome, freeing its pool and session: a stopped task's turn, and
   * a step's whose outcome is already recorded (failWorker). `reason` says why; a cancel that ended it is kept with it.
   * What reached the product stays unknown, and a late reply is not taken.
   */
  private async endWait(
    turn: NativeTurnRecord, reason: string, cancellation?: NativeTurnRecord['cancellation'],
  ): Promise<void> {
    await this.database.updateAttempt(turn.attemptId, {
      state: { ...turn.state, turn: 'failed' }, updatedAt: this.clock.now(), ambiguityReason: reason,
      ...(cancellation ? { cancellation } : {}),
    });
  }

  private get kinds(): TurnKindContext {
    return {
      database: this.database, clock: this.clock, adapters: this.adapters, sessions: this.sessions,
      worker: {
        consume: (turn, result, reply) => this.consumeResult(turn, result, reply),
        fail: (turn, reason, failure) => this.failWorker(turn, reason, failure),
        settle: (turn, phase) => this.settleOutcome(turn, phase),
      },
    };
  }

  /**
   * Ends `item`, a send, read or cancel of `turn` in `session`, on `error` from its adapter (`adapter` where one was
   * resolved). The coordinator's own faults are not the adapter's (coordinatorFault): they reach the service, which
   * pauses. Otherwise the account's own answer is kept, the facts the ending turns on are read once, adapterErrorEnd
   * decides the ending, and this applies it. No turn that may have been sent is sent again, and no task pauses here.
   * Answers whether `item` was queued again.
   */
  private async endOnAdapterError(
    item: QueueItemRecord, turn: NativeTurnRecord, session: NativeSessionRecord, error: unknown,
    adapter?: NativeAdapter,
  ): Promise<boolean> {
    if (coordinatorFault(error)) throw error;
    await this.recordAccountAnswer(session.requested, error);
    const [task, policy] = await Promise.all([this.database.readTask(turn.taskId), this.database.readPolicy()]);
    const autonomy = policy?.policy.autonomy;
    const end = adapterErrorEnd({
      error,
      operation: item.kind === 'send' ? 'send' : item.kind === 'cancel' ? 'cancel' : 'read',
      kind: TURN_KINDS[turn.request.requestKind],
      deliveryUnknown: turn.state.delivery === 'unknown',
      sendStarted: Boolean(turn.sendStartedAt),
      reload: item.payload.reload === true,
      retriesLeft: task?.state === 'active' && !retriesSpent(turn.retryCount ?? 0, autonomy),
    });
    const why = message(error);
    switch (end.end) {
      case 'busy_send':
        return this.sentBusy(item, turn, end.busy);
      case 'busy_held_read': {
        const held = heldTurn({
          turn: 'running', detail: end.busy.message, retryCount: 0, sendStartedAt: turn.sendStartedAt,
          now: this.clock.now(), autonomy,
        });
        if (!held || held.unknown) throw new ResourceBusyError(end.busy.message);
        return this.pastTurnLimit(item, turn, held, readPayload(item.payload));
      }
      case 'lost':
        await failLostTurn(this.kinds, turn, why, { unsent: !turn.sendStartedAt });
        return false;
      case 'failed_on_page':
        if (end.usageLimit) {
          await this.recordResourceObservation(turn, usageLimitObservation(session.requested, this.clock.now()));
        }
        await this.failTurn({ ...turn, state: { ...turn.state, delivery: 'acknowledged' } }, why,
          end.usageLimit ? { usageLimit: true } : undefined);
        return false;
      case 'unsent':
        // Retries are left only under a saved policy (retriesSpent).
        if (end.retry && await this.triedAgain(turn, why, autonomy!.max_retries_per_attempt)) return false;
        if (end.as === 'lost') {
          await failLostTurn(this.kinds, turn, `its chat made nothing past its retries: ${why}`, { unsent: true });
        } else {
          await this.failTurn(turn, why, { unsent: true, classification: end.classification });
        }
        return false;
      case 'delivery_unknown':
        await this.database.updateAttempt(turn.attemptId, {
          state: { ...turn.state, delivery: 'unknown', turn: 'unknown' },
          updatedAt: this.clock.now(),
          ambiguityReason: why,
        });
        await this.database.enqueue(
          this.queue('reconcile', turn.taskId, { attemptId: turn.attemptId }, this.clock.now(), 80),
        );
        return false;
      case 'cancel_refused':
        await this.recordCancel(turn, {
          status: 'failed', detail: end.busy ? await this.busyPastLimit(item, end.busy, 'cancel') : why,
        });
        return false;
      case 'unread': {
        const last = end.busy ? await this.busyPastLimit(item, end.busy, 'read') : why;
        if (end.retry && await this.retryWithinPolicy(item)) return true;
        return this.unreadableTurn(item, turn, session.nativeLocator, adapter, {
          why: last, unread: true, reads: (queueRetryCount(item.payload) ?? 0) + 1,
        });
      }
    }
  }

  /**
   * A send whose session answered busy pressed nothing, whether its page was generating a reply it was not asked for or
   * the deadline of an operation it sent passed while other operations' pages held the extension's window. Before its
   * send began (its prepare, or the opening again of a pending chat whose tab is gone), the busy rule
   * (busyPastLimit) has it wait and be prepared again, until it has waited past the turn-time limit. A submit's send
   * had begun and spent its turn, which a wait would spend again at every try, so it goes no further, whatever the
   * page said. Then the turn fails unsent and its consumer hears why: a worker's step is blocked, and its task routes
   * again.
   */
  private async sentBusy(item: QueueItemRecord, turn: NativeTurnRecord, busy: NativeSessionBusyError): Promise<false> {
    const over = turn.sendStartedAt
      ? `the page was busy when the turn was submitted, so it was not sent${busy.message ? `; page: ${busy.message}` : ''}`
      : await this.busyPastLimit(item, busy, 'turn');
    await this.failTurn(turn, over, { unsent: true });
    return false;
  }

  /**
   * Tries `turn` again, which adapterErrorEnd found unsent by a fault of the harness, on a kind that retries, in an
   * active task with a retry left under the policy's `ceiling`: it ends unsent and no result, and its successor takes
   * its request and lease, one try more, its send queued after the bounded poll delay of its tries, all in one write
   * with the handled event that tells the owner (passUnsentTurn). Its planner hears nothing of it. Whether it did; a
   * turn whose cancel was asked is not tried again.
   */
  private async triedAgain(turn: NativeTurnRecord, why: string, ceiling: number): Promise<boolean> {
    const tries = turn.retryCount ?? 0;
    const successorId = this.id('attempt');
    const at = this.clock.now();
    const detail = `${turn.request.requestKind} turn retry ${tries + 1} of ${ceiling}: ${why}`;
    const event = this.event(turn.taskId, 'coordinator', 'operation_retrying', { detail, attemptId: turn.attemptId }, at);
    const send = {
      ...this.queue('send', turn.taskId, { attemptId: successorId }, at),
      availableAt: this.clock.after(boundedPollDelay(tries)),
    };
    if (!await this.database.passUnsentTurn(turn.attemptId, why, at, {
      attemptId: successorId, send, event: { ...event, handledAt: at },
    })) return false;
    this.emit({ type: 'operation_retrying', taskId: turn.taskId, detail });
    return true;
  }

  /**
   * A turn whose state stays unreadable past the retries the policy allows, `reads` reads of it, never pauses its task
   * (owner, 2026-11-24). One the provider took (its page acknowledged it, or its client took it) ends as its kind ends a
   * failure: a worker's step is blocked and its task routes again, its planner told its reply could not be read and
   * that it was not sent again; an Ask's owner is told the same. One whose delivery stays unknown may sit on a page
   * that loaded again since, or that does not draw its message. A chat with its conversation, on a surface not known
   * to be unable to load it again (surfaceReloads), read by an observe or reconcile `item` (a collect loads nothing
   * again), has it loaded again and read once, by `item` queued again with `reload`, no sooner than that surface can
   * tell (`reloadAfterMs` after the send): that read proves the turn delivered, and it is read on, or unsent
   * (NativeTurnNotSentError), and it is tried again as any unsent turn is (triedAgain). Where no such read can tell
   * (`item` is a collect, the chat has no conversation yet, its surface cannot load it again, or that read failed,
   * `unread`, or still could not tell; `why` is what the last read said), the turn ends as its kind ends a failure,
   * its delivery left unknown: a worker's step is blocked and its task routes again, its planner told the turn may
   * have been sent and was not sent again; an Ask's owner is told the same.
   * A router turn, which only proposes, ends as its lost turns do (failLostTurn), its run asking again in a new chat,
   * whatever its page showed of its delivery: this is the one place an unreadable turn's kind decides that. It is never
   * sent again. In a paused or stopped task, as the task is now, nothing ends it here: a paused task's turn is read on
   * slowly, with `payload`, and a stopped task's is no longer waited on (heldReadOutsideActiveTask). Answers whether
   * `item` was queued again.
   */
  private async unreadableTurn(
    item: QueueItemRecord, turn: NativeTurnRecord, locator: string | null, adapter: NativeAdapter | undefined,
    { why, unread, reads, payload }: { why: string; unread: boolean; reads: number; payload?: Record<string, unknown> },
  ): Promise<boolean> {
    if (TURN_KINDS[turn.request.requestKind].onLost === 'fail') {
      await failLostTurn(this.kinds, turn, why);
      return false;
    }
    const state = (await this.database.readTask(turn.taskId))?.state;
    if (state === 'paused' || state === 'stopped') return this.heldReadOutsideActiveTask(item, turn, why, payload);
    if (turn.state.delivery !== 'unknown') {
      await this.failTurn(turn, `the provider took the turn, but its reply could not be read after ${reads} reads ` +
        `(last page: ${why}); it was not sent again`);
      return false;
    }
    const reloaded = item.payload.reload === true;
    const collect = item.kind === 'collect';
    const conversation = locator !== null && isConcreteLocator(locator);
    const reloads = surfaceReloads(adapter);
    if (!reloaded && !collect && conversation && reloads !== false) {
      // A surface not known names no deadline, so its read is queued now.
      const after = adapter?.reloadAfterMs === undefined ? undefined : turnStartedAtMs(turn) + adapter.reloadAfterMs;
      const now = this.clock.now();
      const at = after !== undefined && after > Date.parse(now) ? new Date(after).toISOString() : now;
      await this.database.requeue(item.queueItemId, at, now, { ...readPayload(item.payload), reload: true });
      return true;
    }
    const cause = collect ? 'a collect does not load its conversation again'
      : !reloaded && !conversation ? 'its chat has no conversation yet to load again'
      : reloads === false ? 'its surface cannot load the conversation again'
        : unread ? 'its conversation could not be read again'
          : 'its conversation loaded again did not show whether the provider took it';
    await this.failTurn(turn,
      `native delivery stayed unknown (${why}); ${cause}, so the turn may have been sent and was not sent again`);
    return false;
  }

  /** Fails a turn by its kind's record of a failure. */
  private async failTurn(turn: NativeTurnRecord, reason: string, failure?: TurnFailure): Promise<void> {
    await TURN_KINDS[turn.request.requestKind].fail(this.kinds, turn, reason, failure);
  }

  /**
   * The one end of a worker turn that failed, was cancelled, or was collected and could not be used. A step that
   * already has its outcome keeps it (blocked past the turn-time limit with its turn still watched, or the same
   * failure read again), and only a turn still waited on is ended (endWait). Otherwise the step is blocked, or
   * cancelled with its turn, and its planner plans again; with `reroute` false (a collected result the app failed to
   * record) its task waits for the owner instead.
   */
  private async failWorker(
    attempt: AttemptRecord, reason: string,
    { unsent, classification, cancellation, reroute = true }: TurnFailure & { reroute?: boolean } = {},
  ): Promise<void> {
    if (await this.database.hasOutcomeForAttempt(attempt.attemptId)) {
      if (!isTurnTerminal(attempt.state)) await this.endWait(attempt, reason, cancellation);
      return;
    }
    const at = this.clock.now();
    await this.database.updateAttempt(attempt.attemptId, {
      state: { ...attempt.state, ...unsent ? { delivery: 'failed' as const } : {}, turn: 'failed', artifact: 'unavailable' },
      updatedAt: at, ambiguityReason: reason, ...cancellation ? { cancellation } : {},
    });
    const route = cancellation ? 'worker_cancelled' : 'worker_blocked';
    const recorded = await this.recordBlocked(attempt, reason, at, cancellation ? 'cancelled' : 'blocked',
      reroute ? route : undefined, classification);
    if (recorded && !reroute) {
      await this.pauseForOwner(attempt.taskId, 'routing_blocked', reason, { handled: true });
      this.emit({ type: 'routing_blocked', taskId: attempt.taskId, detail: reason });
    }
  }

  /**
   * A collected result the app failed to record: the product answered, and what failed is the app's own handling of the
   * answer, which no retry or planner choice fixes. The turn did complete, so that is recorded with the reason in one
   * write before the failure, and a collect that runs again finds the result rejected rather than uncollected. The turn
   * ends here, so it holds no slot, and its task waits for the owner.
   */
  private async failCollected(attempt: AttemptRecord, reason: string): Promise<void> {
    const collected = await this.database.updateAttempt(attempt.attemptId, {
      state: { ...attempt.state, turn: 'completed', artifact: 'unavailable' },
      updatedAt: this.clock.now(),
      ambiguityReason: reason,
    });
    await this.failWorker(collected, reason, { classification: 'integration_failure', reroute: false });
  }

  /**
   * Records how a worker turn's step ended, blocked or cancelled, as its outcome and its step's state alike, and routes
   * its task again when a route is named.
   */
  private async recordBlocked(
    attempt: AttemptRecord,
    reason: string,
    at: string,
    step: 'blocked' | 'cancelled',
    route: 'worker_blocked' | 'worker_cancelled' | undefined,
    failureClassification?: OutcomeRecord['failureClassification'],
  ): Promise<boolean> {
    const assignment = await this.database.readAssignment(attempt.request.assignmentId);
    if (!assignment) return false;
    assignment.state = step;
    assignment.updatedAt = at;
    await this.database.recordOutcome({
      outcomeId: this.id('outcome'), assignmentId: assignment.assignmentId, attemptId: attempt.attemptId,
      instructionRevision: attempt.request.instructionRevision, reportedStatus: step, conciseFinding: reason,
      ...(failureClassification ? { failureClassification } : {}),
      artifactIds: [], observedAt: at,
    }, assignment, route && this.queue('route', attempt.taskId, { reason: route }, at, 70));
    return true;
  }

  /**
   * Records on `turn`'s chat what its submit or a read of it observed, and answers whether it did. A turn the provider
   * put in another conversation than the one its chat is bound to (ConversationChangedError) was taken there, not in
   * this chat: it fails as taken, its reply unread and never sent again, by its kind's rule (a worker's step is blocked
   * and its task routes again). The chat keeps its exact conversation, so the other is never adopted.
   */
  private async bindObservedSession(
    turn: NativeTurnRecord,
    observed: { boundLocator?: string; permissionMode?: string; observedModel?: string },
  ): Promise<boolean> {
    if (!observed.boundLocator && !observed.permissionMode && !observed.observedModel) return true;
    try {
      await this.database.bindSessionObservation(turn.sessionId, turn.attemptId, {
        ...(observed.boundLocator ? { locator: observed.boundLocator } : {}),
        ...(observed.permissionMode ? { permissionMode: observed.permissionMode } : {}),
        ...(observed.observedModel ? { observedModel: observed.observedModel } : {}),
        controllerInstanceId: this.instanceId,
      }, this.clock.now());
      return true;
    } catch (error) {
      if (!(error instanceof ConversationChangedError)) throw error;
      await this.failTurn({ ...turn, state: { ...turn.state, delivery: 'acknowledged' } },
        'the provider put the turn in another conversation than this chat\'s; its reply is not read and it was not ' +
        'sent again');
      return false;
    }
  }

  private async recordResourceObservation(
    attempt: NativeTurnRecord,
    observation: SubscriptionResourceObservation,
  ): Promise<void> {
    try {
      const validated = validateResourceObservation(observation);
      const expected = await this.database.subscriptionResourceRevision();
      await persistSubscriptionResourceObservation(this.database, validated, expected);
      this.emit({ type: 'subscription_resource_observed', taskId: attempt.taskId });
    } catch (error) {
      this.emit({ type: 'subscription_resource_unknown', taskId: attempt.taskId, detail: message(error) });
    }
  }

}

/**
 * How long a provider's usage-limit notice that names no reset blocks its account's pool: the bounded default the
 * design gives a quota error, after which the option is offered again and a turn still limited blocks it anew.
 */
export const USAGE_LIMIT_BLOCK_MS = 30 * 60_000;

/** A usage-limit notice on `target`'s page, as its account's reported exhaustion of the mode's pool. */
function usageLimitObservation(target: ResolvedTarget, observedAt: string): SubscriptionResourceObservation {
  const { providerId, accountBindingId, nativeModeId } = target.key;
  return {
    providerId, accountBindingId, quotaPoolId: manifestQuotaPoolId(providerId, nativeModeId),
    state: 'fresh', ordinaryUsageAllowed: false, planLabel: null, windows: [],
    source: 'provider_usage_ui', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt, expiresAt: new Date(Date.parse(observedAt) + USAGE_LIMIT_BLOCK_MS).toISOString(),
  };
}

/**
 * Whether `adapter`'s surface can load a conversation again: it declares reloadAfterMs. Where no adapter was resolved
 * (its host unreachable, say) that is not known, undefined, and never taken to mean it cannot.
 */
function surfaceReloads(adapter: NativeAdapter | undefined): boolean | undefined {
  return adapter === undefined ? undefined : adapter.reloadAfterMs !== undefined;
}

/** The facts an adapter error's ending turns on, read once by endOnAdapterError. */
export interface AdapterErrorFacts {
  error: unknown;
  /** What the failed item did to its turn: a send's prepare or submit, a read (observe, reconcile, collect), a cancel. */
  operation: 'send' | 'read' | 'cancel';
  kind: Pick<(typeof TURN_KINDS)[keyof typeof TURN_KINDS], 'onLost' | 'onMadeNothing'>;
  deliveryUnknown: boolean;
  sendStarted: boolean;
  /** The read was the one that loads the turn's conversation again. */
  reload: boolean;
  /** The turn's task is active and the policy leaves the turn a retry. */
  retriesLeft: boolean;
}

/** How a turn's item ends on an adapter error that is not the coordinator's own fault. */
export type AdapterErrorEnd =
  /** A send's page was busy: it waits by the busy rule, then fails unsent (sentBusy). */
  | { end: 'busy_send'; busy: NativeSessionBusyError }
  /** A taken turn's read was refused busy: it waits until the turn-time limit, then takes that limit's outcome. */
  | { end: 'busy_held_read'; busy: NativeSessionBusyError }
  /** The page is gone, and the turn's kind fails its lost turns. */
  | { end: 'lost' }
  /** The page shows the turn failed: it ends as taken, a usage limit also recorded against its pool. */
  | { end: 'failed_on_page'; usageLimit: boolean }
  /**
   * The turn never reached the product: tried again where `retry`, else it fails unsent, as a lost turn of its kind
   * (`as: 'lost'`) or with the surface's classification.
   */
  | { end: 'unsent'; retry: boolean; as: 'lost' | 'failed'; classification?: TurnFailure['classification'] }
  /** A submit failed once its send began: its delivery is unknown, and it is read. */
  | { end: 'delivery_unknown' }
  /** The product could not cancel the turn; a busy page is first waited on. */
  | { end: 'cancel_refused'; busy?: NativeSessionBusyError }
  /** A read failed: tried again within the policy where `retry`, then the turn ends as unreadable (unreadableTurn). */
  | { end: 'unread'; retry: boolean; busy?: NativeSessionBusyError };

/**
 * The one rule for how a send, read or cancel of a turn ends on an adapter error, in this order:
 * 1. a busy page pressed and read nothing: a send waits by the busy rule; a read of a taken turn waits until the turn
 *    has run past the turn-time limit, then takes that limit's outcome; a read of a turn of unknown delivery, or a
 *    cancel, waits likewise and, past the limit, ends as such an item ends any other error (5), without a retry;
 * 2. a lost page ends a turn of a kind whose lost turns fail;
 * 3. a page that shows the turn failed ends it as taken;
 * 4. a turn proved unsent (NativeTurnNotSentError, on any operation), a send's own prepare or submit that made nothing,
 *    or any error before the turn's send began, ends unsent: tried again where a fault of the harness made nothing
 *    (harnessFault) on a kind that retries, while retries are left; otherwise failed, a kind whose lost turns fail
 *    giving up its chat where a fault of the harness made nothing. A read or cancel that made nothing says nothing of
 *    the turn's send, and goes on to 5;
 * 5. any other error: a submit leaves its delivery unknown, and the turn is read; a cancel is one the product could
 *    not make; a read is tried again within the policy, unless it was the read that loads the conversation again, then
 *    ends as an unreadable turn does.
 */
export function adapterErrorEnd(facts: AdapterErrorFacts): AdapterErrorEnd {
  const { error, operation, kind } = facts;
  if (error instanceof NativeSessionBusyError) {
    if (operation === 'send') return { end: 'busy_send', busy: error };
    if (operation === 'cancel') return { end: 'cancel_refused', busy: error };
    return facts.deliveryUnknown ? { end: 'unread', retry: false, busy: error } : { end: 'busy_held_read', busy: error };
  }
  if (error instanceof NativeSessionLostError && kind.onLost === 'fail') return { end: 'lost' };
  if (error instanceof NativeTurnFailedError) return { end: 'failed_on_page', usageLimit: error instanceof NativeUsageLimitError };
  const madeNothing = error instanceof AdapterOperationError && error.madeNothing;
  if (error instanceof NativeTurnNotSentError || (operation === 'send' && madeNothing) || !facts.sendStarted) {
    const harness = harnessFault(error);
    return {
      end: 'unsent',
      retry: harness && kind.onMadeNothing === 'retry' && facts.retriesLeft,
      as: harness && kind.onLost === 'fail' ? 'lost' : 'failed',
      // Only a surface that proved it made nothing classifies why.
      classification: madeNothing ? (error as AdapterOperationError).classification : undefined,
    };
  }
  if (operation === 'send') return { end: 'delivery_unknown' };
  if (operation === 'cancel') return { end: 'cancel_refused' };
  return { end: 'unread', retry: !facts.reload };
}

/**
 * Whether `error` is an answer that made nothing and has its own rule, not a fault of the harness: the account's own
 * answer stops the account being offered and the open or turn is refused, its task routing again; and the turn's own
 * input refused is its planner's to narrow or split. A busy session made nothing too and keeps the busy rule,
 * which every open and send decides before it reads this (busyPastLimit, sentBusy).
 */
export function ownRule(error: unknown): error is NativeAccountUnusableError | NativeTurnInputRefusedError {
  return error instanceof NativeAccountUnusableError || error instanceof NativeTurnInputRefusedError;
}

/**
 * Whether `error` proves a fault of the harness made nothing: the page or the client did not take the operation, and no
 * answer that has its own rule (ownRule, or a busy session, decided before) says why. A setup its page named as gone or
 * covered (NativeSetupBlockedError) made nothing too, but no other try changes it: its step is blocked and routed.
 */
export function harnessFault(error: unknown): boolean {
  return error instanceof AdapterOperationError && error.madeNothing &&
    !(error instanceof NativeSetupBlockedError) && !ownRule(error);
}

/**
 * The file a worker turn's reply is saved as when its step names one (`saveAs`): the first free name for it in the
 * task's working folder. Undefined, so the reply is saved as its step's file, only when no such name is free.
 */
async function savedAsPath(root: string, request: AttemptRecord['request']): Promise<string | undefined> {
  const name = request.saveAs === undefined ? undefined : deliverableName(request.agentFolder, request.saveAs);
  return name === undefined ? undefined : firstFreeName(root, name);
}
