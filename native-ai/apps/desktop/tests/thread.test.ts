import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SeatIdentity, TaskConversationItem } from '../shared/contracts.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { clockTime } from '../renderer/format.ts';
import { composerMode } from '../renderer/views/task/conversation-model.ts';
import { deliveryCaption, threadWindow } from '../renderer/thread-model.ts';
import { isFocused, mount, type Mounted, text } from './dom.ts';
import { importView } from './tsx-views.ts';
import { TaskScreen } from './task-screen.ts';

type View<P> = (props: P) => React.JSX.Element | null;
type Item = TaskConversationItem;
type Instruction = Extract<Item, { kind: 'user_instruction' }>;
interface ThreadProps {
  items: Item[];
  sessions?: ReadonlyArray<{ sessionId: string; identity: SeatIdentity }>;
  onCheck?(sessionId: string): void;
}

const { Thread } = await importView<{ Thread: View<ThreadProps> }>('../renderer/components/thread.tsx');
const { TechnicalDetailsOpen } = await importView<{ TechnicalDetailsOpen: React.Context<boolean> }>(
  '../renderer/components/technical-details.tsx');
const { PhoneTask } = await importView<{ PhoneTask: View<ViewProps & { onSheet(): void }> }>(
  '../renderer/remote/phone-task.tsx');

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
  state: DesktopAppState) => Promise<void>, edit: (state: DesktopAppState) => DesktopAppState = (state) => state) {
  const state = edit(await fixtureState(fixture));
  const { app, calls } = recordingApp();
  const page = await mount(React.createElement(TaskScreen, { app, state }));
  try { await run(page, calls, state); } finally { await page.unmount(); }
}
const NOW = '2026-10-15T09:30:00.000Z';
const instruction = (delivery: Instruction['delivery'], sessionIds: string[] = [],
  id = 'instruction:2'): Instruction => ({ kind: 'user_instruction', id, timestamp: NOW, revision: 2,
  text: 'Use the March figures', delivery, sessionIds });
const CODEX = [{ sessionId: 'session:codex',
  identity: { displayName: 'Codex', providerId: 'openai' } as SeatIdentity }];

test('the thread opens at your last instruction or the planner\'s open question, with what came before folded '
  + 'behind › n earlier messages', async () => {
  const kinds = (items: readonly Item[]) => items.map(({ kind }) => kind);
  const many = threadWindow((await fixtureState('many-seats')).task!.conversation);
  assert.deepEqual(kinds(many.shown), ['user_instruction', 'native_outcome']);
  assert.equal(many.earlier.length, 1);
  const asked = threadWindow((await fixtureState('planner-question')).task!.conversation);
  assert.deepEqual(kinds(asked.shown), ['question'], 'the question waiting for you is what shows');
  assert.equal(asked.earlier.length, 3);
  const held = threadWindow((await fixtureState('outcome-unknown')).task!.conversation);
  assert.deepEqual(kinds(held.shown), ['native_outcome', 'user_instruction'],
    'a message just sent still shows the answer before it');
});

test('a delivery caption says where the instruction went, and never more than is known', () => {
  assert.deepEqual(deliveryCaption(instruction('used_for_routing', ['session:planner'])),
    { text: 'Used by the planner', tone: 'neutral' });
  assert.deepEqual(deliveryCaption(instruction('future_routing')),
    { text: 'The planner will use this for the next step', tone: 'neutral' });
  const queued = deliveryCaption(instruction('queued_for_native_turn', ['session:cowork']), 'Claude Cowork');
  assert.deepEqual(queued, { text: 'Queued for Claude Cowork\'s next turn', tone: 'neutral' });
  assert.doesNotMatch(queued.text, /sent|reached|delivered/i, 'queued text never reads as delivered');
  assert.deepEqual(deliveryCaption(instruction('delivered_as_new_turn', ['session:codex']), 'Codex'),
    { text: 'Sent to Codex', tone: 'neutral' });
  assert.deepEqual(deliveryCaption(instruction('delivery_unknown', ['session:codex']), 'Codex'),
    { text: 'Not sure it reached Codex', tone: 'attention', check: 'session:codex' });
  assert.deepEqual(deliveryCaption(instruction('future_routing'), undefined, 'Gemini Deep Research'),
    { text: 'Held until Gemini Deep Research\'s outcome is known', tone: 'neutral' },
    'while an outcome is unknown a later instruction waits, said once and without a second Check');
});

