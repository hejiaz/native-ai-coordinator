import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { createDispatchCore } from '../main/ipc/dispatch-core.ts';
import { createUtilityServiceFacade, runtimeUnavailable } from '../main/ipc/utility-client.ts';
import { privilegedFacade } from './privileged-test-support.ts';

import { accountGroupParticipation, accountRows } from '../renderer/accounts-model.ts';
import { launchView } from '../renderer/app-shell-model.ts';
import { createDesktopAppController, type DesktopAppController, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { mount, settle, text } from './dom.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';
import { importView } from './tsx-views.ts';
import { TEST_ROOTS } from './canonical-fixtures.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');
const { CoordinatorUnreachable } = await importView<{ CoordinatorUnreachable: View<ViewProps> }>(
  '../renderer/launch-states.tsx');
const { TechnicalDetailsOpen } = await importView<{ TechnicalDetailsOpen: React.Context<boolean> }>(
  '../renderer/components/technical-details.tsx');

/** The app as launch opens a fixture, with each call to a named controller method recorded and then made. */
async function launched(fixture: string, recorded: readonly string[] = [], start = true) {
  const { api, initialView } = createVisualFixture(`?fixture=${fixture}`);
  const controller = createDesktopAppController(api);
  controller.selectView(initialView);
  if (start) await controller.start();
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy(controller, { get: (target, name) => recorded.includes(String(name))
    ? (...args: unknown[]) => { calls.push([String(name), args]); return Promise.resolve(); }
    : Reflect.get(target, name) }) as DesktopAppController;
  return { controller, app, calls };
}

/** Mounts the shell so it follows the controller's state, as the app does. */
async function live(controller: DesktopAppController, app: DesktopAppController = controller) {
  return mount(React.createElement(function Live() {
    const state = React.useSyncExternalStore(controller.subscribe, controller.getState);
    return React.createElement(AppShell, { app, state });
  }));
}

const names = (calls: Array<[string, unknown[]]>) => calls.map(([name]) => name);

test('launch gets started until a folder and an account exist, and otherwise opens a task', () => {
  const bootstrap = { revision: 1, workspaceId: 'workspace:one', workspaces: [], tasks: [], sessions: [] };
  const account = { revision: 1, targets: [], subscriptionAccounts: [], connections: [{ connectionId: 'account:one', revision: 1,
    providerId: 'openai', method: 'browser' as const, modes: [], label: 'ChatGPT browser', accountName: 'owner@example.com',
    status: 'not_connected' as const, billing: 'subscription', checkedAt: null }] };
  assert.equal(launchView({ bootstrap, connections: account }), 'task');
  assert.equal(launchView({ bootstrap, connections: { ...account, connections: [] } }), 'get_started');
  assert.equal(launchView({ bootstrap: { ...bootstrap, workspaceId: undefined }, connections: account }),
    'get_started');
});

test('the first-run fixture, with no folder and no task, opens where launch would: getting started', async () => {
  const { controller } = await launched('empty');
  assert.equal(launchView(controller.getState()), 'get_started');
  assert.equal(controller.getState().view, 'get_started');
});

test('a rail with no folder draws no workspace letter and offers to choose one', async () => {
  const { controller } = await launched('accounts-no-workspace');
  const page = await live(controller);
  try {
    assert.equal(page.has('.rail-workspace .workspace-mark[data-letter]'), false, 'no letter from a placeholder');
    assert.equal(text(page.find('.rail-workspace .workspace-name')), 'Choose a folder');
  } finally { await page.unmount(); }
});

