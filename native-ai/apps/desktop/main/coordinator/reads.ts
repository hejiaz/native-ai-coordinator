import {
  coversTarget, reportsAllowance, routingRunOfEffect, type CoordinatorDatabase, type CoordinatorService,
} from '@native-ai/coordinator';
import {
  FINISHED_GOAL_STATES, parse, parseStrict, UNRESOLVED_JOB_STATES, workspacePermitsTarget,
} from '@native-ai/shared';
import { TargetEvidence } from '@native-ai/routing';
import { AGENT_FOLDER_ROOT, type ArtifactRef, type EventRecord, type TaskRecord } from '@native-ai/shared';
import { manifestAccountGroup, manifestTermsDisclosures, manifestUnsupportedCandidates } from '@native-ai/endpoint/manifest';
import { listWorkspaceTree, type WorkspaceMcpRuntimeManager } from '@native-ai/workspace';
import type {
  ApprovalSummary,
  FileSummary,
  ReadEnvelope,
  ReadResults,
  SeatIdentity,
} from '../../shared/contracts.ts';
import { allowanceTargets } from './resource-coverage.ts';
import { FAKE_PROVIDER_LABEL } from '../development/fake-provider-gate.ts';
import { WorkspaceTransferService } from '../workspace/transfers.ts';
import { artifactAuthorityRevision, type UtilityReadEnvelope, type UtilityReadName } from './internal-contracts.ts';
import { connectionSummaries, unusableDetail } from './connections.ts';
import { policyImpact } from './policy-impact.ts';
import { subscriptionResourceProjection, taskPlanningProjection, taskProgressProjection } from './planning-projection.ts';
import { taskConversationTimeline, type ConversationProducers } from './conversation-projection.ts';
import { entryTargets, sessionIdentity, targetIdentity, teamDisplayName } from './seat-identity.ts';
import { taskAttention, tasksAttention } from './task-attention.ts';
import { taskTeamProjection } from './team-projection.ts';
import { checkoutRoots, efficiencySummary, sessionSummary, targetExplanation } from './task-summary-projections.ts';

export { taskConversationTimeline } from './conversation-projection.ts';
import {
  bootstrapRevision,
  listAllJobs,
  publicProviderSetupMethods,
  snapshotRevision,
  taskSummary,
  workspaceSummary,
} from './projections.ts';

