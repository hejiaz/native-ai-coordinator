import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createDefaultPolicy, taskPlanningPreferencesFromPolicy, type UserPolicy } from '@native-ai/policy/policy';

import type { ReadResults, SeatIdentity } from '../shared/contracts.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { shownIdentity, VISUAL_TARGETS } from '../renderer/development/visual-team-fixture.ts';
import { targetRow } from '../renderer/target-display.ts';
import { benchEntries, type BenchEntry } from '../renderer/views/task/team-model.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;
type Task = NonNullable<DesktopAppState['task']>;
const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
const CODEX = shownIdentity(VISUAL_TARGETS.codex, 'Codex');
const ACCOUNTS = new Map([['openai-client', 'owner@example.com']]);
const ROW = { title: 'Codex', detail: 'gpt-6-codex · high · owner@example.com' };

/** What a person reads: no markup and no editor contents. */
const text = (html: string) => html.replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ').replace(/&amp;/g, '&');

test('a target row is the product, then the model, a non-default effort and the account, then an optional note', () => {
  assert.deepEqual(targetRow(CODEX, { accounts: ACCOUNTS }), ROW);
  assert.deepEqual(targetRow(CODEX, { accounts: ACCOUNTS, note: '68% left · resets in 2d' }),
    { ...ROW, note: '68% left · resets in 2d' });
  const research = shownIdentity(VISUAL_TARGETS.research, 'Gemini Deep Research');
  assert.deepEqual(targetRow(research), { title: 'Gemini Deep Research', detail: 'gemini-pro' },
    'a product\'s own effort and an unnamed account say nothing');
});

const { AvailableList } = await importView<{ AvailableList: View<{ entries: BenchEntry[] }> }>(
  '../renderer/views/task/available-list.tsx');
const { PlanChoices } = await importView<{ PlanChoices: View<{
  value: ReturnType<typeof taskPlanningPreferencesFromPolicy>; targets: SeatIdentity[]; planners?: SeatIdentity[];
  accounts?: ReadonlyMap<string, string>; onChange(): void;
}> }>('../renderer/planning-controls.tsx');
const { PlannerSection } = await importView<{ PlannerSection: View<ViewProps> }>(
  '../renderer/views/settings/planner-section.tsx');
const { ApprovalsPanel } = await importView<{
  ApprovalsPanel: View<ViewProps & { docked: boolean; onClose(): void }>;
}>('../renderer/views/approvals-panel.tsx');

test('one identity renders the same row among who is available, in Prefer and Exclude, as a pinned '
  + 'planner choice, on a dispatch approval and among the new task\'s options', async () => {
  // The planning editor's fields sit in a fold, so they render on their own here.
  const controller = createDesktopAppController(createVisualFixture('?fixture=team').api);
  await controller.start();
  const state = controller.getState();
  const connections: ReadResults['connection_status'] = {
    revision: 1, subscriptionAccounts: [],
    connections: [{ connectionId: 'openai-client', revision: 1, providerId: 'openai', method: 'official_client', modes: [],
      label: 'OpenAI Codex client', accountName: 'owner@example.com', status: 'connected', billing: 'subscription',
      checkedAt: null }],
    targets: [{ ...state.connections!.targets[0]!, identity: CODEX, plans: true }],
  };
  const withConnections = { ...state, connections };
  const roster = [{ identity: CODEX, status: 'offered' as const }];
  const task: Task = { ...state.task!, team: { ...state.task!.team, roster } };
  // Rendering alone: the row is the same wherever a planner is chosen, whatever the target.
  const pinned: UserPolicy = { ...createDefaultPolicy(), providers: { openai: { accounts: { 'openai-client': {
    enabled: true, modes: { coding_agent: { enabled: true, models: { 'gpt-6-codex': {
      enabled: true, efforts: { high: true } } } } } } } } }, router: { ...createDefaultPolicy().router,
    planner: { providerId: 'openai', accountBindingId: 'openai-client',
      nativeModeId: 'coding_agent', modelId: 'gpt-6-codex', effortId: 'high' } } };
  const dispatch = {
    approvalId: 'dispatch-approval:one', taskId: 'task:launch', target: CODEX,
    summary: 'Send this step to Codex', decision: 'pending', revision: 1,
    actionDigest: 'a'.repeat(64),
  } satisfies ReadResults['approvals']['items'][number];
  const preferences = taskPlanningPreferencesFromPolicy(pinned);
  const consumers: Array<[string, React.ReactElement]> = [
    ['bench', React.createElement(AvailableList, {
      entries: benchEntries(task.team, [], new Date().toISOString(), ACCOUNTS) })],
    ['prefer, exclude and the planner on New task and in the Plan dialog', React.createElement(PlanChoices, {
      value: preferences, targets: [CODEX], planners: [CODEX], accounts: ACCOUNTS, onChange: () => undefined })],
    ['pinned planner', React.createElement(PlannerSection, {
      app, state: { ...withConnections, policyDraft: JSON.stringify(pinned) } })],
    ['dispatch approval', React.createElement(ApprovalsPanel, { docked: true, onClose: () => undefined,
      app, state: { ...withConnections, approvals: { revision: 1, items: [dispatch] } } })],
  ];
  for (const [where, element] of consumers) {
    const shown = text(renderToStaticMarkup(element));
    assert.ok(shown.includes(`${ROW.title} `) && shown.includes(ROW.detail), `${where} shows the row: ${shown}`);
    assert.doesNotMatch(shown, /openai · coding_agent|coding_agent/, `${where} shows no provider or mode id`);
  }
});
