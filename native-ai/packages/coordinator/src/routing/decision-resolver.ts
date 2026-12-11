import {
  isUsersOwnFile,
  parseExecutableAction,
  PlannerDecisionError,
  resolveSend,
  targetEvidence,
  validateFrontier,
  type ExecutableAction,
  type PlannerDecision,
  type RouterInput,
} from '@native-ai/routing';
import {
  recordWorkspaceFile, type ResolvedTarget, type TaskRecord,
} from '@native-ai/shared';

import type { QueueItemRecord } from '../database.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from '../runtime/processor-base.ts';
import type { RoutingRunRecord } from '../database.ts';
import { readyDeferredSteps, type DeferredRelease } from './deferred-steps.ts';
import { plannerUnreachable } from './native-router.ts';
import {
  decidedUnderCurrentPolicy, notSentAfterPolicyChange, notSentAfterTaskChange, type Refusal,
} from './refusal.ts';

interface RoutingRevision {
  instruction: number;
  policy: number;
}

/** What a run acts on once the decision is read and checked: nothing more, a proposal, or a refusal of the decision. */
type ResolvedRoutingDecision =
  | { handled: true }
  | {
      handled: false;
      proposal: ExecutableAction | Extract<PlannerDecision, { kind: 'finish' }>;
      freshTask: TaskRecord;
    }
  | { handled: false; refused: Refusal };

/**
 * `decision` resolved for `input` as its routing run records it: the decision, the id of every step it gives, numbered
 * after every step id the task's `routingRuns` recorded (a deferred step's included), and the actions its steps that
 * take no earlier step's output resolve to.
 */
export function resolvedSend(
  decision: Extract<PlannerDecision, { kind: 'send' }>, input: RouterInput, routingRuns: readonly RoutingRunRecord[],
) {
  return { decision, ...resolveSend(decision, input,
    routingRuns.flatMap(({ payload }) => payload.actionIds as string[] | undefined ?? [])) };
}

export class RoutingDecisionResolver extends CoordinatorProcessorBase {
  constructor(runtime: CoordinatorProcessorState) {
    super(runtime);
  }

