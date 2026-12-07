import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createDefaultPolicy } from '@native-ai/policy/policy';

import type { ApprovalSummary, TeamActivity } from '../shared/contracts.ts';
import { disconnectConfirmation, stopTaskConfirmation } from '../renderer/confirmations.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { activityWord } from '../renderer/format.ts';
import { worldApprovals } from '../renderer/development/visual-world-fixture.ts';
import { focusTrapDestination, menuDestination } from '../renderer/focus-trap.ts';
import { policyChanges } from '../renderer/policy-view-model.ts';
import { stateLine, taskWord } from '../renderer/state-line-model.ts';
import {
  pageStorage, readShowTechnicalDetails, writeShowTechnicalDetails,
} from '../renderer/technical-details-preference.ts';
import { liveStage, plannerWord, type StageSeat } from '../renderer/views/task/team-model.ts';
import { importView } from './tsx-views.ts';
import { TaskScreen } from './task-screen.ts';

type View<P> = (props: P) => React.JSX.Element | null;
type Task = NonNullable<DesktopAppState['task']>;
const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/&#x27;/g, '\'').trim();

async function fixtureState(fixture: string): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}

const { Fold } = await importView<{ Fold: View<{ label: string; count?: number; children?: React.ReactNode }> }>(
  '../renderer/components/fold.tsx');
const { TechnicalDetails, TechnicalDetailsOpen } = await importView<{
  TechnicalDetails: View<{ rows: Array<[string, string]> }>; TechnicalDetailsOpen: React.Context<boolean>;
}>('../renderer/components/technical-details.tsx');
const { OverflowMenu } = await importView<{ OverflowMenu: View<{
  label: string; items: Array<{ label: string; onSelect(): void }>;
}> }>('../renderer/components/overflow-menu.tsx');
const { ConfirmDialog } = await importView<{ ConfirmDialog: View<{
  title: string; body: string; confirmLabel: string; onConfirm(): void; onCancel(): void;
}> }>('../renderer/components/confirm-dialog.tsx');
const { Panel } = await importView<{ Panel: View<{ title: string; onClose(): void; children?: React.ReactNode }> }>(
  '../renderer/components/panel.tsx');
const { ApprovalCard } = await importView<{ ApprovalCard: View<{
  approval: Partial<ApprovalSummary> & Pick<ApprovalSummary, 'approvalId' | 'summary'>;
  variant: 'inline' | 'full' | 'history'; busy: boolean; onDecide(): void; taskGoal?: string;
}> }>('../renderer/components/approval-card.tsx');
const { SeatCard, SeatRow } = await importView<{
  SeatCard: View<{ seat: StageSeat; selected: boolean; busy: boolean; onOpen(): void }>;
  SeatRow: View<{ seat: StageSeat; word?: string | undefined }>;
}>('../renderer/components/seat-card.tsx');
const { TeamRoster } = await importView<{ TeamRoster: View<{ task: Task }> }>('../renderer/remote/phone-task.tsx');
const { SaveBar } = await importView<{ SaveBar: View<{
  changes: string[]; saveLabel: string; onSave(): void; onDiscard(): void;
}> }>('../renderer/components/save-bar.tsx');
const { TaskControls } = await importView<{ TaskControls: View<ViewProps> }>(
  '../renderer/views/task/task-controls.tsx');
const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');

test('one fold style draws its content only once opened, with a count where given', () => {
  const closed = renderToStaticMarkup(React.createElement(Fold, { label: 'Earlier decisions', count: 3 },
    React.createElement('p', null, 'hidden until opened')));
  assert.match(closed, /<details class="fold"><summary>Earlier decisions \(3\)<\/summary><\/details>/);
  assert.doesNotMatch(closed, /hidden until opened/);
});

test('technical details are closed by default and open wherever Show technical details is set', async () => {
  const storage = new Map<string, string>();
  const local = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => {
    storage.set(key, value);
  } };
  assert.equal(readShowTechnicalDetails(local), false, 'closed by default');
  writeShowTechnicalDetails(local, true);
  assert.equal(readShowTechnicalDetails(local), true);
  assert.equal(readShowTechnicalDetails(undefined), false, 'a page with no storage keeps them closed');

  assert.equal(renderToStaticMarkup(React.createElement(TechnicalDetails, { rows: [] })), '',
    'technical details with nothing in them are not drawn');
  const details = React.createElement(TechnicalDetails, { rows: [['Target', 'openai/chat/gpt-6#high']] });
  assert.doesNotMatch(renderToStaticMarkup(details), /openai/);
  assert.match(renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider, { value: true }, details)),
    /<details class="technical-details" open=""><summary>Technical details<\/summary><dl><div><dt>Target<\/dt>/);

  const advanced = renderToStaticMarkup(React.createElement(AppShell, { app,
    state: { ...await fixtureState('settings'), view: 'advanced' } }));
  assert.match(advanced, /role="switch"[^>]*>(<span[^>]*><\/span>)?Open every Technical details section by default/,
    'Settings › Advanced offers the switch');
});