test('getting started has no rail and starts with the folder: Choose a folder…, or a temporary one', async () => {
  const { controller, app, calls } = await launched('get-started', ['chooseWorkspace', 'createTemporaryWorkspace']);
  assert.equal(controller.getState().view, 'get_started');
  const page = await live(controller, app);
  try {
    assert.equal(page.has('aside.rail'), false, 'no rail while nothing is set up');
    assert.ok(page.has('h1', 'Get started'));
    assert.ok(page.has('.step.current h2', 'Choose the folder the team works in'));
    assert.ok(page.has('.step.later h2', 'Connect your accounts'));
    assert.ok(page.has('.step.later h2', 'Set up the planner'));
    assert.ok(page.has('.step.later h2', 'Start your first task'));
    await page.click(page.find('.step.current button', 'Choose a folder…')!);
    await page.click(page.find('.step.current button', 'Use a temporary folder')!);
    assert.deepEqual(names(calls), ['chooseWorkspace', 'createTemporaryWorkspace']);
  } finally { await page.unmount(); }
});

test('the startup guides through planner setup before the first task: step 3 is Set up the planner, and the accounts '
  + 'Continue goes to the planner settings, not straight to a new task', async () => {
  const { controller, app, calls } = await launched('get-started-accounts', ['checkConnection', 'selectView',
    'useAllAccounts']);
  await controller.connectDetectedAccounts();
  const page = await live(controller, app);
  try {
    assert.ok(page.has('.step.later h2', 'Set up the planner'),
      'step 3 tells the owner to set up the planner before starting a task');
    assert.ok(page.has('.step.later h2', 'Start your first task'),
      'starting a task is a later step, after the planner is set up');
    await page.click(page.find('.step.current button', 'Turn on all accounts')!);
    await page.click(page.find('.step.current button', 'Continue')!);
    assert.deepEqual(names(calls).filter((name) => name === 'selectView'), ['selectView'],
      'Continue goes to the planner settings');
    assert.deepEqual(calls.find(([name]) => name === 'selectView'), ['selectView', ['planner']],
      'the view is the planner settings page');
    assert.equal(names(calls).includes('newTask'), false,
      'Continue does not start a new task; the planner must be set up first');
  } finally { await page.unmount(); }
});

/** A coordinator with no folder and no account yet, whose folder picker fails once when `failFirstPick`. */
function firstRun(failFirstPick = false): DesktopAppController {
  let picks = 0;
  let workspace: string | undefined;
  const api = fakeApi(async (request) => {
    switch (request.command) {
      case 'pick_workspace':
        if (failFirstPick && ++picks === 1) throw new Error('The folder picker did not open.');
        return { selectionToken: 'token', displayName: 'Studio launch' };
      case 'select_workspace': workspace = 'Studio launch'; return { workspaceId: 'workspace:one' };
      case 'create_temporary_workspace': workspace = 'Temporary folder'; return { workspaceId: 'workspace:one' };
      case 'begin_connection':
        return { status: 'blocked', detail: 'Sign in on the page that opened, then choose Check for new accounts.' };
      default: return {};
    }
  }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 1, tasks: [], sessions: [],
      ...workspace ? { workspaceId: 'workspace:one' } : {},
      workspaces: workspace ? [{ workspaceId: 'workspace:one', displayName: workspace }] : [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    return emptyRead(request);
  });
  return createDesktopAppController(api, sequentialIds());
}

test('choosing the folder moves getting started on to its accounts step, with no rail', async () => {
  for (const choice of ['Choose a folder…', 'Use a temporary folder']) {
    const controller = firstRun();
    await controller.start();
    const page = await live(controller);
    try {
      await page.click(page.find('.step.current button', choice)!);
      assert.equal(controller.getState().view, 'get_started', `${choice} is step 1 of 3`);
      assert.equal(page.has('aside.rail'), false);
      assert.ok(page.has('.step.done h2 b'), 'the folder chosen, with Change');
      assert.ok(page.has('.step.current h2', 'Connect your first account'));
    } finally { await page.unmount(); }
  }
});

