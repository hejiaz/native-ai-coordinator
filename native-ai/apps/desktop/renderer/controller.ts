import type {
  CommandEnvelope,
  CommandName,
  CommandPayloads,
  CommandResults,
  NativeAIAPI,
  ReadEnvelope,
  ReadName,
  ReadParams,
  ReadResults,
} from '../shared/contracts.ts';
import { providerActions } from './controller/provider-actions.ts';
import { remoteActions } from './controller/remote-actions.ts';
import { secondaryActions } from './controller/secondary-actions.ts';
import {
  blocked, errorMessage, failureDetail, requireWorkspace, unsupported, type ControllerRuntime, type WorkspaceState,
} from './controller/runtime.ts';
import { mergeRefreshedActivity } from './controller/activity-pages.ts';
import { launchView, viewAfterFolder } from './app-shell-model.ts';
import { newlyFinished } from './rail-model.ts';
import type { DesktopAppController, DesktopAppState } from './controller/types.ts';
export type { DesktopAppController, DesktopAppState, EventRefreshScheduler, ViewProps } from './controller/types.ts';

/** The remote surface is the phone "Drive tasks" subset: it issues only remotely allowlisted reads. */
export type ControllerSurface = 'desktop' | 'remote';

export function createDesktopAppController(
  api: NativeAIAPI,
  nextRequestId: () => string = () => `request:${crypto.randomUUID()}`,
  surface: ControllerSurface = 'desktop',
): DesktopAppController {
  const desktop = surface === 'desktop';
  let state: DesktopAppState = { view: 'get_started', busy: false, policyDraft: '' };
  // Launch picks the first view only while nothing else has.
  let viewChosen = false;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<DesktopAppState>): void => {
    const next = { ...state, ...patch };
    // Each bootstrap read after the first marks what has ended since the one before, unless it is open on screen.
    if (patch.bootstrap && state.bootstrap) {
      next.newlyFinished = newlyFinished(state.bootstrap.tasks, patch.bootstrap.tasks, next.newlyFinished,
        next.view === 'task' ? next.task?.taskId : undefined);
    }
    state = next;
    for (const listener of listeners) listener();
  };
  const read = <K extends ReadName>(name: K, params: ReadParams[K]): Promise<ReadResults[K]> => {
    const invoke = api.read as unknown as (request: ReadEnvelope<K>) => Promise<ReadResults[K]>;
    return invoke({ requestId: nextRequestId(), read: name, params } as ReadEnvelope<K>);
  };
  const command = <K extends CommandName>(
    name: K,
    expectedRevision: number,
    payload: CommandPayloads[K],
  ): Promise<CommandResults[K]> => {
    const invoke = api.command as unknown as (request: CommandEnvelope<K>) => Promise<CommandResults[K]>;
    return invoke({ requestId: nextRequestId(), command: name, expectedRevision, payload } as CommandEnvelope<K>);
  };

  // An owner's operation: busy while it runs, and its error or notice replaces the last one; a wake-up's reread is
  // none. Operations may still overlap (the phone's pull to refresh and its read once a lost link is back are not
  // gated on busy), so busy counts them rather than toggling.
  let inFlight = 0;
  const operation = async (work: () => Promise<void>): Promise<void> => {
    inFlight++;
    update({ busy: true, error: undefined, notice: undefined });
    try {
      await work();
    } catch (error) {
      update({ error: errorMessage(error) });
      throw error;
    } finally {
      inFlight--;
      update({ busy: inFlight > 0 });
    }
  };

  const withSelectedWorkspace = (observed: ReadResults['bootstrap']): ReadResults['bootstrap'] => {
    const selected = state.bootstrap?.workspaceId;
    return selected && observed.workspaces.some(({ workspaceId }) => workspaceId === selected)
      ? { ...observed, workspaceId: selected }
      : observed;
  };

  const refreshBootstrap = async (): Promise<ReadResults['bootstrap']> => {
    const bootstrap = withSelectedWorkspace(await read('bootstrap', {}));
    update({ bootstrap });
    return bootstrap;
  };

  // Bumped whenever the user picks another task (or none); a task read begun earlier is then dropped.
  let selection = 0;
  /**
   * Re-reads the task bundle with bootstrap, whose revision and task rail cover every task's status. A caller that
   * has just read bootstrap passes it instead of a second read.
   */
  const refreshTask = async (taskId: string, known?: ReadResults['bootstrap']): Promise<void> => {
    const generation = selection;
    const task = await read('task', { taskId });
    const [observed, files, activity, usage, approvals, jobs] = await Promise.all([
      known ?? read('bootstrap', {}),
      desktop ? read('files', { workspaceId: task.workspaceId }) : undefined,
      read('activity', { taskId }),
      read('usage', { taskId }),
      read('approvals', {}),
      desktop ? read('jobs', { workspaceId: task.workspaceId }) : undefined,
    ]);
    if (generation !== selection) return;
    const pages = mergeRefreshedActivity(state.activity, activity);
    update({ bootstrap: withSelectedWorkspace(observed), task, files, activity: pages, usage, approvals, jobs });
  };

  /** The desktop's workspace files and local jobs, which show whether or not a task is selected. */
  const readWorkspaceFiles = async (workspaceId: string | undefined): Promise<Pick<DesktopAppState, 'files' | 'jobs'>> => {
    if (!desktop || !workspaceId) return {};
    const [files, jobs] = await Promise.all([read('files', { workspaceId }), read('jobs', { workspaceId })]);
    return { files, jobs };
  };

  /** The app-wide reads only the desktop takes, at start and on every refresh. */
  const readDesktopState = async (): Promise<Partial<DesktopAppState>> => {
    if (!desktop) return {};
    const [providerSetup, connections, quitImpact, updateStatus, modelNotes, keepAwake, chrome, detection] =
      await Promise.all([
        read('provider_setup', {}), read('connection_status', {}), read('quit_impact', {}), read('update_status', {}),
        read('model_notes', {}), read('keep_awake', {}), read('chrome', {}), read('detected_accounts', {}),
      ]);
    return {
      providerSetup, connections, quitImpact, updateStatus, modelNotes, keepAwake, chrome,
      detectedAccounts: detection.results,
    };
  };

  const readWorkspaceState = async (workspaceId: string | undefined): Promise<WorkspaceState> => {
    if (!workspaceId) return {
      workspaceParticipation: undefined,
      workspaceAuthority: undefined,
      subscriptionResources: undefined,
    };
    const [workspaceParticipation, workspaceAuthority, subscriptionResources] = await Promise.all([
      desktop ? read('workspace_participation', { workspaceId }) : undefined,
      desktop ? read('workspace_authority', { workspaceId }) : undefined,
      read('subscription_resources', { workspaceId }),
    ]);
    return { workspaceParticipation, workspaceAuthority, subscriptionResources };
  };

  const selectWorkspaceState = async (workspaceId: string): Promise<void> => {
    selection++;
    const bootstrap = state.bootstrap;
    if (!bootstrap?.workspaces.some((workspace) => workspace.workspaceId === workspaceId)) {
      throw new Error('The selected workspace is unavailable.');
    }
    update({
      bootstrap: { ...bootstrap, workspaceId },
      task: undefined,
      filePreview: undefined,
      workspaceTransferPreview: undefined,
      activity: undefined,
      usage: undefined,
      ...(await readWorkspaceFiles(workspaceId)),
      ...(await readWorkspaceState(workspaceId)),
    });
  };

  /** Everything the window shows: the snapshot, the workspace's state and the selected task, or the workspace's files. */
  const readAll = async (): Promise<void> => {
    const bootstrap = await refreshBootstrap();
    const desktopState = await readDesktopState();
    update({ ...desktopState, ...(await readWorkspaceState(bootstrap.workspaceId)) });
    const selectedTask = state.task;
    const selectedTaskId = selectedTask && selectedTask.workspaceId === bootstrap.workspaceId
      ? selectedTask.taskId
      : undefined;
    if (selectedTaskId) await refreshTask(selectedTaskId, bootstrap);
    else {
      const generation = selection;
      const [workspaceFiles, approvals] = await Promise.all([
        selectedTask ? {} : readWorkspaceFiles(bootstrap.workspaceId), read('approvals', {}),
      ]);
      if (generation === selection) update({ ...workspaceFiles, approvals });
    }
  };

  const requireSession = (sessionId: string) => {
    const session = state.task?.sessions.find((candidate) => candidate.sessionId === sessionId);
    if (!session) throw new Error('The exact native session is unavailable.');
    return session;
  };

  const requireArtifact = (artifactId: string) => {
    const workspaceId = state.bootstrap?.workspaceId;
    const artifact = state.files?.artifacts.find((item) => item.artifactId === artifactId);
    if (!workspaceId || !artifact) throw new Error('The selected artifact is unavailable.');
    return { workspaceId, artifact };
  };

  const reportResult = (result: unknown, success: string): void => {
    if (failureDetail(result)) update({ notice: result.detail });
    else update({ notice: success });
  };

  const runtime: ControllerRuntime = {
    state: () => state,
    update,
    operation,
    read,
    command,
    refreshBootstrap,
    refreshTask,
    readWorkspaceState,
    reportResult,
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start: () => operation(async () => {
      const [bootstrap, policy, desktopState] = await Promise.all([
        read('bootstrap', {}), desktop ? read('policy', {}) : undefined, readDesktopState(),
      ]);
      const workspaceState = await readWorkspaceState(bootstrap.workspaceId);
      update({ bootstrap, policy, policyDraft: policy?.policyJson ?? '', ...desktopState, ...workspaceState });
      if (bootstrap.activeTaskId) await refreshTask(bootstrap.activeTaskId, bootstrap);
      else update({ ...await readWorkspaceFiles(bootstrap.workspaceId), approvals: await read('approvals', {}) });
      if (!viewChosen) update({ view: launchView(state) });
    }),
    selectView(view) {
      viewChosen = true;
      update({ view });
    },
    selectWorkspace: (workspaceId) => operation(async () => {
      await selectWorkspaceState(workspaceId);
      update({ view: 'task', notice: 'Workspace selected.' });
    }),
    newTask() {
      selection++;
      update({
        task: undefined,
        activity: undefined,
        usage: undefined,
        view: 'task',
        notice: 'Ready for a new task. Existing task records are unchanged.',
      });
    },
    chooseWorkspace: () => operation(async () => {
      const revision = state.bootstrap?.revision ?? 0;
      const picked = await command('pick_workspace', revision, {});
      const selected = await command('select_workspace', revision, { selectionToken: picked.selectionToken });
      await refreshBootstrap();
      await selectWorkspaceState(selected.workspaceId);
      update({ view: viewAfterFolder(state.view), notice: `Selected ${picked.displayName}.` });
    }),
    createTemporaryWorkspace: () => operation(async () => {
      const created = await command('create_temporary_workspace', state.bootstrap?.revision ?? 0, {});
      if (unsupported(created)) {
        update({ notice: created.detail });
        return;
      }
      await refreshBootstrap();
      await selectWorkspaceState(created.workspaceId);
      update({ view: viewAfterFolder(state.view), notice: 'Temporary workspace created.' });
    }),
    ...providerActions(runtime),
    chooseAgentFolder: async () => {
      let chosen: string | undefined;
      await operation(async () => {
        const picked = await command('pick_agent_folder', state.bootstrap?.revision ?? 0, {
          workspaceId: requireWorkspace(state),
        });
        if (!blocked(picked)) chosen = picked.agentFolder;
      });
      return chosen;
    },
    createTask: (goal, agentFolder, constraints, planningPreferences) => operation(async () => {
      const workspaceId = state.bootstrap?.workspaceId;
      if (!workspaceId) throw new Error('Choose a workspace before creating a task.');
      const result = await command('create_task', state.bootstrap?.revision ?? 0, {
        workspaceId,
        goal,
        agentFolder,
        ...(constraints ? { constraints } : {}),
        ...(planningPreferences ? { planningPreferences } : {}),
      });
      selection++;
      await refreshTask(result.taskId);
      update({ view: 'task', notice: 'Task created.' });
    }),
    updateTaskPlanningPreferences: (preferences) => operation(async () => {
      if (!state.task) throw new Error('No active task is selected.');
      await command('update_task_planning_preferences', state.task.planning.preferenceRevision, {
        taskId: state.task.taskId,
        preferences,
      });
      await refreshTask(state.task.taskId);
      update({ notice: 'Planning preferences updated for the next routing decision.' });
    }),
    refreshSubscriptionResource: (targetId) => operation(async () => {
      const workspaceId = requireWorkspace(state);
      const result = await command(
        'refresh_subscription_resource',
        state.subscriptionResources?.revision ?? 0,
        { workspaceId, targetId },
      );
      update({
        subscriptionResources: await read('subscription_resources', { workspaceId }),
        notice: result.detail,
      });
    }),
    attachWorkspaceFiles: () => operation(async () => {
      if (!state.task) throw new Error('Select an active task before attaching files.');
      const result = await command('attach_workspace_files', state.task.revision, {
        workspaceId: state.task.workspaceId,
        taskId: state.task.taskId,
      });
      if (!('acceptedRevision' in result)) {
        update({ notice: result.detail });
        return;
      }
      await refreshTask(state.task.taskId);
      update({ notice: `${result.artifactIds.length} workspace file revision(s) attached.` });
    }),
    selectTask: (taskId) => operation(async () => {
      const generation = ++selection;
      await refreshTask(taskId);
      const workspaceId = state.task?.workspaceId;
      const workspaceState = workspaceId && state.bootstrap ? await readWorkspaceState(workspaceId) : undefined;
      if (generation !== selection) return;
      const unopened = new Set(state.newlyFinished);
      unopened.delete(taskId);
      update({
        ...(workspaceState && state.bootstrap ? { bootstrap: { ...state.bootstrap, workspaceId }, ...workspaceState } : {}),
        view: 'task',
        newlyFinished: unopened,
      });
    }),
    addInstruction: (text) => operation(async () => {
      if (!state.task) throw new Error('No active task is selected.');
      await command('add_instruction', state.task.revision, { taskId: state.task.taskId, text });
      await refreshTask(state.task.taskId);
      update({ notice: 'Instruction recorded; delivery state is shown separately.' });
    }),
    changeTaskState: (name) => operation(async () => {
      if (!state.task) throw new Error('No active task is selected.');
      await command(name, state.task.revision, { taskId: state.task.taskId });
      await refreshTask(state.task.taskId);
      update({ notice: taskStateNotice(name) });
    }),
    stopTask: async () => {
      const task = state.task;
      if (!task) throw new Error('No active task is selected.');
      try {
        await command('stop_task', task.revision, { taskId: task.taskId });
        await refreshTask(task.taskId);
        update({ error: undefined, notice: taskStateNotice('stop_task') });
      } catch (error) {
        update({ error: errorMessage(error) });
        throw error;
      }
    },
    openSession: (sessionId) => operation(async () => {
      const session = requireSession(sessionId);
      const result = await command('open_session', session.revision, { sessionId });
      reportResult(result, 'Native session revalidated.');
      if (state.task) await refreshTask(state.task.taskId);
    }),
    openNativeUrl: (sessionId) => operation(async () => {
      // The planner's chat is none of the task's sessions; the planner read names its revision.
      const planner = state.task?.planning.planner;
      const { revision } = planner?.sessionId === sessionId ? planner : requireSession(sessionId);
      reportResult(await command('open_native_url', revision, { sessionId }), 'Opened in the native app.');
    }),
    closeSession: (sessionId) => operation(async () => {
      const session = requireSession(sessionId);
      const result = await command('close_session', session.revision, { sessionId });
      reportResult(result, 'Native session detached locally.');
      if (state.task) await refreshTask(state.task.taskId);
    }),
    sendSessionInput: (sessionId, content, mode) => operation(async () => {
      if (!state.task) throw new Error('No active task is selected.');
      const session = requireSession(sessionId);
      await command('send_session_input', state.task.revision, {
        taskId: state.task.taskId, sessionId, content, mode, expectedSessionRevision: session.revision,
      });
      await refreshTask(state.task.taskId);
      update({ notice: mode === 'ask'
        ? 'Question recorded for the selected exact session.'
        : 'Instruction queued for the selected exact session’s next turn.' });
    }),
    replaceSession: (sessionId, text, artifactIds) => operation(async () => {
      if (!state.task) throw new Error('No active task is selected.');
      const session = state.task.sessions.find((candidate) => candidate.sessionId === sessionId);
      if (!session?.replacementSupported) throw new Error('This exact native session cannot be replaced.');
      await command('replace_session', session.revision, {
        taskId: state.task.taskId, sessionId, text, artifactIds,
      });
      await refreshTask(state.task.taskId);
      update({ notice: 'A new native session was requested using the selected real artifact references; this is reconstruction, not continuation.' });
    }),
    cancelSession: (sessionId) => operation(async () => {
      const session = requireSession(sessionId);
      if (!session.currentTurnId) throw new Error('The exact native session has no running turn to cancel.');
      const result = await command('cancel_session', session.revision, { sessionId, turnId: session.currentTurnId });
      reportResult(result, 'Native cancellation requested.');
      if (state.task) await refreshTask(state.task.taskId);
    }),
    accessFile: (artifactId, disposition) => operation(async () => {
      const { workspaceId, artifact } = requireArtifact(artifactId);
      await command('access_file', artifact.revision, { workspaceId, artifactId, disposition });
    }),
    previewFile: (artifactId) => operation(async () => {
      const { workspaceId, artifact } = requireArtifact(artifactId);
      const filePreview = await read('file_preview', {
        workspaceId, artifactId, expectedRevision: artifact.revision,
      });
      update({ filePreview });
    }),
    previewWorkspaceTransfer: (sourceArtifactId, destinationTaskId, destinationRelativePath) => operation(async () => {
      update({ workspaceTransferPreview: await read('workspace_transfer_preview', {
        sourceArtifactId, destinationTaskId, destinationRelativePath,
      }) });
    }),
    executeWorkspaceTransfer: (sourceArtifactId, destinationTaskId, destinationRelativePath) => operation(async () => {
      const preview = matchingTransferPreview(state, sourceArtifactId, destinationTaskId, destinationRelativePath);
      if (!preview) throw new Error('Preview the exact cross-workspace transfer before approving it.');
      const result = await command('execute_workspace_transfer', preview.revision, {
        previewToken: preview.previewToken,
      });
      update({
        workspaceTransferPreview: undefined,
        notice: `Transferred exact artifact revision as ${result.artifactId}.`,
      });
      await refreshBootstrap();
    }),
    ...secondaryActions(runtime),
    ...remoteActions(runtime),
    refresh: () => operation(readAll),
    reread: async (plan) => {
      if (plan === 'full') return readAll();
      const taskId = state.task?.taskId;
      if (taskId) await refreshTask(taskId);
    },
    loadMoreActivity: () => operation(async () => {
      const current = state.activity;
      if (!current?.hasMore || !current.nextCursor) return;
      const page = await read('activity', {
        taskId: current.taskId,
        before: current.nextCursor,
        limit: 50,
      });
      update({ activity: { ...page, entries: [...current.entries, ...page.entries] } });
    }),
  };
}

/** The stored transfer preview only while it still describes the inputs on screen; its token is bound to them. */
export function matchingTransferPreview(
  state: Pick<DesktopAppState, 'workspaceTransferPreview'>,
  sourceArtifactId: string,
  destinationTaskId: string,
  destinationRelativePath: string,
): ReadResults['workspace_transfer_preview'] | undefined {
  const preview = state.workspaceTransferPreview;
  return preview?.sourceArtifactId === sourceArtifactId && preview.destinationTaskId === destinationTaskId
    && preview.destinationRelativePath === destinationRelativePath ? preview : undefined;
}

function taskStateNotice(command: 'pause_task' | 'resume_task' | 'stop_task'): string {
  if (command === 'pause_task') return 'Task paused; active native work may continue.';
  if (command === 'resume_task') return 'Task resumed after current policy and permissions were revalidated.';
  return 'Stop recorded; new work is blocked and cancellation is requested where supported.';
}
