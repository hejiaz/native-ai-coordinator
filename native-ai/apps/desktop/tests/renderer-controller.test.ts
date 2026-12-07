import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  AnyCommandEnvelope,
  ReadResults,
  TaskPlanningPreferences,
} from '../shared/contracts.ts';
import { createDesktopAppController } from '../renderer/controller.ts';
import { createEventRefreshScheduler } from '../renderer/controller/event-refresh-model.ts';
import { sendDraft } from '../renderer/controller/session-input-draft.ts';
import { fakeDevelopmentPolicy } from '../main/development/fake-provider.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';

const PLANNING_PREFERENCES: TaskPlanningPreferences = {
  planner: null,
  maxConcurrentWorkers: 2,
  preferredTargetIds: [], excludedTargetIds: [], maxNativeTurns: 8,
  allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 10 },
};

test('session composer clears only after accepted delivery and preserves a rejected draft', async () => {
  // Ask, queue, and replacement all route through this one helper.
  let draft = 'keep this draft';
  await sendDraft(async () => { throw new Error('stale exact session'); }, (value) => { draft = value; });
  assert.equal(draft, 'keep this draft');
  await sendDraft(async () => {}, (value) => { draft = value; });
  assert.equal(draft, '');
});

test('renderer defers an event refresh received while busy and runs it once idle', async () => {
  let busy = true;
  let refreshes = 0;
  const listeners = new Set<() => void>();
  const controller = {
    getState: () => ({ busy }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    reread: async () => { refreshes++; },
  } as unknown as ReturnType<typeof createDesktopAppController>;
  const scheduler = createEventRefreshScheduler(controller);

  scheduler.request({ event: 'state_changed', cursor: 1, payload: { scope: 'bootstrap' } });
  assert.equal(refreshes, 0);
  busy = false;
  for (const listener of listeners) listener();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes, 1);
  scheduler.dispose();
});

test('renderer ignores duplicate and stale durable event cursors', async () => {
  let refreshes = 0;
  const controller = {
    getState: () => ({ busy: false }),
    subscribe: () => () => {},
    reread: async () => { refreshes++; },
  } as unknown as ReturnType<typeof createDesktopAppController>;
  const scheduler = createEventRefreshScheduler(controller);
  const event = (cursor: number) => ({
    event: 'state_changed' as const, cursor,
    payload: { scope: 'task' as const, entityId: 'task:1' },
  });

  scheduler.request(event(8));
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.request(event(8));
  scheduler.request(event(7));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes, 1);
  scheduler.dispose();
});

