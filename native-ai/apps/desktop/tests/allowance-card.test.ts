import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ReadResults } from '../shared/contracts.ts';
import { allowanceCheck, allowanceLine, allowanceSummary, allowanceView } from '../renderer/allowance.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { shownIdentity, VISUAL_TARGETS } from '../renderer/development/visual-team-fixture.ts';
import { accountNames } from '../renderer/target-display.ts';
import { liveStage, type StageView } from '../renderer/views/task/team-model.ts';
import { importView } from './tsx-views.ts';

type View<P> = (props: P) => React.JSX.Element | null;
type Resource = ReadResults['subscription_resources']['items'][number];
const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
const NOW = '2026-09-20T16:30:00.000Z';
const ACCOUNTS = new Map([['openai-client', 'owner@example.com'], ['anthropic-team', 'team@example.com']]);
const CODEX = shownIdentity(VISUAL_TARGETS.codex, 'Codex');

function pool(extra: Partial<Resource> = {}): Resource {
  return {
    resourceId: 'resource:codex', targets: [CODEX], providerId: 'openai', accountBindingId: 'openai-client',
    quotaScopeId: 'openai-client', quotaPoolId: 'openai-codex-work', surfaceIds: [VISUAL_TARGETS.codex.surfaceId], state: 'fresh',
    ordinaryUsageAllowed: true, planLabel: 'Plus', remainingPercent: 68, spent: false, source: 'native_control_protocol',
    confidence: 'reported', observedAt: '2026-09-20T16:25:00.000Z', refreshTargetId: CODEX.targetId,
    binding: { windowId: 'weekly', kind: 'weekly', resetsAt: '2026-09-22T20:30:00.000Z' }, ...extra,
  };
}

test('an allowance is named by product and account, says nothing while fresh, and names each other state apart', () => {
  const fresh = allowanceView(pool(), NOW, ACCOUNTS);
  assert.equal(fresh.title, 'Codex · owner@example.com');
  assert.equal(fresh.state, undefined, 'fresh is silent');
  assert.equal(fresh.checked, undefined, 'a fresh allowance does not say when it was checked');
  assert.equal(fresh.remaining, 68);
  assert.equal(fresh.amount, '68% left');
  assert.equal(fresh.resets, 'resets in 2 d 4 h');
  assert.equal(allowanceLine(fresh), '68% left · resets in 2 d 4 h');
  assert.match(fresh.hint!, /^weekly window · reported by the app · checked 20 Sep 2026, /,
    'the window and the source are in a hint; the card says the plan itself');

  const stale = allowanceView(pool({ state: 'stale', observedAt: '2026-09-20T13:30:00.000Z' }), NOW, ACCOUNTS);
  assert.equal(stale.state, 'Out of date');
  assert.equal(stale.checked, 'checked 3 h ago');
  const unknown = allowanceView(pool({ state: 'unknown', remainingPercent: null }), NOW, ACCOUNTS);
  assert.equal(unknown.state, 'Not checked yet');
  assert.equal(unknown.remaining, undefined, 'no meter without a denominator');
  const spent = allowanceView(pool({ remainingPercent: 0, ordinaryUsageAllowed: false, spent: true,
    binding: { windowId: 'daily', kind: 'daily', resetsAt: '2026-09-20T17:05:00.000Z' } }), NOW, ACCOUNTS);
  assert.equal(spent.state, 'Out of usage · back in 35 min');
  assert.equal(allowanceLine(spent), 'Out of usage · back in 35 min');
  assert.equal(new Set([stale.state, unknown.state, spent.state]).size, 3, 'three distinct states');

  const check = allowanceCheck(shownIdentity(VISUAL_TARGETS.cowork, 'Claude Cowork'), ACCOUNTS);
  assert.equal(check.title, 'Claude Cowork · team@example.com');
  assert.equal(check.state, 'Not checked yet');
  assert.equal(check.refreshTargetId, VISUAL_TARGETS.cowork.targetId);
});

