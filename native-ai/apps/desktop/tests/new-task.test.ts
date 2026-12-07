import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { taskPlanningPreferencesFromPolicy } from '@native-ai/policy/policy';

import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { emptyTaskConstraintDraft } from '../renderer/task-constraints-model.ts';
import { readPolicy } from '../renderer/views/task/conversation-model.ts';
import { activeElement, isFocused, mount, settle, text } from './dom.ts';
import { openDetails } from './task-screen.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { TaskView } = await importView<{ TaskView: View<ViewProps> }>('../renderer/views/task/task-view.tsx');
const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');
const { PlanDialog } = await importView<{ PlanDialog: View<ViewProps & {
  draft: unknown; onUse(draft: unknown): void; onClose(): void;
}> }>('../renderer/views/task/plan-dialog.tsx');

async function fixtureState(fixture: string): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}

/** A controller stand-in that records each call by name and answers it at once. */
function recordingApp(): { app: ViewProps['app']; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]);
    return Promise.resolve();
  } }) as ViewProps['app'];
  return { app, calls };
}
const called = (calls: Array<[string, unknown[]]>, name: string) => calls.filter(([method]) => method === name)
  .map(([, args]) => args);

type Page = Awaited<ReturnType<typeof mount>>;
/** Opens the fold whose summary begins with `label`. */
async function open(page: Page, label: string): Promise<void> {
  const summary = [...page.root.querySelectorAll('summary')].find((item) => item.textContent?.startsWith(label));
  if (!summary?.parentElement) throw new Error(`no fold ${label}`);
  await page.toggle(summary.parentElement);
}

test('New task asks for the goal, offers no preset, folds the files, and starts nothing without a goal',
  async () => {
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(TaskView, { app, state: await fixtureState('new-task') }));
    try {
      assert.ok(page.has('h1', 'New task'));
      assert.match(text(page.root), /What should the team accomplish\?/);
      assert.equal(page.has('[role=radiogroup]'), false, 'no choice of how the team plans');
      assert.doesNotMatch(text(page.root), /Parallel ideas|Build \+ review|Deliberate|Smallest useful next step/);
      assert.doesNotMatch(text(page.root), /not supported yet|Required native operations|Optional hard pins/,
        'what the task must be able to do waits in the Plan dialog');
      assert.ok(page.has('summary', 'Files for the team'));
      assert.ok(page.has('.planner-line', 'Planner: ChatGPT Change'), 'the planner from your settings');
      assert.ok(page.has('button:disabled', 'Start task'), 'no goal, no start');

      await open(page, 'Files for the team');
      await page.click(page.find('label', 'working/launch-brief.md')!.querySelector('input')!);
      assert.ok(page.has('summary', 'Files for the team · 1 chosen'));
      await page.type(page.find('textarea[aria-label=Goal]')!, 'Write a one-page launch FAQ');
      await page.click(page.find('button', 'Start task')!);
      const [[goal, agentFolder, constraints, planning]] = called(calls, 'createTask') as
        Array<[string, string, unknown, Record<string, unknown>]>;
      assert.equal(goal, 'Write a one-page launch FAQ');
      assert.equal(agentFolder, '.', 'its sessions start in the workspace folder unless another is chosen');
      assert.deepEqual(constraints, { requiredArtifactIds: ['artifact:brief'] });
      assert.deepEqual(Object.keys(planning).sort(), ['allowance', 'excludedTargetIds', 'maxConcurrentWorkers',
        'maxNativeTurns', 'planner', 'preferredTargetIds'], 'the task starts with no preset');
    } finally { await page.unmount(); }
  });

