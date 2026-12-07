import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { FIXTURE_TIME_ZONE } from '../renderer/development/visual-world-fixture.ts';
import { liveStage, type StageSeat } from '../renderer/views/task/team-model.ts';
import { isFocused, mount, type Mounted, text } from './dom.ts';
import { importView } from './tsx-views.ts';
import { openDetails, TaskScreen } from './task-screen.ts';

process.env.TZ = FIXTURE_TIME_ZONE;

type View<P> = (props: P) => React.JSX.Element | null;
type Task = NonNullable<DesktopAppState['task']>;

const { SeatRow } = await importView<{ SeatRow: View<{
  seat: StageSeat; approval?: unknown; busy?: boolean; onOpen?(): void;
}> }>('../renderer/components/seat-card.tsx');

/** A controller stand-in that records each call by name and answers it at once. */
function recordingApp(): { app: ViewProps['app']; calls: Array<[string, unknown[]]> } {
  const calls: Array<[string, unknown[]]> = [];
  const app = new Proxy({}, { get: (_, name) => (...args: unknown[]) => {
    calls.push([String(name), args]);
    return Promise.resolve();
  } }) as ViewProps['app'];
  return { app, calls };
}
async function fixtureState(fixture: string): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}
const markup = (state: DesktopAppState) => renderToStaticMarkup(React.createElement(TaskScreen,
  { app: recordingApp().app, state }));
/** The fixture's task screen with Details open, the map these tests check, unless `plain`. */
async function stage(fixture: string, run: (page: Mounted, state: DesktopAppState,
  calls: Array<[string, unknown[]]>) => Promise<void>, edit?: (state: DesktopAppState) => DesktopAppState,
  { plain = false } = {}) {
  const loaded = await fixtureState(fixture);
  const state = edit ? edit(loaded) : loaded;
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state }));
  try {
    if (!plain) await openDetails(page);
    await run(page, state, calls);
  } finally { await page.unmount(); }
}
const card = (page: Mounted, name: string) => [...page.root.querySelectorAll('.seat-card')]
  .find((element) => element.querySelector('.seat-name')?.textContent === name);
/** The state with the named seat taking a turn whose send started at `turnStartedAt`. */
const turnFrom = (state: DesktopAppState, name: string, turnStartedAt: string): DesktopAppState => ({ ...state,
  task: { ...state.task!, team: { ...state.task!.team, members: state.task!.team.members.map((member) =>
    member.identity.displayName === name ? { ...member, turnStartedAt } : member) } } });

test('a task opens on a plain step list; Details holds the map, Live and Replay, the activity line and the Plan chip',
  async () => {
    await stage('parallel', async (page) => {
      const team = () => page.find('section[aria-label=Team]')!;
      assert.equal(team().getAttribute('data-form'), 'rows', 'each step a row: product, state and instruction');
      assert.ok(page.has('.stage-seat-rows .seat-row'), 'the steps as rows');
      assert.equal(page.has('.stage-foot'), false, 'no Live, Replay or activity line');
      assert.equal(page.has('.planner-unit button[aria-label="Change the plan"]'), false, 'no Plan chip');
      const details = page.find('button.stage-details')!;
      assert.equal(text(details), 'Details');
      assert.equal(details.getAttribute('aria-expanded'), 'false');
      await page.click(details);
      assert.equal(page.find('button.stage-details')!.getAttribute('aria-expanded'), 'true');
      assert.equal(team().getAttribute('data-form'), 'cards', 'the map, by fit');
      assert.ok(page.has('.stage-foot'), 'Live, Replay and the activity line');
      assert.ok(page.has('.planner-unit button[aria-label="Change the plan"]'), 'the Plan chip');
    }, undefined, { plain: true });
  });

test('closing Details while replaying returns the stage, the thread and the composer to live', async () => {
  await stage('running', async (page) => {
    await page.click(page.find('[aria-label="Team view mode"] button', 'Replay')!);
    assert.match(page.find('section[aria-label=Team]')!.className, /\bpast\b/, 'replaying');
    assert.ok(page.has('.composer textarea:disabled'), 'the composer waits for Live');
    await page.click(page.find('button.stage-details', 'Hide details')!);
    assert.doesNotMatch(page.find('section[aria-label=Team]')!.className, /\bpast\b/, 'live again');
    assert.equal(page.has('.as-of'), false);
    assert.equal(page.has('.composer textarea:disabled'), false, 'the composer takes instructions again');
    await openDetails(page);
    assert.equal(page.has('.stage-foot.replaying'), false, 'reopened Details is live');
  });
});

