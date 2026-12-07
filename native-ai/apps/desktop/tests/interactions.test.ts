import assert from 'node:assert/strict';
import test from 'node:test';
import React, { useRef, useState } from 'react';

import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { activeElement, isFocused, mount, settle, text } from './dom.ts';
import { importView } from './tsx-views.ts';
import { TaskScreen } from './task-screen.ts';

type View<P> = (props: P) => React.JSX.Element | null;

/** A controller stand-in that records each call by name and answers it at once. */
function recordingApp(): { app: ViewProps['app']; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]);
    return Promise.resolve();
  } }) as ViewProps['app'];
  return { app, calls };
}
const called = (calls: Array<[string, unknown[]]>, name: string) => calls.filter(([method]) => method === name);

async function fixtureState(fixture: string): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}

const { TaskControls } = await importView<{ TaskControls: View<ViewProps> }>(
  '../renderer/views/task/task-controls.tsx');
const { Panel } = await importView<{ Panel: View<{
  title: string; onClose(): void; opener?: React.RefObject<HTMLElement | null>; children?: React.ReactNode;
}> }>('../renderer/components/panel.tsx');
const { ConfirmDialog } = await importView<{ ConfirmDialog: View<{
  title: string; body: string; confirmLabel: string; onConfirm(): void; onCancel(): void;
}> }>('../renderer/components/confirm-dialog.tsx');
const { Hint } = await importView<{ Hint: View<{ text: string; children?: React.ReactNode }> }>(
  '../renderer/components/hint.tsx');
const { TechnicalDetails, TechnicalDetailsOpen, ChangeTechnicalDetails } = await importView<{
  TechnicalDetails: View<{ rows: Array<[string, string]> }>; TechnicalDetailsOpen: React.Context<boolean>;
  ChangeTechnicalDetails: React.Context<((show: boolean) => void) | undefined>;
}>('../renderer/components/technical-details.tsx');
const { RemoteApp } = await importView<{ RemoteApp: View<{ transport: unknown; api: unknown }> }>(
  '../renderer/remote/remote-app.tsx');

test('Stop task… asks first; its dialog keeps Tab inside, closes on Escape and gives focus back to ⋯', async () => {
  const state = await fixtureState('team');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskControls, { app, state }));
  try {
    const trigger = page.find('.task-controls .overflow-trigger')!;
    await page.click(trigger);
    assert.ok(isFocused(page.find('[role=menuitem]', 'Stop task…')), 'the open menu takes focus');
    await page.click(page.find('[role=menuitem]', 'Stop task…')!);
    assert.ok(page.has('.confirm-dialog[role=dialog][aria-modal=true]'), 'Stop task… opens a dialog');
    const dialog = page.find('.confirm-dialog[role=dialog][aria-modal=true]')!;
    assert.match(dialog.textContent ?? '', /will be asked to stop/);
    assert.deepEqual(called(calls, 'stopTask'), [], 'nothing stops before the owner confirms');
    // Its close button comes first, Stop task last.
    const buttons = [...dialog.querySelectorAll('button')];
    const [first, stop] = [buttons[0]!, buttons.at(-1)!];
    assert.ok(dialog.contains(activeElement()), 'the dialog takes focus');
    await page.focus(stop);
    await page.key(stop, 'Tab');
    assert.ok(isFocused(first), 'Tab from the last button wraps to the first');
    await page.key(first, 'Tab', { shiftKey: true });
    assert.ok(isFocused(stop), 'Shift+Tab from the first wraps to the last');
    await page.key(stop, 'Escape');
    assert.equal(page.has('.confirm-dialog'), false, 'Escape closes the dialog');
    assert.ok(isFocused(trigger), 'focus returns to the ⋯ button');
    assert.deepEqual(called(calls, 'stopTask'), [], 'Escape stops nothing');

    await page.click(trigger);
    await page.click(page.find('[role=menuitem]', 'Stop task…')!);
    await page.click(page.find('.confirm-dialog button', 'Stop task')!);
    assert.equal(called(calls, 'stopTask').length, 1, 'confirming stops the task once');
  } finally {
    await page.unmount();
  }
});

test('a confirmation is a dialog like the others: its title in the dialog head beside a close button that cancels, '
  + 'and focus on its safe choice, never on that button', async () => {
  const cancelled: string[] = [];
  const page = await mount(React.createElement(ConfirmDialog, { title: 'Stop this task?',
    body: 'Codex will be asked to stop.', confirmLabel: 'Stop task', onConfirm: () => undefined,
    onCancel: () => { cancelled.push('cancel'); } }));
  try {
    assert.ok(page.has('.dialog.confirm-dialog .dialog-heading h2', 'Stop this task?'), 'the one dialog frame');
    assert.ok(isFocused(page.find('.confirm-dialog button', 'Cancel')), 'focus opens on Cancel');
    await page.click(page.find('.confirm-dialog button[aria-label="Close Stop this task?"]')!);
    assert.deepEqual(cancelled, ['cancel']);
  } finally { await page.unmount(); }
});

function PanelHarness(): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return React.createElement(React.Fragment, null,
    React.createElement('button', { className: 'opener', onClick: () => setOpen(true), ref: opener, type: 'button' },
      'Show details'),
    React.createElement('button', { className: 'elsewhere', type: 'button' }, 'Elsewhere'),
    open && React.createElement(Panel, { title: 'Codex', onClose: () => setOpen(false), opener },
      React.createElement('button', { type: 'button' }, 'Open in Codex')));
}

