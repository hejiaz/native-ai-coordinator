import { catalogEntryForTarget } from '@native-ai/policy';
import { parseExecutableAction } from '@native-ai/routing';
import { listWorkspaceFiles, type TaskRecord } from '@native-ai/shared';

import {
  holdsTurnLease, ROUTERS_OUT_OF_USAGE, TURN_BUDGET_EXHAUSTED, type QueueItemRecord, type RoutingRunRecord,
} from '../database.ts';
import {
  PlannerOutOfUsageError, PlannerUnreachableError, plannerUnreachable, RouterTurnLostError, RouterTurnPendingError,
  stepFilesNotInline,
} from './native-router.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from '../runtime/processor-base.ts';
import { message, requireString, routingEventIds } from '../runtime/queue-payload.ts';
import { RoutingActionExecutor } from './processing/action-executor.ts';
import { refreshSubscriptionResource } from './resource-observer.ts';
import { recordsForTarget } from './resource-context.ts';
import { buildPlanningInput, uniqueTargets } from './planning-input.ts';
import { availableOptions } from './availability.ts';
import { buildRoutingEligibilityContext } from './eligibility-context.ts';
import { RoutingDecisionResolver } from './decision-resolver.ts';
import { decidedUnderCurrentPolicy, notSentAfterTaskChange, type Refusal, type RefusalKind } from './refusal.ts';
import { writeTaskMemoryFromRecords } from './task-memory.ts';

/** The longest a task whose every router conversation is held waits before it checks back. */
const CONVERSATION_WAIT_MS = 30_000;
const ROUTER_DECISION_REJECTED = 'router_decision_rejected';
/** A decided step not sent: the planner's next brief names it in REFUSED. */
const STEP_NOT_SENT = 'step_not_sent';
/** Consecutive refused decisions after which the task pauses for the owner instead of its planner being asked again. */
const MAX_CONSECUTIVE_ROUTER_REJECTIONS = 3;
/** Planner chats given up in a row (a chat replaced once) after which the planner is unreachable until the owner acts. */
const MAX_SPENT_PLANNER_CHATS = 2;

/**
 * Why the planner is unreachable, or null: the task's last MAX_SPENT_PLANNER_CHATS routing runs each gave up their chat,
 * lost or failing setup past its retries, so a new chat is no likelier to answer, and only the owner can mend it
 * (owner, 2026-11-23). The run that pauses for it ends completed, so a resumed task starts with a fresh count.
 */
function spentPlannerChats(runs: readonly RoutingRunRecord[]): string | null {
  const ended = runs.filter(({ state }) => state !== 'running').slice(-MAX_SPENT_PLANNER_CHATS);
  if (ended.length < MAX_SPENT_PLANNER_CHATS || !ended.every(({ payload }) => payload.chatSpent === true)) return null;
  const last = String(ended.at(-1)!.payload.error);
  return `The planner's chat was given up ${MAX_SPENT_PLANNER_CHATS} times in a row; last: ${last}`;
}

/** The routing run a refusal ends, and whether a later step of its frontier is still to act and routes for it. */
interface RefusedRun {
  task: TaskRecord;
  routingRunId: string;
  routedEventIds: readonly string[];
  laterStep: boolean;
}

export class RoutingProcessor extends CoordinatorProcessorBase {
  private readonly actionExecutor: RoutingActionExecutor;
  private readonly decisionResolver: RoutingDecisionResolver;