test('the planner leads the stage in one pill with its Plan chip, and Up next waits beside it', async () => {
  await stage('running', async (page) => {
    const planner = page.find('section[aria-label=Team] .planner-unit')!;
    assert.match(text(planner), /^Ch ChatGPT Planning… Plan$/, 'the planner, its state and its Plan chip');
    assert.ok(page.has('section[aria-label=Team] .planner-unit button[aria-label="Change the plan"]'), 'the Plan chip');
    assert.equal(text(page.find('.up-next')), 'Up next Develop positioning alternatives');
  });
  await stage('many-seats', async (page) => {
    assert.match(text(page.find('.planner-unit')), /^Ch ChatGPT Plan$/,
      'a planner idle while its team works says nothing');
    assert.equal(text(page.find('.up-next')), 'Up next Translate the welcome email into Japanese +1');
    assert.equal(text(page.find('.also-team')),
      'Also on the team Ki Kimi Idle Ge Gemini Finished Ds DeepSeek Finished 1 closed',
      'seats beyond the row as chips, and the closed ones folded behind their count');
  });
  await stage('planner-question', async (page) => {
    const planner = page.find('.planner-unit')!;
    assert.match(planner.className, /\bneeds\b/, 'a question raises the planner');
    assert.match(text(planner), /Has a question for you/);
    assert.equal(text(page.find('.up-next')), 'Up next Write the webinar script',
      'main records no wait on the answer, so Up next claims none');
  });
  await stage('stopping', async (page) => {
    assert.match(text(page.find('.planner-unit')), /^Ch ChatGPT Stopped$/, 'no plan to change once stopped');
    assert.equal(page.has('.up-next'), false, 'nothing waits up next while the task stops');
  });
});

test('a working seat shows a dot, its verb and its turn\'s time; a stale input is named on its card', async () => {
  await stage('running', async (page) => {
    const codex = card(page, 'Codex')!;
    assert.doesNotMatch(codex.className, /\bneeds\b/);
    assert.ok(text(codex).endsWith('Working · 6 min Review the brief revision against the acceptance criteria '
      + 'Working from an older launch-brief.md'), text(codex));
    assert.equal(page.root.querySelectorAll('marker, .team-arrow').length, 0, 'no arrowheads');
  });
});

test('a working seat says how long its turn has run since its send started, on its card and its row, a minute at a '
  + 'time', async () => {
  const now = Date.parse('2026-10-20T10:00:00.000Z');
  const startedAt = new Date(now - 41 * 60_000).toISOString();
  mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  try {
    const pill = (page: Mounted, name: string) => text(card(page, name)?.querySelector('.seat-open .status'));
    await stage('running', async (page, state) => {
      assert.equal(pill(page, 'Codex'), 'Working · 41 min');
      assert.equal(pill(page, 'Gemini Deep Research'), 'Working…', 'a turn with no send recorded shows no time');
      await act(async () => { mock.timers.tick(60_000); });
      assert.equal(pill(page, 'Codex'), 'Working · 42 min', 'the time moves on once a minute');
      const codex = liveStage(state.task!.team).seats.find(({ displayName }) => displayName === 'Codex')!;
      const row = (seat: StageSeat) => text({ innerHTML: renderToStaticMarkup(React.createElement(SeatRow,
        { seat })) });
      assert.match(row(codex), /Working · 42 min$/, 'the compact row and the phone\'s roster say it too');
    }, (state) => turnFrom(state, 'Codex', startedAt));
  } finally { mock.timers.reset(); }
});

