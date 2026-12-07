import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ApprovalChoice } from '@native-ai/shared/browser';

import type { ApprovalSummary } from '../shared/contracts.ts';
import { createDesktopAppController, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { DESKTOP_VIEW_IDS } from '../renderer/navigation.ts';
import { isFocused, mount, settle, text } from './dom.ts';
import { openDetails } from './task-screen.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');
const { ApprovalsList } = await importView<{ ApprovalsList: View<{
  approvals: readonly ApprovalSummary[]; goals: ReadonlyMap<string, string>; busy: boolean;
  onDecide(approvalId: string, choice: ApprovalChoice): void;
}> }>('../renderer/components/approvals-list.tsx');
const { SETTINGS_VIEWS } = await importView<{ SETTINGS_VIEWS: readonly string[] }>(
  '../renderer/views/settings/settings-sections.tsx');

/** A controller stand-in that records each call by name and answers it at once. */
function recordingApp(): { app: ViewProps['app']; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]);
    return Promise.resolve();
  } }) as ViewProps['app'];
  return { app, calls };
}

async function fixtureState(fixture: string) {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}

test('n decisions › in the rail opens the Approvals panel: every pending approval of the workspace\'s tasks, each '
  + 'naming who asks and in which task, then the earlier decisions folded', async () => {
  const state = await fixtureState('running');
  const { app } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state }));
  try {
    const link = page.find('.rail-decisions')!;
    assert.equal(text(link), '1 decision ›');
    await page.click(link);
    assert.ok(page.has('aside.approvals-panel'), 'the link opens the Approvals panel');
    const panel = page.find('aside.approvals-panel');
    assert.equal(text(panel?.querySelector('.panel-title')), 'Approvals');
    assert.equal(panel?.querySelectorAll('.approval-full').length, 1, 'the one waiting, as the rail counts it');
    const shown = text(panel);
    for (const words of ['Add inline validation to the email and password fields',
      'Add inline validation to the signup form']) {
      assert.ok(shown.includes(words), `the panel says ${words}: ${shown}`);
    }
    assert.match(shown, /Ch Planner · Add inline validation to the signup form/,
      'the planner\'s step, with the planner\'s monogram before its word');
    assert.doesNotMatch(shown, /\basks\b/, 'who asks is named, never an account that seems to ask');
    assert.equal(panel?.querySelectorAll('[data-approval-primary]').length, 1);
    assert.match(shown, /Earlier decisions \(1\)/);
    assert.ok(!shown.includes('Translate the onboarding emails'), 'the earlier decisions stay folded');
    assert.ok(page.has('.rail-decisions[aria-expanded=true]'), 'the link says its panel is open');
    await page.key(panel!, 'Escape');
    await settle();
    assert.equal(page.has('aside.approvals-panel'), false, 'Escape closes it');
    assert.ok(isFocused(page.find('.rail-decisions')), 'and focus goes back to the link');
  } finally {
    await page.unmount();
  }
});

test('the Approvals panel holds the open workspace\'s approvals, as its rail counts them', async () => {
  const state = await fixtureState('running');
  const bootstrap = state.bootstrap!;
  // A second workspace whose task also waits on an approval: the phone lists it, this workspace's panel does not.
  const elsewhere = { ...bootstrap.tasks[0]!, taskId: 'task:other', workspaceId: 'workspace:other',
    goal: 'Other work', attention: [{ kind: 'approval' as const, count: 1 }] };
  const shown = { ...state, bootstrap: { ...bootstrap, tasks: [...bootstrap.tasks, elsewhere],
    workspaces: [...bootstrap.workspaces, { workspaceId: 'workspace:other', displayName: 'Other' }] },
  approvals: { revision: 3, items: [...state.approvals!.items, { ...state.approvals!.items[0]!,
    approvalId: 'approval:other', taskId: 'task:other', summary: 'Save the other brief' }] } };
  const page = await mount(React.createElement(AppShell, { app: recordingApp().app, state: shown }));
  try {
    assert.equal(text(page.find('.rail-decisions')), '1 decision ›');
    await page.click(page.find('.rail-decisions')!);
    assert.equal(page.root.querySelectorAll('aside.approvals-panel .approval-full').length, 1);
    assert.equal(text(page.find('aside.approvals-panel')).includes('Save the other brief'), false);
  } finally {
    await page.unmount();
  }
});

test('a decision in the Approvals panel goes to its own approval, whichever task is open', async () => {
  const state = await fixtureState('running');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(AppShell, { app, state }));
  try {
    await page.click(page.find('.rail-decisions')!);
    const signup = [...page.root.querySelectorAll('aside.approvals-panel .approval-full')]
      .find((card) => (card.textContent ?? '').includes('Add inline validation to the signup form'))!;
    await page.click(signup.querySelector('[data-approval-primary]')!);
    assert.deepEqual(calls.filter(([name]) => name === 'decideApproval'),
      [['decideApproval', ['dispatch-approval:signup', 'allow_once']]]);
  } finally {
    await page.unmount();
  }
});

test('opening a seat closes the Approvals panel, and opening Approvals closes the seat: one panel at a time',
  async () => {
    const state = await fixtureState('running');
    const { app } = recordingApp();
    const page = await mount(React.createElement(AppShell, { app, state }));
    try {
      await page.click(page.find('.rail-decisions')!);
      await openDetails(page);
      const codex = [...page.root.querySelectorAll('.seat-open')]
        .find((button) => button.querySelector('.seat-name')?.textContent === 'Codex')!;
      await page.click(codex as Parameters<typeof page.click>[0]);
      assert.equal(page.has('aside.approvals-panel'), false, 'the seat\'s panel takes the place');
      assert.equal(page.root.querySelectorAll('aside.side-panel').length, 1);
      await page.click(page.find('.rail-decisions')!);
      assert.ok(page.has('aside.approvals-panel'));
      assert.equal(page.root.querySelectorAll('aside.side-panel').length, 1, 'and Approvals takes it back');
    } finally {
      await page.unmount();
    }
  });

test('Settings has no Approvals page: decisions live on the seat, in the state line and in the Approvals panel', () => {
  assert.equal((DESKTOP_VIEW_IDS as readonly string[]).includes('approvals'), false);
  assert.equal(SETTINGS_VIEWS.includes('approvals'), false);
  const none = renderToStaticMarkup(React.createElement(ApprovalsList, { approvals: [], goals: new Map(), busy: false,
    onDecide: () => undefined }));
  assert.match(text({ innerHTML: none }), /Nothing needs a decision\./);
});
