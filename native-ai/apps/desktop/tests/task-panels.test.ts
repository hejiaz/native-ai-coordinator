import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { JobRecord, JobState, JobTemplateRecord } from '@native-ai/shared';
import { safeJobSummary } from '../main/privileged/helpers.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { clockTime } from '../renderer/format.ts';
import { DESKTOP_VIEW_IDS } from '../renderer/navigation.ts';
import { liveStage, replayStage, type StageView } from '../renderer/views/task/team-model.ts';
import { activeElement, isFocused, mount, type Mounted, text } from './dom.ts';
import { importView } from './tsx-views.ts';
import { openDetails, TaskScreen } from './task-screen.ts';

type View<P> = (props: P) => React.JSX.Element | null;
type Task = NonNullable<DesktopAppState['task']>;

const { SeatPanel } = await importView<{ SeatPanel: View<ViewProps & {
  task: Task; view: StageView; sessionId: string; docked: boolean; onClose(): void; onOpen(): void;
}> }>('../renderer/views/task/seat-panel.tsx');
const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');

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
async function screen(fixture: string, run: (page: Mounted, calls: Array<[string, unknown[]]>,
  state: DesktopAppState) => Promise<void>) {
  const state = await fixtureState(fixture);
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state }));
  try {
    await openDetails(page);
    await run(page, calls, state);
  } finally { await page.unmount(); }
}
/** The button that opens the named seat's panel. */
const opener = (page: Mounted, name: string) => [...page.root.querySelectorAll('.seat-open')]
  .find((button) => button.querySelector('.seat-name')?.textContent === name) as Parameters<Mounted['click']>[0];
const panel = (page: Mounted) => page.find('aside.side-panel');

test('a seat opens its panel: its state since when, what it works from, its model, account and step, its files, a '
  + 'message box and its rarer actions in ⋯', async () => {
  await screen('team', async (page, calls) => {
    const codex = opener(page, 'Codex');
    await page.click(codex);
    const seat = panel(page)!;
    assert.match(text(seat.querySelector('.panel-heading')), /^Cx Codex/);
    assert.match(text(seat), /Working… since \d\d:\d\d/);
    assert.match(text(seat), new RegExp('Working from an older launch-brief\\.md\\. Claude Cowork saved a newer '
      + 'version at \\d\\d:\\d\\d, after this step began\\.'));
    assert.match(text(seat),
      /Model gpt-6-codex · high Account Personal Plus · owner@example\.com Steps 1 step open/);
    assert.match(text(seat), /Received launch-brief\.md/);
    assert.equal(text(seat).match(/older/g)?.length, 1, 'the older version is said once, in its note');
    assert.doesNotMatch(text(seat), /Produced/, 'nothing produced: no section');
    assert.doesNotMatch(text(seat), /codex resume/, 'mid-turn, the resume command waits in ⋯');
    assert.match(text(seat), /Codex is mid-turn, so this waits for its next turn\./);
    assert.ok(page.has('aside.side-panel details.technical-details:not([open])'), 'technical details last, closed');
    assert.equal(page.root.querySelectorAll('.seat-card.dimmed').length, 2, 'the other working seats fade');

    const box = page.find('aside.side-panel textarea')!;
    assert.equal(box.getAttribute('placeholder'), 'Message Codex…');
    assert.ok(page.has('aside.side-panel button:disabled', 'Send'), 'Send waits for a message');
    assert.deepEqual(calls.filter(([name]) => name === 'sendSessionInput'), []);

    await page.click(page.find('aside.side-panel button[aria-label="More for Codex · Personal Plus"]')!);
    assert.deepEqual([...page.root.querySelectorAll('.overflow-menu [role=menuitem]')].map((item) => item.textContent),
      ['Check again', 'Copy the resume command', 'Detach…'],
      'only what applies: no turn to cancel, no files to replace from, and the resume command while it is mid-turn');
    await page.key(activeElement(), 'Escape');
    await page.key(activeElement(), 'Escape');
    assert.equal(page.has('aside.side-panel'), false, 'Escape closes the panel');
    assert.ok(isFocused(codex), 'and gives focus back to the card');
  });
  await screen('outcome-unknown', async (page) => {
    await page.click(opener(page, 'Claude Cowork'));
    assert.doesNotMatch(page.find('.seat-card.needs')!.className, /dimmed/,
      'the unknown outcome stays at full strength');
  });
});

