import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { AnyReadEnvelope } from '../shared/contracts.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { railGroups } from '../renderer/rail-model.ts';
import { isFocused, mount, settle } from './dom.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');

async function fixtureController(fixture: string) {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller;
}
const fixtureState = async (fixture: string): Promise<DesktopAppState> => (await fixtureController(fixture)).getState();
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, '\'').replace(/\s+/g, ' ').trim();
/** The markup inside the first element whose opening tag matches `open`, up to its closing `tag`. */
function region(html: string, open: RegExp, tag: string): string {
  const start = html.search(open);
  assert.ok(start >= 0, `no ${open}`);
  let depth = 0;
  const pattern = new RegExp(`<${tag}[\\s>]|</${tag}>`, 'g');
  pattern.lastIndex = start;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
    depth += match[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(start, match.index + match[0].length);
  }
  throw new Error(`unclosed ${tag}`);
}

test('the rail groups tasks as Needs you, Working and Finished, with a word only for Paused and Stopping…',
  async () => {
    const running = await fixtureState('running');
    const groups = railGroups(running.bootstrap!);
    const rows = (list: typeof groups.needs) => list.map(({ goal, word }) => word ? `${goal}: ${word}` : goal);
    assert.deepEqual(rows(groups.needs), ['Plan the Studio launch webinar: Paused',
      'Choose the launch narrative: Paused', 'Add inline validation to the signup form'],
    'what waits on its owner, its dot standing for Needs you');
    assert.equal(groups.decisions, 1, 'the approvals waiting across the workspace, counted once each');
    assert.deepEqual(rows(groups.working), ['Design and validate the launch brief',
      'Ship the onboarding emails in three languages',
      'Compare the top five note apps on pricing and sync', 'Summarise the beta feedback: Paused']);
    assert.deepEqual(rows(groups.finished), ['Rewrite the pricing page FAQ', 'Summarise last quarter\'s launch retro',
      'Prepare a press kit outline', 'Turn the brief into a ten-slide update']);

    const stopping = await fixtureState('stopping');
    const notes = railGroups(stopping.bootstrap!).working.find(({ taskId }) => taskId === 'task:notes');
    assert.equal(notes?.word, 'Stopping…', 'a task still stopping stays with the working ones and says so');
    const away = { ...running.bootstrap!, tasks: running.bootstrap!.tasks.map((task) => task.taskId === 'task:notes'
      ? { ...task, status: 'stopped', stopping: true } : task) };
    assert.equal(railGroups(away).working.find(({ taskId }) => taskId === 'task:notes')?.word, 'Stopping…',
      'whether or not it is the open task');
    const stopped = await fixtureState('stopped');
    const done = railGroups(stopped.bootstrap!).finished.find(({ taskId }) => taskId === 'task:notes');
    assert.ok(done && !done.word, 'once stopped it is finished, with no word');
  });

test('the rail\'s decisions link opens the approvals waiting across the workspace', async () => {
  const controller = await fixtureController('running');
  const page = await mount(React.createElement(AppShell, { app: controller, state: controller.getState() }));
  try {
    await page.click(page.find('.rail button', '1 decision ›')!);
    assert.ok(page.has('aside.approvals-panel'), 'the Approvals panel opens over the screen');
    assert.equal(controller.getState().view, 'task', 'and the screen stays the task');
  } finally { await page.unmount(); }
});

test('a task\'s own panel closes when another task opens, while the Approvals panel stays open across tasks',
  async () => {
    // Each task's read answers that task: the webinar is the example world's planner-question scene.
    const world = createVisualFixture('?fixture=running').api;
    const webinar = createVisualFixture('?fixture=planner-question').api;
    const controller = createDesktopAppController({ ...world, read: ((request: AnyReadEnvelope) =>
      (request.read === 'task' && request.params.taskId === 'task:webinar' ? webinar : world).read(request as never)) as
      typeof world.read });
    await controller.start();
    const Live = () => React.createElement(AppShell, { app: controller,
      state: React.useSyncExternalStore(controller.subscribe, controller.getState) });
    const page = await mount(React.createElement(Live));
    const open = async (goal: string) => {
      await page.click(page.find('.rail-row .rail-title', goal)!.parentElement!);
      for (let tries = 0; tries < 40 && controller.getState().task?.goal !== goal; tries += 1) await settle();
    };
    try {
      await page.click(page.find('.planner-who')!);
      assert.ok(page.has('aside.side-panel'), 'the planner\'s panel opens on the open task');
      await open('Plan the Studio launch webinar');
      assert.ok(page.has('.planner-who'), 'the other task has a planner too');
      assert.equal(page.has('aside.side-panel'), false, 'the panel closes with its task');
      await page.click(page.find('.rail-decisions')!);
      await open('Design and validate the launch brief');
      assert.ok(page.has('aside.approvals-panel'), 'Approvals belongs to no task and stays open');
    } finally { await page.unmount(); }
  });

