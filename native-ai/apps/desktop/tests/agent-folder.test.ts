import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { CoordinatorDatabase, CoordinatorService } from '@native-ai/coordinator';
import { createDefaultPolicy } from '@native-ai/policy';
import { createWorkerTurnRequest, type AttemptRecord, type NativeSessionRecord, type WorktreeRecord } from '@native-ai/shared';

import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { sessionSummary } from '../main/coordinator/task-summary-projections.ts';
import type { DesktopInternalRequest } from '../main/coordinator/internal-contracts.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { assignmentAuthority, taskAuthority } from './canonical-fixtures.ts';
import { command, fakeBackend, privilegedFacade } from './privileged-test-support.ts';
import { importView } from './tsx-views.ts';

test('a desktop task starts its sessions in the folder New task chose, which the task read names, and a folder '
  + 'outside the workspace creates no task', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-agent-folder-runtime-'));
  const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-agent-folder-workspace-')));
  await mkdir(join(workspaceRoot, 'A', 'A1'), { recursive: true });
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(async () => {
    await runtime.close();
    await Promise.all([userDataDir, workspaceRoot].map((path) => rm(path, { recursive: true, force: true })));
  });
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:studio', absolutePath: workspaceRoot, displayName: 'Studio',
    expectedRevision: 0,
  });
  const create = async (agentFolder: string) => runtime.facade.command({
    requestId: `request:create:${agentFolder}`, command: 'create_task',
    expectedRevision: (await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} }))
      .revision,
    payload: { workspaceId: 'workspace:studio', goal: 'Write the docs', agentFolder },
  });

  const created = await create('A/A1');
  const task = await runtime.facade.read({ requestId: 'request:task', read: 'task', params: { taskId: created.taskId } });
  assert.equal(task.agentFolder, 'A/A1');
  await assert.rejects(() => create('../outside'), /not a relative path inside the workspace/);
  assert.deepEqual(
    (await runtime.facade.read({ requestId: 'request:bootstrap:after', read: 'bootstrap', params: {} })).tasks
      .map(({ taskId }) => taskId), [created.taskId], 'the refused folder created no task');
  assert.deepEqual(await runtime.internal({ kind: 'workspace_root', workspaceId: 'workspace:studio' }),
    { rootPath: workspaceRoot }, 'main asks the utility where the folder picker starts');
  await runtime.internal({ kind: 'run_until_idle' });
});

test('the folder picker starts at the workspace root and hands back only the chosen folder\'s path below it',
  async (t) => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-agent-folder-picker-')));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, 'Studio');
    await mkdir(join(root, 'A', 'A1'), { recursive: true });
    await mkdir(join(base, 'Elsewhere'));
    const internals: DesktopInternalRequest[] = [];
    const backend = fakeBackend(async (request) => {
      internals.push(request);
      return { rootPath: root };
    });
    const asked: Array<[string, string | undefined]> = [];
    let selection: string | undefined;
    const facade = privilegedFacade(backend, {
      chooseDirectory: async (purpose, startAt) => {
        asked.push([purpose, startAt]);
        return selection;
      },
      revealFile: async () => {}, openFile: async () => {},
    });
    const pick = () => facade.command(command('pick_agent_folder', { workspaceId: 'workspace:studio' }));

    selection = join(root, 'A', 'A1');
    assert.deepEqual(await pick(), { agentFolder: 'A/A1' });
    assert.deepEqual(asked, [['agent_folder', root]], 'the picker opens at the workspace root');
    assert.deepEqual(internals, [{ kind: 'workspace_root', workspaceId: 'workspace:studio' }]);
    selection = root;
    assert.deepEqual(await pick(), { agentFolder: '.' }, 'the workspace folder itself');
    selection = join(base, 'Elsewhere');
    await assert.rejects(pick, /inside the workspace folder/);
    selection = undefined;
    assert.deepEqual(await pick(), { status: 'blocked', detail: 'No folder was chosen.' });
  });

