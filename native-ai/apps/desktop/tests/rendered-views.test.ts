import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { catalogTargetId, createWorkerTurnRequest } from '@native-ai/shared';
import type {
  ArtifactRef, AssignmentRecord, AttemptRecord, NativeSessionRecord, ResolvedTarget,
  TaskRecord,
} from '@native-ai/shared';

import { taskAttention } from '../main/coordinator/task-attention.ts';
import { taskProgressProjection } from '../main/coordinator/task-progress-projection.ts';
import { sessionSummary } from '../main/coordinator/task-summary-projections.ts';
import { taskTeamProjection } from '../main/coordinator/team-projection.ts';
import { taskAuthority } from './canonical-fixtures.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { stateLine } from '../renderer/state-line-model.ts';
import { liveStage, type StageView } from '../renderer/views/task/team-model.ts';
import { mount } from './dom.ts';
import { importView } from './tsx-views.ts';
import { TaskScreen } from './task-screen.ts';

type Task = NonNullable<DesktopAppState['task']>;
type View<P> = (props: P) => React.JSX.Element | null;

const { TechnicalDetailsOpen } = await importView<{ TechnicalDetailsOpen: React.Context<boolean> }>(
  '../renderer/components/technical-details.tsx');
const { SeatPanel } = await importView<{
  SeatPanel: View<ViewProps & {
    task: Task; view: StageView; sessionId: string; docked: boolean; onClose(): void; onOpen(): void;
  }>;
}>('../renderer/views/task/seat-panel.tsx');
const { AvailablePanel } = await importView<{ AvailablePanel: View<ViewProps & {
  task: Task; view: StageView; docked: boolean; onClose(): void; onOpen(): void;
}> }>('../renderer/views/task/available-panel.tsx');
const { TeamRoster } = await importView<{ TeamRoster: View<{ task: Task }> }>('../renderer/remote/phone-task.tsx');
const { AllowanceSheet } = await importView<{ AllowanceSheet: View<ViewProps & { onClose(): void }> }>(
  '../renderer/remote/phone-sheets.tsx');
const { ModelNotesSection } = await importView<{ ModelNotesSection: View<ViewProps> }>(
  '../renderer/views/settings/model-notes.tsx');

const NOW = '2026-10-14T09:00:00.000Z';
const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
const COWORK: ResolvedTarget = {
  targetId: catalogTargetId('anthropic/cowork/claude-opus', 'high'), surfaceId: 'anthropic/cowork/claude-opus',
  key: {
    providerId: 'anthropic', accountBindingId: 'account:anthropic', nativeModeId: 'cowork', modelId: 'claude-opus',
    effortId: 'high',
  },
};

function assignment(assignmentId: string, state: AssignmentRecord['state'], createdAt: string): AssignmentRecord {
  return {
    assignmentId, taskId: 'task:one', sessionId: 'session:cowork', objective: `Objective of ${assignmentId}`,
    deliveryFingerprint: assignmentId, instructionRevision: 1,
    planning: { decisionId: 'routing:one', actionId: assignmentId },
    state, createdAt, updatedAt: createdAt,
  };
}