test('in a wide window the Approvals panel stays docked beside Settings and Accounts, opens from the rail on them '
  + 'too, and gives focus back to the decisions link', async () => {
  const controller = await fixtureController('running');
  const Live = () => React.createElement(AppShell, { app: controller,
    state: React.useSyncExternalStore(controller.subscribe, controller.getState) });
  // Wide enough to dock: the rail stays in reach beside the panel.
  const narrow = window.matchMedia;
  window.matchMedia = (() => ({ matches: true, addEventListener() {}, removeEventListener() {} })) as unknown as
    typeof window.matchMedia;
  const page = await mount(React.createElement(Live));
  try {
    await page.click(page.find('.rail-decisions')!);
    assert.ok(page.has('.app-shell.with-panel aside.approvals-panel.docked'), 'the panel docks beside the task');
    await page.click(page.find('.rail-foot button', 'Settings')!);
    assert.equal(controller.getState().view, 'planner');
    assert.ok(page.has('h1.page-title', 'Settings'), 'the Settings page opens');
    assert.ok(page.has('.app-shell.with-panel aside.approvals-panel.docked'), 'beside the Approvals panel, still open');
    await page.click(page.find('.rail-foot button', 'Accounts1')!);
    assert.ok(page.has('h1.page-title', 'Accounts'));
    assert.ok(page.has('aside.approvals-panel'), 'and beside Accounts');
    await page.click(page.find('.rail-decisions')!);
    assert.equal(page.has('aside.approvals-panel'), false, 'the decisions link closes it again');
    await page.click(page.find('.rail-decisions')!);
    assert.ok(page.has('aside.approvals-panel'), 'and opens it on Accounts');
    await page.key(page.find('aside.approvals-panel')!, 'Escape');
    await settle();
    assert.equal(page.has('aside.approvals-panel'), false, 'Escape closes it');
    assert.ok(isFocused(page.find('.rail-decisions')), 'and focus goes back to the decisions link');
  } finally {
    await page.unmount();
    window.matchMedia = narrow;
  }
});

test('the shell is the rail beside the screen: no title bar, no product views in the rail, Accounts says what needs '
  + 'attention', async () => {
  const controller = await fixtureController('running');
  const html = renderToStaticMarkup(React.createElement(AppShell, { app: controller, state: controller.getState() }));
  assert.doesNotMatch(html, /class="titlebar"/, 'no title bar');
  assert.doesNotMatch(html, /Subscription coordination|connected<\/small>/, 'no brand block, no connection count');
  const rail = region(html, /<aside[^>]*class="rail"/, 'aside');
  for (const gone of ['Conversation', 'Files', 'Activity', 'Sessions', 'Policy', 'Workspaces']) {
    assert.doesNotMatch(text(rail), new RegExp(`\\b${gone}\\b`), `${gone} is not a rail destination`);
  }
  assert.match(rail, /aria-label="Choose a workspace"/, 'the workspace switcher opens a menu');
  assert.match(text(rail), /^Studio launch New task Needs you 1 decision › Plan the Studio launch webinar/,
    'beside Needs you, the decisions waiting across the workspace');
  assert.match(text(rail), /Working Design and validate the launch brief Ship the onboarding emails/);
  assert.match(rail, /<summary>Finished \(4\)<\/summary>/, 'finished tasks fold, with their count');
  assert.match(text(rail), /Accounts 1 Settings$/, 'one account needs attention; Settings last');
  assert.match(rail, /<button[^>]*aria-current="page"[^>]*title="Design and validate the launch brief"/,
    'the open task is marked');
});