const CLAUDE = '/Users/owner/.local/bin/claude';
const binding = {
  method: 'official_client', providerId: 'anthropic', accountId: 'owner@example.com', bindingId: 'account:claude',
  createdAt: '2026-10-20T00:00:00.000Z', executable: { path: CLAUDE, sha256: 'a'.repeat(64) },
} as const;
const nativeSessionId = 'a1b2c3d4-0000-4000-8000-000000000001';
const session: NativeSessionRecord = {
  sessionId: 'session:claude', controlRevision: 1, purpose: 'worker',
  requested: {
    targetId: 'anthropic/coding_agent/provider_default#provider_default',
    surfaceId: 'anthropic/coding_agent/provider_default',
    key: {
      providerId: 'anthropic', accountBindingId: 'account:claude', nativeModeId: 'coding_agent',
      modelId: 'provider_default', effortId: 'provider_default',
    },
  },
  nativeLocator: nativeSessionId, observedModel: null, observedEffort: null, evidence: 'native_reported',
  workspaceBindingIds: ['workspace:studio'], state: 'ready', controllerInstanceId: null,
  updatedAt: '2026-10-20T00:00:00.000Z',
};
/** A finished turn of `session` that started in `agentFolder`. */
const turnIn = (agentFolder: string, updatedAt = '2026-10-20T00:00:00.000Z', sessionId = session.sessionId) => {
  const attemptId = `attempt:${sessionId}:${agentFolder}`;
  return {
    attemptId, taskId: 'task:docs', sessionId, transport: 'official_client', capacityPoolId: 'anthropic',
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }, preparedAt: updatedAt,
    sendStartedAt: updatedAt, updatedAt, policyRevision: 1, deliveryFingerprint: 'fingerprint', resultArtifactIds: [],
    request: createWorkerTurnRequest({
      attemptId, taskId: 'task:docs', assignmentId: 'assignment:docs', instructionRevision: 1, objective: 'Write',
      instructions: [{ instructionId: 'instruction:1', revision: 1, text: 'Write the docs',
        createdAt: '2026-11-04T00:00:00.000Z' }],
      inputArtifactIds: [], inputArtifactRevisions: {},
      taskFolder: '.native-ai/tasks/2026-10-20-0a1b2c3d', agentFolder,
    }),
  } satisfies AttemptRecord;
};

test('a session that started below the workspace root resumes there: its command first enters that folder', () => {
  const summary = (attempts: AttemptRecord[], checkoutRoot = '/Users/owner/Studio') =>
    sessionSummary(session, { assignments: [], attempts, artifacts: [], binding, checkoutRoot });
  assert.equal(summary([turnIn('A/A1')]).resumeCommand,
    `cd /Users/owner/Studio/A/A1 && ${CLAUDE} --resume ${nativeSessionId}`);
  assert.equal(summary([turnIn('A/A1')], '/Users/owner/My Studio').resumeCommand,
    `cd '/Users/owner/My Studio/A/A1' && ${CLAUDE} --resume ${nativeSessionId}`);
  assert.equal(summary([turnIn('.')]).resumeCommand, `${CLAUDE} --resume ${nativeSessionId}`,
    'a session at the root resumes as before');
  assert.equal(summary([turnIn('.', '2026-10-19T00:00:00.000Z'), turnIn('docs')]).resumeCommand,
    `cd /Users/owner/Studio/docs && ${CLAUDE} --resume ${nativeSessionId}`, 'where its latest turn started');
  const tie = '2026-10-21T00:00:00.000Z';
  assert.equal(summary([{ ...turnIn('A/A1', tie), preparedAt: '2026-10-20T00:00:00.000Z' }, turnIn('docs', tie)])
    .resumeCommand, `cd /Users/owner/Studio/docs && ${CLAUDE} --resume ${nativeSessionId}`,
  'of two turns written at once, the latest is the one prepared later');
});