  /** What follows a refusal, by its kind (refusal.ts), whichever check refused the decision or its step. */
  private readonly consequences: Record<RefusalKind, (run: RefusedRun, refusal: Refusal) => Promise<void>> = {
    menu: (run, refusal) => this.askPlannerAgain(run, refusal),
    stale: (run, refusal) => this.recordUnsent(run, refusal, 'stale'),
    // A step decided under a policy the owner has since replaced is not sent. The planner's next brief names it, and
    // the task routes again, as after a send that refused a step for its policy: a task that has not adopted the policy
    // pauses there for the owner's explicit resume. The run completes refused, so a release it refused is done with.
    not_sent: (run, refusal) => this.recordUnsent(run, refusal, 'completed'),
    budget: async ({ task, routingRunId }, { record }) => {
      await this.pauseForSpentBudget(task.taskId);
      await this.database.finishRouting(routingRunId, 'completed', record, this.clock.now());
    },
    assignments: async ({ task, routingRunId }, { reason, record }) => {
      await this.pauseForOwner(task.taskId, 'assignment_budget_exhausted', reason);
      await this.database.finishRouting(routingRunId, 'completed', record, this.clock.now());
      this.emit({ type: 'assignment_budget_exhausted', taskId: task.taskId });
    },
    // A route that would ask the planner under a policy its task has not adopted waits for the owner's explicit resume.
    policy: async ({ task, routingRunId }, { reason, record }) => {
      await this.pauseForOwner(task.taskId, 'configuration_changed', reason, { handled: true });
      await this.database.finishRouting(routingRunId, 'stale', record, this.clock.now());
      this.emit({ type: 'configuration_changed', taskId: task.taskId, detail: 'explicit resume is required' });
    },
    // The harness asks the owner itself; the question carries on the events the run was routed.
    retry_bound: async ({ task, routingRunId, routedEventIds }, { reason: question, record }) => {
      await this.pauseForOwner(task.taskId, 'user_question', question, {
        payload: { question, instructionRevision: task.instructionRevision },
      });
      await this.database.finishRouting(routingRunId, 'completed', record, this.clock.now(), routedEventIds);
    },
    unserved: async ({ task, routingRunId }, { reason, record }) => {
      await this.pauseForOwner(task.taskId, 'routing_blocked', reason, { handled: true });
      await this.database.finishRouting(routingRunId, 'completed', record, this.clock.now());
      this.emit({ type: 'routing_blocked', taskId: task.taskId, detail: reason });
    },
  };