test('a failed seat offers only Open in its product; an unknown outcome asks to check',
  async () => {
    await stage('failed', async (page) => {
      const codex = card(page, 'Codex')!;
      assert.match(codex.className, /\bfailed\b/);
      assert.ok(text(codex).includes('Failed Add inline validation to the email and password fields'), text(codex));
      const actions = [...codex.querySelectorAll('button')].filter((button) => !button.classList.contains('seat-open'));
      assert.deepEqual(actions.map((button) => button.textContent), ['Open in Codex']);
    }, (state) => ({ ...state, task: { ...state.task!, sessions: state.task!.sessions.map((session) =>
      session.identity.displayName === 'Codex' ? { ...session, nativeUrl: 'https://chatgpt.com/codex/tasks/1' }
        : session) } }));
    await stage('outcome-unknown', async (page, _state, calls) => {
      const gemini = card(page, 'Gemini Deep Research')!;
      assert.match(gemini.className, /\bneeds\b.*\bunknown\b|\bunknown\b.*\bneeds\b/);
      assert.match(text(gemini), /^Gd Gemini Deep Research Outcome unknown /);
      assert.ok(text(gemini).includes(' This step may not have reached Gemini Deep Research. Nothing is resent on its '
        + 'own.'), text(gemini));
      const check = page.find('.seat-card [data-outcome-primary]')!;
      assert.equal(check.textContent, 'Check again');
      await page.click(check);
      assert.deepEqual(calls.filter(([name]) => name === 'openSession'), [['openSession', ['session:research']]]);
      await page.click(page.find('.state-link', 'Review ›')!);
      assert.ok(isFocused(gemini.querySelector('[data-outcome-primary]')), 'Review › focuses Check again');
    });
  });

test('a file still being written reads as moving only while its maker moves; otherwise it reads incomplete',
  async () => {
  const audience = (page: Mounted) => [...page.root.querySelectorAll('.stage-shelf .file-chip')]
    .find((element) => element.textContent?.startsWith('audience-evidence.md'));
  await stage('running', async (page) => {
    assert.equal(text(audience(page)), 'audience-evidence.md writing…');
    assert.match(audience(page)?.className ?? '', /\bwriting\b/, 'its maker is checking');
  });
  await stage('recovery', async (page) => {
    const chip = audience(page);
    assert.equal(text(chip), 'audience-evidence.md incomplete', 'its maker\'s outcome is unknown');
    assert.doesNotMatch(chip?.className ?? '', /\bwriting\b/, 'not in the colour of something moving');
  });
  await stage('stopping', async (page) => {
    const chip = [...page.root.querySelectorAll('.stage-shelf .file-chip')]
      .find((element) => element.textContent?.startsWith('pricing-pages.md'));
    assert.equal(text(chip), 'pricing-pages.md incomplete', 'its maker was asked to stop, so it will not finish it');
    assert.doesNotMatch(chip?.className ?? '', /\bwriting\b/);
  }, (state) => ({ ...state, task: { ...state.task!, team: { ...state.task!.team,
    outputs: state.task!.team.outputs.map((output) => output.label === 'pricing-pages.md'
      ? { ...output, readiness: 'writing' } : output) } } }));
});

test('an unknown outcome keeps Check again and Open on one row', async () => {
  await stage('outcome-unknown', async (page) => {
    const open = card(page, 'Gemini Deep Research')
      ?.querySelector('.seat-actions button:not([data-outcome-primary])');
    assert.equal(text(open), 'Open', 'short, beside Check again');
    assert.equal(open?.getAttribute('aria-label'), 'Open in Gemini Deep Research');
  }, (state) => ({ ...state, task: { ...state.task!, sessions: state.task!.sessions.map((session) =>
    session.identity.displayName === 'Gemini Deep Research'
      ? { ...session, nativeUrl: 'https://gemini.google.com/app/1' } : session) } }));
});

test('the foot\'s latest event is one the screen does not already show: not a file the thread shows', async () => {
  await stage('many-seats', async (page) => {
    assert.equal(text(page.find('.foot-latest')), '10:10 Codex received welcome-copy.md',
      'a hand-off, newer than DeepSeek\'s file, which its answer carries in the thread');
  });
  await stage('dispatch', async (page) => {
    assert.equal(text(page.find('.foot-latest')), '10:43 Claude Cowork received signup-spec.md');
  });
});

test('the planner says Waiting while the task waits on its owner, and nothing once the task is over', async () => {
  for (const fixture of ['dispatch', 'outcome-unknown']) {
    await stage(fixture, async (page) => {
      assert.match(text(page.find('.planner-unit .planner-who')), /^Ch ChatGPT Waiting$/, fixture);
    });
  }
  await stage('finished', async (page) => {
    assert.equal(text(page.find('.planner-unit')), 'Ch ChatGPT', 'no word and no Plan chip on a finished task');
  });
});