test('the task header holds the title, its state line, Files, one Pause or Resume, and Local commands…, Delete… and '
  + 'Stop task… in ⋯', async () => {
  const header = async (fixture: string) => {
    const state = await fixtureState(fixture);
    return region(renderToStaticMarkup(React.createElement(AppShell, { app: createDesktopAppController(
      createVisualFixture(`?fixture=${fixture}`).api), state })), /<header[^>]*class="task-header"/, 'header');
  };
  const running = await header('running');
  assert.match(running, /<h1[^>]*class="task-title"[^>]*>Design and validate the launch brief<\/h1>/);
  assert.match(running, /class="state-line"/);
  assert.match(text(running), /Files 3/, 'the task\'s three files');
  assert.match(running, />Pause<\/button>/);
  assert.doesNotMatch(running, />Resume</, 'one toggle, not two buttons');
  assert.match(running, /aria-label="More for this task"/);

  const discussion = await header('discussion');
  assert.match(discussion, />Resume<\/button>/, 'a paused task resumes');
  assert.doesNotMatch(discussion, />Pause</);
  const unknown = await header('outcome-unknown');
  assert.match(unknown, />Resume<\/button>/,
    'a task paused with an unknown outcome offers Resume too; whether it may resume is the coordinator\'s to say');
  assert.doesNotMatch(unknown, />Pause</);
  for (const fixture of ['stopping', 'finished']) {
    const ended = await header(fixture);
    assert.doesNotMatch(ended, />(Pause|Resume)</, `${fixture}: nothing to pause or resume`);
    const controller = await fixtureController(fixture);
    const page = await mount(React.createElement(AppShell, { app: controller, state: controller.getState() }));
    try {
      await page.click(page.find('.task-header button[aria-label="More for this task"]')!);
      assert.deepEqual([...page.root.querySelectorAll('[role=menuitem]')].map((item) => item.textContent),
        ['Local commands…', 'Delete…'], `${fixture}: nothing to stop`);
    } finally { await page.unmount(); }
  }
  const live = await fixtureController('running');
  const page = await mount(React.createElement(AppShell, { app: live, state: live.getState() }));
  try {
    await page.click(page.find('.task-header button[aria-label="More for this task"]')!);
    assert.deepEqual([...page.root.querySelectorAll('[role=menuitem]')].map((item) => item.textContent),
      ['Local commands…', 'Delete…', 'Stop task…']);
  } finally { await page.unmount(); }
});

test('Settings opens a section switcher over the settings pages, and Accounts opens the accounts page', async () => {
  const controller = await fixtureController('running');
  const page = await mount(React.createElement(function Live() {
    const state = React.useSyncExternalStore(controller.subscribe, controller.getState);
    return React.createElement(AppShell, { app: controller, state });
  }));
  try {
    await page.click(page.find('.rail-foot button', 'Settings')!);
    assert.equal(controller.getState().view, 'planner');
    const tabs = [...page.root.querySelectorAll('nav[aria-label="Settings sections"] button')]
      .map((button) => button.textContent);
    assert.deepEqual(tabs, ['Planner', 'General', 'Phone', 'Data', 'Advanced']);
    assert.ok(page.has('.rail-foot button[aria-current=page]', 'Settings'), 'Settings is the current page');
    await page.click(page.find('nav[aria-label="Settings sections"] button', 'General')!);
    assert.equal(controller.getState().view, 'general');
    await page.click(page.find('.rail-foot button', 'Accounts1')!);
    assert.equal(controller.getState().view, 'accounts');
    await page.click(page.find('.rail button', 'Design and validate the launch brief')!);
    assert.equal(controller.getState().view, 'task', 'a task opens the task screen');
  } finally {
    await page.unmount();
  }
});