test('Plan… opens the Plan dialog without what the page shows: the planner, who may work on it, limits folded to one '
  + 'line, and only what some account can do', async () => {
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskView, { app, state: await fixtureState('new-task') }));
  try {
    const plan = page.find('button', 'Plan…')!;
    await page.click(plan);
    assert.ok(page.has('.plan-dialog[role=dialog][aria-modal=true] h2', 'Plan'));
    assert.ok(isFocused(page.find('.plan-dialog select[aria-label="Planner"]')),
      'focus opens on the first choice, not on the close button');
    assert.equal(page.has('.plan-dialog summary', 'Files for the team'), false, 'the page owns the files');
    assert.match(chosen(page.find('.plan-dialog select[aria-label="Planner"]')!), /^ChatGPT/,
      'the planner from your settings');
    assert.deepEqual([...page.find('.plan-dialog select[aria-label="Planner"]')!.querySelectorAll('option')]
      .map((option) => option.textContent?.split(' ')[0]), ['ChatGPT', 'Claude', 'Codex', 'Claude'],
    'the chats and official clients that can plan');
    const dialog = () => text(page.find('.plan-dialog'));
    assert.match(dialog(), /Who may work on it Ch ChatGPT .* Cx Codex gpt-6-codex · high · owner@example\.com Any/,
      'each target as its row, with its choice');
    assert.deepEqual([...page.root.querySelectorAll('.plan-dialog .plan-label')].map((label) => label.textContent),
      ['Planner', 'Who may work on it', 'Limits', 'More'], 'limits on a row of their own');
    assert.ok(page.has('.plan-dialog summary', '100 turns, 2 at once, keep 10% of each allowance'));
    assert.ok(page.has('.plan-dialog summary', 'Must be able to · 5 available'));
    await open(page, 'Must be able to');
    assert.doesNotMatch(dialog(), /not supported yet|Use this computer/, 'what no account can do is not offered');

    const codex = [...page.root.querySelectorAll('.plan-dialog .target-choice')]
      .find((row) => row.querySelector('strong')?.textContent === 'Codex')!;
    await page.choose(codex.querySelector('select')!, 'prefer');
    await page.click(page.find('.plan-dialog button', 'Use these settings')!);
    assert.equal(page.has('.plan-dialog'), false, 'using the settings closes the dialog');
    assert.ok(isFocused(plan), 'focus returns to Plan…');
    await page.type(page.find('textarea[aria-label=Goal]')!, 'Write a one-page launch FAQ');
    await page.click(page.find('button', 'Start task')!);
    const [[, , , planning]] = called(calls, 'createTask') as
      Array<[string, string, unknown, { preferredTargetIds: string[] }]>;
    assert.deepEqual(planning.preferredTargetIds, ['openai/coding_agent/gpt-6-codex#high']);
  } finally { await page.unmount(); }
});

test('New task folds where Claude Code and Codex start: the workspace folder, or a subfolder chosen in it, which the '
  + 'task starts with', async () => {
  const { app, calls } = recordingApp();
  const chosenFolders = ['site/docs', undefined, 'site/docs'];
  const picking = new Proxy(app, { get: (target, name) => name === 'chooseAgentFolder'
    ? () => { calls.push(['chooseAgentFolder', []]); return Promise.resolve(chosenFolders.shift()); }
    : Reflect.get(target, name) });
  const page = await mount(React.createElement(TaskView, { app: picking, state: await fixtureState('new-task') }));
  try {
    assert.ok(page.has('summary', 'Where Claude Code and Codex start'));
    await open(page, 'Where Claude Code and Codex start');
    assert.match(text(page.root), /The workspace folder itself/);
    await page.click(page.find('button', 'Choose a subfolder…')!);
    await settle();
    assert.ok(page.has('summary', 'Where Claude Code and Codex start · site/docs/'), 'the chosen folder');
    await page.click(page.find('button', 'Choose a subfolder…')!);
    await settle();
    assert.equal(called(calls, 'chooseAgentFolder').length, 2);
    assert.ok(page.has('summary', 'Where Claude Code and Codex start · site/docs/'), 'a cancelled pick keeps it');
    await page.type(page.find('textarea[aria-label=Goal]')!, 'Write the docs');
    await page.click(page.find('button', 'Start task')!);
    assert.deepEqual(called(calls, 'createTask').map(([goal, agentFolder]) => [goal, agentFolder]),
      [['Write the docs', 'site/docs']]);
    assert.equal(page.has('summary', 'Where Claude Code and Codex start · site/docs/'), false,
      'the started task took the folder with it');

    await page.click(page.find('button', 'Choose a subfolder…')!);
    await settle();
    assert.ok(page.has('summary', 'Where Claude Code and Codex start · site/docs/'));
    await page.click(page.find('button', 'Use the workspace folder')!);
    assert.ok(page.has('summary', 'Where Claude Code and Codex start'));
    assert.equal(page.has('summary', 'Where Claude Code and Codex start · site/docs/'), false);
  } finally { await page.unmount(); }
});

/** The fixture's state with the policy setting the planner to `modelId` in the ChatGPT account's chat. */
async function pinnedTo(modelId: string): Promise<DesktopAppState> {
  const state = await fixtureState('new-task');
  const chat = state.connections!.targets.find(({ identity }) => identity.displayName === 'ChatGPT')!.identity;
  const policy = JSON.parse(state.policyDraft) as { router: { planner: unknown } };
  policy.router.planner = { providerId: chat.providerId, accountBindingId: chat.accountBindingId,
    nativeModeId: chat.nativeModeId, modelId, effortId: chat.effortId };
  return { ...state, policyDraft: JSON.stringify(policy, null, 2) };
}