test('getting started says what went wrong, and what to do after a sign-in page opens', async () => {
  const controller = firstRun(true);
  await controller.start();
  const page = await live(controller);
  try {
    await page.click(page.find('.step.current button', 'Choose a folder…')!);
    assert.equal(text(page.find('[role=alert]')), 'The folder picker did not open.');
    await page.click(page.find('.step.current button', 'Choose a folder…')!);
    assert.equal(page.has('[role=alert]'), false, 'the failure goes once the folder is chosen');
    await act(async () => { await controller.beginConnection('openai', 'browser').catch(() => undefined); });
    assert.equal(text(page.find('[aria-live=polite]')),
      'Sign in on the page that opened, then choose Check for new accounts.');
  } finally { await page.unmount(); }
});

test('a folder that holds the app\'s own data is refused at step 1, saying only why, through main and the coordinator',
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'native-ai-get-started-home-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const userDataDir = join(home, '.config', 'app');
    await mkdir(userDataDir, { recursive: true });
    const utility = await createDesktopCoordinatorRuntime(userDataDir);
    t.after(() => utility.close());
    const main = privilegedFacade({ ...utility.facade, internal: utility.internal,
      subscribe: utility.subscribe }, {
      chooseDirectory: async () => home, revealFile: async () => {}, openFile: async () => {},
    });
    // Main hands each command's failure to the window, as Electron words it.
    const api = fakeApi((request) => main.command(request).catch((error: unknown) => {
      throw new Error(`Error invoking remote method 'native-ai:command': ${String(error)}`);
    }), async (request) => request.read === 'bootstrap' ? utility.facade.read(request)
      : request.read === 'policy' ? { revision: 0, policyJson: '' } : emptyRead(request));
    const controller = createDesktopAppController(api, sequentialIds());
    await controller.start();
    const page = await live(controller);
    try {
      await page.click(page.find('.step.current button', 'Choose a folder…')!);
      // The choice goes through the real coordinator, which takes as long as the host's load makes it.
      for (const deadline = Date.now() + 10_000; controller.getState().busy && Date.now() < deadline;) await settle();
      await settle();
      assert.equal(text(page.find('[role=alert]')),
        'This folder contains Native AI\'s own data; choose a narrower folder.', 'the refusal alone, without Electron\'s words');
      assert.ok(page.has('.step.current h2', 'Choose the folder the team works in'), 'still at step 1');
      assert.deepEqual((await utility.facade.read({ requestId: 'request:after', read: 'bootstrap', params: {} }))
        .workspaces, []);
    } finally { await page.unmount(); }
  });