// A turn that made nothing ends unsent while the successor that takes its step's request is prepared in the same write,
// so both carry that write's time: the session's step shows the successor, its newest turn, waiting to be sent.
test('a session\'s step shows, of two turns written at once, the one prepared later', () => {
  const tie = '2026-10-21T00:00:00.000Z';
  const unsent: AttemptRecord = {
    ...turnIn('A/A1', tie), preparedAt: '2026-10-20T00:00:00.000Z',
    state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' },
  };
  const { sendStartedAt: _unsent, ...prepared } = turnIn('docs', tie);
  const successor: AttemptRecord = { ...prepared, state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' } };
  const step = {
    ...assignmentAuthority('docs'), assignmentId: 'assignment:docs', taskId: 'task:docs', sessionId: session.sessionId,
    objective: 'Write', deliveryFingerprint: 'fingerprint', instructionRevision: 1, state: 'queued' as const,
    createdAt: '2026-10-20T00:00:00.000Z', updatedAt: tie,
  };
  const summary = sessionSummary(session, {
    assignments: [step], attempts: [unsent, successor], artifacts: [], binding, checkoutRoot: '/Users/owner/Studio',
  });
  assert.deepEqual(summary.assignments.map(({ lifecycle: { delivery, turn } }) => [delivery, turn]),
    [['prepared', 'not_started']]);
});

test('the task and session reads resume a session in its own checkout\'s copy of its folder, and none once that '
  + 'checkout is removed, and the task read names the folder', async () => {
  const worktree = { worktreeId: 'worktree:one', workspaceId: 'workspace:studio', rootPath: '/Users/owner/copies/one',
    state: 'active' } as WorktreeRecord;
  const removed = { ...worktree, worktreeId: 'worktree:two', rootPath: '/Users/owner/copies/two', state: 'removed' } as
    WorktreeRecord;
  const sessions = [session, { ...session, sessionId: 'session:copy', worktreeId: worktree.worktreeId,
    worktreeBaseCommit: 'base' }, { ...session, sessionId: 'session:removed', worktreeId: removed.worktreeId,
    worktreeBaseCommit: 'base' }];
  const attempts = sessions.map(({ sessionId }) => turnIn('A/A1', binding.createdAt, sessionId));
  const task = {
    ...taskAuthority(4), agentFolder: 'A/A1', taskId: 'task:docs', workspaceId: 'workspace:studio',
    goal: 'Write the docs', instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 4,
    createdAt: binding.createdAt, updatedAt: binding.createdAt,
  } as const;
  const service = {
    taskView: async () => ({ closeRefusals: {},
      task, instructions: [], sessions, activeTurns: [], assignments: [], attempts, artifacts: [], outcomes: [],
      events: [], sessionInputs: [], routerSessions: [], plannerTurn: null,
    }),
  } as unknown as CoordinatorService;
  const database = {
    currentChangeCursor: () => 1,
    readTargets: async () => [],
    listAccountBindings: async () => [binding],
    readPolicy: async () => ({ revision: 1, policy: createDefaultPolicy() }),
    listDispatchConfirmations: async () => [],
    listRoutingRuns: async () => [],
    readWorkspace: async () => ({ workspaceId: 'workspace:studio', rootPath: '/Users/owner/Studio',
      additionalRootPaths: [], displayName: 'Studio', accountParticipation: [] }),
    listWorktrees: async () => [worktree, removed],
    readSession: async (sessionId: string) => sessions.find((item) => item.sessionId === sessionId),
    readActiveTurn: async () => null,
    readSessionCloseRefusals: async () => ({}),
    listAssignmentsBySession: async () => [],
    listAttemptsBySession: async (sessionId: string) => attempts.filter((item) => item.sessionId === sessionId),
    listArtifactsBySession: async () => [],
  } as unknown as CoordinatorDatabase;
  const runtime = [service, database, undefined as never, false,
    undefined as never] as const;
  const expected = [
    `cd /Users/owner/Studio/A/A1 && ${CLAUDE} --resume ${nativeSessionId}`,
    `cd /Users/owner/copies/one/A/A1 && ${CLAUDE} --resume ${nativeSessionId}`,
    undefined,
  ];

  const taskRead = await executeDesktopRead(
    { requestId: 'read:task', read: 'task', params: { taskId: task.taskId } }, ...runtime);
  assert.equal(taskRead.agentFolder, 'A/A1');
  assert.deepEqual(taskRead.sessions.map(({ resumeCommand }) => resumeCommand), expected);
  for (const [index, { sessionId }] of sessions.entries()) {
    const sessionRead = await executeDesktopRead(
      { requestId: 'read:session', read: 'session', params: { sessionId } }, ...runtime);
    assert.equal(sessionRead.session.resumeCommand, expected[index]);
  }
});

type View<P> = (props: P) => React.JSX.Element | null;
const { TaskView } = await importView<{ TaskView: View<ViewProps> }>('../renderer/views/task/task-view.tsx');
const { TechnicalDetailsOpen } = await importView<{ TechnicalDetailsOpen: React.Context<boolean> }>(
  '../renderer/components/technical-details.tsx');

test('a task\'s technical details say where Claude Code and Codex start, when that is below the workspace folder',
  async () => {
    const controller = createDesktopAppController(createVisualFixture('?fixture=team').api);
    await controller.start();
    const state = controller.getState();
    const render = (agentFolder: string) => renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider,
      { value: true }, React.createElement(TaskView, {
        app: controller, state: { ...state, task: { ...state.task!, agentFolder } } as DesktopAppState,
      })));
    assert.ok(render('A/A1').includes('<dt>Claude Code and Codex start in</dt><dd>A/A1/</dd>'));
    assert.doesNotMatch(render('.'), /Claude Code and Codex start in/, 'the workspace folder itself is the default');
  });