/** The words of the option a select shows chosen. */
type Options = { querySelectorAll(selector: string): Iterable<{ selected?: boolean; textContent: string }> };
const chosen = (select: Options) =>
  [...select.querySelectorAll('option')].find((option) => option.selected)?.textContent ?? '';

test('New task names its planner, and says so when it is unavailable, never naming another', async () => {
  const offered = await mount(React.createElement(TaskView, { app: recordingApp().app,
    state: await pinnedTo('gpt-6') }));
  try {
    assert.equal(text(offered.find('.planner-line')), 'Planner: ChatGPT Change');
  } finally { await offered.unmount(); }

  const page = await mount(React.createElement(TaskView, { app: recordingApp().app,
    state: await pinnedTo('gpt-retired') }));
  try {
    assert.equal(text(page.find('.planner-line')), 'Planner: Your planner is unavailable Change');
    await page.click(page.find('.planner-line button', 'Change')!);
    assert.match(text(page.find('.plan-dialog')), /Your planner is unavailable/);
    assert.equal(chosen(page.find('.plan-dialog select[aria-label="Planner"]')!), 'Choose a planner…',
      'no other chat stands in for it');
  } finally { await page.unmount(); }
});

test('task choices use the workspace membership for workers, planners, capabilities, and pins', async () => {
  const loaded = await fixtureState('new-task');
  const members = ['anthropic-team'];
  const state: DesktopAppState = { ...loaded,
    workspaceParticipation: { ...loaded.workspaceParticipation!, accountParticipation: members.map((accountBindingId) => ({ accountBindingId, accountGroupId: 'anthropic' })) } };
  const targets = loaded.connections!.targets.filter(({ identity }) => members.includes(identity.accountBindingId));
  const page = await mount(React.createElement(TaskView, { app: recordingApp().app, state }));
  try {
    assert.equal(text(page.find('.planner-line')), 'Planner: Your planner is unavailable Change',
      'the global planner does not stand in for a workspace member');
    await page.click(page.find('button', 'Plan…')!);
    assert.deepEqual([...page.root.querySelectorAll('.target-choice strong')].map((item) => item.textContent),
      targets.map(({ identity }) => identity.displayName));
    assert.deepEqual([...page.find('select[aria-label="Planner"]')!.querySelectorAll('option')]
      .map((option) => option.getAttribute('value')).filter(Boolean),
    targets.filter(({ plans, availability, policyStatus }) => plans && availability === 'available'
      && policyStatus === 'enabled').map(({ identity }) => identity.targetId));
    const operationCount = new Set(targets.flatMap(({ supportedOperations }) => supportedOperations)).size;
    assert.ok(page.has('summary', `Must be able to · ${operationCount} available`));
    await open(page, 'Pin to');
    const provider = [...page.root.querySelectorAll('.plan-dialog label')]
      .find((label) => label.textContent?.startsWith('Provider'))!;
    const providers = [...provider.querySelectorAll('option')]
      .map((option) => option.getAttribute('value')).filter(Boolean);
    assert.deepEqual(providers, ['anthropic']);
  } finally { await page.unmount(); }
});

// A chat handed a step's files inline claims workspace read without reaching the folder, so what a new task must be able
// to do offers no reading of workspace files, and offers writing in the folder, by that name, where an option reaches it:
// an operation map listing workspace writes on an option that does not reach the folder offers nothing.
test('what a new task must be able to do offers the workspace folder only where an option reaches it', async () => {
  const loaded = await fixtureState('new-task');
  const withTargets = (reaches: (index: number) => boolean): DesktopAppState => ({ ...loaded,
    connections: { ...loaded.connections!, targets: loaded.connections!.targets.map((target, index) => ({ ...target,
      reachesWorkspace: reaches(index),
      supportedOperations: [...target.supportedOperations, 'workspace_read', 'workspace_write'] })) } });
  const choicesFor = async (state: DesktopAppState) => {
    const page = await mount(React.createElement(TaskView, { app: recordingApp().app, state }));
    try {
      await page.click(page.find('button', 'Plan…')!);
      await open(page, 'Must be able to');
      return [...page.root.querySelectorAll('.plan-dialog .check-list label')].map((label) => text(label));
    } finally { await page.unmount(); }
  };

  const chats = await choicesFor(withTargets(() => false));
  assert.ok(chats.includes('Send a turn'), chats.join(', '));
  assert.ok(!chats.some((choice) => /workspace/i.test(choice)), chats.join(', '));
  const reaching = await choicesFor(withTargets((index) => index === 0));
  assert.ok(reaching.includes('Write files in the workspace folder'), reaching.join(', '));
  assert.ok(!reaching.some((choice) => /read/i.test(choice) && /workspace/i.test(choice)), reaching.join(', '));
});