test('an allowance with nothing left reads Out of usage and draws no meter, even while usage is still allowed', () => {
  const empty = allowanceView(pool({ remainingPercent: 0, spent: true }), NOW, ACCOUNTS);
  assert.match(empty.state ?? '', /^Out of usage/);
  assert.equal(empty.remaining, undefined, 'no empty meter');
  assert.equal(empty.amount, undefined, 'never "0% left"');
  assert.doesNotMatch(allowanceLine(empty), /0% left/);
});

test('the phone\'s task list names a pool main says is spent, and never judges a share low on its own', () => {
  const left = (extra: Partial<Resource>) => allowanceSummary({ revision: 1, workspaceId: 'workspace:studio',
    items: [pool(extra)], accountChecks: [] }, NOW);
  assert.equal(left({ remainingPercent: 8 }), undefined, 'main\'s reserve is the one low');
  assert.match(left({ remainingPercent: 0, spent: true }) ?? '', /^Codex out of usage/);
});

type Task = NonNullable<DesktopAppState['task']>;
const { AvailablePanel } = await importView<{ AvailablePanel: View<ViewProps & {
  task: Task; view: StageView; docked: boolean; onClose(): void; onOpen(): void;
}> }>('../renderer/views/task/available-panel.tsx');
const { AllowanceSheet } = await importView<{ AllowanceSheet: View<ViewProps & { onClose(): void }> }>(
  '../renderer/remote/phone-sheets.tsx');

const cards = (html: string) => [...html.matchAll(/<article class="allowance-card[^"]*">([\s\S]*?)<\/article>/g)]
  .map(([, body]) => body!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
const notes = (html: string) => [...html.matchAll(/<small class="available-note">([\s\S]*?)<\/small>/g)]
  .map(([, note]) => note!.replace(/<[^>]+>/g, ''));

test('the desktop\'s Available panel says each allowance in the words the phone\'s card uses for the same item, with '
  + 'a meter only on the card where a denominator is reported, and checks that use no model turn', async () => {
  const controller = createDesktopAppController(createVisualFixture('?fixture=running').api);
  await controller.start();
  const state = controller.getState();
  const desktop = renderToStaticMarkup(React.createElement(AvailablePanel, { app, state, task: state.task!,
    view: liveStage(state.task!.team), docked: true, onClose: () => undefined, onOpen: () => undefined }));
  const phone = renderToStaticMarkup(React.createElement(AllowanceSheet, { app, state, onClose: () => undefined }));
  const now = new Date().toISOString();
  const accounts = accountNames(state.connections);
  const shown = notes(desktop);
  // A target main held back reads main's reason in the panel, not its allowance.
  const unavailable = new Set(state.task!.team.roster.filter(({ status }) => status === 'unavailable')
    .map(({ identity }) => identity.targetId));
  for (const item of state.subscriptionResources!.items) {
    const view = allowanceView(item, now, accounts);
    const line = allowanceLine(view);
    if (!item.targets.every(({ targetId }) => unavailable.has(targetId))) {
      assert.ok(shown.includes(line), `the panel says ${line}`);
    }
    const card = cards(phone).find((body) => body.startsWith(view.title));
    for (const part of [view.state, view.amount, view.resets].filter(Boolean)) {
      assert.ok(card?.includes(part!), `the phone's card for ${view.title} says ${part}`);
    }
  }
  assert.equal(desktop.match(/class="meter"/g), null, 'rows draw no meter');
  assert.equal(phone.match(/class="meter"/g)?.length, state.subscriptionResources!.items.filter((item) =>
    allowanceView(item, now, accounts).remaining !== undefined).length, 'a meter only with a denominator');
  assert.equal(desktop.match(/Uses no model turn/g)?.length, 1, 'one Check all, which uses no model turn');
  assert.doesNotMatch((desktop + phone).replace(/<[^>]+>/g, ' '),
    /\b(openai|anthropic)\b|native_control_protocol|Fresh|fresh/);
});