// A runtime can define a localStorage global with no storage methods (some Node versions do); read as the page's
// storage it throws ("storage?.getItem is not a function"). A global without the methods is no storage.
test('page storage is a localStorage global that has storage methods, and none where the global has none', (t) => {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (own) Object.defineProperty(globalThis, 'localStorage', own);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });
  const define = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', {
    value, configurable: true, writable: true,
  });
  define({});
  assert.equal(pageStorage(), undefined, 'a localStorage global without methods is no storage');
  const local = { getItem: () => null, setItem: () => undefined };
  define(local);
  assert.equal(pageStorage(), local);
});

test('a menu moves by arrow keys and wraps, a dialog traps Tab, and both are labelled', () => {
  assert.equal(menuDestination('ArrowDown', 2, 3), 0, 'down from the last wraps to the first');
  assert.equal(menuDestination('ArrowUp', 0, 3), 2, 'up from the first wraps to the last');
  assert.equal(menuDestination('ArrowDown', 0, 3), 1);
  assert.equal(menuDestination('Home', 2, 3), 0);
  assert.equal(menuDestination('End', 0, 3), 2);
  assert.equal(menuDestination('a', 1, 3), undefined);
  assert.equal(focusTrapDestination(0, 4, true), 3);

  const menu = renderToStaticMarkup(React.createElement(OverflowMenu, {
    label: 'More for this task', items: [{ label: 'Stop task…', onSelect: () => undefined }] }));
  assert.match(menu, /<button aria-expanded="false" aria-haspopup="menu" aria-label="More for this task"/);
  assert.doesNotMatch(menu, /Stop task…/, 'the items show only once the menu opens');

  const dialog = renderToStaticMarkup(React.createElement(ConfirmDialog, {
    title: 'Stop this task?', body: 'Codex will be asked to stop.', confirmLabel: 'Stop task',
    onConfirm: () => undefined, onCancel: () => undefined }));
  assert.match(dialog, /role="dialog"/);
  assert.match(dialog, /aria-modal="true"/);
  assert.match(dialog, /aria-labelledby="([^"]+)"[\s\S]*id="\1"[^>]*>Stop this task\?/);
  assert.match(text(dialog), /Codex will be asked to stop\. Cancel Stop task/);

  const panel = renderToStaticMarkup(React.createElement(Panel, { title: 'Task context', onClose: () => undefined },
    React.createElement('p', null, 'inside')));
  assert.match(panel, /role="dialog"[^>]*aria-modal="true"|aria-modal="true"[^>]*role="dialog"/);
  assert.match(panel, /aria-label="Close Task context"/);
});

test('Stop task and Disconnect ask first, naming what they affect, and no destructive button sits inline', async () => {
  const state = await fixtureState('team');
  const controls = renderToStaticMarkup(React.createElement(TaskControls, { app, state }));
  assert.doesNotMatch(controls, />Stop</, 'no inline Stop');
  assert.match(controls, /aria-haspopup="menu"/);
  const stop = stopTaskConfirmation(state.task!, []);
  assert.equal(stop.title, 'Stop this task?');
  assert.match(stop.body, /ChatGPT, Claude Cowork, Codex and Gemini Deep Research will be asked to stop their turns/,
    'every seat with a turn under way, the planner too');
  assert.match(stop.body, /cannot be resumed/);
  // The planner's request to send a step, waiting on the same task.
  const everything = stopTaskConfirmation(state.task!, (await fixtureState('approval')).approvals!.items);
  assert.match(everything.body, /It also withdraws 1 pending approval and cancels 1 queued step\./,
    'it names the approvals main withdraws and the queued work it cancels');
  const quiet = stopTaskConfirmation({ ...state.task!, team: { ...state.task!.team, waiting: [] } }, []);
  assert.doesNotMatch(quiet.body, /It also/, 'nothing pending, nothing queued: no clause for them');

  const setup = await fixtureState('onboarding');
  const connection = setup.connections!.connections.find(({ connectionId }) => connectionId === 'openai-client')!;
  const disconnect = disconnectConfirmation(connection, setup);
  assert.equal(disconnect.title, 'Disconnect Codex app?');
  assert.match(disconnect.body, /Studio launch/, 'it names the workspace the account leaves');
});