test('a new task with no saved planner uses its only eligible planner in the page, dialog, and submitted plan',
  async () => {
    const loaded = await fixtureState('new-task');
    const policy = JSON.parse(loaded.policyDraft);
    policy.router.planner = null;
    const only = loaded.connections!.targets.find(({ plans, availability, policyStatus }) => plans
      && availability === 'available' && policyStatus === 'enabled')!;
    const state: DesktopAppState = { ...loaded, policyDraft: JSON.stringify(policy),
      connections: { ...loaded.connections!, targets: loaded.connections!.targets.map((target) =>
        target === only ? target : { ...target, policyStatus: 'disabled' as const }) } };
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(TaskView, { app, state }));
    try {
      assert.equal(text(page.find('.planner-line')), `Planner: ${only.identity.displayName} Change`);
      await page.click(page.find('button', 'Plan…')!);
      assert.equal(page.find('select[aria-label="Planner"]')!.getAttribute('value')
        ?? [...page.find('select[aria-label="Planner"]')!.querySelectorAll('option')]
          .find((option) => option.selected)?.value, only.identity.targetId);
      assert.doesNotMatch(text(page.find('.plan-dialog')), /No planner is chosen/);
      await page.click(page.find('.plan-dialog button', 'Cancel')!);
      await page.type(page.find('textarea[aria-label=Goal]')!, 'Write a launch FAQ');
      await page.click(page.find('button', 'Start task')!);
      const { providerId, accountBindingId, nativeModeId, modelId, effortId } = only.identity;
      const planning = called(calls, 'createTask')[0]![3] as { planner: unknown };
      assert.deepEqual(planning.planner, { providerId, accountBindingId, nativeModeId, modelId, effortId });
    } finally { await page.unmount(); }
  });

test('New task and its Plan dialog name the step that allows a planner when targets that can plan are connected and '
  + 'available but none is allowed', async () => {
  const loaded = await fixtureState('new-task');
  const policy = JSON.parse(loaded.policyDraft) as { router: { planner: unknown } };
  policy.router.planner = null;
  // A fresh install: every account connected, no model allowed.
  const state: DesktopAppState = { ...loaded, policyDraft: JSON.stringify(policy, null, 2),
    connections: { ...loaded.connections!, targets: loaded.connections!.targets.map((target) =>
      ({ ...target, policyStatus: 'disabled' as const })) } };
  assert.ok(state.connections!.targets.some(({ plans, availability }) => plans && availability === 'available'));
  const allow = 'No model that can plan is allowed yet. Allow one under Accounts, in What this account may use.';
  const page = await mount(React.createElement(TaskView, { app: recordingApp().app, state }));
  try {
    assert.equal(text(page.find('.planner-line')), `Planner: ${allow} Change`);
    await page.click(page.find('.planner-line button', 'Change')!);
    assert.ok(page.has('.plan-dialog select[aria-label="Planner"]:disabled'), 'nothing can be chosen');
    assert.ok(text(page.find('.plan-dialog')).includes(allow), 'the dialog names the step too');
  } finally { await page.unmount(); }
  // Allowing a model would not help while none that can plan is available.
  const unavailable = await mount(React.createElement(TaskView, { app: recordingApp().app, state: { ...state,
    connections: { ...state.connections!, targets: state.connections!.targets.map((target) =>
      ({ ...target, availability: 'unavailable' as const })) } } }));
  try {
    assert.equal(text(unavailable.find('.planner-line')),
      'Planner: No chat or official client that can plan is both allowed and available yet. Change');
  } finally { await unavailable.unmount(); }
});