test('your message sits on the right with its time and caption; an answer carries its product, time and files, '
  + 'which open the File panel', async () => {
  await screen('running', async (page) => {
    const thread = page.find('ol.thread')!;
    assert.equal(thread.getAttribute('aria-label'), 'Conversation');
    const yours = thread.querySelector('li.msg-you')!;
    assert.match(text(yours.querySelector('.bubble')), /^Create a concise launch brief/);
    assert.match(text(yours.querySelector('.caption')), /^\d\d:\d\d · Used by the planner$/);
    const answer = thread.querySelector('li.msg-team')!;
    assert.match(text(answer), /^Cw Claude Cowork \d\d:\d\d Draft the launch brief from the notes Done Drafted the brief from your notes\./,
      'what the step was asked and how it went, then what it said');
    const chip = answer.querySelector('.attachments button') as Parameters<Mounted['click']>[0];
    assert.equal(text(chip), 'launch-brief.md');
    assert.equal(page.has('ol.thread details.technical-details'), false, 'no per-message details by default');
    assert.doesNotMatch(text(page.root), /Recorded durably|USER ·|NATIVE ANSWER/);
    await page.click(chip);
    assert.equal(text(page.find('aside.side-panel .panel-title')), 'launch-brief.md', 'the chip opens its file');
  });
});

test('with Show technical details on, each message carries its own details', () => {
  const items = [instruction('used_for_routing', ['session:planner'])];
  const render = (open: boolean) => renderToStaticMarkup(React.createElement(TechnicalDetailsOpen.Provider,
    { value: open }, React.createElement(Thread, { items })));
  assert.doesNotMatch(render(false), /technical-details/);
  assert.match(render(true), /technical-details/);
});