test('a seat\'s older input says when the newer version was recorded, from its hand-off, not when the file was made',
  async () => {
    const state = await fixtureState('team');
    const task = state.task!;
    const brief = task.team.outputs.find(({ artifactId }) => artifactId === 'artifact:brief')!;
    const recorded = brief.at!;
    const later = new Date(Date.parse(recorded) + 30 * 60_000).toISOString();
    const note = (newerRecordedAt: string | undefined) => {
      const team = { ...task.team,
        outputs: task.team.outputs.map((output) => output === brief ? { ...output, at: later } : output),
        handoffs: task.team.handoffs.map(({ newerRecordedAt: _recorded, ...handoff }) => handoff.state === 'stale'
          ? { ...handoff, ...(newerRecordedAt ? { newerRecordedAt } : {}) } : handoff) };
      const retimed = { ...task, team };
      const html = renderToStaticMarkup(React.createElement(SeatPanel, { app: recordingApp().app, state,
        task: retimed, view: liveStage(team), sessionId: 'session:codex', docked: true, onClose: () => undefined,
        onOpen: () => undefined }));
      return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
        .match(/Working from an older launch-brief\.md\.(?: [^.]*\.)?/)?.[0];
    };
    assert.equal(note(recorded), `Working from an older launch-brief.md. Claude Cowork saved a newer version at `
      + `${clockTime(recorded)}, after this step began.`);
    assert.match(note(undefined) ?? '', /^Working from an older launch-brief\.md\. (?!.*saved)/,
      'no recorded time: the note names the older version alone');
  });

test('past four fifths of the longest turn, a working seat\'s panel says when the task pauses and where to raise it',
  async () => {
    const state = await fixtureState('running');
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const saved = JSON.parse(state.policy!.policyJson) as { autonomy: Record<string, unknown> };
    const hourLimit = JSON.stringify({ ...saved, autonomy: { ...saved.autonomy, max_native_turn_minutes: 60 } });
    type Activity = StageView['seats'][number]['activity'];
    const seatText = (turnStartedAt: string, { policyJson = state.policy!.policyJson, status = 'active',
      activity = 'working' }: { policyJson?: string; status?: string; activity?: Activity } = {}) => {
      const team = { ...state.task!.team, members: state.task!.team.members.map((member) =>
        member.sessionId === 'session:codex' ? { ...member, turnStartedAt, activity } : member) };
      const html = renderToStaticMarkup(React.createElement(SeatPanel, { app: recordingApp().app,
        state: { ...state, policy: { ...state.policy!, policyJson } }, task: { ...state.task!, status, team },
        view: liveStage(team), sessionId: 'session:codex', docked: true, onClose: () => undefined,
        onOpen: () => undefined }));
      return text({ innerHTML: html });
    };
    assert.doesNotMatch(seatText(ago(95)), /pauses/, 'under four fifths of the 2 h limit: nothing more');
    assert.match(seatText(ago(97)), /The task pauses at 2 h; Longest turn in Settings raises it\./);
    assert.equal(seatText(ago(97)).match(/pauses/g)?.length, 1, 'said once');
    assert.match(seatText(ago(50), { policyJson: hourLimit }), /The task pauses at 1 h;/,
      'the limit as Settings has it saved');
    assert.doesNotMatch(seatText(ago(50), { policyJson: hourLimit, status: 'paused' }), /pauses/,
      'a task already paused is not told it will pause');
  });

test('as a drawer the panel keeps what needs the owner at its top, and Review goes to it', async () => {
  await screen('dispatch', async (page) => {
    await page.click(opener(page, 'Claude Code'));
    const strip = page.find('aside.side-panel .drawer-attention')!;
    assert.match(text(strip), /^The planner asks before sending a step to Codex Review$/);
    await page.click(page.find('.drawer-attention button', 'Review')!);
    assert.equal(page.has('aside.side-panel'), false, 'Review closes the drawer');
    assert.ok(isFocused(page.find('.dispatch-band [data-approval-primary]')), 'and focuses Allow once');
  });
});