test('a seat\'s detail shows its current assignment\'s lifecycle from the session summary and its pins short', () => {
  const brief = `sha256:${'0123456789abcdef'.repeat(4)}`;
  const session: NativeSessionRecord = {
    sessionId: 'session:cowork', controlRevision: 1, purpose: 'worker', requested: COWORK, nativeLocator: 'thread:1',
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  };
  const assignments = [
    assignment('assignment:draft', 'completed', '2026-10-14T08:00:00.000Z'),
    assignment('assignment:check', 'running', NOW),
  ];
  const attempt: AttemptRecord = {
    attemptId: 'attempt:check',
    request: createWorkerTurnRequest({
      agentFolder: '.',
      attemptId: 'attempt:check', taskId: 'task:one', assignmentId: 'assignment:check', instructionRevision: 1,
      objective: 'Check', instructions: [{ instructionId: 'instruction:1', revision: 1, text: 'Check',
        createdAt: '2026-11-04T00:00:00.000Z' }],
      inputArtifactIds: ['artifact:brief'],
      taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
      inputArtifactRevisions: { 'artifact:brief': brief },
    }),
    taskId: 'task:one', sessionId: session.sessionId, transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'assignment:check',
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'pending' },
    preparedAt: NOW, acknowledgedAt: NOW, updatedAt: NOW, resultArtifactIds: [],
  };
  const artifacts: ArtifactRef[] = [{
    artifactId: 'artifact:brief', workspaceId: 'workspace:one', relativePath: 'brief.md',
    revisionHash: brief, readiness: 'ready', provenance: 'user_supplied', accessMethod: 'live',
  }];
  const records = { assignments, attempts: [attempt], artifacts };
  const team = taskTeamProjection({ task: { taskId: 'task:one', state: 'active' }, sessions: [session], activeTurns: [],
    ...records });
  // Progress keeps no work item for the seat, so only the session summary can name its lifecycle.
  const task = { taskId: 'task:one', team, sessions: [sessionSummary(session, records)],
    progress: { workItems: [] }, conversation: [] } as unknown as Task;
  const [seat] = liveStage(team).seats;

  const html = renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider, { value: true },
    React.createElement(SeatPanel, { app, state: { busy: false } as DesktopAppState, task, sessionId: seat!.sessionId,
      view: liveStage(task.team), docked: true, onClose: () => undefined, onOpen: () => undefined })));
  for (const [axis, value] of [['Delivery', 'acknowledged'], ['Turn', 'running'], ['Artifact', 'pending'],
    ['Assignment', 'running'], ['Cancellation', 'not_requested']]) {
    assert.ok(html.includes(`<dt>${axis}</dt><dd>${value}</dd>`), `${axis}: ${value}`);
  }
  assert.ok(html.includes('<dt>Received brief.md</dt><dd>0123…cdef</dd>'),
    'the received revision, short, is a technical detail');
  assert.doesNotMatch(html.slice(0, html.indexOf('technical-details')), /0123…cdef|current/,
    'a current pin says nothing on the detail itself');
});

test('the desktop\'s Check all and the phone check each account the read names, with no items', async () => {
  const accountChecks = [
    { targetId: COWORK.targetId, ...COWORK.key, displayName: 'Claude Cowork', observedModel: null,
      observedEffort: null },
    { targetId: 'openai/work/gpt-6#high', accountBindingId: 'account:openai', providerId: 'openai',
      nativeModeId: 'work', modelId: 'gpt-6', effortId: 'high', displayName: 'ChatGPT Work', observedModel: null,
      observedEffort: null },
  ];
  const state = (checks: typeof accountChecks) => ({
    busy: false, subscriptionResources: { revision: 1, workspaceId: 'workspace:one', items: [], accountChecks: checks },
  }) as unknown as DesktopAppState;
  const phone = renderToStaticMarkup(React.createElement(AllowanceSheet, { app, state: state(accountChecks),
    onClose: () => undefined }));
  assert.equal(phone.match(/Check now \(uses no model turn\)/g)?.length, 2);
  assert.ok(phone.includes('<strong>Claude Cowork</strong>') && phone.includes('<strong>ChatGPT Work</strong>'));

  const running = createDesktopAppController(createVisualFixture('?fixture=running').api);
  await running.start();
  const calls: unknown[][] = [];
  const recording = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    if (name === 'refreshSubscriptionResource') calls.push(args);
    return Promise.resolve();
  } }) as ViewProps['app'];
  const desktop = { ...running.getState(), ...state(accountChecks) };
  const page = await mount(React.createElement(AvailablePanel, { app: recording, state: desktop,
    task: desktop.task!, view: liveStage(desktop.task!.team), docked: true, onClose: () => undefined,
    onOpen: () => undefined }));
  try {
    await page.click(page.find('button', 'Check all')!);
    assert.deepEqual(calls, accountChecks.map(({ targetId }) => [targetId]), 'one check for each account, in order');
  } finally {
    await page.unmount();
  }
});