test('the planner\'s request to send a step expands Up next into a band with the decision', async () => {
  await stage('dispatch', async (page, _state, calls) => {
    const band = page.find('.dispatch-band')!;
    assert.match(band.className, /\bneeds\b/);
    assert.match(text(band), new RegExp('^Up next Cx Codex Add inline validation to the email and password fields '
      + 'Needs your approval Send this step to Codex · gpt-6-codex · high Allow once Deny$'),
    'the step it would send on the top row, the decision as sending it to the product');
    assert.equal(page.has('.up-next'), false, 'the chair became the band');
    await page.click(band.querySelector('[data-approval-primary]')!);
    assert.deepEqual(calls.filter(([name]) => name === 'decideApproval'),
      [['decideApproval', ['dispatch-approval:signup', 'allow_once']]]);
  });
});

test('files sit on the shelf by name with only what is unusual, and lines carry no hash and no end mark', async () => {
  await stage('running', async (page) => {
    const chips = [...page.root.querySelectorAll('.stage-shelf .file-chip')].map(text);
    assert.deepEqual(chips.sort(), ['audience-evidence.md writing…', 'launch-brief.md', 'launch-notes.md from you']);
    assert.doesNotMatch(text(page.find('section[aria-label=Team]')), /[0-9a-f]{4}…[0-9a-f]{4}|sha256|Shared files/i);
  });
  await stage('stopping', async (page) => {
    const chips = [...page.root.querySelectorAll('.file-chip')].map(text);
    assert.ok(chips.includes('pricing-pages.md incomplete'), 'the page Gemini was saving when the task stopped');
    assert.ok(chips.includes('apps.md from you'), 'the list both researchers read');
  });
  await stage('many-seats', async (page) => {
    assert.ok([...page.root.querySelectorAll('.file-chip')].map(text).includes('brand-voice.md from you'),
      'the voice guide Claude Cowork reads');
  });
});

test('the foot names the newest event not on screen and an abnormal allowance, and opens Activity in place',
  async () => {
  await stage('running', async (page) => {
    const foot = page.find('.stage-foot')!;
    assert.equal(text(foot), 'Live Replay 09:27 Gemini Deep Research received launch-brief.md Activity › · DeepSeek back '
      + 'in 35 min ›', 'the newest event not on screen');
    assert.doesNotMatch(text(page.find('section[aria-label=Team]')), /% left|Also available/, 'healthy is silent');
    await page.click(page.find('.stage-foot button', 'Activity ›')!);
    const open = page.find('.foot-open')!;
    assert.deepEqual([...open.querySelectorAll('h3')].map(text), ['Up next', 'Activity', 'Also available']);
    assert.equal(text(page.find('.foot-latest')), '', 'opened, the newest event is said once, in Activity');
    assert.match(text(open), /09:27 Gemini Deep Research began working: Test the audience narrative against current /,
      'in full in Activity');
    assert.match(text(open), /Claude Code 41% left/, 'healthy allowances where they belong');
    assert.ok(page.has('.foot-open button', 'Replay from the start'));
  });
  await stage('stopping', async (page) => {
    assert.doesNotMatch(text(page.find('.stage-foot')), /available|back in/, 'no one to call on while stopping');
  });
});

