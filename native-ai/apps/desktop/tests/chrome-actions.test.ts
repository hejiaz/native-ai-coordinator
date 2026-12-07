import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';

import type { AnyCommandEnvelope } from '../shared/contracts.ts';
import { accountRows } from '../renderer/accounts-model.ts';
import {
  createDesktopAppController, type DesktopAppController, type DesktopAppState, type ViewProps,
} from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { mount, text } from './dom.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');
const { AccountsView } = await importView<{ AccountsView: View<ViewProps> }>(
  '../renderer/views/accounts/accounts-view.tsx');

const FOLDER = '/Users/owner/Library/Application Support/Native AI Coordinator/extension';
const CAN_DO_BOTH = { revision: 0, canOpen: true, extensionFolder: FOLDER };
const CAN_DO_NEITHER = { revision: 0, canOpen: false };
const STEP_BUTTONS = ['Copy', 'Open Chrome\'s extensions page'];

/** The steps that add the extension to Chrome, each as the owner reads it; none where the page shows none. */
function steps(page: Awaited<ReturnType<typeof mount>>): string[] {
  return page.has('.extension-steps') ? [...page.find('.extension-steps')!.querySelectorAll('li')].map(text) : [];
}

/** The fixture's app after launch, with each call to a named controller method recorded instead of made. */
async function launched(fixture: string, detect: boolean) {
  const { api, initialView } = createVisualFixture(`?fixture=${fixture}`);
  const controller = createDesktopAppController(api);
  controller.selectView(initialView);
  await controller.start();
  if (detect) await controller.connectDetectedAccounts();
  const calls: string[] = [];
  const app = new Proxy(controller, { get: (target, name) => ['openChrome', 'installChromeExtension', 'openChromeExtensions']
    .includes(String(name)) ? () => { calls.push(String(name)); return Promise.resolve(); }
    : Reflect.get(target, name) }) as DesktopAppController;
  return { controller, app, calls };
}

async function shell(app: DesktopAppController, state: DesktopAppState) {
  return mount(React.createElement(AppShell, { app, state }));
}

test('the desktop reads what it can do with Chrome at start; the phone never asks', async () => {
  const reads: string[] = [];
  const read = async (request: Parameters<typeof emptyRead>[0]) => {
    reads.push(request.read);
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [], sessions: [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'chrome') return CAN_DO_BOTH;
    return emptyRead(request);
  };
  const desktop = createDesktopAppController(fakeApi(async () => ({}), read), sequentialIds());
  await desktop.start();
  assert.deepEqual(desktop.getState().chrome, CAN_DO_BOTH);
  reads.length = 0;
  const phone = createDesktopAppController(fakeApi(async () => ({}), read), sequentialIds(), 'remote');
  await phone.start();
  assert.equal(reads.includes('chrome'), false);
});

test('Open Chrome, Copy and the extensions page send their commands, and say what happened or why not', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let answer: unknown = { acceptedRevision: 0 };
  const api = fakeApi(async (request) => { commands.push(request); return answer; }, async (request) => {
    if (request.read === 'bootstrap') return { revision: 0, workspaces: [], tasks: [], sessions: [] };
    if (request.read === 'policy') return { revision: 0, policyJson: '' };
    if (request.read === 'chrome') return CAN_DO_BOTH;
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds());
  await controller.start();

  await controller.openChrome();
  assert.equal(controller.getState().notice, 'Google Chrome opened.');
  await controller.installChromeExtension();
  assert.equal(controller.getState().notice, 'The folder\'s path is copied.');
  await controller.openChromeExtensions();
  // Chrome may not open a chrome:// page another app hands it, so the notice names the page.
  assert.equal(controller.getState().notice, 'Chrome was asked for chrome://extensions.');
  assert.deepEqual(commands.map(({ command, expectedRevision, payload }) => [command, expectedRevision, payload]), [
    ['open_chrome', 0, {}], ['install_chrome_extension', 0, {}], ['open_chrome_extensions', 0, {}],
  ]);

  answer = { status: 'failed', operation: 'open_chrome', detail: 'macOS did not open Google Chrome. Is it installed '
    + 'on this Mac?', retainedRevision: 0 };
  await controller.openChrome();
  assert.equal(controller.getState().notice, 'macOS did not open Google Chrome. Is it installed on this Mac?');
});