  async resolve(input: {
    item: QueueItemRecord;
    task: TaskRecord;
    plannerInput: RouterInput;
    routingRunId: string;
    routingRevision: RoutingRevision;
    routerEligible: ResolvedTarget[];
    routedEventIds: readonly string[];
    confirmedDispatchId: string | null;
    hasPlannedAction: boolean;
    routingRuns: readonly RoutingRunRecord[];
    /** Whether this run already asked its planner, and resumes to read the answer. */
    recovered: boolean;
    /** Whether a step this run answers was blocked: the planner hears of it without waiting for the others. */
    stepBlocked: boolean;
  }): Promise<ResolvedRoutingDecision> {
    const {
      item, task, plannerInput, routingRunId, routingRevision,
      routerEligible, routedEventIds, confirmedDispatchId, hasPlannedAction,
      routingRuns, recovered, stepBlocked,
    } = input;
    const taskId = task.taskId;
    // What this run acts on: one step's action planned or approved earlier, the deferred steps now ready, the steps
    // still under way, or the planner's decision (or why its reply could not be read).
    let action: ExecutableAction | undefined;
    let deferred: { decisionId: string; release: DeferredRelease } | undefined;
    let waiting: string[] = [];
    let decision: PlannerDecision | PlannerDecisionError | undefined;
    const underWay = (plannerInput.waitableDependencies ?? []).map(({ dependencyId }) => dependencyId);
    if (confirmedDispatchId) {
      // The approved action goes as its owner approved it; the routing processor checks the instruction it was decided
      // on, the executor its policy.
      const confirmation = (await this.database.listDispatchConfirmations(taskId))
        .find((candidate) => candidate.approvalId === confirmedDispatchId);
      if (confirmation?.decision !== 'approved') {
        return { handled: false, refused: {
          kind: 'stale', reason: notSentAfterTaskChange(...confirmation ? [confirmation.action.actionId] : []),
          record: { rejected: 'dispatch confirmation authority is stale' },
        } };
      }
      action = parseExecutableAction(confirmation.action);
    } else if (hasPlannedAction) {
      action = parseExecutableAction(item.payload.plannedAction);
    } else if (!recovered && (deferred = readyDeferredSteps(routingRuns, plannerInput))) {
      // A step the planner deferred until another step's output is sent once that output is ready, without asking it.
    } else if (!recovered && !stepBlocked && underWay.length > 0) {
      // The planner is asked again once nothing it sent, and no job, is still under way, unless a step was blocked.
      waiting = underWay;
    } else {
      await this.database.recordRoutingTargets(routingRunId, targetEvidence(plannerInput));
      // A reply that holds no decision is refused below, as a step that cannot be resolved is.
      decision = await this.router.decide(plannerInput, {
        routingRunId,
        taskId,
        workspaceId: task.workspaceId,
        routerEligible,
      }).catch((error: unknown) => {
        if (error instanceof PlannerDecisionError) return error;
        throw plannerUnreachable(error);
      });
    }

    // A planned or approved step's action compares no policy here: the route asks decidedUnderCurrentPolicy as the
    // executor acts on it.
    const [freshTask, latestPolicy] = await Promise.all([this.requireTask(taskId), this.database.readPolicy()]);
    // The deferred steps this run releases, in their order; a release decided under a replaced policy names them too.
    const releasing = deferred ? [
      ...deferred.release.released.map(({ actionId }) => actionId),
      ...('unresolved' in deferred.release ? deferred.release.unresolved : []),
    ].toSorted((left, right) => left.localeCompare(right, 'en', { numeric: true })) : [];
    // A run that only waits on the work under way decided nothing, so the task moving on stops nothing of it.
    const decided = action !== undefined || deferred !== undefined || decision !== undefined;
    if (decided && (freshTask.state !== 'active' || freshTask.instructionRevision !== routingRevision.instruction ||
        (!action && (freshTask.policyRevision !== routingRevision.policy ||
          !decidedUnderCurrentPolicy(routingRevision.policy, latestPolicy?.revision))))) {
      return { handled: false, refused: {
        kind: 'stale', reason: notSentAfterTaskChange(...action ? [action.actionId] : releasing),
        record: decision instanceof PlannerDecisionError ? { rejected: decision.message } : { decision, action },
      } };
    }
    if (action) return { handled: false, proposal: action, freshTask };
    if (decision instanceof PlannerDecisionError) {
      const reason = decision.message;
      return { handled: false, refused: { kind: 'menu', reason, record: { rejected: reason } } };
    }
    if (deferred) {
      const { decisionId, release } = deferred;
      // Released steps are first acted on here, decided with the decision that deferred them: decided under a policy
      // the owner has since replaced, they are not sent, before the menu as the latest policy draws it judges them.
      const deferring = routingRuns.find(({ routingRunId: id }) => id === decisionId);
      if (!decidedUnderCurrentPolicy(deferring?.policyRevision, latestPolicy?.revision)) {
        const reason = notSentAfterPolicyChange(...releasing);
        return { handled: false, refused: {
          kind: 'not_sent', reason, record: { released: [], unresolved: releasing, rejected: reason },
        } };
      }
      if ('rejected' in release) {
        return { handled: false, refused: { kind: 'menu', reason: release.rejected, record: release } };
      }
      // A released step was decided with the decision that deferred it, and goes out under that decision's policy.
      return this.send(freshTask, routingRunId, routedEventIds, plannerInput, release, decisionId);
    }
    if (decision?.kind === 'send') {
      let recorded;
      let sendInput = plannerInput;
      try {
        sendInput = await this.withFolderInputs(freshTask, decision, plannerInput);
        recorded = resolvedSend(decision, sendInput, routingRuns);
      } catch (error) {
        if (!(error instanceof PlannerDecisionError)) throw error;
        const reason = error.message;
        return { handled: false, refused: { kind: 'menu', reason, record: { decision, rejected: reason } } };
      }
      return this.send(freshTask, routingRunId, routedEventIds, sendInput, recorded);
    }
    if (decision?.kind === 'wait' && underWay.length > 0) {
      // The planner saw the pending events and waits for the work under way, whose end routes again.
      const at = this.clock.now();
      await this.database.appendEvent({
        ...this.event(taskId, 'router', 'waiting_on_dependencies', { dependencyIds: underWay }, at), handledAt: at,
      });
      await this.database.finishRouting(routingRunId, 'completed', { decision, waiting: underWay }, at, routedEventIds);
      return { handled: true };
    }
    if (decision?.kind === 'wait') {
      const reason = 'wait: nothing is under way to wait for; send, ask or finish';
      return { handled: false, refused: { kind: 'menu', reason, record: { decision, rejected: reason } } };
    }
    if (decision === undefined) {
      // No planner saw the pending events, so they stay pending; the end of the work under way routes again.
      const at = this.clock.now();
      await this.database.appendEvent({
        ...this.event(taskId, 'router', 'waiting_on_dependencies', { dependencyIds: [...waiting] }, at),
        handledAt: at,
      });
      await this.database.finishRouting(routingRunId, 'completed', { waiting }, at);
      return { handled: true };
    }
    if (decision.kind === 'ask') {
      await this.pauseForOwner(taskId, 'user_question', decision.question, { source: 'router', payload: {
        question: decision.question,
        instructionRevision: freshTask.instructionRevision,
      } });
      await this.database.finishRouting(
        routingRunId, 'completed', { decision }, this.clock.now(), routedEventIds,
      );
      return { handled: true };
    }
    return { handled: false, proposal: decision, freshTask };
  }

