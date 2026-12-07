import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  ARTIFACT_READINESS, ASSIGNMENT_STATES, BINDING_METHODS, GOAL_STATES, JOB_STATES,
  type v,
} from '@native-ai/shared';

import { READ_RESULTS, TEAM_ACTIVITIES, ApprovalSummary, TaskConversationItem, TaskProgressProjection }
  from '../shared/contracts.ts';
import type { DesktopAppState, ViewProps } from '../renderer/controller.ts';
import * as format from '../renderer/format.ts';
import {
  ACCOUNT_WORDS, ACTIVITY_WORDS, ALLOWANCE_WORDS, ATTRIBUTION_WORDS, DIAGNOSTICS_WORDS,
  JOB_WORDS, METHOD_WORDS, PHASE_WORDS, READINESS_WORDS, RELEVANCE_WORDS, REMOTE_WORDS,
  SCOPE_WORDS, SIDE_QUESTION_WORDS, STEP_STATE_WORDS, TASK_STATUS_WORDS, UPDATE_WORDS, WORKTREE_WORDS, approvalWords,
  backText, bytes, clockTime, compactCount, countdown, deliveryWords, duration, expiresIn, plural, relativeTime,
  shortHash,
} from '../renderer/format.ts';
import { createDesktopAppController } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { worldApprovals } from '../renderer/development/visual-world-fixture.ts';
import { liveStage, type StageView } from '../renderer/views/task/team-model.ts';
import { mount } from './dom.ts';
import { importView } from './tsx-views.ts';
import { TaskScreen } from './task-screen.ts';

process.env.TZ = 'UTC';

type View<P> = (props: P) => React.JSX.Element | null;
const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
const NOW = '2026-09-20T09:30:00.000Z';
const ago = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString();
const ahead = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
const MIN = 60_000;

test('times read relative while recent, clock times never show seconds, and countdowns end when they pass', () => {
  assert.equal(clockTime('2026-09-20T09:29:41.000Z'), '09:29');
  assert.equal(clockTime('2026-09-20T21:05:00.000Z'), '21:05');
  assert.equal(relativeTime(ago(20_000), NOW), 'just now');
  assert.equal(relativeTime(ago(5 * MIN), NOW), '5 min ago');
  assert.equal(relativeTime(ago(3 * 60 * MIN), NOW), '3 h ago');
  assert.equal(relativeTime(ago(2 * 24 * 60 * MIN), NOW), '2 d ago');
  assert.equal(relativeTime('2026-09-01T09:30:00.000Z', NOW), '1 Sep');
  assert.equal(relativeTime('2025-09-01T09:30:00.000Z', NOW), '1 Sep 2025');
  assert.equal(countdown(ahead((2 * 24 + 4) * 60 * MIN), NOW), 'in 2 d 4 h');
  assert.equal(countdown(ahead(60 * MIN - 1_000), NOW), 'in 1 h', 'a countdown read a moment late keeps its hour');
  assert.equal(countdown(ahead(35 * MIN), NOW), 'in 35 min');
  assert.equal(countdown(ahead(20_000), NOW), 'in 1 min');
  assert.equal(countdown(ago(MIN), NOW), undefined);
  assert.equal(countdown(null, NOW), undefined);
  assert.equal(expiresIn(ahead(25 * MIN), NOW), 'expires in 25 min');
  assert.equal(expiresIn(ago(MIN), NOW), 'expired');
  assert.equal(backText(ahead(35 * MIN), NOW), 'back in 35 min');
  assert.equal(backText(ago(MIN), NOW), 'reset time passed, awaiting recheck');
});