test('a task that ends after launch is marked new in the rail until it is opened, and the Finished fold counts the new '
  + 'ones; one that ended before launch, or ends while it is open on screen, is not', async () => {
  const world = createVisualFixture('?fixture=running').api;
  // The statuses later bootstrap reads report, as main would once those tasks end.
  const ended = new Map<string, string>();
  const controller = createDesktopAppController({ ...world, read: (async (request: AnyReadEnvelope) => {
    const result = await world.read(request as never);
    if (request.read !== 'bootstrap') return result;
    const bootstrap = result as unknown as NonNullable<DesktopAppState['bootstrap']>;
    return { ...bootstrap, tasks: bootstrap.tasks.map((task) => ended.has(task.taskId)
      ? { ...task, status: ended.get(task.taskId)!, attention: [] } : task) };
  }) as typeof world.read });
  await controller.start();
  const Live = () => React.createElement(AppShell, { app: controller,
    state: React.useSyncExternalStore(controller.subscribe, controller.getState) });
  const page = await mount(React.createElement(Live));
  const fold = () => text(page.find('.rail-finished > summary')?.outerHTML ?? '');
  const marked = (goal: string) => page.has(`.rail-row[title="${goal}"] .rail-dot.new`);
  const emails = 'Ship the onboarding emails in three languages';
  try {
    assert.equal(fold(), 'Finished (4)', 'tasks that ended before launch are not new');
    ended.set('task:emails', 'completed');
    ended.set('task:notes', 'stopped');
    ended.set('task:launch', 'completed');
    await act(() => controller.refresh());
    assert.equal(fold(), 'Finished (7) · 2 new', 'the fold says how many are new');
    assert.ok(page.has('details.rail-finished[open]'), 'open, since the open task is in it');
    assert.ok(marked(emails), 'ended after launch: new');
    assert.ok(marked('Compare the top five note apps on pricing and sync'), 'a stop is an end too');
    assert.equal(marked('Rewrite the pricing page FAQ'), false, 'ended before launch');
    assert.equal(marked('Design and validate the launch brief'), false, 'ended while open on screen');
    assert.equal(page.has(`.rail-row[title="${emails}"] .rail-dot.attention`), false, 'not the attention dot');

    await page.click(page.find('.rail-row .rail-title', emails)!.parentElement!);
    for (let tries = 0; tries < 40 && controller.getState().busy; tries += 1) await settle();
    assert.equal(marked(emails), false, 'opened, it is no longer new');
    assert.equal(fold(), 'Finished (7) · 1 new');
    await act(() => controller.refresh());
    assert.equal(marked(emails), false, 'and a later read does not mark it again');
  } finally { await page.unmount(); }
});

/**
 * The example world on the shell, each task's read answering that task (the webinar is the planner-question scene),
 * with `refuse` naming commands main turns down and `hold` keeping a command on its way until what it returns settles.
 */
async function draftsWorld(refuse: ReadonlySet<string> = new Set(),
  hold: (command: string) => Promise<void> | undefined = () => undefined) {
  const world = createVisualFixture('?fixture=running').api;
  const webinar = createVisualFixture('?fixture=planner-question').api;
  const controller = createDesktopAppController({ ...world,
    read: ((request: AnyReadEnvelope) => (request.read === 'task' && request.params.taskId === 'task:webinar'
      ? webinar : world).read(request as never)) as typeof world.read,
    command: (async (request: { command: string }) => {
      if (refuse.has(request.command)) throw new Error('The coordinator refused the command.');
      await hold(request.command);
      return world.command(request as never);
    }) as typeof world.command });
  await controller.start();
  const page = await mount(React.createElement(() => React.createElement(AppShell, { app: controller,
    state: React.useSyncExternalStore(controller.subscribe, controller.getState) })));
  const idle = async () => {
    for (let tries = 0; tries < 40 && controller.getState().busy; tries += 1) await settle();
  };
  return {
    controller, page, idle,
    value: (selector: string) => (page.find(selector) as unknown as { value: string } | undefined)?.value,
    async open(goal: string) {
      await page.click(page.find('.rail-row .rail-title', goal)!.parentElement!);
      for (let tries = 0; tries < 40 && controller.getState().task?.goal !== goal; tries += 1) await settle();
      await idle();
    },
  };
}
const COMPOSER = 'textarea[data-composer]';
const GOAL = 'textarea[aria-label=Goal]';
const BRIEF = 'Design and validate the launch brief';