/** The team fixture's task with each seat, by product, at `activities`'s activity. */
async function teamAt(activities: Record<string, TeamActivity>): Promise<Task> {
  const task = (await fixtureState('team')).task!;
  const members = task.team.members.map((member) => ({ ...member, activity: activities[member.identity.displayName]! }));
  return { ...task, team: { ...task.team, members } };
}

test('Stop asks a seat whose outcome is unknown or that is already stopping, and no seat that idles or is done',
  async () => {
    const task = await teamAt({
      ChatGPT: 'idle', 'Claude Cowork': 'uncertain', 'Gemini Deep Research': 'stopping', Codex: 'done',
    });
    assert.match(stopTaskConfirmation(task, []).body,
      /^Claude Cowork and Gemini Deep Research will be asked to stop their turns\./,
      'a turn whose outcome is unknown may still run, and a seat stopping its turn has not stopped yet');
  });

test('an idle planner stays silent while a seat works or stops its turn, and has its word once none does',
  async () => {
    const word = async (activity: TeamActivity) => {
      const task = await teamAt({
        ChatGPT: 'idle', 'Claude Cowork': 'done', 'Gemini Deep Research': 'done', Codex: activity,
      });
      return plannerWord(task, liveStage(task.team), new Set(), true);
    };
    assert.equal(await word('working'), 'silent', 'a seat at work');
    assert.equal(await word('stopping'), 'silent', 'a seat stopping its turn still moves');
    assert.equal(await word('done'), undefined, 'no seat moves');
  });

test('an approval card decides inline, in full and as history', () => {
  const [dispatch, denied] = worldApprovals(undefined).items;
  const inline = renderToStaticMarkup(React.createElement(ApprovalCard, {
    approval: dispatch!, variant: 'inline', busy: false, onDecide: () => undefined }));
  assert.match(inline, /data-approval-primary="true"[^>]*>Allow once</);
  assert.match(text(inline), /Deny/);

  const full = text(renderToStaticMarkup(React.createElement(ApprovalCard, {
    approval: dispatch!, variant: 'full', busy: false, onDecide: () => undefined, taskGoal: 'Design the brief' })));
  assert.match(full, /Planner · Design the brief/, 'who asks and in which task');
  assert.match(full, /Would send to Codex/);
  const history = text(renderToStaticMarkup(React.createElement(ApprovalCard, {
    approval: denied!, variant: 'history', busy: false, onDecide: () => undefined })));
  assert.match(history, /Denied/);
  assert.doesNotMatch(history, /Allow once/);
});

test('a dispatch approval\'s technical details name the target it would send to, never the planner that asks', () => {
  const [dispatch] = worldApprovals(undefined).items;
  const details = (approval: ApprovalSummary, variant: 'full' | 'history') => text(renderToStaticMarkup(
    React.createElement(TechnicalDetailsOpen.Provider, { value: true }, React.createElement(ApprovalCard, {
      approval, variant, busy: false, onDecide: () => undefined }))));
  const { asker: planner, target } = dispatch!;
  assert.ok(planner && target && planner.targetId !== target.targetId, 'the planner asks; Codex would get the step');
  for (const variant of ['full', 'history'] as const) {
    const shown = details(dispatch!, variant);
    assert.ok(shown.includes(`Target ${target.targetId}`), `${variant}: the exact target the step would go to`);
    assert.ok(shown.includes(`Mode ${target.nativeModeId}`), `${variant}: in Codex's mode`);
    assert.equal(shown.includes(planner.targetId), false, `${variant}: the planner's identity is not the dispatch's`);
  }
});

test('a dispatch approval\'s technical details name its operation and what it operates on, and no fixed consequence',
  () => {
    const [dispatch] = worldApprovals(undefined).items;
    const html = renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider, { value: true },
      React.createElement(ApprovalCard, { approval: dispatch!, variant: 'full', busy: false, onDecide: () => undefined })));
    const rows = new Map([...html.matchAll(/<dt>([^<]*)<\/dt><dd>([^<]*)<\/dd>/g)].map(([, label, value]) =>
      [label!, value!]));
    assert.equal(rows.get('Operation'), 'dispatch:create_assignment');
    assert.equal(rows.get('Operates on'), dispatch!.display!.targetLabel);
    assert.equal(rows.has('Consequence'), false, 'every dispatch confirmation has the same one, so it says nothing');
  });