test('renderer routes a wake-up by scope: the selected task narrows to a task read, others read broadly', async () => {
  let refreshes = 0;
  let taskRefreshes = 0;
  const controller = {
    getState: () => ({ busy: false, task: { taskId: 'task:1' } }),
    subscribe: () => () => {},
    reread: async (plan: string) => { if (plan === 'task') taskRefreshes++; else refreshes++; },
  } as unknown as ReturnType<typeof createDesktopAppController>;
  const scheduler = createEventRefreshScheduler(controller);

  // A change to the task in view narrows to the task bundle, not a full-app read.
  scheduler.request({ event: 'state_changed', cursor: 1, payload: { scope: 'task', entityId: 'task:1' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(taskRefreshes, 1);
  assert.equal(refreshes, 0);

  // A local job renders inside the selected task view; it also narrows to the task bundle.
  scheduler.request({ event: 'job_changed', cursor: 2, payload: { jobId: 'job:1' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(taskRefreshes, 2);
  assert.equal(refreshes, 0);

  // A change to a different task, and any bootstrap change, need the broader snapshot.
  scheduler.request({ event: 'state_changed', cursor: 3, payload: { scope: 'task', entityId: 'task:2' } });
  await new Promise((resolve) => setImmediate(resolve));
  scheduler.request({ event: 'state_changed', cursor: 4, payload: { scope: 'bootstrap' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshes, 2);
  assert.equal(taskRefreshes, 2);
  scheduler.dispose();
});

test('renderer coalesces mixed-scope wake-ups to the widest pending plan', async () => {
  let refreshes = 0;
  let taskRefreshes = 0;
  let busy = true;
  const listeners = new Set<() => void>();
  const controller = {
    getState: () => ({ busy, task: { taskId: 'task:1' } }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    reread: async (plan: string) => { if (plan === 'task') taskRefreshes++; else refreshes++; },
  } as unknown as ReturnType<typeof createDesktopAppController>;
  const scheduler = createEventRefreshScheduler(controller);

  // While busy, a broad bootstrap wake-up then a narrow task wake-up coalesce; the broad one wins.
  // Order matters: the wide plan arrives first, so a naive last-write-wins merge would wrongly
  // narrow to a task-only read — this asserts the widest pending plan is retained instead.
  scheduler.request({ event: 'state_changed', cursor: 1, payload: { scope: 'bootstrap' } });
  scheduler.request({ event: 'state_changed', cursor: 2, payload: { scope: 'task', entityId: 'task:1' } });
  assert.equal(refreshes, 0);
  assert.equal(taskRefreshes, 0);
  busy = false;
  for (const listener of listeners) listener();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(refreshes, 1);
  assert.equal(taskRefreshes, 0);
  scheduler.dispose();
});

test('renderer routes a global wake-up that names no task to the full snapshot while a task is selected', async () => {
  let refreshes = 0;
  let taskRefreshes = 0;
  const controller = {
    getState: () => ({ busy: false, task: { taskId: 'task:1' } }),
    subscribe: () => () => {},
    reread: async (plan: string) => { if (plan === 'task') taskRefreshes++; else refreshes++; },
  } as unknown as ReturnType<typeof createDesktopAppController>;
  const scheduler = createEventRefreshScheduler(controller);

  // A subscription-resource or session-lifecycle change reaches the renderer as scope:'task' with
  // no entityId (the coordinator maps every non-workspace event to scope:'task' and attaches an
  // entityId only when its event carries a taskId). Those global changes update full-only panes
  // (subscription resources, the session list) that the task bundle never reads, so an unnamed
  // change must trigger the full snapshot, not the narrow task read.
  scheduler.request({ event: 'state_changed', cursor: 1, payload: { scope: 'task' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshes, 1);
  assert.equal(taskRefreshes, 0);
  scheduler.dispose();
});

test('renderer widens a distinct same-cursor wake-up instead of dropping it as a duplicate', async () => {
  let refreshes = 0;
  let taskRefreshes = 0;
  const controller = {
    getState: () => ({ busy: false, task: { taskId: 'task:1' } }),
    subscribe: () => () => {},
    reread: async (plan: string) => { if (plan === 'task') taskRefreshes++; else refreshes++; },
  } as unknown as ReturnType<typeof createDesktopAppController>;
  const scheduler = createEventRefreshScheduler(controller);

  // Two distinct changes can share one change cursor (an emit can fire between durable writes). A
  // narrow task wake-up must not let a later same-cursor global wake-up be discarded as a stale
  // duplicate: the wider full plan still has to run.
  scheduler.request({ event: 'state_changed', cursor: 5, payload: { scope: 'task', entityId: 'task:1' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(taskRefreshes, 1);
  assert.equal(refreshes, 0);
  scheduler.request({ event: 'state_changed', cursor: 5, payload: { scope: 'bootstrap' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refreshes, 1);
  scheduler.dispose();
});

test('renderer controller drives workspace, task, instruction, pause, resume, and Stop with observed revisions', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let taskStatus = 'active';
  let taskRevision = 1;
  const api = fakeApi(async (request) => {
    commands.push(request);
    switch (request.command) {
      case 'pick_workspace': return { selectionToken: 'selection:1', displayName: 'Project' };
      case 'select_workspace': return { workspaceId: 'workspace:1', acceptedRevision: 1 };
      case 'create_task': return { taskId: 'task:1', acceptedRevision: 1 };
      case 'add_instruction': taskRevision = 2; return { acceptedRevision: 2 };
      case 'pause_task': taskStatus = 'paused'; return { acceptedRevision: taskRevision };
      case 'resume_task': taskStatus = 'active'; return { acceptedRevision: taskRevision };
      case 'stop_task': taskStatus = 'stopped'; return { acceptedRevision: taskRevision };
      default: throw new Error(`unexpected command ${request.command}`);
    }
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: commands.some(({ command }) => command === 'select_workspace') ? 1 : 0,
      ...(commands.some(({ command }) => command === 'select_workspace') ? { workspaceId: 'workspace:1' } : {}),
      ...(commands.some(({ command }) => command === 'create_task') ? { activeTaskId: 'task:1' } : {}),
      workspaces: commands.some(({ command }) => command === 'select_workspace')
        ? [{ workspaceId: 'workspace:1', displayName: 'Project' }]
        : [],
      tasks: commands.some(({ command }) => command === 'create_task')
        ? [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status: taskStatus, instructionRevision: taskRevision }]
        : [],
    };
    if (request.read === 'task') return taskResult(taskStatus, taskRevision);
    if (request.read === 'usage') return {
      revision: 1,
      taskId: request.params.taskId,
      items: [{
        usageId: 'usage:1', attemptId: 'attempt:1', providerMeasurement: 'fake/native',
        units: 'tokens', value: 42, scope: 'attempt', observedAt: '2026-01-01T00:01:00Z',
        confidence: 'reported',
      }],
    };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  await controller.chooseWorkspace();
  await controller.createTask('Investigate', 'src/app', {
    pinProviders: ['openai'], pinSurfaces: ['work'], pinModels: ['gpt-5.6'], pinEfforts: ['high'],
  });
  await controller.addInstruction('Focus on the failed invariant.');
  await controller.changeTaskState('pause_task');
  await controller.changeTaskState('resume_task');
  await controller.stopTask();

  assert.deepEqual(commands.map(({ command, expectedRevision }) => ({ command, expectedRevision })), [
    { command: 'pick_workspace', expectedRevision: 0 },
    { command: 'select_workspace', expectedRevision: 0 },
    { command: 'create_task', expectedRevision: 1 },
    { command: 'add_instruction', expectedRevision: 1 },
    { command: 'pause_task', expectedRevision: 2 },
    { command: 'resume_task', expectedRevision: 2 },
    { command: 'stop_task', expectedRevision: 2 },
  ]);
  assert.deepEqual(commands.find(({ command }) => command === 'create_task')?.payload, {
    workspaceId: 'workspace:1', goal: 'Investigate', agentFolder: 'src/app',
    constraints: {
      pinProviders: ['openai'], pinSurfaces: ['work'], pinModels: ['gpt-5.6'], pinEfforts: ['high'],
    },
  });
  assert.equal(controller.getState().task?.status, 'stopped');
  assert.deepEqual(controller.getState().usage?.items.map(({ value, confidence }) => ({ value, confidence })), [
    { value: 42, confidence: 'reported' },
  ]);
  assert.equal(controller.getState().error, undefined);
});

test('the renderer asks main for a subfolder of the selected workspace, and a cancelled pick chooses none', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const answers = [{ agentFolder: 'src/app' }, { status: 'blocked', detail: 'No folder was chosen.' }];
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command !== 'pick_agent_folder') throw new Error(`unexpected command ${request.command}`);
    return answers.shift();
  }, async (request) => request.read === 'bootstrap'
    ? { revision: 3, workspaceId: 'workspace:1', workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
      tasks: [] }
    : request.read === 'policy' ? { revision: 0, policyJson: '' } : emptyRead(request));
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  assert.equal(await controller.chooseAgentFolder(), 'src/app');
  assert.equal(await controller.chooseAgentFolder(), undefined);
  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => ({ command, expectedRevision, payload })), [
    { command: 'pick_agent_folder', expectedRevision: 3, payload: { workspaceId: 'workspace:1' } },
    { command: 'pick_agent_folder', expectedRevision: 3, payload: { workspaceId: 'workspace:1' } },
  ]);
  assert.equal(controller.getState().error, undefined);
});

test('renderer sends queue and ask through the exact selected session contract', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'send_session_input') return { acceptedRevision: 8 };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
      tasks: [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status: 'active', instructionRevision: 3 }],
    };
    if (request.read === 'task') {
      const task = taskResult('active', 6);
      task.sessions = [{
        sessionId: 'session:1', revision: 7, identity: {
          targetId: 'openai/work/model#high', displayName: 'ChatGPT', providerId: 'openai',
          accountGroup: { id: 'openai-codex-work', label: 'Codex + Work' },
          accountBindingId: 'account:1', nativeModeId: 'work', modelId: 'model', effortId: 'high', observedModel: null,
          observedEffort: null,
        }, status: 'running',
        currentTurnId: 'attempt:4', replacementSupported: false, revalidateSupport: 'supported',
        nextTurnSupport: 'supported', assignments: [],
      }];
      return task;
    }
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  await controller.sendSessionInput('session:1', 'Queue this.', 'queue');
  await controller.sendSessionInput('session:1', 'What evidence supports this?', 'ask');

  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => ({ command, expectedRevision, payload })), [
    { command: 'send_session_input', expectedRevision: 6, payload: {
      taskId: 'task:1', sessionId: 'session:1', content: 'Queue this.', mode: 'queue',
      expectedSessionRevision: 7,
    } },
    { command: 'send_session_input', expectedRevision: 6, payload: {
      taskId: 'task:1', sessionId: 'session:1', content: 'What evidence supports this?', mode: 'ask',
      expectedSessionRevision: 7,
    } },
  ]);
});

test('renderer sends Replace with the revision of the session it replaces, not the task\'s', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'replace_session') return { acceptedRevision: 4 };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
      tasks: [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status: 'active', instructionRevision: 3 }],
    };
    if (request.read === 'task') {
      const task = taskResult('active', 3);
      task.sessions = [{
        sessionId: 'session:1', revision: 7, identity: {
          targetId: 'openai/work/model#high', displayName: 'ChatGPT', providerId: 'openai',
          accountGroup: { id: 'openai-codex-work', label: 'Codex + Work' },
          accountBindingId: 'account:1', nativeModeId: 'work', modelId: 'model', effortId: 'high', observedModel: null,
          observedEffort: null,
        }, status: 'ready', replacementSupported: true, revalidateSupport: 'supported',
        nextTurnSupport: 'supported',
        assignments: [{
          assignmentId: 'assignment:1', objective: 'Draft', artifactIds: ['artifact:1'], lifecycle: {
            delivery: 'acknowledged', turn: 'completed', artifact: 'ready', assignment: 'completed',
            cancellation: 'none',
          },
          artifacts: [{ artifactId: 'artifact:1', relativePath: 'draft.md' }],
        }],
      }];
      return task;
    }
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  await controller.replaceSession('session:1', 'Start again from the draft.', ['artifact:1']);

  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => ({ command, expectedRevision, payload })), [{
    command: 'replace_session', expectedRevision: 7, payload: {
      taskId: 'task:1', sessionId: 'session:1', text: 'Start again from the draft.', artifactIds: ['artifact:1'],
    },
  }]);
});