test('New task and its Plan dialog say only that none is chosen while a planner can be chosen, and the stage\'s Plan '
  + 'dialog names the step that allows one when none can', async () => {
  const noStep = /allowed yet|both allowed and available/;
  const loaded = await fixtureState('new-task');
  const policy = JSON.parse(loaded.policyDraft) as { router: { planner: unknown } };
  policy.router.planner = null;
  const page = await mount(React.createElement(TaskView, { app: recordingApp().app,
    state: { ...loaded, policyDraft: JSON.stringify(policy, null, 2) } }));
  try {
    assert.equal(text(page.find('.planner-line')), 'Planner: None chosen Change');
    await page.click(page.find('.planner-line button', 'Change')!);
    assert.equal(page.has('.plan-dialog select[aria-label="Planner"]:disabled'), false, 'a planner can be chosen');
    assert.doesNotMatch(text(page.find('.plan-dialog')), noStep, 'no step is missing');
  } finally { await page.unmount(); }

  // A running task whose planner was never chosen, with no model allowed: its own Plan dialog names the step.
  const running = await fixtureState('running');
  const state: DesktopAppState = { ...running,
    task: { ...running.task!, planning: { ...running.task!.planning,
      preferences: { ...running.task!.planning.preferences, planner: null } } },
    connections: { ...running.connections!, targets: running.connections!.targets.map((target) =>
      ({ ...target, policyStatus: 'disabled' as const })) } };
  assert.ok(state.connections!.targets.some(({ plans, availability }) => plans && availability === 'available'));
  const stage = await mount(React.createElement(TaskView, { app: recordingApp().app, state }));
  try {
    await openDetails(stage);
    await stage.click(stage.find('.planner-plan')!);
    assert.ok(stage.has('.plan-dialog select[aria-label="Planner"]:disabled'), 'nothing can be chosen');
    assert.ok(text(stage.find('.plan-dialog')).includes(
      'No model that can plan is allowed yet. Allow one under Accounts, in What this account may use.'),
    'the stage\'s dialog names the step too');
  } finally { await stage.unmount(); }
});

test('the Plan dialog marks each target with its product\'s badge, and notes only what is not as usual: an account '
  + 'that needs sign-in in amber, and an allowance used up in plain words', async () => {
  const loaded = await fixtureState('new-task');
  const state: DesktopAppState = { ...loaded,
    connections: { ...loaded.connections!, connections: loaded.connections!.connections.map((connection) =>
      connection.connectionId === 'google-work' ? { ...connection, status: 'not_connected' as const } : connection) },
    subscriptionResources: { ...loaded.subscriptionResources!, items: loaded.subscriptionResources!.items.map((item) =>
      item.resourceId === 'resource:claude' ? { ...item, ordinaryUsageAllowed: false, spent: true } : item) } };
  const page = await mount(React.createElement(TaskView, { app: recordingApp().app, state }));
  try {
    await page.click(page.find('button', 'Plan…')!);
    const rows = [...page.root.querySelectorAll('.plan-dialog .target-choice')];
    const row = (title: string) => rows.find((choice) => choice.querySelector('strong')?.textContent === title)!;
    assert.equal(rows.filter((choice) => choice.querySelector('.monogram')).length, rows.length, 'each has its badge');
    assert.equal(text(row('Codex').querySelector('.monogram')), 'Cx');
    assert.equal(text(row('Gemini Deep Research').querySelector('.target-row-note')), 'Needs sign-in');
    assert.ok(Boolean(row('Gemini Deep Research').querySelector('.target-row.tone-warning')), 'in amber');
    assert.match(text(row('Claude Code').querySelector('.target-row-note')), /^Out of usage/);
    assert.equal(Boolean(row('Claude Code').querySelector('.target-row.tone-warning')), false, 'used up is not amber');
    assert.equal(Boolean(row('Codex').querySelector('.target-row-note')), false, 'a healthy allowance is silent');
  } finally { await page.unmount(); }
});

test('the Plan dialog keeps settings that are not valid from the new task, and says why', async () => {
  const state = await fixtureState('new-task');
  const planning = taskPlanningPreferencesFromPolicy(readPolicy(state.policyDraft));
  const used: unknown[] = [];
  const page = await mount(React.createElement(PlanDialog, { app: recordingApp().app, state, onClose: () => undefined,
    draft: { planning: { ...planning, maxNativeTurns: 0 }, constraints: emptyTaskConstraintDraft() },
    onUse: (draft: unknown) => { used.push(draft); } }));
  try {
    assert.notEqual(text(page.find('.plan-dialog [role=alert]')), '', 'the reason is shown');
    assert.ok(page.has('.plan-dialog button:disabled', 'Use these settings'));
    await page.click(page.find('.plan-dialog button', 'Use these settings')!);
    assert.deepEqual(used, []);
  } finally { await page.unmount(); }
});