test('unsent text outlives going elsewhere and back: the composer\'s by its task, the New task goal by its workspace; '
  + 'a send or a start takes it away', async () => {
  const { controller, page, value, open, idle } = await draftsWorld();
  try {
    await page.type(page.find(COMPOSER)!, 'Cite the March figures');
    await page.click(page.find('.rail-foot button', 'Settings')!);
    await open(BRIEF);
    assert.equal(value(COMPOSER), 'Cite the March figures', 'back from Settings, the composer keeps its text');
    await open('Plan the Studio launch webinar');
    assert.equal(value(COMPOSER), '', 'another task\'s composer holds its own');
    await open(BRIEF);
    assert.equal(value(COMPOSER), 'Cite the March figures', 'and this task\'s is still there');

    await page.click(page.find('.rail-new-task')!);
    await page.type(page.find(GOAL)!, 'Write a one-page launch FAQ');
    await page.click(page.find('.rail-foot button', 'Accounts1')!);
    await page.click(page.find('.rail-new-task')!);
    assert.equal(value(GOAL), 'Write a one-page launch FAQ', 'back from Accounts, New task keeps its goal');
    await page.click(page.find('button', 'Start task')!);
    await idle();
    assert.equal(controller.getState().task?.taskId, 'task:launch', 'the started task opens');
    await page.click(page.find('.rail-new-task')!);
    assert.equal(value(GOAL), '', 'the task it started took the goal away');

    await open(BRIEF);
    await page.key(page.find(COMPOSER)!, 'Enter');
    await idle();
    assert.equal(value(COMPOSER), '', 'sent, the text is gone');
    await page.click(page.find('.rail-foot button', 'Settings')!);
    await open(BRIEF);
    assert.equal(value(COMPOSER), '', 'and stays gone');
  } finally { await page.unmount(); }
});

test('an instruction or goal the coordinator refuses stays where it was typed, there when you come back', async () => {
  const { page, value, open, idle } = await draftsWorld(new Set(['add_instruction', 'create_task']));
  try {
    await page.type(page.find(COMPOSER)!, 'Keep the tone plain');
    await page.key(page.find(COMPOSER)!, 'Enter');
    await idle();
    await page.click(page.find('.rail-foot button', 'Settings')!);
    await open(BRIEF);
    assert.equal(value(COMPOSER), 'Keep the tone plain', 'a refused instruction is kept');
    await page.click(page.find('.rail-new-task')!);
    await page.type(page.find(GOAL)!, 'Draft the launch email');
    await page.click(page.find('button', 'Start task')!);
    await idle();
    await page.click(page.find('.rail-foot button', 'Settings')!);
    await page.click(page.find('.rail-new-task')!);
    assert.equal(value(GOAL), 'Draft the launch email', 'a refused start keeps its goal');
  } finally { await page.unmount(); }
});

test('a send still on its way when you go elsewhere and back takes the text from the composer you come back to once it '
  + 'is taken, while an edit made meanwhile stays', async () => {
  const releases: Array<() => void> = [];
  const { page, value, idle } = await draftsWorld(new Set(), (command) => command === 'add_instruction'
    ? new Promise<void>((resolve) => { releases.push(resolve); }) : undefined);
  const awayAndBack = async () => {
    await page.click(page.find('.rail-foot button', 'Settings')!);
    await page.click(page.find('.rail-row .rail-title', BRIEF)!.parentElement!);
    for (let tries = 0; tries < 40 && !page.has(COMPOSER); tries += 1) await settle();
  };
  try {
    await page.type(page.find(COMPOSER)!, 'Cite the March figures');
    await page.key(page.find(COMPOSER)!, 'Enter');
    await awayAndBack();
    assert.equal(value(COMPOSER), 'Cite the March figures', 'still on its way: the text is there');
    releases.shift()!();
    await idle();
    assert.equal(value(COMPOSER), '', 'taken, it is gone from the composer on screen too');

    await page.type(page.find(COMPOSER)!, 'Keep the tone plain');
    await page.key(page.find(COMPOSER)!, 'Enter');
    await awayAndBack();
    await page.type(page.find(COMPOSER)!, 'Keep the tone plain and short');
    releases.shift()!();
    await idle();
    assert.equal(value(COMPOSER), 'Keep the tone plain and short', 'an edit made while it was on its way stays');
  } finally { await page.unmount(); }
});