test('the team stage and the phone roster show blocked work as neither working nor waiting, and the state line names '
  + 'why the task paused', async () => {
  const session: NativeSessionRecord = {
    sessionId: 'session:cowork', controlRevision: 1, purpose: 'worker', requested: COWORK, nativeLocator: 'thread:1',
    observedModel: null, observedEffort: null, evidence: 'native_reported', workspaceBindingIds: ['workspace:one'],
    state: 'ready', controllerInstanceId: null, updatedAt: NOW,
  };
  const assignments = [
    assignment('assignment:seated', 'blocked', NOW),
    { ...assignment('assignment:unseated', 'blocked', NOW), sessionId: null },
  ];
  const task: TaskRecord = {
    ...taskAuthority(6), taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Check', instructionRevision: 1,
    policyRevision: 1, state: 'paused', pauseReason: 'the browser extension is not connected', remainingTurnBudget: 4,
    createdAt: NOW, updatedAt: NOW,
  };
  // The seated assignment was blocked after its turn was prepared and before it was sent.
  const unsent: AttemptRecord = {
    attemptId: 'attempt:seated',
    request: createWorkerTurnRequest({
      agentFolder: '.',
      attemptId: 'attempt:seated', taskId: 'task:one', assignmentId: 'assignment:seated', instructionRevision: 1,
      objective: 'Check', instructions: [{ instructionId: 'instruction:1', revision: 1, text: 'Check',
        createdAt: '2026-11-04T00:00:00.000Z' }],
      inputArtifactIds: [], inputArtifactRevisions: {},
      taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
    }),
    taskId: 'task:one', sessionId: session.sessionId, transport: 'fake', capacityPoolId: 'pool', policyRevision: 1,
    deliveryFingerprint: 'assignment:seated', state: { delivery: 'prepared', turn: 'not_started', artifact: 'pending' },
    preparedAt: NOW, updatedAt: NOW, resultArtifactIds: [],
  };
  const records = { assignments, attempts: [unsent], artifacts: [] };
  const team = taskTeamProjection({ task, sessions: [session], activeTurns: [], ...records });
  const shown = createDesktopAppController(createVisualFixture('?fixture=running').api);
  await shown.start();
  const read: Task = {
    ...shown.getState().task!, conversation: [], sessions: [],
    team,
    progress: taskProgressProjection({
      task, sessions: [session], members: team.members, outcomes: [], ...records,
      attention: taskAttention({ task, confirmations: [], attempts: records.attempts, runs: [] }),
    }),
  };
  const state = { ...shown.getState(), task: read, approvals: { revision: 0, items: [] } };

  const page = renderToStaticMarkup(React.createElement(TaskScreen, { app, state }));
  const stage = page.slice(page.indexOf('aria-label="Team"'), page.indexOf('class="stage-foot'));
  assert.deepEqual(stateLine(read, []).clauses.map(({ text }) => text),
    ['Task is paused: the browser extension is not connected'], 'the state line names why the task paused');
  const roster = renderToStaticMarkup(React.createElement(TeamRoster, { task: read }));
  for (const html of [stage, roster]) {
    assert.doesNotMatch(html, /not seated yet|waiting for a seat/, 'blocked work waits for nothing');
    assert.match(html, /activity-idle/, 'the seat holding blocked work is idle');
    assert.doesNotMatch(html, /activity-working/);
  }
});