test('in replay a seat\'s panel shows that moment: no activity of its own, no live decision, and nothing to act on',
  async () => {
    await screen('team', async (page) => {
      await page.click(page.find('[aria-label="Team view mode"] button', 'Replay')!);
      await page.click(opener(page, 'Claude Cowork'));
      const seat = text(panel(page));
      assert.equal(page.has('aside.side-panel .panel-state'), false,
        'no state of its own: what happened then is the narrated event');
      assert.doesNotMatch(seat, /step open/, 'nor a count of open steps replay cannot know');
      assert.doesNotMatch(seat, /since \d/, 'no live since');
      assert.equal(page.has('.drawer-attention'), false, 'no Review into a stage that holds no decision');
      assert.ok(page.has('aside.side-panel textarea:disabled'), 'the message waits for Live');
      await page.click(page.find('aside.side-panel button[aria-label="More for Claude Cowork"]')!);
      const items = [...page.root.querySelectorAll('.overflow-menu [role=menuitem]')];
      assert.ok(items.length > 0 && items.every((item) => item.hasAttribute('disabled')), 'and so do its actions');
    });
  });

test('a seat\'s panel names only the files it had received and produced by the moment shown', async () => {
  const state = await fixtureState('team');
  const task = state.task!;
  const files = (view: StageView, name: string) => {
    const seat = view.seats.find(({ displayName }) => displayName === name)!;
    const html = renderToStaticMarkup(React.createElement(SeatPanel, { app: recordingApp().app, state, task, view,
      sessionId: seat.sessionId, docked: false, onClose: () => undefined, onOpen: () => undefined }));
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').match(/(Received|Produced) [\w.-]+/g) ?? [];
  };
  const live = liveStage(task.team);
  assert.deepEqual(files(live, 'Codex'), ['Received launch-brief.md']);
  assert.deepEqual(files(live, 'Claude Cowork'), ['Received launch-notes.md', 'Produced launch-brief.md']);
  // Replayed to the moment Codex was given its step, before the brief was handed to it or saved.
  const codex = live.seats.find(({ displayName }) => displayName === 'Codex')!.sessionId;
  const moment = replayStage(task.team, task.team.timeline.findIndex(({ kind, sessionId }) => kind === 'assigned'
    && sessionId === codex));
  assert.deepEqual(files(moment, 'Codex'), [], 'nothing handed to it yet');
  assert.deepEqual(files(moment, 'Claude Cowork'), ['Received launch-notes.md'], 'nothing produced yet');
});

test('in replay a seat\'s panel keeps the steps it had finished by then, and counts none open', async () => {
  const state = await fixtureState('team');
  const task = state.task!;
  const steps = (view: StageView) => {
    const seat = view.seats.find(({ displayName }) => displayName === 'Claude Cowork')!;
    const html = renderToStaticMarkup(React.createElement(SeatPanel, { app: recordingApp().app, state, task, view,
      sessionId: seat.sessionId, docked: false, onClose: () => undefined, onOpen: () => undefined }));
    return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').match(/Steps [^A-Z]*/)?.[0].trim();
  };
  // Replayed to the moment Claude Cowork finished its draft.
  const finished = replayStage(task.team, task.team.timeline.findIndex(({ kind }) => kind === 'finished'));
  assert.equal(steps(finished), 'Steps 1 finished');
  assert.equal(steps(replayStage(task.team, 0)), undefined, 'none finished yet: no Steps line at all');
});

test('docked, the panel sits beside the canvas without trapping focus, and leaves the objective to the card',
  async () => {
  const state = await fixtureState('team');
  const html = renderToStaticMarkup(React.createElement(SeatPanel, { app: recordingApp().app, state, task: state.task!,
    view: liveStage(state.task!.team), sessionId: 'session:codex', docked: true, onClose: () => undefined,
    onOpen: () => undefined }));
  assert.match(html, /<aside[^>]*class="side-panel docked"/);
  assert.doesNotMatch(html, /aria-modal/);
  const page = await mount(React.createElement(SeatPanel, { app: recordingApp().app, state, task: state.task!,
    view: liveStage(state.task!.team), sessionId: 'session:codex', docked: true, onClose: () => undefined,
    onOpen: () => undefined }));
  try {
    assert.ok(isFocused(page.find('aside.side-panel')), 'opening, the panel takes focus itself, ringing no control');
  } finally { await page.unmount(); }
  assert.match(html, /class="drawer-only"[^>]*>Review the brief revision against the acceptance criteria/);
});