test('with a folder and no account found, step 2 opens the ways to sign in and checks again', async () => {
  const { controller, app, calls } = await launched('get-started-none', ['connectDetectedAccounts',
    'beginConnection', 'chooseWorkspace']);
  const page = await live(controller, app);
  try {
    assert.ok(page.has('.step.done h2', 'Folder Studio launch Change'), 'the folder chosen, with Change');
    assert.ok(page.has('.step.current h2', 'Connect your first account'));
    assert.match(text(page.find('.step.current')),
      /No signed-in accounts were found\. Sign in on the provider's own page or app, then check again\./);
    assert.ok(page.has('.sign-in-methods button', 'Codex app'), 'an official client signs in in its own app');
    assert.ok(page.has('.sign-in-methods button', 'Claude Code client'));
    assert.match(text(page.find('.step.current')), /This app never sees your password\./);
    await page.click(page.find('.sign-in-methods button', 'Codex app')!);
    await page.click(page.find('.step.current button', 'Check again')!);
    await page.click(page.find('.step.done button', 'Change')!);
    assert.deepEqual(calls, [['beginConnection', ['openai', 'official_client']], ['connectDetectedAccounts', []],
      ['chooseWorkspace', []]]);
  } finally { await page.unmount(); }
});

test('with an account found, step 2 lists it with Check again, the extension\'s state, what is not installed and '
  + 'the terms, turns every account on in one press, then continues to the planner settings', async () => {
  const { controller, app, calls } = await launched('get-started-accounts', ['checkConnection', 'selectView',
    'useAllAccounts']);
  await controller.connectDetectedAccounts();
  const page = await live(controller, app);
  try {
    const step = () => text(page.find('.step.current'));
    assert.ok(page.has('.step.current h2', 'Connect and turn on your accounts'));
    assert.match(step(), /The team uses an account only once it is on\./);
    assert.equal(page.has('.onboard-body > [aria-live=polite]'), false,
      'what launch\'s detection found is the step itself, not a notice over it');
    assert.match(step(), /The Native AI Coordinator extension is not connected yet\./,
      'the extension strip says what detection found');
    assert.ok(page.has('.step.current .account-row .account-name', 'Codex + Work'));
    assert.match(text(page.find('.step.current .account-row')), /owner@example\.com.*Connected/);
    assert.ok(page.has('.step.current summary', 'Not installed (1) · Claude Code client'),
      'a client that is not installed folds, named');
    assert.match(step(), /2 products' terms conflict with personal automation\. You decide which to use\./);
    await page.click(page.find('.terms-card button', 'Got it')!);
    assert.equal(page.has('.terms-card'), false, 'read once, the terms card goes');
    assert.equal(text(page.find('.step.current .accounts-on')), 'No account is on yet.');
    assert.ok(page.has('.step.current button.primary', 'Turn on all accounts'), 'turning on is the next move');
    await page.click(page.find('.step.current .account-row button', 'Check again')!);
    await page.click(page.find('.step.current button', 'Turn on all accounts')!);
    await page.click(page.find('.step.current button', 'Continue')!);
    assert.deepEqual(calls, [['checkConnection', ['openai-client']],
      ['useAllAccounts', [accountRows(controller.getState()).flatMap(accountGroupParticipation)]],
      ['selectView', ['planner']]]);
  } finally { await page.unmount(); }
});

test('once every account is on, step 2 says so and Continue is the next move', async () => {
  const { controller } = await launched('accounts');
  controller.selectView('get_started');
  const page = await live(controller);
  try {
    assert.equal(text(page.find('.step.current .accounts-on')), 'Every account is on.');
    assert.equal(page.has('.step.current button', 'Turn on all accounts'), false);
    assert.ok(page.has('.step.current button.primary', 'Continue'));
  } finally { await page.unmount(); }
});

test('the ways to sign in mark each app with its product\'s badge, and the terms card reads the terms beside Got it',
  async () => {
    const none = await launched('get-started-none');
    const page = await live(none.controller);
    try {
      const badge = (label: string) => text([...page.root.querySelectorAll('.sign-in-method')]
        .find((tile) => tile.querySelector('.method-open')?.textContent === label)?.querySelector('.monogram'));
      assert.deepEqual([badge('Codex app'), badge('Claude Code client')], ['Cx', 'Cc']);
    } finally { await page.unmount(); }

    const found = await launched('get-started-accounts');
    await found.controller.connectDetectedAccounts();
    const step = await live(found.controller);
    try {
      const read = step.find('.terms-card button', 'Read')!;
      assert.equal(read.getAttribute('aria-expanded'), 'false');
      assert.ok(step.has('.terms-card button', 'Got it'), 'Read sits beside Got it');
      await step.click(read);
      assert.match(text(step.find('.terms-card')), /Claude Cowork .*Conflicts with terms/);
    } finally { await step.unmount(); }
  });

test('while launch reads the coordinator the app shows itself starting, with no progress line', async () => {
  const { controller } = await launched('loading', [], false);
  void controller.start().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const html = renderToStaticMarkup(React.createElement(AppShell, { app: controller, state: controller.getState() }));
  assert.match(html, /role="status"[^>]*>[^<]*Starting…/);
  assert.match(html, /aria-busy="true"/, 'a skeleton of the screen stands in for it');
  assert.doesNotMatch(html, /loading-line|role="progressbar"/);
});

test('an unreachable coordinator is a full state that says nothing is lost and reconnects, its raw error in '
  + 'technical details', async () => {
  const { controller } = await launched('error', [], false);
  await controller.start().catch(() => undefined);
  const calls: string[] = [];
  const app = new Proxy(controller, { get: (target, name) => name === 'start'
    ? () => { calls.push('start'); return Promise.resolve(); } : Reflect.get(target, name) }) as DesktopAppController;
  const page = await live(controller, app);
  try {
    assert.ok(page.has('h1', 'Can\'t reach the coordinator'));
    assert.match(text(page.root), /Nothing is lost; tasks continue when it's back\./);
    assert.equal(page.has('aside.rail'), false);
    assert.equal(page.has('[role=alert]'), false, 'not a banner over an empty screen');
    assert.doesNotMatch(text(page.root), /observation before dispatch/, 'the raw error waits in technical details');
    assert.ok(page.has('details.technical-details summary', 'Technical details'));
    await page.click(page.find('button', 'Reconnect')!);
    assert.deepEqual(calls, ['start']);
  } finally { await page.unmount(); }
  const opened = renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider, { value: true },
    React.createElement(CoordinatorUnreachable, { app, state: controller.getState() })));
  const details = opened.slice(opened.indexOf('technical-details'));
  assert.match(details, /The local coordinator is unavailable\. Reconnect to restore observation before dispatch\./);
});

/**
 * A launch over a database an earlier build wrote, as the app's own chain delivers it: the coordinator refuses the
 * file, the utility reports why, and main hands each read's failure to the window, as Electron words it.
 */
async function launchedOverEarlierBuild(t: test.TestContext): Promise<DesktopAppController> {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-earlier-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const earlier = new DatabaseSync(join(root, 'coordinator.sqlite'));
  earlier.exec('CREATE TABLE tasks (task_id TEXT PRIMARY KEY)');
  earlier.close();
  const refusal: unknown = await CoordinatorDatabase.open({ userDataDir: root }).then(
    (database) => { database.close(); throw new Error('an earlier build\'s database opened'); }, (error) => error);
  let deliver: (message: unknown) => void = () => {};
  const child = { on: (_event: string, listener: typeof deliver) => { deliver = listener; }, once: () => child,
    postMessage: () => {} };
  const utility = createUtilityServiceFacade(child as never);
  deliver(runtimeUnavailable(refusal));
  // Main's facade hands each read to the utility; only reads are sent here.
  const window = createDispatchCore({ read: (request) => utility.read(request as never) as never,
    command: async () => { throw new Error('no command'); } }, TEST_ROOTS);
  const failed = async (request: unknown) => {
    const reason = await window.dispatchRead(request).then(() => 'answered', (error: Error) => String(error));
    throw new Error(`Error invoking remote method 'native-ai:read': ${reason}`);
  };
  const controller = createDesktopAppController(fakeApi(failed, failed));
  await controller.start().catch(() => undefined);
  return controller;
}

// The refused runtime stays refused until the app starts again, so the state says that moving the file needs a reopen.
test('a database from another build is a full state that says so, that the file was left unmodified and that the '
  + 'app starts fresh once reopened, with no promise that tasks continue and no Reconnect', async (t) => {
  const controller = await launchedOverEarlierBuild(t);
  const page = await live(controller);
  try {
    const shown = text(page.root);
    assert.equal(page.has('h1', 'Can\'t reach the coordinator'), false, shown);
    assert.match(shown, /from another build/);
    assert.match(shown, /left unmodified/);
    assert.match(shown, /Move it aside, then quit and reopen the app to start fresh\./);
    assert.doesNotMatch(shown, /tasks continue when it's back/);
    assert.equal(page.has('button', 'Reconnect'), false);
    assert.equal(page.has('aside.rail'), false);
    assert.ok(page.has('details.technical-details summary', 'Technical details'));
  } finally { await page.unmount(); }
  const opened = renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider, { value: true },
    React.createElement(CoordinatorUnreachable, { app: controller, state: controller.getState() })));
  assert.match(opened, /<dd>The coordinator database is from another build/,
    'what the app saw is the coordinator\'s own words, without Electron\'s');
});