test('renderer opens the planner\'s own chat by its revision, though the planner is none of the task\'s sessions, '
  + 'and a seat beside it by the seat\'s own', async () => {
    const commands: AnyCommandEnvelope[] = [];
    const api = fakeApi(async (request) => {
      commands.push(request);
      if (request.command === 'open_native_url') return { acceptedRevision: 7 };
      throw new Error(`unexpected command ${request.command}`);
    }, async (request) => {
      if (request.read === 'bootstrap') return {
        revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
        workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
        tasks: [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status: 'active',
          instructionRevision: 3 }],
      };
      if (request.read === 'task') {
        const task = taskResult('active', 6);
        task.planning.planner = {
          sessionId: 'session:planner', revision: 7, nativeUrl: 'https://chatgpt.com/c/7f3a', identity: {
            targetId: 'openai/chat/model#high', displayName: 'ChatGPT', providerId: 'openai',
            accountGroup: { id: 'openai-chat', label: 'ChatGPT Chat' },
            accountBindingId: 'account:1', nativeModeId: 'chat', modelId: 'model', effortId: 'high',
            observedModel: null, observedEffort: null,
          }, selectionExplanation: 'Chosen for this task.', pinnedUnavailable: false,
        };
        task.sessions = [{
          sessionId: 'session:seat', revision: 4, nativeUrl: 'https://claude.ai/chat/9b1c', identity: {
            targetId: 'anthropic/chat/model#high', displayName: 'Claude', providerId: 'anthropic',
            accountGroup: { id: 'account', label: 'Account' },
            accountBindingId: 'account:2', nativeModeId: 'chat', modelId: 'model', effortId: 'high',
            observedModel: null, observedEffort: null,
          }, status: 'ready', replacementSupported: false, revalidateSupport: 'supported',
          nextTurnSupport: 'supported', assignments: [],
        }];
        return task;
      }
      if (request.read === 'policy') return { revision: 0, policyJson: '' };
      return emptyRead(request);
    });
    const controller = createDesktopAppController(api, sequentialIds());
    await controller.start();

    await controller.openNativeUrl('session:planner').catch(() => {});
    await controller.openNativeUrl('session:seat').catch(() => {});

    assert.equal(controller.getState().error, undefined);
    assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => ({ command, expectedRevision, payload })), [
      { command: 'open_native_url', expectedRevision: 7, payload: { sessionId: 'session:planner' } },
      { command: 'open_native_url', expectedRevision: 4, payload: { sessionId: 'session:seat' } },
    ], 'the privileged open is asked by session alone; it reads and checks the URL itself');
  });