test('the planner opens its panel: when it looks again, how it was chosen, and the Plan dialog',
  async () => {
    await screen('team', async (page, calls) => {
      await page.click(page.find('.planner-who')!);
      const planner = panel(page)!;
      assert.match(text(planner.querySelector('.panel-heading')), /^Ch ChatGPT · planner/);
      assert.match(text(planner), /Looks again when A turn ends, you change the instructions or you stop the task\./);
      assert.match(text(planner), /Planner Chosen for this task\./);
      assert.match(text(planner), /Planner Chosen for this task\. Turns 8 of 12 left/);
      await page.click(page.find('aside.side-panel button', 'Change planner…')!);
      assert.ok(page.has('.plan-dialog[role=dialog]'), 'Change planner… opens the Plan dialog');
      const codex = [...page.root.querySelectorAll('.plan-dialog .target-choice')]
        .find((row) => row.querySelector('strong')?.textContent === 'Codex')!;
      await page.choose(codex.querySelector('select')!, 'exclude');
      await page.click(page.find('.plan-dialog button', 'Apply to the next step')!);
      const [update] = called(calls, 'updateTaskPlanningPreferences');
      assert.deepEqual((update?.[1][0] as { excludedTargetIds: string[] }).excludedTargetIds,
        ['openai/coding_agent/gpt-6-codex#high']);
      assert.equal(page.has('.plan-dialog'), false, 'applying closes the dialog');
    });
  });

test('the Planner panel says since when the planner plans, from its turn\'s start, and no time while it idles',
  async () => {
    await screen('team', async (page, _calls, state) => {
      const planner = state.task!.team.members.find(({ role }) => role === 'planner')!;
      assert.equal(planner.activity, 'planning');
      await page.click(page.find('.planner-who')!);
      assert.match(text(panel(page)), new RegExp(`Planning… since ${clockTime(planner.turnStartedAt!)}`));
    });
    await screen('parallel', async (page, _calls, state) => {
      assert.equal(state.task!.team.members.find(({ role }) => role === 'planner')!.activity, 'idle');
      await page.click(page.find('.planner-who')!);
      assert.doesNotMatch(text(panel(page)), /since \d/);
    });
  });

test('the Planner panel opens the planner\'s own chat in its product, to read, while live and while it has a URL',
  async () => {
    const loaded = await fixtureState('team');
    const task = loaded.task!;
    const { nativeUrl: _url, ...planner } = task.planning.planner!;
    const name = planner.identity.displayName;
    const withPlanner = (shown: NonNullable<Task['planning']['planner']>): DesktopAppState =>
      ({ ...loaded, task: { ...task, planning: { ...task.planning, planner: shown } } });
    const hint = /To read only: typing there can break the planner's next reply\./;
    const linked = withPlanner({ ...planner, nativeUrl: 'https://chatgpt.com/c/7f3a' });
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(TaskScreen, { app, state: linked }));
    try {
      await page.click(page.find('.planner-who')!);
      assert.match(text(panel(page)), hint);
      await page.click(page.find('aside.side-panel button:not(:disabled)', `Open in ${name}`)!);
      assert.deepEqual(called(calls, 'openNativeUrl'), [['openNativeUrl', [planner.sessionId]]],
        'it names only the planner\'s session; the privileged open reads its URL and checks the site');
    } finally { await page.unmount(); }

    const replayed = await mount(React.createElement(TaskScreen, { app, state: linked }));
    try {
      await openDetails(replayed);
      await replayed.click(replayed.find('[aria-label="Team view mode"] button', 'Replay')!);
      await replayed.click(replayed.find('.planner-who')!);
      assert.ok(replayed.has('aside.side-panel button:disabled', `Open in ${name}`), 'in replay it waits for Live');
    } finally { await replayed.unmount(); }

    const unlinked = await mount(React.createElement(TaskScreen, { app, state: withPlanner(planner) }));
    try {
      await unlinked.click(unlinked.find('.planner-who')!);
      assert.doesNotMatch(text(panel(unlinked)), new RegExp(`Open in ${name}|${hint.source}`),
        'a chat with no URL on its provider\'s site offers nothing to open');
    } finally { await unlinked.unmount(); }
  });