test('Replay opens paused at the first event with Play focused, rewinds the stage, the thread and the header, and '
  + 'offers nothing live', async () => {
  await stage('running', async (page, state) => {
    await page.click(page.find('[aria-label="Team view mode"] button', 'Replay')!);
    const play = page.find('.stage-foot button[aria-label="Play"]')!;
    assert.ok(isFocused(play), 'Play takes focus; nothing plays on its own');
    assert.match(text(page.find('.stage-foot')), /1 of \d+ events/);
    assert.match(text(page.find('.stage-foot')), /Rebuilt from records/);
    assert.match(page.find('section[aria-label=Team]')!.className, /\bpast\b/);
    assert.match(text(page.find('.as-of')), /^As of \d\d:\d\d$/);
    assert.equal(text(page.find('.task-header .state-line')),
      '09:21 Claude Cowork began working: Draft the launch brief from the notes', 'the narration');
    assert.equal(page.has('.planner-unit .status'), false, 'the replayed planner shows no state of its own');
    assert.ok(page.has('.task-header button:disabled', 'Pause'), 'Pause waits for Live');
    const composer = page.find('textarea[data-composer]')!;
    assert.ok(composer.hasAttribute('disabled'));
    assert.equal(composer.getAttribute('placeholder'), 'Replaying. Return to Live to act.');
    assert.equal(page.has('.seat-card .status'), false,
      'a replayed seat shows no state: main keeps none for then, and the narration says what happened');
    const first = state.task!.team.timeline[0]!.at;
    const later = state.task!.conversation.filter(({ timestamp }) => timestamp > first);
    assert.ok(later.length > 0 && page.has('ol.thread li'), 'the thread, rewound');
    for (const item of later) {
      const words = item.kind === 'native_outcome' ? item.conciseFinding : item.kind === 'user_instruction' ? item.text
        : undefined;
      if (words) assert.doesNotMatch(text(page.find('ol.thread')), new RegExp(words.slice(0, 24)),
        'the thread shows only what had happened by then');
    }
    await page.click(page.find('.stage-foot button[aria-label="Next event"]')!);
    assert.match(text(page.find('.stage-foot')), /2 of \d+ events/);
    await page.click(page.find('[aria-label="Team view mode"] button', 'Live')!);
    assert.equal(page.find('section[aria-label=Team]')!.className.includes('past'), false, 'back to Live');
  });
});

test('replay offers no live decision anywhere on the stage, the dispatch approval under the planner included',
  async () => {
  await stage('dispatch', async (page) => {
    assert.ok(page.has('.dispatch-band [data-approval-primary]'), 'live, the planner asks before it sends');
    await page.click(page.find('[aria-label="Team view mode"] button', 'Replay')!);
    await page.click(page.find('.stage-foot button[aria-label="Next event"]')!);
    assert.match(text(page.find('.stage-foot')), /Live now The planner asks before sending a step to Codex/,
      'the foot names what waits on you live');
    assert.equal(page.has('.dispatch-band'), false, 'the past holds no decision to take');
    assert.equal(page.has('[data-approval-primary]'), false, 'nor any other decision on the stage');
  });
});

test('the compact row carries the planner\'s request to send a step as a band joined to it, and the stale flag in the '
  + 'objective\'s place', async () => {
  const dispatch = await fixtureState('dispatch');
  const approval = dispatch.approvals!.items.find(({ decision }) => decision === 'pending');
  const row = renderToStaticMarkup(React.createElement(SeatRow, { seat: liveStage(dispatch.task!.team).planner!,
    approval, busy: false }));
  assert.match(row, /class="seat-row[^"]*\bneeds\b/);
  assert.match(row, /class="row-band"[\s\S]*data-approval-primary/);
  const codex = liveStage((await fixtureState('team')).task!.team).seats
    .find(({ displayName }) => displayName === 'Codex');
  const stale = renderToStaticMarkup(React.createElement(SeatRow, { seat: codex! }));
  assert.match(stale, /class="seat-note stale"><svg[^>]*class="icon small"[\s\S]*Working from an older/,
    'the stale flag keeps its warning mark in the row');
  assert.doesNotMatch(stale, /Review the brief revision/, 'the stale flag takes the objective\'s place');
});

test('a task no one has joined yet shows the planner choosing its first step', async () => {
  const state = await fixtureState('running');
  const task: Task = { ...state.task!, team: { ...state.task!.team, members: [], waiting: [], outputs: [],
    handoffs: [], timeline: [] } };
  const html = markup({ ...state, task });
  assert.match(html, /Choosing the first step…/);
  assert.doesNotMatch(html, /No native session has joined yet/);
});

/** The state with each named product's session opening in its own product. */
const openable = (...names: string[]) => (state: DesktopAppState): DesktopAppState => ({ ...state, task: {
  ...state.task!, sessions: state.task!.sessions.map((session) => names.includes(session.identity.displayName)
    ? { ...session, nativeUrl: `https://example.com/${session.sessionId}` } : session) } });
/** Steps replay forward until the header narrates an event matching `event`. */
async function replayTo(page: Mounted, event: RegExp): Promise<void> {
  await page.click(page.find('[aria-label="Team view mode"] button', 'Replay')!);
  for (let step = 0; step < 20 && !event.test(text(page.find('.task-header .state-line'))); step += 1) {
    await page.click(page.find('.stage-foot button[aria-label="Next event"]')!);
  }
  assert.match(text(page.find('.task-header .state-line')), event);
}