test('counts use real plurals, and sizes, durations and hashes carry units and stay short', () => {
  assert.equal(plural(1, 'file'), '1 file');
  assert.equal(plural(2, 'file'), '2 files');
  assert.equal(plural(0, 'file'), '0 files');
  assert.equal(plural(3, 'entry', 'entries'), '3 entries');
  assert.equal(bytes(512), '512 bytes');
  assert.equal(bytes(86_016), '84 KB');
  assert.equal(bytes(2.5 * 1024 * 1024), '2.5 MB');
  assert.equal(duration(400), '0.4 s');
  assert.equal(duration(9_400), '9.4 s');
  assert.equal(duration(42_000), '42 s');
  assert.equal(duration(3 * MIN), '3 min');
  assert.equal(duration(65 * MIN), '1 h 5 min');
  assert.equal(duration(49 * 60 * MIN), '2 d 1 h', 'countdowns and durations share one unit style');
  assert.equal(compactCount(940), '940');
  assert.equal(compactCount(18_420), '18.4k');
  assert.equal(shortHash(`sha256:${'0123456789abcdef'.repeat(4)}`), '0123…cdef');
  assert.equal(shortHash('sha256:51af…9c2e'), '51af…9c2e');
  assert.equal(shortHash('abc123'), 'abc123');
  assert.equal(shortHash(null), null);
});

type Node = Record<string, unknown>;

/** A schema without the pipes, arrays, optionals and nullables around it. */
function unwrap(schema: unknown): Node {
  let node = schema as Node;
  for (;;) {
    if (Array.isArray(node.pipe)) node = node.pipe[0] as Node;
    else if (node.type === 'array') node = node.item as Node;
    else if (node.type === 'optional' || node.type === 'nullable') node = node.wrapped as Node;
    else return node;
  }
}

/** The values a contract's picklist at `path` allows. */
function options(schema: unknown, ...path: string[]): string[] {
  const node = path.reduce((parent, key) => unwrap((parent.entries as Node)[key]), unwrap(schema));
  return node.options as string[];
}

function conversationOptions(kind: TaskConversationItem['kind'], field: string): string[] {
  const variants = (TaskConversationItem as unknown as { options: v.GenericSchema[] }).options;
  return options(variants.find((schema) => (unwrap(schema).entries as { kind: Node }).kind.literal === kind), field);
}

/** A word table's entry for `value`: its word, null where the table keeps it silent, undefined where it has none. */
const entryIn = (table: Readonly<Record<string, string | null>>) => (value: string): string | null | undefined =>
  Object.hasOwn(table, value) ? table[value] : undefined;