test('a planner chat that main finds is not the chosen planner is named on the stage and in the Planner panel, '
  + 'never replaced silently', async () => {
  const loaded = await fixtureState('team');
  const task = loaded.task!;
  const working = task.planning.planner!.identity;
  /** The task's planner set to another model of the working one, with main's word on whether it is held. */
  const pinned = (unavailable: boolean): DesktopAppState => ({ ...loaded, task: { ...task, planning: {
    ...task.planning, planner: { ...task.planning.planner!, pinnedUnavailable: unavailable },
    preferences: { ...task.planning.preferences, planner: { providerId: working.providerId,
      accountBindingId: working.accountBindingId, nativeModeId: working.nativeModeId, modelId: 'gpt-pinned',
      effortId: working.effortId } } } } });
  const { app } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state: pinned(true) }));
  try {
    assert.match(text(page.find('.planner-unit')), /Not your chosen planner/, 'the stage names it');
    await page.click(page.find('.planner-who')!);
    assert.match(text(panel(page)), /Your planner is unavailable/, 'and so does its panel');
    assert.doesNotMatch(text(panel(page)), /Planner Chosen for this task/);
  } finally { await page.unmount(); }
  const held = await mount(React.createElement(TaskScreen, { app, state: pinned(false) }));
  try {
    assert.doesNotMatch(text(held.root), /chosen planner|planner is unavailable/i,
      'main decides whether it is held, not the screen');
  } finally { await held.unmount(); }
  const unpinned = await mount(React.createElement(TaskScreen, { app, state: loaded }));
  try {
    assert.doesNotMatch(text(unpinned.root), /chosen planner|planner is unavailable/i,
      'the chosen planner raises nothing');
  } finally { await unpinned.unmount(); }
});

test('the Plan chip opens the Plan dialog, which changes nothing until applied and closes on Escape', async () => {
  await screen('running', async (page, calls) => {
    const chip = page.find('.planner-plan')!;
    await page.click(chip);
    assert.ok(page.has('.plan-dialog[role=dialog][aria-modal=true]'), 'the chip opens the Plan dialog');
    assert.ok(page.has('.plan-dialog button:disabled', 'Apply to the next step'), 'nothing to apply yet');
    await page.key(activeElement(), 'Escape');
    assert.equal(page.has('.plan-dialog'), false, 'Escape closes it');
    assert.ok(isFocused(chip), 'focus returns to the chip');
    assert.deepEqual(called(calls, 'updateTaskPlanningPreferences'), []);
  });
});

test('a file opens its panel: who made and received it, its preview, Open and Reveal; the header lists the task\'s files',
  async () => {
    await screen('team', async (page, calls) => {
      await page.click(page.find('.stage-shelf button', 'launch-brief.md')!);
      const file = panel(page)!;
      assert.match(text(file.querySelector('.panel-heading')), /^launch-brief\.md/);
      assert.equal(page.has('.file-hint'), false,
        'its panel says who made and received it; no hint repeats that beside it');
      assert.match(text(file), /Made by Claude Cowork at \d\d:\d\d/);
      assert.match(text(file), /Received by Gemini Deep Research/);
      assert.match(text(file), /Codex received an older version/);
      assert.deepEqual(called(calls, 'previewFile'), [['previewFile', ['artifact:brief']]], 'its preview is read');
      await page.click(page.find('aside.side-panel button', 'Open')!);
      assert.deepEqual(called(calls, 'accessFile'), [['accessFile', ['artifact:brief', 'open']]]);
      await page.key(activeElement(), 'Escape');
      await page.click(page.find('.task-header button', 'Files3')!);
      const list = panel(page)!;
      assert.match(text(list.querySelector('.panel-heading')), /^Files/);
      assert.match(text(list), new RegExp('Made by the team launch-brief\\.md Claude Cowork audience-evidence\\.md '
        + 'writing… Gemini Deep Research'), 'a note follows its file\'s name, the maker ends the row');
      assert.match(text(list), /From you launch-notes\.md/);
      await page.click(page.find('aside.side-panel [role=tab]', 'All files')!);
      assert.match(text(panel(page)), /brief\.md research research\/audience\.md/, 'the workspace\'s own files');
    });
  });