  constructor(runtime: CoordinatorProcessorState) {
    super(runtime);
    this.actionExecutor = new RoutingActionExecutor(runtime);
    this.decisionResolver = new RoutingDecisionResolver(runtime);
  }
  async processRoute(item: QueueItemRecord): Promise<boolean> {
    const taskId = requireString(item.taskId, 'route taskId');
    const task = await this.requireTask(taskId);
    const confirmedDispatchId = typeof item.payload.confirmedDispatchId === 'string'
      ? item.payload.confirmedDispatchId
      : null;
    const hasPlannedAction = item.payload.plannedAction !== undefined;
    const frontierIndex = typeof item.payload.frontierIndex === 'number' ? item.payload.frontierIndex : 0;
    const frontierCount = typeof item.payload.frontierCount === 'number' ? item.payload.frontierCount : 0;
    const recoveredRoutingRunId = typeof item.payload.routingRunId === 'string' ? item.payload.routingRunId : null;
    if (task.state !== 'active' && !recoveredRoutingRunId) return false;
    // A route that acts on a decided step asks no planner; its step's own lease decides when it starts.
    if (!recoveredRoutingRunId && !confirmedDispatchId && !hasPlannedAction && await this.turnLeaseRefused('router')) {
      // Waiting for a native turn is not a routing run: a long turn elsewhere must not add one every second. Nor is
      // its brief written while it waits, so it sees what the turn it waited for returned.
      return this.waitForTurn(item);
    }
    const routingRunId = recoveredRoutingRunId ?? this.id('route');
    let routingRevision = { instruction: task.instructionRevision, policy: task.policyRevision };
    let routedEventIds: string[];
    if (recoveredRoutingRunId) {
      const run = await this.database.readRoutingRun(recoveredRoutingRunId);
      if (!run || run.state !== 'running' || run.taskId !== taskId) return false;
      if (task.state !== 'active') {
        // Pause suspends a recorded turn's decision until Resume; Stop retires it once its turn settles.
        const turn = await this.database.readRouterTurn(recoveredRoutingRunId);
        if (turn && (task.state === 'paused' || holdsTurnLease(turn.state))) return false;
        await this.database.finishRouting(
          recoveredRoutingRunId, 'stale', { reason: `task is ${task.state}` }, this.clock.now(),
        );
        return false;
      }
      routingRevision = { instruction: run.inputRevision, policy: run.policyRevision };
      routedEventIds = routingEventIds(run.payload);
    } else {
      const begun = await this.database.beginRouting({
        routingRunId, taskId, inputRevision: task.instructionRevision, policyRevision: task.policyRevision,
        payload: { queueItemId: item.queueItemId }, at: this.clock.now(),
      });
      // Another run of the task is open. Its pending events carry any new fact, but a decided action has no other
      // carrier, so it waits for that run instead of being dropped.
      if (!begun) return hasPlannedAction || confirmedDispatchId ? this.waitForTurn(item) : false;
      routedEventIds = routingEventIds(begun.payload);
    }
    // A planned step that is not its frontier's last leaves routing again to the last.
    const run: RefusedRun = {
      task, routingRunId, routedEventIds, laterStep: hasPlannedAction && frontierIndex + 1 < frontierCount,
    };
    try {
      // A route that acts on a decided step (planned or approved) reads the policy of the run that decided it, whole,
      // so each of its checks judges the step under it; whether the step outlives a policy saved since is one
      // comparison, decidedUnderCurrentPolicy below, which the executor acts on, or its turn's send's once composed. A
      // route that releases deferred steps acts on no decided step: it is judged under the latest policy, as a route
      // that asks the planner is, and its release first compares the deferring decision's policy with the latest (the
      // decision resolver); each step it releases then routes as a planned step of that decision.
      const decided = hasPlannedAction || confirmedDispatchId
        ? await this.database.readRoutingRun(requireString(item.payload.parentDecisionId, 'deciding run'))
        : null;
      const [
        latest, targets, workspace, instructions, assignments, attempts, sessions, activeTurns, outcomes,
        artifacts, events, jobs,
        resourceSnapshot, routingRuns, conversationHolders,
      ] = await Promise.all([
        this.database.readPolicy(), this.database.readTargets(), this.database.readWorkspace(task.workspaceId),
        this.database.listInstructions(taskId), this.database.listAssignments(taskId), this.database.listAttempts(taskId),
        this.database.listSessions(task.workspaceId), this.database.listActiveTurns(),
        this.database.listOutcomes(taskId), this.database.listArtifacts(taskId), this.database.listEvents(taskId),
        this.database.listJobs(task.workspaceId),
        this.database.readSubscriptionResourceSnapshot(),
        this.database.listRoutingRuns(taskId),
        this.database.listNativeConversationHolders(),
      ]);
      const policy = decided ? await this.database.readPolicy(decided.policyRevision) : latest;
      if (!policy || !workspace || (!recoveredRoutingRunId && !decided && policy.revision !== task.policyRevision)) {
        await this.refuse(run, {
          kind: 'policy', reason: 'the policy changed; explicit resume is required',
          record: { reason: 'policy revision changed' },
        });
        return false;
      }
      // Every route begins from the task's memory as its records hold it, a new instruction's included.
      await this.recordTaskMemory(task, workspace.rootPath);
      const {
        workspaceResourceRecords,
        effectivePlanningPreferences,
        resourceEligibleTargets,
        routerEligible,
        pinnedSessionIds,
        activeWorkerSessions,
        eligibleWorkerTargets,
        occupied,
        routerShortfall,
      } = buildRoutingEligibilityContext({
        task,
        policy: policy.policy,
        targets,
        workspace,
        sessions,
        ownSessionIds: assignments.flatMap(({ sessionId }) => sessionId ? [sessionId] : []),
        conversationHolders,
        resourceRecords: resourceSnapshot.records,
        now: this.clock.now(),
      });
      // A decided step, planned or approved, acts only on the instruction of the run that decided it.
      if ((hasPlannedAction || confirmedDispatchId) && decided?.inputRevision !== task.instructionRevision) {
        const step = hasPlannedAction
          ? parseExecutableAction(item.payload.plannedAction).actionId
          : (await this.database.listDispatchConfirmations(taskId))
            .find(({ approvalId }) => approvalId === confirmedDispatchId)?.action.actionId;
        await this.refuse(run, { kind: 'stale', reason: notSentAfterTaskChange(...step ? [step] : []), record: {
          ...hasPlannedAction ? { action: item.payload.plannedAction } : { confirmedDispatchId },
          parentDecisionId: item.payload.parentDecisionId,
          rejected: 'queued frontier authority is stale',
        } });
        return false;
      }
      // A route that would ask the planner reads whether its task has a turn left before it spends one on a planner
      // turn. A decided step's turn's lease says whether it has, as for every turn, and keeps the step for Resume.
      if (!recoveredRoutingRunId && !confirmedDispatchId && !hasPlannedAction && task.remainingTurnBudget < 1) {
        await this.refuse(run, { kind: 'budget', reason: TURN_BUDGET_EXHAUSTED, record: { wait: 'budget exhausted' } });
        return false;
      }
      // One refresh per route: evidence that still reads stale right after it must not loop the refresh.
      if (!recoveredRoutingRunId && !confirmedDispatchId && !hasPlannedAction &&
        item.payload.reason !== 'resource_refreshed') {
        const entries = targets.map(({ entry }) => entry);
        const refreshable = uniqueTargets([...resourceEligibleTargets, ...routerEligible]).filter((target) =>
          catalogEntryForTarget(entries, target)?.operations.subscription_resources?.support === 'supported');
        // One read per stale record: every target a record covers reports the same provider-owned pool.
        const refreshTargets = uniqueTargets(workspaceResourceRecords.flatMap((record) => {
          if (record.state !== 'stale' || record.interactionImpact !== 'out_of_band') return [];
          const target = refreshable.find(target => recordsForTarget([record], target).length > 0);
          return target ? [target] : [];
        }));
        let snapshotRevision = resourceSnapshot.revision;
        let refreshedAny = false;
        for (const target of refreshTargets) {
          const refreshed = await refreshSubscriptionResource(
            { database: this.database, endpointResolver: this.endpointResolver, clock: this.clock },
            task.workspaceId,
            target.targetId,
            snapshotRevision,
          ).catch((error: unknown) => { throw plannerUnreachable(error); });
          if (refreshed.status === 'supported') {
            snapshotRevision = refreshed.snapshotRevision;
            refreshedAny = true;
          }
        }
        if (refreshedAny) {
          this.emit({ type: 'subscription_resource_observed', taskId });
          await this.database.finishRouting(
            routingRunId, 'stale', { reason: 'subscription resources refreshed before planning' }, this.clock.now(),
          );
          await this.database.enqueue(this.queue(
            'route', taskId, { reason: 'resource_refreshed' }, this.clock.now(), 90,
          ));
          return false;
        }
      }
      const spent = !recoveredRoutingRunId && !confirmedDispatchId && !hasPlannedAction
        ? spentPlannerChats(routingRuns) : null;
      if (spent) {
        await this.refuse(run, { kind: 'unserved', reason: spent, record: { wait: spent } });
        return false;
      }
      if (!recoveredRoutingRunId && !confirmedDispatchId && !hasPlannedAction && routerShortfall) {
        if (routerShortfall.kind === 'conversation_in_use') {
          // Another task's turn or worker frees the conversation without waking this task, so check back.
          await this.database.finishRouting(
            routingRunId, 'completed', { wait: 'every router conversation is in use', unavailable: occupied }, this.clock.now(),
          );
          await this.routeAfterWait(item, taskId, { reason: 'conversation_wait' }, CONVERSATION_WAIT_MS);
          this.emit({ type: 'routing_blocked', taskId, detail: routerShortfall.detail });
          return false;
        }
        await this.refuse(run, {
          kind: 'unserved', reason: routerShortfall.detail, record: { wait: routerShortfall.detail },
        });
        return false;
      }
      if (pinnedSessionIds && activeWorkerSessions.length === 0) {
        await this.refuse(run, {
          kind: 'unserved', reason: 'No pinned exact native session is currently available.',
          record: { wait: 'no pinned exact native session is currently available' },
        });
        return false;
      }
      if (!recoveredRoutingRunId && !confirmedDispatchId && !hasPlannedAction) {
        const { available, unavailable } = availableOptions(
          routerEligible,
          workspaceResourceRecords, effectivePlanningPreferences.allowance, this.clock.now(),
        );
        const resets = unavailable.map(({ until }) => until);
        // No router can run until one of them recovers, and nothing else wakes a task waiting on a quota reset.
        if (available.length === 0 && resets.length > 0 && resets.every((until) => until !== null)) {
          const wakeAt = resets.sort((left, right) => Date.parse(left!) - Date.parse(right!))[0]!;
          await this.database.finishRouting(
            routingRunId, 'completed', { wait: ROUTERS_OUT_OF_USAGE, unavailable }, this.clock.now(),
          );
          await this.database.enqueue({
            ...this.queue('route', taskId, { reason: 'resource_reset' }, this.clock.now(), 80), availableAt: wakeAt,
          });
          this.emit({ type: 'routing_blocked', taskId, detail: `Every router target is out of usage until ${wakeAt}.` });
          return false;
        }
        // With a reset unknown nothing can wake the task, so it waits for the user without spending a turn.
        if (available.length === 0 && resets.length > 0) {
          const reasons = unavailable.map(({ targetId, reason }) => `${targetId}: ${reason}`).join('; ');
          await this.refuse(run, {
            kind: 'unserved', reason: `No router target has usage to spend (${reasons}).`,
            record: { wait: 'no router target has usage to spend and a reset is unknown', unavailable },
          });
          return false;
        }
      }
      const { input: planned, currentOutcomes } = buildPlanningInput({
        task,
        routedEventIds,
        instructions,
        assignments,
        attempts,
        sessions,
        activeTurns,
        outcomes,
        artifacts,
        workspaceFiles: await listWorkspaceFiles(workspace.rootPath),
        events,
        jobs,
        routingRuns,
        targets,
        eligibleWorkerTargets,
        activeWorkerSessions,
        planningPreferences: effectivePlanningPreferences,
        preferExistingSession: policy.policy.efficiency.prefer_suitable_existing_session,
        resourceRecords: workspaceResourceRecords,
        contextTargets: uniqueTargets([...eligibleWorkerTargets, ...routerEligible]),
        occupied,
        now: this.clock.now(),
      });
      const input = { ...planned,
        notInlineArtifactIds: await stepFilesNotInline(this.database, task.workspaceId, planned) };
      const resolvedDecision = await this.decisionResolver.resolve({
        item,
        task,
        plannerInput: input,
        routingRunId,
        routingRevision,
        routerEligible,
        routedEventIds,
        confirmedDispatchId,
        hasPlannedAction,
        routingRuns,
        recovered: recoveredRoutingRunId !== null,
        stepBlocked: events.some(({ eventId, type }) => type === 'worker_blocked' && routedEventIds.includes(eventId)),
      });
      if ('refused' in resolvedDecision) {
        await this.refuse(run, resolvedDecision.refused);
      } else if (!resolvedDecision.handled) {
        const { proposal, freshTask: fresh } = resolvedDecision;
        // The latest policy as the step is acted on, read after the route's own reads and file writes, any of which a
        // save may land during; nothing waits between this read and the step's writes.
        const current = await this.database.readPolicy();
        const refused = await this.actionExecutor.execute({
          item,
          task: fresh,
          plannerInput: input,
          proposal,
          routingRunId,
          routedEventIds,
          confirmedDispatchId,
          hasPlannedAction,
          frontierIndex,
          frontierCount,
          policy: policy.policy,
          decidedUnderCurrentPolicy: decidedUnderCurrentPolicy(policy.revision, current?.revision),
          assignments,
          attempts,
          currentOutcomes,
          artifacts,
        });
        if (refused) await this.refuse({ ...run, task: fresh }, refused);
      }
      // The decision acted on may carry a new plan.
      await this.recordTaskMemory(task, workspace.rootPath);
      return false;
    } catch (error) {
      // The run's router turn is queued to open its chat, reserved, or open; its settlement wakes this run again.
      if (error instanceof RouterTurnPendingError) return false;
      if (error instanceof RouterTurnLostError) {
        // The lost turn already failed and closed its chat; its events stay unhandled, so the next route asks again, in
        // a new chat, unless the task spent its chats in a row (spentPlannerChats).
        await this.database.finishRouting(
          routingRunId, 'failed', { error: message(error), chatSpent: true }, this.clock.now(),
        );
        await this.database.enqueue(this.queue('route', taskId, { reason: 'router_lost' }, this.clock.now(), 80));
        return false;
      }
      await this.database.finishRouting(routingRunId, 'failed', { error: message(error) }, this.clock.now());
      if (error instanceof PlannerOutOfUsageError) {
        // No decision was made, so none was refused: the run's events stay unhandled, and the next planner reads them
        // as if nothing happened, in a chat of its own.
        const chat = await this.database.readSession(error.sessionId);
        if (chat && chat.state !== 'closed') {
          await this.database.closeSession(chat.sessionId, chat.updatedAt, this.clock.now());
        }
        await this.pauseForOwner(taskId, 'routing_blocked', error.message, { handled: true });
        this.emit({ type: 'routing_blocked', taskId, detail: error.message });
        return false;
      }
      if (!(error instanceof PlannerUnreachableError)) throw error;
      // Nobody else can decide the task: the route is tried again within the policy, as a new run, since this one has
      // ended, then its task pauses naming why.
      const { routingRunId: _ended, ...fresh } = item.payload;
      if (await this.retryWithinPolicy({ ...item, payload: fresh })) return true;
      const reason = `the planner could not be reached: ${error.message}`;
      await this.pauseForOwner(taskId, 'routing_blocked', reason, { handled: true });
      this.emit({ type: 'routing_blocked', taskId, detail: reason });
      return false;
    }
  }