test('Stop remains usable while another renderer operation is busy', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let releaseInstruction!: () => void;
  let status = 'active';
  const instructionGate = new Promise<void>((resolve) => { releaseInstruction = resolve; });
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'add_instruction') {
      await instructionGate;
      return { acceptedRevision: 7 };
    }
    if (request.command === 'stop_task') {
      status = 'stopped';
      return { acceptedRevision: 7 };
    }
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
      tasks: [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status, instructionRevision: 3 }],
    };
    if (request.read === 'task') return taskResult(status, 6);
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  const adding = controller.addInstruction('Keep working.');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(controller.getState().busy, true);
  await controller.stopTask();
  assert.equal(commands.some(({ command }) => command === 'stop_task'), true);
  assert.equal(controller.getState().busy, true);
  releaseInstruction();
  await adding;
});

test('renderer carries task planning preferences and refreshes direct subscription resources without a model turn', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let resourceRevision = 4;
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'update_task_planning_preferences') return { acceptedRevision: 2 };
    if (request.command === 'refresh_subscription_resource') {
      resourceRevision = 5;
      return {
        acceptedRevision: resourceRevision,
        status: 'supported',
        detail: 'Subscription allowance refreshed without a model turn.',
      };
    }
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
      tasks: [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status: 'active', instructionRevision: 1 }],
    };
    if (request.read === 'task') return taskResult('active', 1);
    if (request.read === 'subscription_resources') return {
      revision: resourceRevision,
      workspaceId: request.params.workspaceId,
      items: [{
        resourceId: 'resource:1', providerId: 'openai', accountBindingId: 'account:1',
        quotaScopeId: 'account:one', quotaPoolId: 'codex', surfaceIds: ['target:1'], state: 'fresh',
        ordinaryUsageAllowed: true, planLabel: 'Plus', remainingPercent: 67, spent: false,
        source: 'native_control_protocol', confidence: 'reported',
        observedAt: '2026-01-01T00:00:00Z', expiresAt: '2026-01-01T00:05:00Z',
      }],
    };
    if (request.read === 'policy') return { revision: 1, policyJson: JSON.stringify(fakeDevelopmentPolicy()) };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  await controller.updateTaskPlanningPreferences({ ...PLANNING_PREFERENCES, maxConcurrentWorkers: 3 });
  await controller.refreshSubscriptionResource('target:1');

  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => ({ command, expectedRevision, payload })), [
    {
      command: 'update_task_planning_preferences', expectedRevision: 1,
      payload: { taskId: 'task:1', preferences: { ...PLANNING_PREFERENCES, maxConcurrentWorkers: 3 } },
    },
    {
      command: 'refresh_subscription_resource', expectedRevision: 4,
      payload: { workspaceId: 'workspace:1', targetId: 'target:1' },
    },
  ]);
  assert.equal(controller.getState().subscriptionResources?.revision, 5);
  assert.equal(controller.getState().subscriptionResources?.items[0]?.remainingPercent, 67);
  assert.match(controller.getState().notice ?? '', /without a model turn/i);
});