test('the open task names each thing it waits on its owner for exactly as the task list counts them', async () => {
  for (const [fixture, waiting] of [
    ['dispatch', 1], ['outcome-unknown', 1], ['discussion', 1], ['planner-question', 1], ['many-seats', 0],
  ] as const) {
    const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
    await controller.start();
    const state = controller.getState();
    const summary = state.bootstrap?.tasks.find(({ taskId }) => taskId === state.task?.taskId);
    assert.equal(summary?.attention.reduce((total, { count }) => total + count, 0), waiting, fixture);
    const html = renderToStaticMarkup(React.createElement(TaskScreen, { app: controller, state }));
    const start = html.indexOf('class="state-line"');
    const line = html.slice(start, html.indexOf('</p>', start));
    const clauses = line.split('class="state-clause ').slice(1)
      .filter((clause) => clause.startsWith('tone-attention') && !/turns? left/.test(clause));
    assert.equal(clauses.length, summary?.attention.length, `${fixture}: one clause per kind the list names`);
  }
});

test('the models view offers Undo for the last refresh only while the notes are at the revision it applied', () => {
  const refresh = {
    taskId: 'task:refresh', startedAt: NOW, state: 'applied', appliedRevision: 4, finishedAt: NOW,
  } as const;
  const render = (revision: number) => renderToStaticMarkup(React.createElement(ModelNotesSection, {
    app,
    state: {
      busy: false, bootstrap: { workspaceId: 'workspace:one' }, connections: { targets: [] },
      modelNotes: { revision, notes: { version: 3, plannerInstructions: '', plans: {}, modes: [], vendors: [], models: [] }, refresh },
    } as unknown as DesktopAppState,
  }));
  assert.ok(render(4).includes('The last refresh was applied as revision 4. Undo reverts it.'));
  assert.ok(render(5).includes('The last refresh was applied as revision 4; the notes have changed since.'));
  assert.doesNotMatch(render(5), /Undo reverts it/);
});

test('the model notes show the kinds of mode, then a fold per vendor with its own note, its models and those no '
  + 'account offers', () => {
  const note = (facts: Record<string, string>) => ({ updatedAt: NOW, locked: false, origin: 'seed', ...facts });
  const html = renderToStaticMarkup(React.createElement(ModelNotesSection, {
    app,
    state: {
      busy: false, bootstrap: { workspaceId: 'workspace:one' },
      connections: { targets: [{ identity: { providerId: 'openai', modelId: 'gpt-a', displayName: 'Codex' } }] },
      providerSetup: { methods: [], termsDisclosures: [{ providerId: 'anthropic', nativeModeId: 'claude_code',
        displayName: 'Claude Code' }] },
      modelNotes: { revision: 1, notes: { version: 3, plannerInstructions: '', plans: {},
        modes: [note({ modeKind: 'chat', strengths: 'Answers at once.' })],
        vendors: [note({ providerId: 'openai', weaknesses: 'No offline mode.' })],
        models: [note({ providerId: 'openai', modelId: 'gpt-a' }), note({ providerId: 'openai', modelId: 'gpt-old' }),
          note({ providerId: 'anthropic', modelId: 'opus' })] } },
    } as unknown as DesktopAppState,
  }));
  const sections = html.split('class="notes-vendor"').slice(1);
  const outline = sections.map((section) => [...section.matchAll(
    /<h4[^>]*>([^<]*)<|<h5[^>]*>([^<]*)<|class="note-open"[^>]*>([^<]*)<|<summary>(Noted[^<]*)</g)]
    .map((match) => match[1] ?? (match[2] ? `## ${match[2]}` : match[3] ? `- ${match[3]}` : `> ${match[4]}`)));
  assert.deepEqual(outline, [
    ['Modes', '- Chat', '- Work', '- Deep research', '- Coding agent'],
    ['Codex', '- All of its models and modes', '## Models', '- gpt-a',
      '> Noted, offered by no connected account now (1)', '- gpt-old'],
    ['Claude Code', '- All of its models and modes', '> Noted, offered by no connected account now (1)', '- opus'],
  ]);
  assert.match(html, /Answers at once\./);
  assert.match(html, /No offline mode\./);
});