test('where the strip says the extension is not connected, Accounts offers Open Chrome and the three steps that add it',
  async () => {
    const { controller, app, calls } = await launched('accounts', true);
    const folder = controller.getState().chrome?.extensionFolder;
    assert.ok(folder, 'the fixture names the folder');
    const page = await mount(React.createElement(AccountsView, { app, state: controller.getState() }));
    try {
      assert.match(text(page.find('.strip')), /The Native AI Coordinator extension is not connected yet\./);
      assert.ok(page.has('.strip button', 'Open Chrome'));
      assert.deepEqual(steps(page), [
        `Copy this path: ${folder} Copy`,
        'Open Chrome\'s extensions page and turn on Developer mode, top right.',
        'Click Load unpacked, press ⌘⇧G, then ⌘V and Return, and click Select.',
      ]);
      assert.equal(/Finder|README/u.test(steps(page).join(' ')), false, 'nothing to read elsewhere, no folder opened');
      await page.click(page.find('.strip button', 'Open Chrome')!);
      await page.click(page.find('.extension-steps button', 'Copy')!);
      await page.click(page.find('.extension-steps button', 'Open Chrome\'s extensions page')!);
      assert.deepEqual(calls, ['openChrome', 'installChromeExtension', 'openChromeExtensions']);
    } finally { await page.unmount(); }
  });

test('Get started offers Open Chrome and the steps in its current step, with an account found and with none',
  async () => {
    for (const fixture of ['get-started-accounts', 'get-started-none']) {
      const { controller, app, calls } = await launched(fixture, true);
      const page = await shell(app, controller.getState());
      try {
        assert.ok(page.has('.step.current .strip button', 'Open Chrome'), fixture);
        assert.equal(steps(page).length, 3, fixture);
        assert.ok(page.has('.step.current .extension-steps button', 'Copy'), fixture);
        await page.click(page.find('.extension-steps button', 'Copy')!);
        assert.deepEqual(calls, ['installChromeExtension'], fixture);
      } finally { await page.unmount(); }
    }
  });

test('a desktop that cannot open Chrome shows the strip\'s text alone, and offers only what it can', async () => {
  const { controller, app } = await launched('accounts', true);
  const draw = async (chrome: DesktopAppState['chrome']) => {
    const page = await mount(React.createElement(AccountsView, { app, state: { ...controller.getState(), chrome } }));
    try {
      return { text: text(page.find('.strip')), buttons: ['Open Chrome', ...STEP_BUTTONS]
        .filter((label) => page.has('button', label)), steps: steps(page).length };
    } finally { await page.unmount(); }
  };
  for (const chrome of [CAN_DO_NEITHER, undefined]) {
    const drawn = await draw(chrome);
    assert.deepEqual(drawn.buttons, [], String(chrome));
    assert.equal(drawn.steps, 0, String(chrome));
    assert.equal(drawn.text,
      'The Native AI Coordinator extension is not connected yet. Open Chrome; detection runs again in a minute.');
  }
  assert.deepEqual((await draw({ ...CAN_DO_NEITHER, canOpen: true })).buttons, ['Open Chrome']);
  assert.deepEqual((await draw({ ...CAN_DO_NEITHER, extensionFolder: FOLDER })).buttons, STEP_BUTTONS);
});

test('while main checks the provider pages, the strip says so in place of the last verdict and offers neither action, '
  + 'and no browser account reads can\'t check', async () => {
  const { controller, app } = await launched('accounts', true);
  const notConnected = controller.getState();
  assert.ok(accountRows(notConnected).some(({ state }) => state === 'cant_check'), 'the last verdict: not connected');
  const state: DesktopAppState = { ...notConnected, detectedAccounts: [{
    method: 'browser', outcome: 'checking', detail: 'Checking the provider pages in Chrome, one at a time.',
  }] };
  const page = await mount(React.createElement(AccountsView, { app, state }));
  try {
    assert.equal(text(page.find('.strip')), 'Checking the provider pages in Chrome, one at a time.');
    assert.equal(page.has('.strip button'), false, 'no Open Chrome');
    assert.deepEqual(steps(page), [], 'and no steps');
  } finally { await page.unmount(); }
  assert.deepEqual(accountRows(state).filter(({ state: shown }) => shown === 'cant_check'), [],
    'each account reads its latest observation while it is being checked');
});

test('the actions belong to a strip that says the extension is not connected, and to no other page', async () => {
  const { controller, app } = await launched('accounts', true);
  const state = controller.getState();
  const partial = await mount(React.createElement(AccountsView, { app, state: { ...state, detectedAccounts: [{
    method: 'browser', outcome: 'partial', detail: 'Some provider pages did not answer: https://claude.ai: no answer',
  }] } }));
  try {
    assert.ok(partial.has('.strip'), 'a strip that says something else');
    assert.equal(partial.has('.strip button'), false, 'offers neither');
    assert.deepEqual(steps(partial), [], 'nor the steps');
  } finally { await partial.unmount(); }
  for (const view of ['task', 'planner', 'general', 'phone', 'data', 'advanced'] as const) {
    const page = await shell(app, { ...state, view });
    try {
      assert.equal(page.has('button', 'Open Chrome'), false, view);
      assert.deepEqual(steps(page), [], view);
    } finally { await page.unmount(); }
  }
});