test('renderer drives provider onboarding and explicit workspace participation by durable identity', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let participating = false;
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'begin_connection') return { connectionId: 'connection:one', acceptedRevision: 2 };
    if (request.command === 'connect_detected_accounts') return {
      results: [
        {
          providerId: 'openai', method: 'browser', connectionId: 'connection:one', outcome: 'connected',
          detail: 'Connected and verified.',
        },
        {
          providerId: 'openai', method: 'official_client', outcome: 'not_detected',
          detail: 'No installed official client was found.',
        },
      ],
    };
    if (request.command === 'check_connection') return { acceptedRevision: 3 };
    if (request.command === 'set_workspace_participation') {
      participating = true;
      return { acceptedRevision: 7 };
    }
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 4, workspaceId: 'workspace:one', workspaces: [{ workspaceId: 'workspace:one', displayName: 'Project' }], tasks: [],
    };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'provider_setup') return {
      revision: 11,
      methods: [{ providerId: 'openai', method: 'browser', label: 'ChatGPT browser', origin: 'https://chatgpt.com' }],
    };
    if (request.read === 'workspace_participation') return {
      revision: participating ? 7 : 6,
      workspaceId: 'workspace:one',
      accountParticipation: participating ? [{ accountBindingId: 'account:one', accountGroupId: 'openai-chat' }] : [],
    };
    if (request.read === 'workspace_authority') return { revision: 0, workspaceId: 'workspace:one' };
    if (request.read === 'subscription_resources') return {
      revision: 0, workspaceId: 'workspace:one', items: [],
    };
    if (request.read === 'connection_status') return {
      revision: 1,
      connections: [{
        connectionId: 'account:one', revision: 2, providerId: 'openai',
        method: 'browser', accountName: 'owner@example.com', status: 'connected', billing: 'subscription',
      }],
      targets: [],
    };
    if (request.read === 'quit_impact') return { revision: 0, localJobIds: [], unobservedSessionIds: [] };
    if (request.read === 'update_status') return { revision: 0, state: 'idle' };
    if (request.read === 'model_notes') return { revision: 0, notes: { version: 3, plannerInstructions: '', plans: {}, modes: [], vendors: [], models: [] } };
    if (['files', 'jobs', 'keep_awake', 'chrome', 'detected_accounts', 'approvals'].includes(request.read)) {
      return emptyRead(request);
    }
    throw new Error(`unexpected read ${request.read}`);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  await controller.beginConnection('openai', 'browser');
  await controller.connectDetectedAccounts();
  assert.equal(controller.getState().notice, undefined, 'what detection found is the accounts\' own to say');
  assert.equal(controller.getState().detectedAccounts?.length, 2);
  assert.equal(controller.getState().detectingAccounts, false);
  assert.equal(controller.getState().busy, false, 'detection never holds the app busy');
  await controller.checkConnection('account:one');
  await controller.setWorkspaceAccountParticipation([{ accountBindingId: 'account:one', accountGroupId: 'openai-chat' }], true);

  assert.deepEqual(commands.map(({ command, expectedRevision }) => ({ command, expectedRevision })), [
    { command: 'begin_connection', expectedRevision: 11 },
    { command: 'connect_detected_accounts', expectedRevision: 11 },
    { command: 'check_connection', expectedRevision: 2 },
    { command: 'set_workspace_participation', expectedRevision: 6 },
  ]);
  const checked = commands.find(({ command }) => command === 'check_connection');
  assert.deepEqual(checked?.payload, { connectionId: 'account:one' });
  const participation = commands.find(({ command }) => command === 'set_workspace_participation');
  assert.deepEqual(participation?.payload, {
    workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'openai-chat' }],
  });
  assert.equal(controller.getState().notice, 'Provider account approved for this workspace.');
  assert.deepEqual(controller.getState().workspaceParticipation?.accountParticipation, [{ accountBindingId: 'account:one', accountGroupId: 'openai-chat' }]);
});