test('a seat reads the same as a desktop row and a phone roster row, and its card names a stale input in words',
  async () => {
    const state = await fixtureState('team');
    const task = state.task!;
    const view = liveStage(task.team);
    const roster = renderToStaticMarkup(React.createElement(TeamRoster, { task }));
    const rows = [...roster.matchAll(/<li class="seat-row[^"]*"[^>]*>([\s\S]*?)<\/li>/g)].map(([, row]) => text(row!));
    const attention = new Set(state.bootstrap!.tasks.find(({ taskId }) => taskId === task.taskId)!.attention
      .map(({ kind }) => kind));
    const word = plannerWord(task, view, attention, true);
    const desktop = [view.planner!, ...view.seats].map((seat) => text(renderToStaticMarkup(React.createElement(SeatRow,
      { seat, ...seat.role === 'planner' ? { word } : {} }))));
    assert.deepEqual(rows, desktop, 'the phone roster rows are the desktop rows word for word, its word too');

    const codex = view.seats.find(({ displayName }) => displayName === 'Codex')!;
    const card = renderToStaticMarkup(React.createElement(SeatCard, {
      seat: codex, selected: false, busy: false, onOpen: () => undefined }));
    assert.match(text(card), /Working from an older launch-brief\.md/);
    assert.match(card, /class="monogram[^"]*">Cx</, 'a two-letter product monogram');
    assert.doesNotMatch(card, /team-purpose|finished ·|open<\/small>/, 'no purpose chip and no step counts');
    assert.match(text(renderToStaticMarkup(React.createElement(SeatRow, { seat: codex }))),
      /Working from an older launch-brief\.md/, 'a row puts the stale flag in place of the objective');
  });

test('the state line names the phase and each thing the task waits on its owner for, once, on desktop and phone',
  async () => {
    for (const [fixture, clauses] of [
      ['discussion', ['The planner has a question for you']],
      ['dispatch', ['The planner asks before sending a step to Codex']],
      ['planner-question', ['The planner has a question for you']],
      ['outcome-unknown', ['Gemini Deep Research\'s outcome is unknown']],
    ] as const) {
      const state = await fixtureState(fixture);
      const line = stateLine(state.task!, state.approvals?.items ?? []);
      assert.deepEqual(line.clauses.map(({ text: clause }) => clause), clauses, fixture);
      const html = text(renderToStaticMarkup(React.createElement(TaskScreen, { app, state })));
      for (const clause of clauses) {
        assert.equal(html.split(clause).length - 1, 1, `${fixture}: "${clause}" once on the task screen`);
      }
      assert.doesNotMatch(html, /item\(s\) need attention/);
    }
  });

test('a healthy task\'s state line is its phase alone; a failed step is said in red, and a low turn budget in amber',
  async () => {
    const line = async (fixture: string) => {
      const state = await fixtureState(fixture);
      const { phase, clauses } = stateLine(state.task!, state.approvals?.items ?? []);
      return [phase, ...clauses.map(({ text: clause, tone }) => `${clause} (${tone})`)];
    };
    assert.deepEqual(await line('parallel'), ['Working'], 'main\'s headline is not repeated while all is well');
    assert.deepEqual(await line('build-review'), ['Working']);
    assert.deepEqual(await line('many-seats'), ['Working', '2 of 12 turns left (attention)'],
      'a turn budget under a quarter says what is left');
    assert.deepEqual(await line('failed'), ['Planning', 'Codex\'s step failed (failed)']);
    assert.deepEqual(await line('task-failed'), ['Stopped'], 'a stopped task\'s failed step is not said again');
    assert.deepEqual(await line('finished'), ['Finished']);
    assert.deepEqual(await line('dispatch'), ['Waiting', 'The planner asks before sending a step to Codex (attention)'],
      'what needs the owner comes first; the failed card beside it says its own failure');
  });

test('while a stop is pending in a task still active, a failed step is not said, though no seat reads as stopping',
  async () => {
    // Cowork's turn was asked to stop and its chat was then lost: it reads disconnected, main's phase stays stopping.
    const task = (await fixtureState('failed')).task!;
    const members = task.team.members.map((member) =>
      member.identity.displayName === 'Claude Cowork' ? { ...member, activity: 'disconnected' as const } : member);
    const stopping = { ...task, team: { ...task.team, members },
      progress: { ...task.progress, summary: { ...task.progress.summary, phase: 'stopping' as const } } };
    assert.equal(stopping.status, 'active');
    assert.deepEqual(members.map(({ identity, activity }) => `${identity.displayName}: ${activity}`).sort(),
      ['ChatGPT: planning', 'Claude Code: done', 'Claude Cowork: disconnected', 'Codex: failed']);
    assert.deepEqual(stateLine(stopping, []), { phase: 'Stopping…', clauses: [] },
      'a step that failed before the stop no longer matters once the task is being stopped');
  });

test('a task that waits on its owner for one thing reads Needs you in the task list; a working task reads nothing',
  () => {
    const summary = (attention: Array<{ kind: 'approval' | 'question'; count: number }>, status = 'active') =>
      ({ attention, status }) as unknown as Parameters<typeof taskWord>[0];
    assert.deepEqual(taskWord(summary([{ kind: 'approval', count: 1 }])), { text: 'Needs you', tone: 'attention' });
    assert.deepEqual(taskWord(summary([{ kind: 'question', count: 1 }], 'paused')),
      { text: 'Needs you', tone: 'attention' }, 'what it waits on outranks its state');
    assert.equal(taskWord(summary([])), undefined);
    assert.deepEqual(taskWord(summary([], 'paused')), { text: 'Paused', tone: 'neutral' });
  });

test('an inline approval offers its decision only while it is pending', () => {
  const [dispatch] = worldApprovals(undefined).items;
  for (const decision of ['approved', 'denied', 'expired'] as const) {
    const html = renderToStaticMarkup(React.createElement(ApprovalCard, {
      approval: { ...dispatch!, decision }, variant: 'inline', busy: false, onDecide: () => undefined }));
    assert.doesNotMatch(html, />Allow once<|>Deny<|data-approval-primary/, `a ${decision} approval offers no decision`);
  }
});

test('a seat\'s word is main\'s activity and its objective describes the work', async () => {
  assert.equal(activityWord('working'), 'Working…');
  for (const [activity, word] of [['done', 'Finished'], ['failed', 'Failed'], ['uncertain', 'Outcome unknown'],
    ['stopping', 'Stopping…'], ['idle', 'Idle']] as const) {
    assert.equal(activityWord(activity), word, `${activity} reads its own word, never the step's verb`);
  }
  const state = await fixtureState('many-seats');
  const finished = liveStage(state.task!.team).seats.filter(({ activity }) => activity === 'done');
  assert.ok(finished.length > 0 && finished.every(({ objective }) => objective), 'finished seats keep their objective');
  for (const seat of finished) {
    assert.match(text(renderToStaticMarkup(React.createElement(SeatRow, { seat }))), /Finished/);
  }
});

test('one save bar names what changed, offers Discard and Save, and shows only when something changed', async () => {
  const saved = createDefaultPolicy();
  const draft = { ...saved, router: { ...saved.router, reuse_session: false } };
  assert.deepEqual(policyChanges(JSON.stringify(draft), JSON.stringify(saved)), ['who plans']);
  assert.deepEqual(policyChanges(JSON.stringify(saved), JSON.stringify(saved)), []);
  const bar = text(renderToStaticMarkup(React.createElement(SaveBar, {
    changes: ['who plans', 'planner instructions'], saveLabel: 'Save', onSave: () => undefined,
    onDiscard: () => undefined })));
  assert.equal(bar, 'Unsaved changes · who plans and planner instructions Discard Save');
  assert.equal(renderToStaticMarkup(React.createElement(SaveBar, {
    changes: [], saveLabel: 'Save', onSave: () => undefined, onDiscard: () => undefined })), '');

  const models = await fixtureState('models');
  const notes = models.modelNotes!.notes;
  const edited = { ...models, modelNotesDraft: { ...notes, plannerInstructions: 'Prefer Codex.' } };
  const html = renderToStaticMarkup(React.createElement(AppShell, { app, state: { ...edited, view: 'planner' } }));
  assert.equal(html.match(/class="save-bar"/g)?.length, 1, 'the notes save through the one save bar');
  assert.match(text(html), /Unsaved changes · planner instructions Discard Save/);
});
