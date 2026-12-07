import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import type { ReadResults, TaskConversationItem } from '../shared/contracts.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { observedIdentity, shownIdentity, VISUAL_TARGETS } from '../renderer/development/visual-team-fixture.ts';
import { worldApprovals } from '../renderer/development/visual-world-fixture.ts';
import { accountNames, effortLabel, modelLabel, settingLabel, targetLabel } from '../renderer/target-display.ts';
import { liveStage, type StageView } from '../renderer/views/task/team-model.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;
const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];

/** Provider, mode, account, target and session ids, and the native-default sentinel, as raw ids spell them. */
const RAW = new RegExp([
  String.raw`\b(openai|anthropic|google|moonshot)\b|\bdeepseek\b(?!-v\d)|\bcoding_agent\b|\bdeep_research\b|\bcowork\b`,
  String.raw`provider_default|#(high|low|extended)\b|Target: |\/GeminiSpark|session:`,
].join('|'));

/** The text a person reads: no markup, no editor contents, no addresses. */
function shown(html: string): string {
  return html.replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, '').replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/\S+/g, '').replace(/&#x27;/g, '\'').replace(/&amp;/g, '&');
}

function assertNoRaw(html: string, where: string): void {
  const text = shown(html);
  const match = text.match(RAW);
  assert.equal(match, null, `${where} shows a raw id "${match?.[0]}" in: …${
    match ? text.slice(Math.max(0, match.index! - 60), match.index! + 60) : ''}…`);
}

async function fixtureState(fixture: string): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}

const { TechnicalDetailsOpen } = await importView<{ TechnicalDetailsOpen: React.Context<boolean> }>(
  '../renderer/components/technical-details.tsx');
const render = (element: React.ReactElement, open = false) => renderToStaticMarkup(
  React.createElement(TechnicalDetailsOpen.Provider, { value: open }, element));

test('a target is named by its product, its account only where it tells two of one provider apart, and its model '
  + 'as observed', () => {
  const codex = observedIdentity(VISUAL_TARGETS.codex, 'Codex', 'Personal Plus');
  const planner = observedIdentity(VISUAL_TARGETS.planner, 'ChatGPT', 'Personal Plus');
  const otherCodex = { ...codex, accountBindingId: 'openai-work', accountAlias: 'Work Pro' };
  assert.equal(targetLabel(codex), 'Codex');
  assert.equal(targetLabel(codex, { visible: [{ ...codex, modelId: 'another-model' }] }), 'Codex',
    'two targets on one native account need no account name');
  assert.equal(targetLabel(codex, { visible: [planner] }), 'Codex · Personal Plus',
    'browser Chat and the Codex client retain separate native identities');
  assert.equal(targetLabel(codex, { visible: [otherCodex] }), 'Codex · Personal Plus');
  assert.equal(targetLabel(codex, { account: 'always' }), 'Codex · Personal Plus');
  const unseen = shownIdentity(VISUAL_TARGETS.codex, 'Codex');
  assert.equal(targetLabel(unseen, { account: 'always' }), 'Codex', 'an unnamed account is left out, never its id');
  const accounts = new Map([['openai-client', 'owner@example.com']]);
  assert.equal(targetLabel(unseen, { account: 'always', accounts }),
    'Codex · owner@example.com');

  assert.equal(settingLabel('provider_default'), 'Native default');
  assert.equal(settingLabel('high'), 'high');
  const research = shownIdentity(VISUAL_TARGETS.research, 'Gemini Deep Research');
  assert.equal(modelLabel(research), 'gemini-pro');
  assert.equal(effortLabel(research), 'Native default');
  assert.equal(effortLabel({ effortId: 'provider_default', observedEffort: 'deep' }), 'deep (Native default)');
  assert.equal(modelLabel({ modelId: 'gpt-6', observedModel: 'gpt-6' }), 'gpt-6', 'requested only where it differs');
  assert.equal(modelLabel({ modelId: 'gpt-6', observedModel: 'gpt-6-mini' }), 'gpt-6-mini (requested gpt-6)');
});

type Task = NonNullable<DesktopAppState['task']>;
type PanelView = View<ViewProps & {
  task: Task; view: StageView; docked: boolean; onClose(): void; onOpen(): void; onPlan(): void;
}>;
const { SeatPanel } = await importView<{ SeatPanel: View<ViewProps & {
  task: Task; view: StageView; sessionId: string; docked: boolean; onClose(): void; onOpen(): void;
}> }>('../renderer/views/task/seat-panel.tsx');
const { PlannerPanel } = await importView<{ PlannerPanel: PanelView }>('../renderer/views/task/planner-panel.tsx');
const { AvailablePanel } = await importView<{ AvailablePanel: PanelView }>(
  '../renderer/views/task/available-panel.tsx');
const panelProps = { docked: true, onClose: () => undefined, onOpen: () => undefined, onPlan: () => undefined };
const { ApprovalsPanel } = await importView<{
  ApprovalsPanel: View<ViewProps & { docked: boolean; onClose(): void }>;
}>('../renderer/views/approvals-panel.tsx');
const { Thread } = await importView<{
  Thread: View<{ items: TaskConversationItem[] }>;
}>('../renderer/components/thread.tsx');
const { AccountsView } = await importView<{ AccountsView: View<ViewProps> }>(
  '../renderer/views/accounts/accounts-view.tsx');