test('an instruction nobody knows reached its session reads amber with Check; queued never reads delivered',
  async () => {
  const checks: string[] = [];
  const page = await mount(React.createElement(Thread, { items: [instruction('delivery_unknown', ['session:codex'])],
    sessions: CODEX, onCheck: (sessionId: string) => checks.push(sessionId) }));
  try {
    const caption = page.find('li.msg-you .caption')!;
    assert.match(caption.className, /\btone-attention\b/);
    assert.match(text(caption), /· Not sure it reached Codex Check$/);
    await page.click(page.find('li.msg-you .caption button', 'Check')!);
    assert.deepEqual(checks, ['session:codex']);
  } finally { await page.unmount(); }
  const replayed = renderToStaticMarkup(React.createElement(Thread, {
    items: [instruction('delivery_unknown', ['session:codex'])], sessions: CODEX }));
  assert.doesNotMatch(replayed, /<button/, 'nothing to check where nothing can be done');
  const queued = renderToStaticMarkup(React.createElement(Thread, {
    items: [instruction('queued_for_native_turn', ['session:codex'])], sessions: CODEX }));
  assert.match(text({ innerHTML: queued }), /Queued for Codex's next turn/);
  assert.doesNotMatch(queued, /Sent|delivered|tone-attention/);
});

test('while an outcome is unknown your later message reads held, with no second Check', async () => {
  await screen('outcome-unknown', async (page) => {
    const captions = [...page.root.querySelectorAll('ol.thread li.msg-you .caption')];
    const last = captions.at(-1)!;
    assert.match(text(last), /^\d\d:\d\d · Held until Gemini Deep Research's outcome is known$/);
    assert.doesNotMatch(last.className, /tone-attention/);
    assert.equal(page.has('ol.thread button', 'Check'), false, 'no second Check');
    assert.match(text(page.find('ol.thread .thread-earlier summary')), /^1 earlier message$/);
  });
});

test('the planner\'s question is amber in the thread with no button of its own, and the composer replies to it',
  async () => {
  await screen('planner-question', async (page) => {
    const question = page.find('ol.thread li.msg-question')!;
    assert.match(question.className, /\basking\b/);
    assert.match(text(question), /^Ch ChatGPT Planner \d\d:\d\d Should the webinar target small studios/);
    assert.equal(page.has('ol.thread li.msg-question button'), false,
      'Answer › on the state line is the one way to answer');
    const composer = page.find('.composer')!;
    assert.match(composer.className, /\breply\b/);
    assert.equal(text(composer.querySelector('.replying')), 'Replying to the planner');
    const box = page.find('textarea[data-composer]')!;
    assert.equal(box.getAttribute('placeholder'), 'Type your answer…');
    await page.click(page.find('.state-link', 'Answer ›')!);
    assert.ok(isFocused(page.find('textarea[data-composer]')), 'Answer › focuses the composer');
  });
});

test('a question you asked one session sits on your side, and its answer comes back under that product', async () => {
  const { task } = await fixtureState('planner-question');
  const html = renderToStaticMarkup(React.createElement(Thread, {
    items: task!.conversation.filter(({ kind }) => kind === 'side_question'), sessions: task!.sessions }));
  const page = { innerHTML: html };
  assert.match(text(page), new RegExp('^Which sources did you use for the audience numbers\\? \\d\\d:\\d\\d · Asked '
    + 'Gemini Deep Research Gd Gemini Deep Research \\d\\d:\\d\\d Two industry surveys'));
  assert.match(html, /<li class="msg-you">[\s\S]*<\/li><li class="msg-team">/);
});

test('a finished task keeps its late and superseded answers, each said in words', async () => {
  await screen('finished', async (page) => {
    const thread = page.find('ol.thread')!;
    const late = [...thread.querySelectorAll('li.msg-team')].find((item) => text(item).includes('could be shorter'))!;
    assert.match(text(late.querySelector('.author')), /^DeepSeek \d\d:\d\d Late$/);
    const done = [...thread.querySelectorAll('li.msg-team')].find((item) => text(item).includes('Finished the task'))!;
    assert.match(text(done), /The FAQ is rewritten with the new plan names\./);
    assert.equal(text(done.querySelector('.attachments button')), 'pricing-faq.md');
    const earlier = thread.querySelector('.thread-earlier details')!;
    assert.equal(text(earlier.querySelector('summary')), '2 earlier messages');
    // The page has no native disclosure, so the fold is opened as a browser reports it: open, then toggle.
    await act(async () => {
      Object.assign(earlier, { open: true });
      earlier.dispatchEvent(new window.Event('toggle'));
    });
    assert.match(text(thread), /Answers for the old plan names\./);
    assert.match(text(thread), /Answers an earlier instruction/);
  });
});

test('a stop is one system line, and the composer says why it waits', async () => {
  await screen('stopping', async (page, _calls, state) => {
    assert.equal(text(page.find('ol.thread li.msg-system')), `You stopped the task at ${clockTime(
      state.task!.stoppedAt!)}. 1 queued step was cancelled. Files made so far are kept.`,
    'the stop, when, what it cancelled and what it keeps, as the Stop task dialog promised');
    const box = page.find('textarea[data-composer]')!;
    assert.ok(box.hasAttribute('disabled'));
    assert.equal(box.getAttribute('placeholder'), 'This task is stopping. Start a new task to continue the work.');
  });
  await screen('stopped', async (page) => {
    const box = page.find('textarea[data-composer]')!;
    assert.equal(box.getAttribute('placeholder'), 'This task is stopped. Start a new task to continue the work.');
  });
});

test('the composer is one line: Send stays quiet until there is text, and Enter sends', async () => {
  await screen('running', async (page, calls) => {
    const box = page.find('textarea[data-composer]')!;
    assert.equal(box.getAttribute('rows'), '1');
    assert.equal(box.getAttribute('aria-label'), 'Guide the next step');
    assert.equal(box.getAttribute('placeholder'), 'Guide the next step…');
    const send = () => page.find('.composer button', 'Send')!;
    assert.ok(send().hasAttribute('disabled'));
    assert.doesNotMatch(send().className, /primary/);
    await page.type(box, 'Cite a source for each claim.');
    assert.ok(!send().hasAttribute('disabled'));
    assert.match(send().className, /primary/);
    await page.key(box, 'Enter', { shiftKey: true });
    assert.deepEqual(called(calls, 'addInstruction'), [], 'Shift+Enter starts a new line');
    await page.key(box, 'Enter');
    assert.deepEqual(called(calls, 'addInstruction'), [['addInstruction', ['Cite a source for each claim.']]]);
    assert.equal((page.find('textarea[data-composer]') as unknown as { value: string }).value, '');
  });
});

test('the composer\'s mode comes from the task: replay and a stop disable it with their reason, a question '
  + 'turns it into a reply', async () => {
  const running = await fixtureState('running');
  const summary = (state: DesktopAppState) => state.bootstrap?.tasks.find(({ taskId }) =>
    taskId === state.task?.taskId);
  assert.deepEqual(composerMode(running.task!, summary(running), false), { replying: false });
  assert.deepEqual(composerMode(running.task!, summary(running), true),
    { replying: false, disabled: 'Replaying. Return to Live to act.' });
  const asked = await fixtureState('planner-question');
  assert.deepEqual(composerMode(asked.task!, summary(asked), false), { replying: true });
});

test('the phone draws the same thread and the same one-line composer', async () => {
  const state = await fixtureState('planner-question');
  const html = renderToStaticMarkup(React.createElement(PhoneTask, { app: recordingApp().app, state,
    onSheet: () => undefined }));
  assert.match(html, /<ol aria-label="Conversation" class="thread"/);
  assert.match(html, /Replying to the planner/);
  assert.doesNotMatch(html, /Send instruction/);
});