test('Change beside the planner opens the same dialog, and Cancel leaves the new task as it was', async () => {
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskView, { app, state: await fixtureState('new-task') }));
  try {
    await page.click(page.find('.planner-line button', 'Change')!);
    assert.ok(page.has('.plan-dialog[role=dialog]'));
    await page.choose(page.find('.plan-dialog select[aria-label="Planner"]')!, 'anthropic/cowork/claude-opus#high');
    await page.key(activeElement(), 'Escape');
    assert.equal(page.has('.plan-dialog'), false);
    assert.ok(page.has('.planner-line', 'Planner: ChatGPT Change'), 'nothing changed');
    assert.deepEqual(called(calls, 'createTask'), []);
  } finally { await page.unmount(); }
});

test('the planner and Turns chosen for a new task stay while the owner visits Settings, and go with the task started',
  async () => {
    const controller = createDesktopAppController(createVisualFixture('?fixture=new-task').api);
    await controller.start();
    const started: unknown[][] = [];
    const app = new Proxy(controller, { get: (target, name) => name === 'createTask'
      ? (...args: unknown[]) => { started.push(args); return Promise.resolve(); } : Reflect.get(target, name) });
    const Live = () => React.createElement(AppShell, { app,
      state: React.useSyncExternalStore(controller.subscribe, controller.getState) });
    const page = await mount(React.createElement(Live));
    const turns = () => [...page.root.querySelectorAll('.plan-dialog label')]
      .find((label) => label.textContent?.startsWith('Turns'))!.querySelector('input')!;
    try {
      assert.ok(page.has('.planner-line', 'Planner: ChatGPT Change'), 'the planner from your settings');
      await page.click(page.find('button', 'Plan…')!);
      await page.choose(page.find('.plan-dialog select[aria-label="Planner"]')!, 'anthropic/cowork/claude-opus#high');
      await open(page, '100 turns');
      await page.type(turns(), '3');
      await page.click(page.find('.plan-dialog button', 'Use these settings')!);
      assert.equal(text(page.find('.planner-line')), 'Planner: Claude Cowork Change');

      await page.click(page.find('.rail-foot button', 'Settings')!);
      assert.equal(page.has('h1', 'New task'), false, 'New task left the screen');
      await page.click(page.find('.rail button', 'New task')!);
      assert.equal(text(page.find('.planner-line')), 'Planner: Claude Cowork Change',
        'the planner chosen, not the settings\' again');
      await page.click(page.find('button', 'Plan…')!);
      assert.ok(page.has('.plan-dialog summary', '3 turns, 2 at once, keep 10% of each allowance'),
        'and the Turns chosen');
      await page.click(page.find('.plan-dialog button', 'Cancel')!);

      await page.type(page.find('textarea[aria-label=Goal]')!, 'Write a one-page launch FAQ');
      await page.click(page.find('button', 'Start task')!);
      const planning = started[0]![3] as { maxNativeTurns: number; planner: { nativeModeId: string } };
      assert.equal(planning.maxNativeTurns, 3);
      assert.equal(planning.planner.nativeModeId, 'cowork');
      assert.ok(page.has('.planner-line', 'Planner: ChatGPT Change'), 'a started task takes its choices with it');
    } finally { await page.unmount(); }
  });

test('the stage\'s Plan chip opens the same dialog, applied to the next step', async () => {
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskView, { app, state: await fixtureState('running') }));
  try {
    await openDetails(page);
    await page.click(page.find('.planner-plan')!);
    assert.ok(page.has('.plan-dialog h2', 'Plan'));
    assert.deepEqual([...page.root.querySelectorAll('.plan-dialog .plan-label')].map((label) => label.textContent),
      ['Planner', 'Who may work on it', 'Limits'], 'the same choices as New task');
    assert.equal(page.has('.plan-dialog summary', 'Must be able to'), false,
      'what a task must do is set when it starts');
    const codex = [...page.root.querySelectorAll('.plan-dialog .target-choice')]
      .find((row) => row.querySelector('strong')?.textContent === 'Codex')!;
    await page.choose(codex.querySelector('select')!, 'exclude');
    await page.click(page.find('.plan-dialog button', 'Apply to the next step')!);
    const [[preferences]] = called(calls, 'updateTaskPlanningPreferences') as
      Array<[{ excludedTargetIds: string[] }]>;
    assert.deepEqual(preferences.excludedTargetIds, ['openai/coding_agent/gpt-6-codex#high']);
  } finally { await page.unmount(); }
});
