import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { activityWord, workingFor } from '../renderer/format.ts';
import { liveStage, plannerWord, type StageView } from '../renderer/views/task/team-model.ts';
import { importView } from './tsx-views.ts';
import { TaskScreen } from './task-screen.ts';

type View<P> = (props: P) => React.JSX.Element | null;
type Task = NonNullable<DesktopAppState['task']>;
const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
const AXES = ['Delivery', 'Turn', 'Artifact', 'Assignment', 'Cancellation'];

const { TechnicalDetailsOpen } = await importView<{ TechnicalDetailsOpen: React.Context<boolean> }>(
  '../renderer/components/technical-details.tsx');
type PanelView = View<ViewProps & {
  task: Task; view: StageView; docked: boolean; onClose(): void; onOpen(): void; onPlan(): void;
}>;
const { SeatPanel } = await importView<{ SeatPanel: View<ViewProps & {
  task: Task; view: StageView; sessionId: string; docked: boolean; onClose(): void; onOpen(): void;
}> }>('../renderer/views/task/seat-panel.tsx');
const { PlannerPanel } = await importView<{ PlannerPanel: PanelView }>('../renderer/views/task/planner-panel.tsx');
const panelProps = { docked: true, onClose: () => undefined, onOpen: () => undefined, onPlan: () => undefined };

async function fixtureState(fixture: string): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}

const render = (element: React.ReactElement, open: boolean) => renderToStaticMarkup(
  React.createElement(TechnicalDetailsOpen.Provider, { value: open }, element));

/** The markup inside each technical details disclosure, and the markup outside every one. */
function split(html: string): { inside: string[]; outside: string } {
  const inside: string[] = [];
  const outside = html.replace(/<details class="technical-details"[^>]*>[\s\S]*?<\/details>/g, (block) => {
    inside.push(block);
    return '';
  });
  return { inside, outside };
}


test('every lifecycle axis renders once per step, through one Lifecycle, only inside technical details', async () => {
  const state = await fixtureState('team');
  const task = state.task!;
  const steps = (sessionId: string) => task.sessions.find((session) => session.sessionId === sessionId)!
    .assignments.length;
  const consumers: Array<[string, React.ReactElement, number]> = [
    ...task.sessions.map(({ sessionId, identity }): [string, React.ReactElement, number] => [
      `${identity.displayName}'s panel`, React.createElement(SeatPanel, { app, state, task, sessionId,
        view: liveStage(task.team), ...panelProps }), steps(sessionId)]),
    ['the planner\'s panel', React.createElement(PlannerPanel, { app, state, task, view: liveStage(task.team),
      ...panelProps }), task.planning.frontier!.actions.length],
  ];
  for (const [where, element, count] of consumers) {
    assert.ok(count > 0, `${where} has steps to show`);
    const closed = render(element, false);
    for (const axis of AXES) {
      const spelled = new RegExp(`<small>${axis}</small>|${axis}: |${axis} [a-z_]+;|<dt>${axis}</dt>`, 'i');
      assert.doesNotMatch(closed, spelled, `${where}: no ${axis} axis on the default view`);
    }
    const open = split(render(element, true));
    for (const axis of AXES) {
      assert.doesNotMatch(open.outside, new RegExp(`<dt>${axis}</dt>`),
        `${where}: ${axis} only inside technical details`);
      const drawn = open.inside.join('').match(new RegExp(`<dt>${axis}</dt>`, 'g'))?.length ?? 0;
      assert.equal(drawn, count, `${where}: ${axis} once for each of its ${count} steps`);
    }
    assert.match(open.inside.join(''), /<dl[^>]*class="lifecycle"/, `${where} draws the axes through Lifecycle`);
  }
  const screen = render(React.createElement(TaskScreen, { app, state }), true);
  assert.doesNotMatch(split(screen).inside.join(''), /class="lifecycle"/, 'the task screen itself draws no axes');
});

test('a step\'s exact inputs are in the planner panel\'s technical details', async () => {
  const state = await fixtureState('build-review');
  const view = liveStage(state.task!.team);
  const open = render(React.createElement(PlannerPanel, { app, state, task: state.task!, view, ...panelProps }), true);
  assert.match(open, /<dt>Exact inputs<\/dt><dd>[^<]*@sha256:51af…9c2e/);
  assert.doesNotMatch(render(React.createElement(PlannerPanel, { app, state, task: state.task!, view,
    ...panelProps }), false), /sha256/, 'none of it on the default view');
});

test('a seat\'s state word is main\'s seat activity, read as its step\'s verb while it works, never derived again',
  async () => {
    for (const fixture of ['team', 'running', 'failed', 'stopping', 'many-seats', 'outcome-unknown']) {
      const state = await fixtureState(fixture);
      const task = state.task!;
      const page = renderToStaticMarkup(React.createElement(TaskScreen, { app, state }));
      const html = page.slice(page.indexOf('aria-label="Team"'), page.indexOf('class="stage-foot'));
      const pills = [...html.matchAll(/class="status tone-[a-z]+(?: [a-z-]+)*">([^<]+)</g)]
        .map(([, word]) => word!.trim());
      // A closed seat folds away, and the planner says its own word: nothing while it idles and its team works,
      // Waiting while the task waits on its owner.
      const summary = state.bootstrap!.tasks.find(({ taskId }) => taskId === task.taskId);
      const pending = (state.approvals?.items ?? []).filter(({ taskId, decision }) => taskId === task.taskId
        && decision === 'pending');
      const word = plannerWord(task, liveStage(task.team), new Set(summary?.attention.map(({ kind }) => kind)), true,
        pending);
      // A working seat whose turn records its start adds how long it has run.
      const now = new Date().toISOString();
      const expected = task.team.members.filter(({ role, activity }) => activity !== 'closed'
        && !(role === 'planner' && word === 'silent'))
        .map(({ role, activity, turnStartedAt }) => role === 'planner' && word === 'waiting' ? 'Waiting'
          : role === 'worker' && activity === 'working' && turnStartedAt
            ? workingFor(turnStartedAt, now) : activityWord(activity));
      assert.deepEqual([...pills].sort(), [...expected].sort(), `${fixture}: the pills read main's activities`);
    }
  });


test('a seat\'s panel words it as the stage does, from main\'s seat activity', async () => {
  for (const fixture of ['team', 'outcome-unknown']) {
    const state = await fixtureState(fixture);
    const task = state.task!;
    for (const member of task.team.members.filter(({ role }) => role === 'worker')) {
      const html = renderToStaticMarkup(React.createElement(SeatPanel, {
        app, state, task, sessionId: member.sessionId, view: liveStage(task.team), ...panelProps }));
      const word = html.match(/class="status tone-[a-z]+(?: [a-z-]+)*">([^<]+)</)?.[1];
      assert.equal(word, activityWord(member.activity),
        `${fixture}: ${member.identity.displayName}'s panel words it as the stage does`);
    }
  }
});
