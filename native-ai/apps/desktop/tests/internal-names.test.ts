import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { DESKTOP_VIEW_IDS } from '../renderer/navigation.ts';
import { liveStage, type StageView } from '../renderer/views/task/team-model.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;

const { AppShell } = await importView<{ AppShell: View<ViewProps> }>('../renderer/app-shell.tsx');
const { PhoneHome } = await importView<{ PhoneHome: View<ViewProps & {
  link: 'live' | 'unreachable'; onOpen(): void; onAllowance(): void; onRetry(): void;
}> }>('../renderer/remote/phone-home.tsx');
const { PhoneTask } = await importView<{ PhoneTask: View<ViewProps & { onBack(): void; onSheet(): void }> }>(
  '../renderer/remote/phone-task.tsx');
type Task = NonNullable<DesktopAppState['task']>;
type PanelProps = ViewProps & {
  task: Task; view: StageView; docked: boolean; onClose(): void; onOpen(): void; onPlan(): void;
};
const { SeatPanel } = await importView<{ SeatPanel: View<PanelProps & { sessionId: string }> }>(
  '../renderer/views/task/seat-panel.tsx');
const { PlannerPanel } = await importView<{ PlannerPanel: View<PanelProps> }>(
  '../renderer/views/task/planner-panel.tsx');
const { AvailablePanel } = await importView<{ AvailablePanel: View<PanelProps> }>(
  '../renderer/views/task/available-panel.tsx');
const { FilePanel } = await importView<{ FilePanel: View<PanelProps & { artifactId?: string }> }>(
  '../renderer/views/task/file-panel.tsx');

/** Every fixture that draws a screen; the phone's unreachable and refused fixtures answer no read at all. */
const FIXTURES = [
  'onboarding', 'new-task', 'parallel', 'build-review', 'allowance', 'approval', 'settings', 'models',
  'empty', 'loading', 'error', 'recovery', 'team', 'running', 'many-seats', 'outcome-unknown', 'failed', 'dispatch',
  'stopping', 'stopped', 'discussion', 'planner-question', 'finished', 'task-failed', 'long-timeline', 'accounts',
  'accounts-no-workspace', 'get-started', 'get-started-accounts', 'get-started-none',
];

/**
 * Provider, mode and method ids, the native-default sentinel, session ids, hashes whole or shortened, any snake_case
 * enum value, and the coordinator's own words for a step, a session or a turn.
 */
const INTERNAL = new RegExp([
  String.raw`\b(openai|anthropic|google|provider_default|official_client|coding_agent)\b`, 'session:', 'sha256:',
  String.raw`\b[a-z]+_[a-z_]+\b`, String.raw`\b[0-9a-f]{4}…[0-9a-f]{4}\b`,
  String.raw`\bnative (?:assignment|session|turns?)\b`, String.raw`\bdeliberation ceiling\b`,
].join('|'));
/** An uppercase label: two or more capitalised words in a row. */
const UPPERCASE = /\b[A-Z]{2,}(?:[ ·]+[A-Z]{2,})+\b/;

/**
 * What a person reads on a default screen: its text and its titles, labels and placeholders, without the contents of an
 * editor holding their own data, the development fixture's banner, or web addresses.
 */
function readable(html: string): string {
  const shown = html
    .replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, ' ')
    .replace(/<p class="banner development"[^>]*>[\s\S]*?<\/p>/g, ' ');
  const attributes = [...shown.matchAll(/\s(?:title|aria-label|placeholder|alt)="([^"]*)"/g)].map(([, value]) => value);
  return [shown.replace(/<[^>]+>/g, ' '), ...attributes].join(' ')
    .replace(/&#x27;/g, '\'').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/https?:\/\/\S+/g, ' ').replace(/\b(?:[a-z0-9-]+\.)+(?:com|ai|net|org|io|dev)\b/g, ' ');
}

function assertNoInternalNames(html: string, where: string): void {
  assert.doesNotMatch(html, /class="[^"]*\beyebrow\b/, `${where} draws an eyebrow`);
  const text = readable(html);
  for (const [pattern, kind] of [[INTERNAL, 'an internal name'], [UPPERCASE, 'an uppercase label']] as const) {
    const match = text.match(pattern);
    assert.equal(match, null, `${where} shows ${kind} "${match?.[0]}": …${
      match ? text.slice(Math.max(0, match.index! - 70), match.index! + 50).replace(/\s+/g, ' ') : ''}…`);
  }
}

test('no default screen, desktop or phone, shows an internal name, an id, a hash or an uppercase label', async () => {
  for (const fixture of FIXTURES) {
    const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
    // The loading fixture's first read never answers, which is the state it draws.
    await Promise.race([controller.start().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 100))]);
    for (const view of DESKTOP_VIEW_IDS) {
      controller.selectView(view);
      const state = controller.getState();
      assertNoInternalNames(renderToStaticMarkup(React.createElement(AppShell, { app: controller, state })),
        `${fixture} ${view}`);
    }
    const phone = { app: controller, state: controller.getState(), onOpen: () => undefined };
    assertNoInternalNames(renderToStaticMarkup(React.createElement(PhoneHome, { ...phone, link: 'live',
      onAllowance: () => undefined, onRetry: () => undefined })), `${fixture} phone tasks`);
    if (controller.getState().task) {
      assertNoInternalNames(renderToStaticMarkup(React.createElement(PhoneTask, { ...phone, onBack: () => undefined,
        onSheet: () => undefined })), `${fixture} phone task`);
    }
    const state = controller.getState();
    const task = state.task;
    if (!task) continue;
    const props = { app: controller, state, task, view: liveStage(task.team), docked: false,
      onClose: () => undefined, onOpen: () => undefined,
      onPlan: () => undefined };
    for (const seat of liveStage(task.team).seats) {
      assertNoInternalNames(renderToStaticMarkup(React.createElement(SeatPanel, { ...props,
        sessionId: seat.sessionId })), `${fixture} ${seat.displayName}'s panel`);
    }
    const panels = [['planner', PlannerPanel], ['available', AvailablePanel], ['files', FilePanel]] as const;
    for (const [name, panel] of panels) {
      assertNoInternalNames(renderToStaticMarkup(React.createElement(panel, props)), `${fixture} ${name} panel`);
    }
    for (const file of task.team.outputs) {
      assertNoInternalNames(renderToStaticMarkup(React.createElement(FilePanel, { ...props,
        artifactId: file.artifactId })), `${fixture} ${file.label} panel`);
    }
  }
});