test("copying a file to another workspace's task puts it in that task's own folder unless the path is changed",
  async () => {
    const folder = '.native-ai/tasks/2026-10-16-0f0f0f0f';
    const loaded = await fixtureState('team');
    const bootstrap = loaded.bootstrap!;
    const state = { ...loaded, bootstrap: { ...bootstrap, tasks: [...bootstrap.tasks, {
      ...bootstrap.tasks[0]!, taskId: 'task:elsewhere', workspaceId: 'workspace:elsewhere', goal: 'Elsewhere', folder,
    }] } };
    const { app } = recordingApp();
    const page = await mount(React.createElement(TaskScreen, { app, state }));
    try {
      await openDetails(page);
      await page.click(page.find('.stage-shelf button', 'launch-brief.md')!);
      await page.click(page.find('aside.side-panel button[aria-label="More for launch-brief.md"]')!);
      await page.click(page.find('[role=menuitem]', 'Copy to another workspace…')!);
      const path = () => (page.find('[role=dialog] input') as unknown as { value: string }).value;
      assert.equal(path(), '', 'no task, no folder');
      await page.choose(page.find('[role=dialog] select')!, 'task:elsewhere');
      assert.equal(path(), `${folder}/transfers/launch-brief.md`);
      await page.type(page.find('[role=dialog] input')!, 'notes/brief.md');
      assert.equal(path(), 'notes/brief.md', 'a changed path stays');
    } finally { await page.unmount(); }
  });

test('Who\'s available opens the Available panel: the team and who else the planner can call on, each with its '
  + 'allowance, and one check that uses no model turn', async () => {
  await screen('running', async (page, calls) => {
    await page.click(page.find('.stage-foot button', 'DeepSeek back in 35 min ›')!);
    const available = panel(page)!;
    assert.match(text(available.querySelector('.panel-heading')), /^Who's available/);
    assert.match(text(available), /On this task .*Claude Cowork claude-opus · high · Team Out of date · 41% left/);
    assert.match(text(available),
      /Also available to the planner .*DeepSeek deepseek-v4 Reported exhausted · back in 35 min/);
    assert.match(text(available), /Kimi kimi-k3 · home@example\.com Not checked yet/);
    assert.equal(available.querySelectorAll('.meter').length, 0, 'no meter in a list of rows');
    assert.match(text(available), /Check all Uses no model turn\./);
    await page.click(page.find('aside.side-panel button', 'Check all')!);
    assert.equal(called(calls, 'refreshSubscriptionResource').length, 7, 'each pool and each unchecked account once');
  });
});

test('an allowance note never starts a line with its separator: each separator stays with the words before it',
  async () => {
    await screen('allowance', async (page) => {
      const links = [...page.root.querySelectorAll('.foot-links button')];
      await page.click(links.at(-1) as Parameters<Mounted['click']>[0]);
      const notes = [...page.root.querySelectorAll('aside.side-panel .available-note')];
      assert.ok(notes.some((note) => note.textContent?.includes('·')), 'notes with more than one part');
      for (const note of notes) {
        const separators = note.textContent?.split('·').length ?? 1;
        const tails = [...note.querySelectorAll('.note-tail')].filter((tail) => tail.textContent?.endsWith(' ·'));
        assert.equal(tails.length, separators - 1, `each separator in "${note.textContent}" is bound to its word`);
      }
    });
  });

test('the desktop has no inspector, narrow drawer, or Files, Activity and Sessions views; the event log is in '
  + 'Settings › Advanced › Diagnostics', async () => {
  assert.deepEqual(DESKTOP_VIEW_IDS.filter((view) => ['files', 'activity', 'sessions'].includes(view)), []);
  assert.ok(DESKTOP_VIEW_IDS.includes('advanced'));
  const state = await fixtureState('running');
  const html = renderToStaticMarkup(React.createElement(AppShell, { app: recordingApp().app, state }));
  assert.doesNotMatch(html, /Task context|context-inspector|inspector-toggle|Subscription allowance|Sessions &amp;/);
  const activity = createVisualFixture('?fixture=activity');
  assert.equal(activity.initialView, 'advanced', 'the event log fixture opens Advanced, where Diagnostics is');
  const controller = createDesktopAppController(activity.api);
  await controller.start();
  controller.selectView(activity.initialView);
  const diagnostics = renderToStaticMarkup(React.createElement(AppShell, { app: controller,
    state: controller.getState() }));
  assert.match(diagnostics, /nav aria-label="Settings sections"/);
  assert.match(diagnostics, /<h2>Diagnostics<\/h2>/);
  assert.match(diagnostics, /aria-current="page"[^>]*>Advanced</);
  assert.doesNotMatch(diagnostics, />Sessions<|>Activity</, 'no Sessions or Activity page');
});

/**
 * The fixture's task with an approved command's runs, one started for this task and one for another, as the jobs read
 * gives them: each job record through the read's own summary.
 */
async function withRuns(fixture: string): Promise<DesktopAppState> {
  const loaded = await fixtureState(fixture);
  const at = '2026-10-20T00:00:00.000Z';
  const template: JobTemplateRecord = {
    version: 1, templateId: 'exec:test', workspaceId: loaded.task!.workspaceId, label: 'npm test',
    executable: '/usr/local/bin/npm', executableSha256: 'a'.repeat(64), fixedArgs: ['test'], allowUserArgs: true,
    timeoutMs: 60_000, revision: 1, createdAt: at, updatedAt: at,
  };
  const job = (jobId: string, taskId: string, state: JobState, args: string[], stdout: string): JobRecord => ({
    version: 1, jobId, workspaceId: template.workspaceId, taskId, ownerInstanceId: 'instance:desktop',
    executable: template.executable, args: [...template.fixedArgs, ...args], cwd: '/workspace', state,
    timeoutMs: template.timeoutMs, maxOutputBytesPerStream: 1024, createdAt: at, updatedAt: at, stdout, stderr: '',
    stdoutTruncated: false, stderrTruncated: false,
  });
  return { ...loaded, jobs: { revision: 3, worktreeRevision: 2,
    availableExecutables: [{ executableId: template.templateId, label: template.label, allowUserArgs: true }],
    items: [
      job('job:mine', loaded.task!.taskId, 'running', ['--', 'brief'], '✔ headline length'),
      job('job:other', 'task:other', 'succeeded', [], ''),
    ].map((record) => safeJobSummary(record, [template])), worktrees: [] } };
}

test('the task\'s ⋯ opens Local commands for this task: an approved command to run, the task\'s own runs with their '
  + 'output folded, and Stop on a running one', async () => {
  const state = await withRuns('running');
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state }));
  try {
    await page.click(page.find('.task-header button[aria-label="More for this task"]')!);
    await page.click(page.find('[role=menuitem]', 'Local commands…')!);
    assert.equal(text(page.find('aside.side-panel .panel-title')), 'Local commands',
      'the task\'s own title is beside it, so the panel names only its subject');
    assert.ok(page.has('aside.side-panel summary', 'Runs (1)'), 'only this task\'s runs');
    await page.choose(page.find('aside.side-panel select[aria-label="Command"]')!, 'exec:test');
    await page.click(page.find('aside.side-panel button', 'Run')!);
    assert.deepEqual(called(calls, 'startJob').map(([, args]) => args), [['exec:test', []]]);
    const runs = [...page.root.querySelectorAll('aside.side-panel summary')].find((summary) =>
      summary.textContent?.startsWith('Runs'))!;
    await page.toggle(runs.parentElement!);
    await page.click(page.find('aside.side-panel button', 'Stop')!);
    assert.deepEqual(called(calls, 'cancelJob').map(([, args]) => args), [['job:mine']]);
  } finally { await page.unmount(); }
});