test('every value each contract union allows has a user word with no underscore, or its table keeps it silent', () => {
  const unions: Array<[string, readonly string[], (value: string) => string | null | undefined]> = [
    ['task status', GOAL_STATES, (value) => TASK_STATUS_WORDS[value as keyof typeof TASK_STATUS_WORDS]],
    ['phase', options(TaskProgressProjection, 'summary', 'phase'),
      (value) => PHASE_WORDS[value as keyof typeof PHASE_WORDS]],
    ['seat activity', TEAM_ACTIVITIES, (value) => ACTIVITY_WORDS[value as keyof typeof ACTIVITY_WORDS]],
    ['delivery', conversationOptions('user_instruction', 'delivery'),
      (value) => deliveryWords(value as Parameters<typeof deliveryWords>[0], 'Codex')],
    ['relevance', conversationOptions('native_outcome', 'relevance'),
      entryIn(RELEVANCE_WORDS)],
    ['session question', conversationOptions('side_question', 'state'),
      (value) => SIDE_QUESTION_WORDS[value as keyof typeof SIDE_QUESTION_WORDS]],
    ['approval', options(ApprovalSummary, 'decision'), (value) => approvalWords(value as ApprovalSummary['decision'])],
    ['account', options(READ_RESULTS.connection_status, 'connections', 'status'),
      (value) => ACCOUNT_WORDS[value as keyof typeof ACCOUNT_WORDS]],
    ['allowance', options(READ_RESULTS.subscription_resources, 'items', 'state'),
      entryIn(ALLOWANCE_WORDS)],
    ['step state', [...ASSIGNMENT_STATES, 'requested'], (value) => STEP_STATE_WORDS[value]],
    ['file readiness', ARTIFACT_READINESS, (value) => READINESS_WORDS[value as keyof typeof READINESS_WORDS]],
    ['answer attribution', [...new Set([...conversationOptions('native_outcome', 'attribution'),
      ...conversationOptions('direct_answer', 'attribution')])],
    (value) => ATTRIBUTION_WORDS[value as keyof typeof ATTRIBUTION_WORDS]],
    ['sign-in method', BINDING_METHODS, (value) => METHOD_WORDS[value as keyof typeof METHOD_WORDS]],
    ['local job', JOB_STATES, (value) => JOB_WORDS[value as keyof typeof JOB_WORDS]],
    ['worktree', options(READ_RESULTS.jobs, 'worktrees', 'state'),
      (value) => WORKTREE_WORDS[value as keyof typeof WORKTREE_WORDS]],
    ['phone access', options(READ_RESULTS.remote_control, 'state'),
      (value) => REMOTE_WORDS[value as keyof typeof REMOTE_WORDS]],
    ['update', options(READ_RESULTS.update_status, 'state'),
      (value) => UPDATE_WORDS[value as keyof typeof UPDATE_WORDS]],
    ['diagnostics', options(READ_RESULTS.diagnostics_preview, 'writeStatus'),
      (value) => DIAGNOSTICS_WORDS[value as keyof typeof DIAGNOSTICS_WORDS]],
    ['deletion scope', options(READ_RESULTS.deletion_preview, 'scopes', 'scope'),
      (value) => SCOPE_WORDS[value as keyof typeof SCOPE_WORDS]],
  ];
  for (const [name, values, word] of unions) {
    assert.ok(values.length > 1, `${name}: the contract's values were read`);
    for (const value of values) {
      const text = word(value);
      // A value its owner's table names as silent says nothing; a value the table does not name has no word.
      if (text === null) continue;
      assert.equal(typeof text, 'string', `${name} ${value} has a word`);
      assert.ok(text!.length > 0 && !text!.includes('_'), `${name} ${value} reads "${text}"`);
    }
  }
  assert.equal(RELEVANCE_WORDS.current, null, 'a current answer says nothing');
  assert.equal(ALLOWANCE_WORDS.fresh, null, 'a fresh allowance says nothing');
  assert.equal(deliveryWords('delivery_unknown', 'Codex'), 'Not sure it reached Codex');
  assert.equal(deliveryWords('queued_for_native_turn', 'Codex'), 'Queued for Codex\'s next turn',
    'queued text never reads as delivered');
  assert.deepEqual((['pending', 'approved', 'denied', 'expired'] as const).map(approvalWords),
    ['Waiting', 'Allowed once', 'Denied', 'Expired'], 'a confirmation reads by its decision alone');
  assert.equal('words' in format, false, 'no value reads through a generic de-underscoring fallback');
});

const { Thread } = await importView<{
  Thread: View<{ items: TaskConversationItem[]; sessions?: unknown[] }>;
}>('../renderer/components/thread.tsx');
const { DiagnosticsView } = await importView<{ DiagnosticsView: View<ViewProps> }>(
  '../renderer/views/settings/diagnostics.tsx');

test('the conversation and the activity show times, deliveries and counts in user words', async () => {
  const conversation = renderToStaticMarkup(React.createElement(Thread, { items: [{
    kind: 'user_instruction', id: 'instruction:1', timestamp: NOW, revision: 1, text: 'Draft it',
    delivery: 'used_for_routing', sessionIds: [],
  }] }));
  assert.match(conversation, /Used by the planner/);
  assert.doesNotMatch(conversation, /Used for routing|used_for_routing/);

  const page = await mount(React.createElement(DiagnosticsView, {
    app,
    state: {
      busy: false,
      activity: { revision: 1, taskId: 'task:one', hasMore: false, entries: [
        { eventId: 'event:1', source: 'native', type: 'artifact_ready', receivedAt: '2026-09-20T09:29:41.000Z' },
      ] },
      usage: { revision: 1, taskId: 'task:one', items: [{
        usageId: 'usage:1', providerMeasurement: 'tokens', units: 'tokens', value: 18_420, scope: 'attempt',
        observedAt: '2026-09-20T09:29:41.000Z', confidence: 'reported',
      }] },
    } as unknown as DesktopAppState,
  }));
  try {
    // The event log and the usage each open from their own fold.
    for (const fold of page.root.querySelectorAll('details')) await page.toggle(fold);
    const activity = page.root.innerHTML;
    assert.match(activity, /09:29/);
    assert.match(activity, /18\.4k tokens/);
    assert.doesNotMatch(activity, /\d:\d\d:\d\d/, 'no clock time with seconds');
  } finally { await page.unmount(); }
});

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').replace(/&#x27;/g, '\'').trim();