  /**
   * `input` with each folder file a step names in its inputs by path recorded as the task's artifact at the bytes it holds
   * now, so the step is handed that revision, and with the task's artifacts read again from the store, whose supersession
   * says which revision is now at each path. The path is checked against the folder itself, not a list: it must be a
   * regular file inside it, named by its own path. A step, `#n`, a path naming no file, a hidden path or the app's folder
   * (but the task's instructions file), and a path at which a file is recorded that is not the user's own
   * (isUsersOwnFile) are left to the resolver.
   */
  private async withFolderInputs(
    task: TaskRecord, decision: Extract<PlannerDecision, { kind: 'send' }>, input: RouterInput,
  ): Promise<RouterInput> {
    // A dot-led part is a hidden entry, the app's folder or a path not spelled as the folder's own (./, ../).
    const named = new Set(decision.steps.flatMap(({ inputs }) => inputs ?? []).filter((reference) =>
      !/^#\d+$/.test(reference) && !input.steps.some(({ label }) => label === reference) &&
      (reference === input.instructionsFile || !reference.split('/').some((part) => part.startsWith('.')))));
    if (named.size === 0) return input;
    const workspace = await this.database.readWorkspace(task.workspaceId);
    if (!workspace) throw new PlannerDecisionError('the task\'s folder is unavailable, so no folder file can be handed in');
    const others = new Set(input.artifacts.flatMap((artifact) =>
      artifact.workspaceId === input.workspaceId && !isUsersOwnFile(input, artifact) ? [artifact.relativePath] : []));
    const at = this.clock.now();
    let recorded = false;
    for (const path of named) {
      const file = await recordWorkspaceFile(workspace.rootPath, workspace.workspaceId, task.taskId, path)
        .catch((error: unknown) => {
          // A path naming nothing in the folder is the resolver's to refuse, with what may be named.
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
          throw new PlannerDecisionError(`folder file ${path} could not be handed in: ${error instanceof Error
            ? error.message : String(error)}`);
        });
      if (file === undefined || others.has(file.relativePath)) continue;
      // A step's inputs name a file by the path the folder holds it at, which every later naming resolves by.
      if (file.relativePath !== path) {
        throw new PlannerDecisionError(`input "${path}" is the folder file ${file.relativePath}; name it by that path`);
      }
      await this.database.putArtifact(task.taskId, file, at);
      recorded = true;
    }
    return recorded ? { ...input, artifacts: await this.database.listArtifacts(task.taskId) } : input;
  }

  /**
   * Sends `recorded.actions`, one route intent each, once they pass the frontier's checks together; a refused frontier
   * is a refused decision. Each intent names the run that decided its step (`decisionId`): this run for its planner's
   * decision, the deferring decision's run for released steps. Only a decision its planner made commits on the events
   * it was shown, and marks them handled; released steps read none, and leave them for the planner's next brief.
   */
  private async send(
    task: TaskRecord,
    routingRunId: string,
    routedEventIds: readonly string[],
    plannerInput: RouterInput,
    recorded: ReturnType<typeof resolvedSend> | { released: ExecutableAction[] },
    decisionId = routingRunId,
  ): Promise<ResolvedRoutingDecision> {
    const released = 'released' in recorded;
    const actions = released ? recorded.released : recorded.actions;
    const validated = validateFrontier(actions, plannerInput);
    if (!validated.ok) {
      const reason = validated.reason ?? 'The router decision failed validation.';
      return { handled: false, refused: { kind: 'menu', reason, record: { ...recorded, rejected: validated.reason } } };
    }
    const at = this.clock.now();
    const routeItems = actions.map((plannedAction, index) => this.queue(
      'route',
      task.taskId,
      { parentDecisionId: decisionId, frontierIndex: index, frontierCount: actions.length, plannedAction },
      at,
      85,
    ));
    const committed = await this.database.commitPlanningFrontier(
      routingRunId, task.taskId, recorded, routeItems, released ? null : routedEventIds, at,
    );
    if (!committed) {
      // Released steps are named by their labels; the planner's own decision is its last one.
      const reason = notSentAfterTaskChange(...released ? actions.map(({ actionId }) => actionId) : []);
      return { handled: false, refused: { kind: 'stale', reason,
        record: { ...recorded, reason: 'frontier authority changed' } } };
    }
    return { handled: true };
  }
}