test('the renderer schedules no detection: a Check main answers deferred, partial or failed is not sent again a minute '
  + 'later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const outcome of ['deferred', 'partial', 'failed'] as const) {
    const sent: string[] = [];
    const api = fakeApi(async (request) => {
      sent.push(request.command);
      return { results: [{ method: 'browser', outcome, detail: 'The Chrome extension is not connected.' }] };
    }, async (request) => emptyRead(request));
    const controller = createDesktopAppController(api, sequentialIds());
    await controller.connectDetectedAccounts();
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sent, ['connect_detected_accounts'], `${outcome}: main runs detection again, not the renderer`);
  }
});

test('the renderer shows main\'s latest detection: read at start, and again with the accounts when main says a pass '
  + 'ended; the phone never asks', async () => {
  let found: unknown[] = [{ method: 'browser', outcome: 'deferred', detail: 'The Chrome extension is not connected.' }];
  const reads: string[] = [];
  const read = async (request: Parameters<typeof emptyRead>[0]) => {
    reads.push(request.read);
    if (request.read === 'detected_accounts') return { revision: reads.length, results: found };
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [], sessions: [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  };
  const controller = createDesktopAppController(fakeApi(async (request) => {
    throw new Error(`unexpected command ${request.command}`);
  }, read), sequentialIds());
  await controller.start();
  assert.deepEqual(controller.getState().detectedAccounts, found);

  found = [{ providerId: 'anthropic', method: 'browser', connectionId: 'connection:claude', outcome: 'connected',
    detail: 'Connected and verified.' }];
  reads.length = 0;
  await controller.refreshDetection();
  assert.deepEqual(controller.getState().detectedAccounts, found);
  assert.deepEqual(reads.sort(), ['connection_status', 'detected_accounts']);
  assert.equal(controller.getState().busy, false, 'a pass main ran holds nothing in the app busy');

  reads.length = 0;
  const phone = createDesktopAppController(fakeApi(async () => ({}), read), sequentialIds(), 'remote');
  await phone.start();
  assert.equal(reads.includes('detected_accounts'), false);
});

test('launch opens the last task, else a new task once a folder and an account exist, else getting started',
  async () => {
  const launch = async ({ workspace = true, account = true, activeTask = false, chosen }: {
    workspace?: boolean; account?: boolean; activeTask?: boolean; chosen?: 'planner';
  }) => {
    const api = fakeApi(async () => ({}), async (request) => {
      if (request.read === 'bootstrap') return {
        revision: 1, ...(workspace ? { workspaceId: 'workspace:one' } : {}),
        ...(activeTask ? { activeTaskId: 'task:1' } : {}),
        workspaces: workspace ? [{ workspaceId: 'workspace:one', displayName: 'One' }] : [],
        tasks: activeTask ? [{ taskId: 'task:1', workspaceId: 'workspace:one', goal: 'Go', status: 'active',
          instructionRevision: 1, attention: [] }] : [],
        sessions: [],
      };
      if (request.read === 'policy') return { revision: 0, policyJson: '' };
      if (request.read === 'connection_status') return { revision: 1, targets: [], connections: account ? [{
        connectionId: 'account:one', revision: 1, providerId: 'openai', method: 'browser', label: 'ChatGPT browser',
        accountName: 'owner@example.com', status: 'not_connected', billing: 'subscription', checkedAt: null,
      }] : [] };
      if (request.read === 'task') return taskResult('active', 1);
      return emptyRead(request);
    });
    const controller = createDesktopAppController(api, sequentialIds());
    if (chosen) controller.selectView(chosen);
    await controller.start();
    return controller.getState();
  };
  const resumed = await launch({ activeTask: true });
  assert.deepEqual([resumed.view, resumed.task?.taskId], ['task', 'task:1'], 'the last task');
  const fresh = await launch({});
  assert.deepEqual([fresh.view, fresh.task], ['task', undefined],
    'new task: an account exists, signed in or not');
  assert.equal((await launch({ account: false })).view, 'get_started', 'no account yet: getting started');
  assert.equal((await launch({ workspace: false })).view, 'get_started', 'no folder yet: getting started');
  assert.equal((await launch({ activeTask: true, chosen: 'planner' })).view, 'planner',
    'a view chosen before launch finished is kept');
});

test('the desktop reads whether the computer is kept awake at start and on refresh; the phone never asks', async () => {
  let keepingAwake = true;
  const reads: string[] = [];
  const read = async (request: Parameters<typeof emptyRead>[0]) => {
    reads.push(request.read);
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [], sessions: [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'keep_awake') return { revision: keepingAwake ? 1 : 0, keepingAwake };
    return emptyRead(request);
  };
  const desktop = createDesktopAppController(fakeApi(async () => ({}), read), sequentialIds());
  await desktop.start();
  assert.equal(desktop.getState().keepAwake?.keepingAwake, true);
  keepingAwake = false;
  await desktop.refresh();
  assert.equal(desktop.getState().keepAwake?.keepingAwake, false);
  reads.length = 0;
  const phone = createDesktopAppController(fakeApi(async () => ({}), read), sequentialIds(), 'remote');
  await phone.start();
  assert.equal(reads.includes('keep_awake'), false);
});

test('a detection whose browser half needs the account-holder adds no notice: its row says what it needs', async () => {
  const api = fakeApi(async () => ({ results: [{
    method: 'browser', outcome: 'needs_attention', detail: 'The home folder path is too long for the browser bridge.',
  }] }), async (request) => emptyRead(request));
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.connectDetectedAccounts();
  assert.equal(controller.getState().notice, undefined, 'its row says what it needs');
});

test('a detection whose browser half read only some pages leaves its words to the rows that did not answer',
  async () => {
  const api = fakeApi(async () => ({ results: [{
    method: 'browser', outcome: 'partial', detail: 'Some provider pages did not answer: https://claude.ai: no answer',
  }] }), async (request) => emptyRead(request));
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.connectDetectedAccounts();
  assert.equal(controller.getState().notice, undefined, 'its rows say which page did not answer');
});

test('a deferred detection, or one finding nothing, adds no notice: the extension strip and the accounts say it',
  async () => {
    const missing = {
      providerId: 'openai', method: 'official_client', outcome: 'not_detected',
      detail: 'No installed official client was found.',
    };
    let results: unknown[] = [
      missing, { method: 'browser', outcome: 'deferred', detail: 'The Chrome extension is not connected.' },
    ];
    const api = fakeApi(async () => ({ results }), async (request) => emptyRead(request));
    const controller = createDesktopAppController(api, sequentialIds());
    await controller.connectDetectedAccounts();
    assert.equal(controller.getState().notice, undefined, 'the extension strip says it, once');
    results = [missing];
    await controller.connectDetectedAccounts();
    assert.equal(controller.getState().notice, undefined, 'the accounts step says nothing was found');
  });

test('renderer removes a participating account by durable identity, preserving the rest', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'set_workspace_participation') return { acceptedRevision: 9 };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 4, workspaceId: 'workspace:one',
      workspaces: [{ workspaceId: 'workspace:one', displayName: 'Project' }], tasks: [],
    };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'workspace_participation') return {
      revision: 8, workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'openai-chat' }, { accountBindingId: 'account:two', accountGroupId: 'openai-chat' }],
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  assert.deepEqual(controller.getState().workspaceParticipation?.accountParticipation, [{ accountBindingId: 'account:one', accountGroupId: 'openai-chat' }, { accountBindingId: 'account:two', accountGroupId: 'openai-chat' }]);

  await controller.setWorkspaceAccountParticipation([{ accountBindingId: 'account:one', accountGroupId: 'openai-chat' }], false);

  const participation = commands.find(({ command }) => command === 'set_workspace_participation');
  assert.deepEqual(participation?.payload, {
    workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: 'account:two', accountGroupId: 'openai-chat' }],
  });
  assert.equal(participation?.expectedRevision, 8);
  assert.equal(controller.getState().notice, 'Provider account removed from this workspace.');
});