test('Git isolation removes a merged working copy at once, and discards an unmerged or cleanup-blocked one only '
  + 'after asking', async () => {
  const loaded = await withRuns('team');
  const copy = (name: string, state: 'active' | 'integrated' | 'cleanup_blocked') => ({
    worktreeId: `worktree:${name}`, assignmentId: `assignment:${name}`, baselineCommit: 'abc1234', state,
    ...state === 'active' ? {} : { resultCommit: 'def5678' },
  });
  const state = { ...loaded, jobs: { ...loaded.jobs!, worktrees: [
    copy('audience', 'active'), copy('review', 'integrated'), copy('revise', 'cleanup_blocked'),
  ] } };
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state }));
  try {
    await page.click(page.find('.task-header button[aria-label="More for this task"]')!);
    await page.click(page.find('[role=menuitem]', 'Local commands…')!);
    await page.toggle(page.find('aside.side-panel summary', 'Git isolation')!.parentElement!);
    const remove = (objective: string) => [...[...page.root.querySelectorAll('aside.side-panel .list-row')]
      .find((row) => row.textContent?.includes(objective))!.querySelectorAll('button')]
      .find((button) => button.textContent?.startsWith('Remove'))!;
    const removed = () => called(calls, 'removeWorktree').map(([, args]) => args);

    assert.equal(text(remove('Review the brief revision')), 'Remove');
    await page.click(remove('Review the brief revision'));
    assert.equal(page.has('.confirm-dialog'), false, 'a merged copy loses nothing');
    assert.deepEqual(removed(), [['worktree:review']]);

    assert.equal(text(remove('Test the audience narrative')), 'Remove…');
    await page.click(remove('Test the audience narrative'));
    assert.equal(text(page.find('.confirm-dialog h2')), 'Discard this working copy?');
    assert.match(text(page.find('.confirm-dialog')), /Its files and any work not merged are deleted\./);
    await page.click(page.find('.confirm-dialog button', 'Cancel')!);
    assert.deepEqual(removed(), [['worktree:review']], 'nothing is discarded before confirming');
    await page.click(remove('Test the audience narrative'));
    await page.click(page.find('.confirm-dialog button', 'Discard')!);
    await page.click(remove('Tighten the brief'));
    await page.click(page.find('.confirm-dialog button', 'Discard')!);
    assert.deepEqual(removed(), [['worktree:review'], ['worktree:audience'], ['worktree:revise']]);
  } finally { await page.unmount(); }
});