test('a panel takes focus, keeps Tab inside, closes on Escape and returns focus to what opened it', async () => {
  const page = await mount(React.createElement(PanelHarness));
  try {
    const opener = page.find('button.opener')!;
    // A click need not focus the button it lands on (Safari's does not), so focus is elsewhere when the panel opens.
    await page.focus(page.find('button.elsewhere')!);
    await page.click(opener);
    const panel = page.find('[role=dialog][aria-modal=true]')!;
    assert.ok(panel.contains(activeElement()), 'the panel takes focus');
    const [close, inside] = [...panel.querySelectorAll('button')];
    await page.focus(inside!);
    await page.key(inside!, 'Tab');
    assert.ok(isFocused(close), 'Tab stays inside the panel');
    await page.key(activeElement(), 'Escape');
    assert.equal(page.has('[role=dialog]'), false, 'Escape closes the panel');
    assert.ok(isFocused(opener), 'focus returns to the opener, not to what held focus before');
  } finally {
    await page.unmount();
  }
});

test('a hint shows on keyboard focus, and hides on Escape and on blur', async () => {
  const page = await mount(React.createElement(Hint, { text: 'Reported by the app' }, 'Out of date'));
  try {
    const hint = page.find('.hint')!;
    assert.equal(page.has('.hint [role=tooltip]'), false, 'hidden at rest');
    await page.focus(hint);
    assert.equal(text(page.find('.hint [role=tooltip]')), 'Reported by the app', 'shown on focus');
    assert.equal(hint.getAttribute('aria-describedby'), page.find('.hint [role=tooltip]')?.id);
    await page.key(hint, 'Escape');
    assert.equal(page.has('.hint [role=tooltip]'), false, 'Escape hides it');
    await page.blur(hint);
    await page.focus(hint);
    await page.blur(hint);
    assert.equal(page.has('.hint [role=tooltip]'), false, 'blur hides it');
  } finally {
    await page.unmount();
  }
});

test('Review › moves focus to the decision the state line names', async () => {
  const state = await fixtureState('dispatch');
  const { app } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state }));
  try {
    const decision = 'section[aria-label=Team] .dispatch-band [data-approval-primary]';
    assert.ok(page.has(decision, 'Allow once'), 'the planner asks before it sends a step');
    const allow = page.find(decision, 'Allow once');
    await page.click(page.find('.state-link', 'Review ›')!);
    assert.ok(isFocused(allow), 'Review › focuses Allow once');
  } finally {
    await page.unmount();
  }
});

/** Opens the task with this goal from the phone's task list. */
async function openOnPhone(page: Awaited<ReturnType<typeof mount>>, goal: string): Promise<void> {
  for (let tries = 0; tries < 20 && !page.has('.remote-task-row'); tries += 1) await settle();
  const row = [...page.root.querySelectorAll('.remote-task-row')]
    .find((candidate) => (candidate.textContent ?? '').startsWith(goal));
  await page.click(row as Parameters<typeof page.click>[0]);
  for (let tries = 0; tries < 20 && !page.has('.remote-task'); tries += 1) await settle();
}

test('on the phone the state line links nowhere: the decision and the reply box are on screen already', async () => {
  const transport = {
    session: async () => ({ deviceId: 'device:phone' }), pair: async () => undefined,
    onUnpaired: () => () => undefined, onReconnect: () => () => undefined, onRefused: () => () => undefined,
  };
  for (const [fixture, goal, shown] of [
    ['dispatch', 'Add inline validation to the signup form', '.team-roster [data-approval-primary]'],
    ['planner-question', 'Plan the Studio launch webinar', '.remote-dock textarea[aria-label="Answer the planner"]'],
  ] as const) {
    const page = await mount(React.createElement(RemoteApp, {
      transport, api: createVisualFixture(`?fixture=${fixture}`).api }));
    try {
      await openOnPhone(page, goal);
      assert.equal(page.has('.remote-task .state-link'), false, `no Review › or Answer › on ${goal}`);
      assert.ok(page.has(shown), 'what it would name is on the screen already');
    } finally {
      await page.unmount();
    }
  }
});

function DetailsHarness(): React.JSX.Element {
  const [show, setShow] = useState(false);
  return React.createElement(TechnicalDetailsOpen.Provider, { value: show },
    React.createElement(ChangeTechnicalDetails.Provider, { value: setShow },
      React.createElement('button', { className: 'show', onClick: () => setShow(true), type: 'button' }, 'Show'),
      React.createElement('button', { className: 'hide', onClick: () => setShow(false), type: 'button' }, 'Hide'),
      React.createElement(TechnicalDetails, { rows: [['Target', 'openai/chat/gpt-6#high']] })));
}

test('technical details already on screen open and close as Show technical details changes', async () => {
  const page = await mount(React.createElement(DetailsHarness));
  try {
    const details = () => page.find('details.technical-details')!;
    assert.equal(details().hasAttribute('open'), false, 'closed while the setting is off');
    await page.click(page.find('button.show')!);
    assert.equal(details().hasAttribute('open'), true, 'turning the setting on opens the details already drawn');
    assert.match(details().textContent ?? '', /openai\/chat\/gpt-6#high/, 'and draws what they hold');
    await page.click(page.find('button.hide')!);
    assert.equal(details().hasAttribute('open'), false, 'turning it off closes them again');
  } finally {
    await page.unmount();
  }
});

test('the stage names a stale input on its card, and no line or file carries a hash', async () => {
  const state = await fixtureState('team');
  const { app } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state }));
  try {
    const shown = page.find('section[aria-label=Team]')?.textContent ?? '';
    assert.match(shown, /Working from an older launch-brief\.md/, 'the stale input is named on the card');
    assert.doesNotMatch(shown, /[0-9a-f]{4}…[0-9a-f]{4}/, 'no hash on a line, a chip or a card');
  } finally {
    await page.unmount();
  }
});