const { PlannerSection } = await importView<{ PlannerSection: View<ViewProps> }>(
  '../renderer/views/settings/planner-section.tsx');
const { ModelNotesSection } = await importView<{ ModelNotesSection: View<ViewProps> }>(
  '../renderer/views/settings/model-notes.tsx');
const { PolicyTree } = await importView<{ PolicyTree: View<ViewProps & {
  providerId: string; targets: NonNullable<DesktopAppState['connections']>['targets'];
}> }>('../renderer/views/accounts/policy-tree.tsx');


test('each seat\'s panel, the planner\'s and who is available name each target by product, with raw ids only in '
  + 'technical details', async () => {
  const state = await fixtureState('team');
  const task = state.task!;
  const view = liveStage(task.team);
  const consumers: Array<[string, React.ReactElement, boolean]> = [
    ...task.sessions.map(({ sessionId, identity }): [string, React.ReactElement, boolean] =>
      [`${identity.displayName}'s panel`,
        React.createElement(SeatPanel, { app, state, task, sessionId, view, ...panelProps }), true]),
    ['the planner\'s panel', React.createElement(PlannerPanel, { app, state, task, view, ...panelProps }), true],
    ['who is available', React.createElement(AvailablePanel, { app, state, task, view, ...panelProps }), false],
  ];
  for (const [where, element, identity] of consumers) {
    const html = render(element);
    assertNoRaw(html, where);
    assert.match(shown(html), /Claude Cowork|ChatGPT|Codex|Gemini/, `${where} names products`);
    if (identity) {
      assert.match(render(element, true), /<dd>(anthropic|openai|google)<\/dd>/,
        `${where} keeps the exact identity in technical details`);
    }
  }
  const gemini = shown(render(React.createElement(SeatPanel, { app, state, task, sessionId: 'session:research',
    view: liveStage(task.team), ...panelProps })));
  assert.match(gemini, /Gemini Deep Research/);
  assert.match(gemini, /Native default/, 'a product\'s own choice reads as Native default');
});

test('approvals always name the dispatch target\'s account, never its raw target', async () => {
  const state = { ...await fixtureState('running'), approvals: worldApprovals(undefined) };
  const html = render(React.createElement(ApprovalsPanel, { app, state, docked: true, onClose: () => undefined }));
  assertNoRaw(html, 'approvals');
  const text = shown(html);
  assert.match(text, /Codex · gpt-6-codex · high · owner@example\.com/,
    'a dispatch approval names where it would send as a target row, with the account');
  assert.doesNotMatch(text, /dispatch:create_assignment/);
});

test('answers name the product that gave them', async () => {
  const finished = await fixtureState('finished');
  const html = render(React.createElement(Thread, { items: finished.task!.conversation }));
  assertNoRaw(html, 'conversation');
  assert.match(shown(html), /Gemini Deep Research|Codex|Claude Cowork/);
  assert.doesNotMatch(shown(html), /Native answer/, 'the author line is the product, not the attribution kind');
});

test('setup, the policy tree and the model notes name accounts and products, never provider or mode ids', async () => {
  for (const [fixture, view] of [['onboarding', AccountsView], ['accounts', PlannerSection],
    ['models', ModelNotesSection], ['accounts', ModelNotesSection]] as const) {
    const state = await fixtureState(fixture);
    const html = render(React.createElement(view as View<ViewProps>, { app, state }));
    assertNoRaw(html, `${fixture} ${view.name}`);
  }
  const setup = shown(render(React.createElement(AccountsView, { app, state: await fixtureState('onboarding') })));
  assert.match(setup, /Gemini Spark/, 'a product not supported yet is named as its manifest names it');
  assert.match(setup, /owner@example\.com/, 'a connection names its account');
  const accounts = await fixtureState('accounts');
  const tree = accounts.connections!.connections.map((connection) =>
    shown(render(React.createElement(PolicyTree, { app, state: accounts, providerId: connection.providerId,
      targets: accounts.connections!.targets.filter(({ identity }) => identity.accountBindingId === connection.connectionId) })))).join(' ');
  for (const product of ['ChatGPT', 'Codex', 'Claude Cowork', 'Gemini Deep Research']) {
    assert.match(tree, new RegExp(product));
  }
  assert.equal(accountNames((await fixtureState('accounts')).connections).size > 0, true);
});

test('the coordinator names each product not supported yet as its manifest names the product', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-candidates-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(async () => { await runtime.close(); await rm(userDataDir, { recursive: true, force: true }); });
  const setup = await runtime.facade.read({ requestId: 'setup', read: 'provider_setup', params: {} }) as
    ReadResults['provider_setup'];
  const labels = (setup.candidates ?? []).map(({ displayName }) => displayName);
  assert.ok(labels.includes('Gemini Spark'), labels.join(', '));
  assert.ok(labels.every((label) => !label.includes('/')), 'no internal provider/mode label');
});