test('the task\'s ⋯ opens Delete for this task: its files, or its files and records, each after asking once more',
  async () => {
    const folder = '.native-ai/tasks/2026-10-16-0a1b2c3d';
    const preview = {
      revision: 3, previewId: 'deletion:task', scopes: [],
      entries: [{ artifactId: 'artifact:brief', relativePath: `${folder}/launch-brief.md` }],
      task: { taskId: 'task:launch', unrecordedFiles: [`${folder}/drafts/notes.md`] },
      applicationRecords: { counts: { tasks: 1, events: 4 }, blockers: [] },
    };
    const state = { ...await fixtureState('team'), deletionPreview: preview };
    const { app, calls } = recordingApp();
    const page = await mount(React.createElement(TaskScreen, { app, state }));
    try {
      await page.click(page.find('.task-header button[aria-label="More for this task"]')!);
      await page.click(page.find('[role=menuitem]', 'Delete…')!);
      assert.deepEqual(called(calls, 'previewDeletion').map(([, args]) => args), [['task:launch']]);
      assert.match(text(page.find('[role=dialog]')), /launch-brief\.md .*drafts\/notes\.md/);
      await page.click(page.find('[role=dialog] button', 'Delete 2 files…')!);
      assert.equal(text(page.find('.confirm-dialog h2')), 'Delete 2 files?');
      await page.click(page.find('.confirm-dialog button', 'Delete')!);
      assert.deepEqual(called(calls, 'executeGeneratedFileDeletion').map(([, args]) => args), [[]]);
      await page.click(page.find('[role=dialog] button', 'Delete files and records…')!);
      assert.match(text(page.find('.confirm-dialog')), /1 tasks, 4 events/);
      assert.deepEqual(called(calls, 'executeFileAndRecordDeletion'), [], 'nothing is deleted before confirming');
      await page.click(page.find('.confirm-dialog button', 'Delete')!);
      assert.deepEqual(called(calls, 'executeFileAndRecordDeletion').map(([, args]) => args), [[]]);
    } finally { await page.unmount(); }

    const blocked = await mount(React.createElement(TaskScreen, { app, state: { ...state, deletionPreview: {
      ...preview, applicationRecords: { counts: { tasks: 1 }, blockers: ['the task is active; stop it first'] },
    } } }));
    try {
      await blocked.click(blocked.find('.task-header button[aria-label="More for this task"]')!);
      await blocked.click(blocked.find('[role=menuitem]', 'Delete…')!);
      assert.ok(blocked.has('[role=dialog] button:disabled', 'Delete 2 files…'));
      assert.ok(blocked.has('[role=dialog] button:disabled', 'Delete files and records…'));
      assert.match(text(blocked.find('[role=dialog]')), /the task is active; stop it first/);
    } finally { await blocked.unmount(); }
  });

test('Settings › Advanced lists the approved commands and approves another; running one is on its task', async () => {
  const loaded = await withRuns('settings');
  const page = await mount(React.createElement(AppShell, { app: recordingApp().app,
    state: { ...loaded, view: 'advanced' } }));
  try {
    const commands = text([...page.root.querySelectorAll('.setting-section')]
      .find((element) => element.querySelector('h2')?.textContent === 'Local commands'));
    assert.match(commands, /npm test/);
    assert.match(commands, /Approve a command…/);
    assert.doesNotMatch(commands, /Run a command|Runs|Separate working copies|Git isolation/);
  } finally { await page.unmount(); }
});