test('renderer tells the user when disconnect could not forget the connection\'s bridge secrets', async () => {
  const detail = 'The connection was removed, but its local workspace bridge secrets could not be forgotten.';
  let result: { cleanupStatus: string; detail?: string } = { cleanupStatus: 'required', detail };
  const api = fakeApi(async (request) => {
    if (request.command === 'disconnect_connection') return { acceptedRevision: 3, ...result };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'connection_status') return {
      revision: 1,
      connections: [{
        connectionId: 'account:one', revision: 2, providerId: 'openai',
        method: 'browser', accountName: 'owner@example.com', status: 'connected', billing: 'subscription',
      }],
      targets: [],
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  await controller.disconnectConnection('account:one');
  assert.equal(controller.getState().notice, detail);
  result = { cleanupStatus: 'removed' };
  await controller.disconnectConnection('account:one');
  assert.match(controller.getState().notice ?? '', /^Provider connection disconnected/);
});

test('renderer fail-closes a workspace action when no workspace is selected', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  assert.equal(controller.getState().bootstrap?.workspaceId, undefined);

  await assert.rejects(controller.refreshSubscriptionResource('target:1'), /Choose a workspace first\./);

  assert.equal(controller.getState().error, 'Choose a workspace first.');
  assert.equal(commands.length, 0);
  assert.equal(controller.getState().subscriptionResources, undefined);
});

test('renderer applies only a ready update using its observed snapshot revision', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const api = fakeApi(async (request) => {
    commands.push(request);
    if (request.command === 'apply_update') return { status: 'installing', version: '2.0.0' };
    throw new Error(`unexpected command ${request.command}`);
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'update_status') return { revision: 91, state: 'ready', version: '2.0.0' };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  await controller.applyUpdate();

  assert.equal(commands[0]?.command, 'apply_update');
  assert.equal(commands[0]?.expectedRevision, 91);
  assert.equal(controller.getState().notice, 'Installing Native AI Coordinator 2.0.0.');
});

test('renderer preserves explicit workspace selection and can start a new task without mutating history', async () => {
  const api = fakeApi(async () => { throw new Error('no command expected'); }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 3,
      workspaceId: 'workspace:one',
      activeTaskId: 'task:one',
      workspaces: [
        { workspaceId: 'workspace:one', displayName: 'One' },
        { workspaceId: 'workspace:two', displayName: 'Two' },
      ],
      tasks: [
        { taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Old work', status: 'stopped' },
        { taskId: 'task:two', workspaceId: 'workspace:two', goal: 'Other work', status: 'completed' },
      ],
    };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'task') return {
      ...taskResult('completed', 1),
      taskId: request.params.taskId,
      workspaceId: request.params.taskId === 'task:two' ? 'workspace:two' : 'workspace:one',
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  await controller.selectWorkspace('workspace:two');
  await controller.refresh();
  assert.equal(controller.getState().bootstrap?.workspaceId, 'workspace:two');
  assert.equal(controller.getState().task, undefined);

  await controller.selectTask('task:two');
  assert.equal(controller.getState().bootstrap?.workspaceId, 'workspace:two');
  assert.equal(controller.getState().task?.taskId, 'task:two');
  controller.newTask();
  assert.equal(controller.getState().task, undefined);
  assert.equal(controller.getState().bootstrap?.workspaceId, 'workspace:two');
});

test('renderer drives assignment worktrees by opaque identity and the independent worktree revision', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let worktreeRevision = 4;
  const api = fakeApi(async (request) => {
    commands.push(request);
    worktreeRevision += 1;
    if (request.command === 'create_worktree') {
      return { worktreeId: 'worktree:one', acceptedRevision: worktreeRevision };
    }
    return { acceptedRevision: worktreeRevision };
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:1', activeTaskId: 'task:1',
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }],
      tasks: [{ taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Edit safely', status: 'active' }],
    };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'task') return {
      ...taskResult('active', 2),
      sessions: [{
        sessionId: 'session:1', targetId: 'target:1', providerId: 'provider:1', accountBindingId: 'account:1',
        nativeModeId: 'work', modelId: 'model:1', effortId: 'effort:1', state: 'idle',
        replacementSupported: false,
        assignments: [{
          assignmentId: 'assignment:1', objective: 'Edit files', delivery: 'acknowledged', turn: 'completed',
          artifact: 'ready', assignment: 'completed', cancellation: 'not_requested', artifactIds: [], artifacts: [],
        }],
      }],
    };
    if (request.read === 'jobs') return {
      revision: 8, worktreeRevision, items: [], availableExecutables: [],
      worktrees: worktreeRevision === 4 ? [] : [{
        worktreeId: 'worktree:one', assignmentId: 'assignment:1', baselineCommit: 'abc123',
        ...(worktreeRevision > 5 ? { resultCommit: 'def456' } : {}),
        state: worktreeRevision === 5 ? 'active' : worktreeRevision === 6 ? 'integrated' : 'removed',
      }],
    };
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());

  await controller.start();
  await controller.createWorktree('assignment:1', 'HEAD');
  await controller.integrateWorktree('worktree:one', 'def456');
  await controller.removeWorktree('worktree:one');

  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => ({ command, expectedRevision, payload })), [
    {
      command: 'create_worktree', expectedRevision: 4,
      payload: { workspaceId: 'workspace:1', assignmentId: 'assignment:1', baseline: 'HEAD' },
    },
    {
      command: 'integrate_worktree', expectedRevision: 5,
      payload: { workspaceId: 'workspace:1', worktreeId: 'worktree:one', resultCommit: 'def456' },
    },
    {
      command: 'remove_worktree', expectedRevision: 6,
      payload: { workspaceId: 'workspace:1', worktreeId: 'worktree:one' },
    },
  ]);
  assert.equal(controller.getState().jobs?.worktrees[0]?.state, 'removed');
});