async function fixtureState(fixture: string): Promise<DesktopAppState> {
  const controller = createDesktopAppController(createVisualFixture(`?fixture=${fixture}`).api);
  await controller.start();
  return controller.getState();
}

const { AvailablePanel } = await importView<{ AvailablePanel: View<ViewProps & {
  task: NonNullable<DesktopAppState['task']>; view: StageView; docked: boolean; onClose(): void; onOpen(): void;
}> }>('../renderer/views/task/available-panel.tsx');
const { AccountsView } = await importView<{ AccountsView: View<ViewProps> }>(
  '../renderer/views/accounts/accounts-view.tsx');
const { ApprovalCard } = await importView<{ ApprovalCard: View<{
  approval: ApprovalSummary; variant: 'inline' | 'full' | 'history'; busy: boolean; onDecide(): void;
}> }>('../renderer/components/approval-card.tsx');

test('chips and notes read word tables, never a value with its underscores swapped for spaces', async () => {
  const state = await fixtureState('running');
  const running = text(renderToStaticMarkup(React.createElement(TaskScreen, { app, state })));
  const available = text(renderToStaticMarkup(React.createElement(AvailablePanel, { app, state, task: state.task!,
    view: liveStage(state.task!.team), docked: true, onClose: () => undefined, onOpen: () => undefined })));
  assert.match(available, /DeepSeek [^A-Z]*Reported exhausted · back in 35 min/,
    'an unavailable option reads main\'s reason, its prose as main words it');
  assert.doesNotMatch(running + available, /\bExhausted\b/);

  const dispatch = renderToStaticMarkup(React.createElement(TaskScreen, {
    app, state: await fixtureState('dispatch') }));
  assert.doesNotMatch(dispatch, />(Dispatch|Wait|Running|Ask user)</, 'no raw decision on the screen');

  const parallel = text(renderToStaticMarkup(React.createElement(TaskScreen, {
    app, state: await fixtureState('parallel') })));
  assert.doesNotMatch(parallel, /Completed/, 'a finished contribution reads as a finished seat does');
  assert.match(parallel, /Finished/);

  const setup = renderToStaticMarkup(React.createElement(AccountsView, {
    app, state: await fixtureState('onboarding') }));
  assert.doesNotMatch(setup, /Billing: subscription|On your subscription/, 'a subscription account says nothing of it');
  assert.doesNotMatch(setup, /<\/strong> · /, 'an account\'s address sits under its name, not after a separator');
});

test('state chips are one dot-and-word component whose tone follows the colour rules', async () => {
  const setup = renderToStaticMarkup(React.createElement(AccountsView, {
    app, state: await fixtureState('accounts') }));
  const chip = (word: string) => setup.match(
    new RegExp(`<span class="(status[^"]*)">(?:<svg[^]*?</svg>)?${word}</span>`))?.[1];
  assert.equal(chip('Needs sign-in'), 'status tone-attention mark-warn', 'an account to sign in to needs you, with '
    + 'the warning mark; red is only for failed and destructive');
  assert.equal(chip('Connected'), 'status tone-done');

  const delivery = renderToStaticMarkup(React.createElement(Thread, { items: [{
    kind: 'user_instruction', id: 'instruction:2', timestamp: NOW, revision: 2, text: 'Use the March figures',
    delivery: 'delivery_unknown', sessionIds: ['session:codex'],
  }], sessions: [{ sessionId: 'session:codex', identity: { displayName: 'Codex' } as never }] }));
  assert.match(delivery, /<small class="[^"]*tone-attention[^"]*">[^<]* · Not sure it reached Codex</,
    'an uncertain delivery reads in amber');
});

test('a pending approval\'s choices read as drawn', () => {
  const [signup] = worldApprovals(undefined).items;
  const card = renderToStaticMarkup(React.createElement(ApprovalCard, {
    approval: signup!, variant: 'full', busy: false, onDecide: () => undefined }));
  assert.match(card, />Allow once</);
  assert.match(text(card), /Allow once Deny/, 'Deny beside Allow once');
});