export function executeDesktopRead<K extends UtilityReadName>(
  request: ReadEnvelope<K>,
  service: CoordinatorService,
  database: CoordinatorDatabase,
  workspaceTransfers: WorkspaceTransferService,
  fakeProviderEnabled: boolean,
  workspaceBridges: WorkspaceMcpRuntimeManager,
): Promise<ReadResults[K]>;
export async function executeDesktopRead(
  request: UtilityReadEnvelope,
  service: CoordinatorService,
  database: CoordinatorDatabase,
  workspaceTransfers: WorkspaceTransferService,
  fakeProviderEnabled: boolean,
  workspaceBridges: WorkspaceMcpRuntimeManager,
): Promise<ReadResults[UtilityReadName]> {
  switch (request.read) {
    case 'bootstrap': {
      const [tasks, workspaces, sessions] = await Promise.all([
        database.listTasks(), database.listWorkspaces(), database.listSessions(),
      ]);
      const attention = await tasksAttention(database, tasks);
      const open = tasks.filter((task) => !FINISHED_GOAL_STATES.has(task.state));
      // The open task changed last; tasks are listed oldest first, so of two changed at once the later one wins.
      const active = open.reduce<TaskRecord | undefined>((last, task) =>
        last && last.updatedAt > task.updatedAt ? last : task, undefined);
      const selected = active?.workspaceId ?? workspaces[0]?.workspaceId;
      return {
        revision: bootstrapRevision(workspaces, tasks),
        ...(selected ? { workspaceId: selected } : {}),
        ...(active ? { activeTaskId: active.taskId } : {}),
        ...(fakeProviderEnabled ? { developmentMode: FAKE_PROVIDER_LABEL } : {}),
        workspaces: workspaces.map(workspaceSummary),
        tasks: tasks.map((task) => ({ ...taskSummary(task), ...attention.get(task.taskId)! })),
        sessions: sessions.flatMap((session) => session.workspaceBindingIds.map((workspaceId) => ({
          sessionId: session.sessionId, workspaceId, identity: sessionIdentity(session), state: session.state,
        }))),
      };
    }
    case 'task': {
      const [view, targets, confirmations, runs, bindings] = await Promise.all([
        service.taskView(request.params.taskId),
        database.readTargets(),
        database.listDispatchConfirmations(request.params.taskId),
        database.listRoutingRuns(request.params.taskId),
        database.listAccountBindings(),
      ]);
      const entries = targets.map(({ entry }) => entry);
      const planner = view.routerSessions.find(({ sessionId }) => sessionId === view.plannerTurn?.sessionId);
      const planning = await taskPlanningProjection(
        database, view.task, view.sessions, view.assignments, view.attempts, view.artifacts, planner,
      );
      // Read only when there is something to read.
      const answerRuns = directAnswerRuns(view.events);
      const routerTurns = answerRuns.length
        ? await Promise.all(answerRuns.map((routingRunId) => database.readRouterTurn(routingRunId))) : [];
      const plannerRun = view.instructions.length && view.plannerTurn
        ? await database.readRoutingRun(view.plannerTurn.routingRunId) : null;
      // Only a task whose sessions start below the root needs their checkouts, to resume them there.
      const checkoutRoot = view.task.agentFolder === AGENT_FOLDER_ROOT
        ? undefined : await checkoutRoots(database, view.task.workspaceId);
      const { stoppedAt, queuedStepsCancelled } = view.task;
      const team = taskTeamProjection({
        task: view.task,
        sessions: view.sessions,
        planner,
        ...(planner && view.plannerTurn ? { plannerTurn: view.plannerTurn } : {}),
        activeTurns: view.activeTurns,
        assignments: view.assignments,
        attempts: view.attempts,
        artifacts: view.artifacts,
        ...(planning.latestDecision?.targets ? { targets: planning.latestDecision.targets } : {}),
      });
      return {
        // What the task's commands are checked against: its instruction revision, not its record, which every send
        // rewrites.
        revision: view.task.instructionRevision,
        taskId: view.task.taskId,
        workspaceId: view.task.workspaceId,
        goal: view.task.goal,
        status: view.task.state,
        agentFolder: view.task.agentFolder,
        ...stoppedAt === undefined || queuedStepsCancelled === undefined ? {} : { stoppedAt, queuedStepsCancelled },
        progress: taskProgressProjection({
          task: view.task,
          sessions: view.sessions,
          members: team.members,
          attention: taskAttention({ task: view.task, confirmations, attempts: view.attempts, runs }),
          assignments: view.assignments,
          attempts: view.attempts,
          outcomes: view.outcomes,
          artifacts: view.artifacts,
          sessionInputs: view.sessionInputs,
          events: view.events,
          runs,
          frontierDecisionId: planning.frontier?.decisionId,
        }),
        ...(view.task.constraints ? { constraints: structuredClone(view.task.constraints) } : {}),
        planning,
        conversation: taskConversationTimeline(
          view.instructions, view.attempts, view.outcomes, view.events, view.sessionInputs,
          { ...conversationProducers(view, answerRuns, routerTurns),
            ...view.plannerTurn && plannerRun ? { planner: { turn: view.plannerTurn, run: plannerRun } } : {} },
        ),
        efficiency: efficiencySummary(view.sessions, view.attempts),
        sessions: view.sessions.map((session) => sessionSummary(session, {
          activeTurn: view.activeTurns.find(({ sessionId }) => sessionId === session.sessionId),
          assignments: view.assignments, attempts: view.attempts, artifacts: view.artifacts, entries,
          binding: bindings.find(({ bindingId }) => bindingId === session.requested.key.accountBindingId),
          checkoutRoot: checkoutRoot?.(session),
          closeRefusal: view.closeRefusals[session.sessionId],
        })),
        team,
      };
    }
    case 'files': {
      const workspace = await database.readWorkspace(request.params.workspaceId);
      if (!workspace) throw new Error(`unknown workspace: ${request.params.workspaceId}`);
      const [artifacts, tree] = await Promise.all([
        database.listArtifactsByWorkspace(request.params.workspaceId),
        listWorkspaceTree(workspace.rootPath, workspace.additionalRootPaths),
      ]);
      const summaries = artifacts.map(fileSummary);
      return {
        revision: snapshotRevision({ summaries, tree }),
        workspaceId: request.params.workspaceId,
        artifacts: summaries,
        tree,
      };
    }
    case 'session': {
      const session = await database.readSession(request.params.sessionId);
      if (!session) throw new Error(`unknown session: ${request.params.sessionId}`);
      const [activeTurn, closeRefusals, assignments, attempts, artifacts, targets, bindings] = await Promise.all([
        database.readActiveTurn(session.sessionId),
        database.readSessionCloseRefusals([session.sessionId]),
        database.listAssignmentsBySession(session.sessionId),
        database.listAttemptsBySession(session.sessionId),
        database.listArtifactsBySession(session.sessionId),
        database.readTargets(),
        database.listAccountBindings(),
      ]);
      const checkoutRoot = attempts.every(({ request }) => request.agentFolder === AGENT_FOLDER_ROOT)
        ? undefined : await checkoutRoots(database, session.workspaceBindingIds[0]!);
      return {
        revision: session.controlRevision,
        session: sessionSummary(session, {
          ...(activeTurn ? { activeTurn } : {}), assignments, attempts, artifacts,
          entries: targets.map(({ entry }) => entry),
          binding: bindings.find(({ bindingId }) => bindingId === session.requested.key.accountBindingId),
          checkoutRoot: checkoutRoot?.(session),
          closeRefusal: closeRefusals[session.sessionId],
        }),
      };
    }
    case 'activity': {
      const page = await database.listEventPage(request.params.taskId, {
        limit: request.params.limit ?? 50,
        ...(request.params.before ? { before: request.params.before } : {}),
      });
      return {
        revision: database.currentChangeCursor(),
        taskId: request.params.taskId,
        entries: page.events.map(({ eventId, source, type, receivedAt }) => ({ eventId, source, type, receivedAt })),
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    }
    case 'usage': {
      const items = await database.listUsage(request.params.taskId);
      return {
        revision: snapshotRevision(items),
        taskId: request.params.taskId,
        items: items.map(({ taskId: _taskId, ...usage }) => usage),
      };
    }
    case 'subscription_resources': {
      const now = new Date().toISOString();
      const [workspace, snapshot, offered] = await Promise.all([
        database.readWorkspace(request.params.workspaceId),
        database.readSubscriptionResourceSnapshot(),
        database.readTargets(),
      ]);
      if (!workspace) throw new Error(`unknown workspace: ${request.params.workspaceId}`);
      const projection = subscriptionResourceProjection(workspace, snapshot.revision, snapshot.records, offered.map(({ entry }) => entry), now);
      // Resolved here so the phone, which never reads the targets, names the same exact targets the backend accepts.
      const inWorkspace = offered.filter(({ entry }) => workspacePermitsTarget(workspace.accountParticipation, {
        accountBindingId: entry.accountBindingId, accountGroupId: manifestAccountGroup(entry.providerId, entry.nativeModeId).id,
      }));
      const reporting = inWorkspace.flatMap(({ entry }) => reportsAllowance(entry) ? entryTargets(entry) : []);
      const covered = inWorkspace.flatMap(({ entry }) => entryTargets(entry))
        .sort((left, right) => left.targetId.localeCompare(right.targetId));
      const { refreshTargetIds, accountChecks } = allowanceTargets(projection.items, reporting);
      return {
        ...projection,
        items: projection.items.map((item, index) => {
          const refreshTargetId = refreshTargetIds[index];
          const targets = covered.filter((target) => coversTarget(item, target)).map(targetIdentity);
          return { ...item, targets, ...(refreshTargetId ? { refreshTargetId } : {}) };
        }),
        accountChecks: accountChecks.map(targetIdentity),
      };
    }
    case 'policy': {
      const policy = await database.readPolicy();
      return { revision: policy?.revision ?? 0, policyJson: policy ? JSON.stringify(policy.policy, null, 2) : '' };
    }
    case 'model_notes': {
      const [{ revision, notes }, refresh] = await Promise.all([database.readModelNotes(), database.readModelNotesRefresh()]);
      return { revision, notes, refresh };
    }
    case 'policy_preview': {
      const current = await database.readPolicy();
      const expectedRevision = current?.revision ?? 0;
      const preview = await database.previewPolicy(parseStrict(request.params.policyJson), expectedRevision);
      const impact = await policyImpact(preview.policy, database);
      return {
        revision: expectedRevision,
        eligibleTargetIds: preview.eligibleTargetIds,
        errors: preview.errors,
        ...impact,
      };
    }
    case 'connection_status': return readConnectionStatus(database);
    case 'provider_setup': {
      const methods = publicProviderSetupMethods();
      return {
        revision: snapshotRevision(methods),
        methods,
        termsDisclosures: manifestTermsDisclosures().map((disclosure) =>
          ({ ...disclosure, displayName: teamDisplayName(disclosure.providerId, disclosure.nativeModeId) })),
        candidates: manifestUnsupportedCandidates().map(({ providerId, nativeModeId, reason }) =>
          ({ providerId, nativeModeId, displayName: teamDisplayName(providerId, nativeModeId), reason })),
      };
    }
    case 'workspace_participation': {
      const participation = await database.readWorkspaceParticipation(request.params.workspaceId);
      return { workspaceId: request.params.workspaceId, ...participation };
    }
    case 'workspace_authority': {
      const value = {
        workspaceId: request.params.workspaceId,
        workspaceBridges: workspaceBridges.list()
          .filter(({ workspaceId }) => workspaceId === request.params.workspaceId)
          .map(({ workspaceId, connectionId, state }) => ({
            workspaceId, connectionId, state,
            reachability: 'loopback_only' as const,
            providerAttachment: 'unverified' as const,
          })),
      };
      return { revision: snapshotRevision(value), ...value };
    }
    case 'workspace_transfer_preview':
      return workspaceTransfers.preview(request.params);
    case 'approvals': {
      const taskIds = request.params.taskId
        ? [request.params.taskId]
        : (await database.listTasks()).map(({ taskId }) => taskId);
      const [confirmations, sessions] = await Promise.all([
        Promise.all(taskIds.map((taskId) => database.listDispatchConfirmations(taskId))).then((items) => items.flat()),
        database.listSessions(),
      ]);
      const sessionById = new Map(sessions.map((session) => [session.sessionId, session]));
      const seat = (sessionId: string) => {
        const session = sessionById.get(sessionId);
        return session ? sessionIdentity(session) : undefined;
      };
      const targets = await Promise.all(confirmations.map(({ action, routingRunId }) =>
        action.kind === 'continue_session' ? seat(action.sessionId)
          : action.kind === 'create_assignment' ? shownTarget(database, routingRunId, action.targetId) : undefined));
      // The planner a dispatch approval asks for: the chat its routing run's router turn went to.
      const planners = await Promise.all(confirmations.map(async ({ routingRunId }) => {
        const turn = await database.readRouterTurn(routingRunId);
        return turn ? seat(turn.sessionId) : undefined;
      }));
      const items = confirmations.map((confirmation, index): ApprovalSummary => ({
        approvalId: confirmation.approvalId,
        taskId: confirmation.taskId,
        ...(planners[index] ? { asker: planners[index] } : {}),
        ...(targets[index] ? { target: targets[index] } : {}),
        summary: confirmation.summary,
        decision: confirmation.decision,
        revision: confirmation.revision,
        actionDigest: confirmation.actionDigest,
        display: { ...confirmation.display },
      }));
      return { revision: snapshotRevision(confirmations), items };
    }
    case 'quit_impact': {
      // A turn holding its session may still run while the coordinator cannot observe it.
      const activeTurns = await database.listActiveTurns();
      const jobs = await listAllJobs(database);
      return {
        revision: snapshotRevision({ activeTurns, jobs }),
        localJobIds: jobs
          .filter((job) => UNRESOLVED_JOB_STATES.includes(job.state))
          .map((job) => job.jobId),
        unobservedSessionIds: activeTurns.map(({ sessionId }) => sessionId),
      };
    }
  }
}

/** The routing runs whose terminal decision recorded a direct answer among `events`. */
function directAnswerRuns(events: readonly EventRecord[]): string[] {
  return events.flatMap(({ type, eventId }) => {
    const routingRunId = type === 'direct_answer' ? routingRunOfEffect(eventId) : undefined;
    return routingRunId === undefined ? [] : [routingRunId];
  });
}

/**
 * Who produced the task's conversation: each of its sessions, and for each routing run in `runs` the router chat its
 * router turn in `turns` went to. A task's router chats are its own, so each is among its router sessions.
 */
function conversationProducers(
  view: Awaited<ReturnType<CoordinatorService['taskView']>>,
  runs: readonly string[],
  turns: ReadonlyArray<{ sessionId: string } | null>,
): ConversationProducers {
  return {
    sessionIdentities: new Map([...view.sessions, ...view.routerSessions]
      .map((session) => [session.sessionId, sessionIdentity(session)])),
    routerSessionByRun: new Map(runs.flatMap((routingRunId, index) => {
      const sessionId = turns[index]?.sessionId;
      return sessionId === undefined ? [] : [[routingRunId, sessionId] as const];
    })),
  };
}

/** The target `targetId` as the router of routing run `routingRunId` was shown it, if it recorded what it showed. */
async function shownTarget(
  database: CoordinatorDatabase, routingRunId: string, targetId: string,
): Promise<SeatIdentity | undefined> {
  const recorded = (await database.readRoutingRun(routingRunId))?.payload.targets;
  const shown = recorded === undefined ? undefined
    : parse(TargetEvidence, recorded, 'routing run targets').offered.find((target) => target.targetId === targetId);
  return shown ? targetIdentity(shown) : undefined;
}

/** The same connection snapshot drives the page and optimistic association edits. */
export async function readConnectionStatus(database: CoordinatorDatabase): Promise<ReadResults['connection_status']> {
  const [derived, policy, subscriptionAccounts] = await Promise.all([
    database.readTargets(), database.readPolicy(), database.listSubscriptionAccounts(),
  ]);
  const connections = await connectionSummaries(database, derived);
  const targets = derived.flatMap(({ entry, unavailable }) => entryTargets(entry).map((target) => ({
    identity: targetIdentity(target),
    surfaceId: target.surfaceId,
    availability: unavailable === undefined ? 'available' as const : 'unavailable' as const,
    ...(unavailable === undefined ? {} : { availabilityDetail: unusableDetail(unavailable) }),
    ...targetExplanation(entry, target.key.effortId, policy?.policy),
  })));
  return { revision: snapshotRevision({ connections, targets, subscriptionAccounts }), connections, targets,
    subscriptionAccounts };
}

function fileSummary(artifact: ArtifactRef): FileSummary {
  return {
    artifactId: artifact.artifactId,
    relativePath: artifact.relativePath,
    readiness: artifact.readiness,
    revision: artifactAuthorityRevision({
      artifactId: artifact.artifactId,
      relativePath: artifact.relativePath,
      revisionHash: artifact.revisionHash,
    }),
    ...(artifact.revisionHash ? { revisionHash: artifact.revisionHash } : {}),
    ...(artifact.producerAssignmentId ? { producerAssignmentId: artifact.producerAssignmentId } : {}),
    provenance: artifact.provenance,
    ...(artifact.worktreeId ? { worktreeId: artifact.worktreeId } : {}),
    ...(artifact.baseCommit ? { baseCommit: artifact.baseCommit } : {}),
  };
}