function taskResult(status: string, revision: number): ReadResults['task'] {
  return {
    agentFolder: '.',
    revision, taskId: 'task:1', workspaceId: 'workspace:1', goal: 'Investigate', status,
    progress: {
      taskId: 'task:1',
      nativeTurnBudget: { remaining: 7, limit: 8 },
      summary: {
        phase: status === 'stopped' ? 'stopped' : 'waiting', headline: 'Waiting.', activeAssignments: 0,
        queuedAssignments: 0, connectivity: 'unknown', updatedAt: '2026-01-01T00:00:00Z',
      },
      milestones: [], attention: [],
      workItems: [], lateOutcomes: [],
    },
    planning: { preferenceRevision: 1, preferences: PLANNING_PREFERENCES },
    conversation: [{
      kind: 'user_instruction', id: 'instruction:1', timestamp: '2026-01-01T00:00:00Z',
      revision: 1, text: 'Investigate', delivery: 'future_routing', sessionIds: [],
    }],
    efficiency: {
      sessionReuseCount: 0,
      uploadBytesAvoided: { value: null, confidence: 'unknown' },
      setupMaintenanceMs: { value: null, confidence: 'unknown' },
    },
    sessions: [],
    team: { members: [], waiting: [], outputs: [], handoffs: [], timeline: [], timelineTruncated: false, roster: [] },
  };
}