  /** Ends `run` with what its refusal's kind calls for, by the one table. */
  private refuse(run: RefusedRun, refusal: Refusal): Promise<void> {
    return this.consequences[refusal.kind](run, refusal);
  }

  /**
   * A decision or decided step not executed is not work the planner may assume was sent: its event carries the reason
   * as refusal.ts words it, which REFUSED shows as written.
   */
  private async recordUnsent(
    { task, routingRunId, laterStep }: RefusedRun, { reason, record }: Refusal, state: 'stale' | 'completed',
  ): Promise<void> {
    const at = this.clock.now();
    const event = this.event(task.taskId, 'coordinator', STEP_NOT_SENT, { routingRunId, reason }, at);
    const route = this.queue('route', task.taskId, { reason: STEP_NOT_SENT }, at, 90);
    await (laterStep ? this.database.appendEvent(event) : this.database.appendLifecycleWake(event, route));
    await this.database.finishRouting(routingRunId, state, record, at);
  }

  /**
   * A refused decision, or a reply that is no decision, goes back to the planner as a pending event, so its next brief
   * says why, and the task routes again in a new turn, never a resend. Only MAX_CONSECUTIVE_ROUTER_REJECTIONS refusals
   * in a row pause it for the owner; the pause marks the earlier refusals handled, so a resumed task starts with a
   * fresh budget.
   */
  private async askPlannerAgain(
    { task, routingRunId, routedEventIds }: RefusedRun, { reason, record }: Refusal,
  ): Promise<void> {
    const at = this.clock.now();
    const routed = new Set(routedEventIds);
    const earlierRejections = (await this.database.listEvents(task.taskId))
      .filter((event) => event.type === ROUTER_DECISION_REJECTED && routed.has(event.eventId))
      .map(({ eventId }) => eventId);
    if (earlierRejections.length + 1 >= MAX_CONSECUTIVE_ROUTER_REJECTIONS) {
      await this.pauseForOwner(task.taskId, 'routing_rejected', reason, { handled: true });
      await this.database.finishRouting(routingRunId, 'completed', record, at, earlierRejections);
      this.emit({ type: 'routing_rejected', taskId: task.taskId, detail: reason });
      return;
    }
    const event = this.event(task.taskId, 'coordinator', ROUTER_DECISION_REJECTED, { routingRunId, reason }, at);
    await this.database.appendLifecycleWake(
      { ...event, correlationId: routingRunId },
      this.queue('route', task.taskId, { reason: ROUTER_DECISION_REJECTED }, at, 90),
    );
    await this.database.finishRouting(routingRunId, 'completed', record, at);
    this.emit({ type: 'routing_rejected', taskId: task.taskId, detail: `${reason} Asking the router again.` });
  }

  /**
   * Writes the task's memory files in its working folder. They render records that nothing reads back from them, so a
   * folder that cannot take them is reported, and routing goes on.
   */
  private async recordTaskMemory(task: TaskRecord, rootPath: string): Promise<void> {
    try {
      await writeTaskMemoryFromRecords(this.database, task, rootPath);
    } catch (error) {
      this.emit({ type: 'task_memory_unwritten', taskId: task.taskId, detail: message(error) });
    }
  }
}