test('a seat replayed at its failure does not offer its live Open in', async () => {
  await stage('failed', async (page) => {
    assert.match(text(card(page, 'Codex')), /Open in Codex/, 'live');
    await replayTo(page, /Codex could not finish/);
    const codex = text(card(page, 'Codex'));
    assert.equal(Boolean(card(page, 'Codex')!.querySelector('.status')), false,
      'the narration says it failed; the replayed seat shows no state, neither Failed nor Idle');
    assert.doesNotMatch(codex, /Open in Codex/, 'the past offers nothing live');
  }, openable('Codex'));
});

test('an unknown outcome offers Check again only where its product can be asked again', async () => {
  await stage('outcome-unknown', async (page) => {
    assert.equal(page.has('[data-outcome-primary]'), false, 'no Check again for a session that cannot be checked');
    assert.match(text(card(page, 'Gemini Deep Research')), /Nothing is resent on its own\. Open in Gemini Deep/);
  }, (state) => openable('Gemini Deep Research')({ ...state, task: { ...state.task!, sessions: state.task!.sessions
    .map((session) => ({ ...session, revalidateSupport: 'unsupported' as const })) } }));
});

test('while the planner asks before sending a step, Up next is that band alone, never a second chair beside it',
  async () => {
    await stage('dispatch', async (page) => {
      assert.ok(page.has('.dispatch-band'));
      assert.equal(page.has('.up-next'), false, 'no second chair beside the band');
      assert.doesNotMatch(text(page.find('.dispatch-band')), /Shorten the password error copy/,
        'the band names the step it asks to send, not another queued one');
    }, (state) => ({ ...state, task: { ...state.task!, team: { ...state.task!.team, waiting: [{
      assignmentId: 'assignment:copy', objective: 'Shorten the password error copy',
      since: state.task!.team.timeline.at(-1)!.at }] } } }));
  });

test('replay keeps the Plan chip from changing the live task, and the foot names no one '
  + 'to call on', async () => {
  await stage('running', async (page) => {
    assert.ok(page.has('.planner-plan:not(:disabled)'), 'live, the Plan chip opens the Plan dialog');
    await replayTo(page, /began/);
    assert.ok(page.has('.planner-plan:disabled'), 'in replay it waits for Live');
    assert.doesNotMatch(text(page.find('.stage-foot')), /available|back in/, 'no one to call on in the past');
  });
});

test('the canvas carries no notes line: late answers are in the thread', async () => {
  await stage('recovery', async (page) => {
    assert.equal(page.has('section[aria-label="Task progress"]'), false);
  });
  await stage('finished', async (page) => {
    assert.doesNotMatch(text(page.root), /kept apart from the current work/);
    assert.match(text(page.find('ol.thread')), /Late/, 'each late answer says so in the thread');
  });
});

test('the example world draws each state as main records it: one decision at a time, the pause its phase says, and '
  + 'each product opening in its own app', async () => {
  await stage('outcome-unknown', async (page) => {
    assert.match(text(page.find('.task-header .state-line')), /^Paused · /, 'a task paused on an unknown outcome');
    assert.equal(page.root.querySelectorAll('.seat-card.needs').length, 1, 'the unknown outcome is the one decision');
    assert.equal(page.has('[data-approval-primary]'), false, 'no approval from a finished seat');
    assert.ok(page.has('.seat-card button[aria-label="Open in Gemini Deep Research"]'));
  });
  await stage('dispatch', async (page) => {
    assert.match(text(page.find('.task-header .state-line')), /^Waiting · /);
    assert.ok(page.has('.task-header button', 'Pause') && !page.has('.task-header button', 'Resume'),
      'a task waiting on a dispatch approval is running, so it offers Pause');
  });
  await stage('failed', async (page) => {
    assert.ok(page.has('.seat-card button', 'Open in Codex'), 'the failed seat opens in its product');
  });
});

test('a stopping task says which seats it still waits for, in place of main\'s headline, and calls on no one',
  async () => {
    await stage('stopping', async (page) => {
      assert.equal(text(page.find('.task-header .state-line')),
        'Stopping… · waiting for Gemini Deep Research and DeepSeek to stop');
      assert.deepEqual([...page.root.querySelectorAll('.foot-links button')].map(text), ['Activity ›'],
        'neither who is available nor an allowance while the task stops');
    });
  });
