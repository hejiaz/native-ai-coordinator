import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';

import type { OutcomeRecord } from '@native-ai/shared';
import { taskConversationTimeline } from '../main/coordinator/reads.ts';
import type { SeatIdentity, TaskConversationItem } from '../shared/contracts.ts';
import { replyOpening, stepAnswers } from '../renderer/thread-model.ts';
import { mount, text } from './dom.ts';
import { importView } from './tsx-views.ts';

type Item = TaskConversationItem;
type Outcome = Extract<Item, { kind: 'native_outcome' }>;
type Reply = Extract<Item, { kind: 'native_reply' }>;

const { Thread } = await importView<{ Thread: (props: {
  items: Item[]; steps?: ReadonlyMap<string, string>;
  files?: ReadonlyMap<string, { artifactId: string; name: string; path: string }>;
}) => React.JSX.Element }>('../renderer/components/thread.tsx');

const COWORK = { displayName: 'Claude Cowork', providerId: 'anthropic' } as SeatIdentity;
const LONG = `Assumptions. ${'The data sources lag by one to three days, so the morning report reads the previous close. '
  .repeat(6)}`;
const REPLY = ['## Results', 'The MVP fetches **11** assets each morning.', '- 40 tests pass\n- HSI added', LONG,
  '```\nnpm run report\n```'].join('\n\n');

const outcome = (attemptId: string, extra: Partial<Outcome> = {}): Outcome => ({
  kind: 'native_outcome', id: `outcome:${attemptId}`, timestamp: '2026-11-16T10:00:00.000Z', producer: COWORK,
  reportedStatus: 'completed', conciseFinding: `Native reply excerpt: ${REPLY.slice(0, 80)}`,
  attribution: 'native_answer', artifactIds: [], instructionRevision: 1, relevance: 'current',
  attemptId, assignmentId: `assignment:${attemptId}`, ...extra,
});
const reply = (attemptId: string, answer = REPLY): Reply => ({
  kind: 'native_reply', id: `event:${attemptId}`, timestamp: '2026-11-16T09:59:59.000Z', producer: COWORK, answer,
  attemptId, assignmentId: `assignment:${attemptId}`, attribution: 'native_answer',
});

test('a step\'s outcome names the attempt and step it ends, as its record does', () => {
  const record: OutcomeRecord = {
    outcomeId: 'outcome:one', assignmentId: 'assignment:one', attemptId: 'attempt:one', instructionRevision: 1,
    reportedStatus: 'completed', conciseFinding: 'Done', artifactIds: [], observedAt: '2026-09-19T00:00:03.000Z',
    disposition: 'incorporated',
  };
  const [item] = taskConversationTimeline([], [], [record], [], [],
    { sessionIdentities: new Map(), routerSessionByRun: new Map() });
  assert.equal(item?.kind, 'native_outcome');
  assert.deepEqual(item?.kind === 'native_outcome' && [item.attemptId, item.assignmentId],
    ['attempt:one', 'assignment:one']);
});

test('a step\'s reply and its outcome are one answer in the outcome\'s place; a reply with no outcome stays', () => {
  const instruction: Item = { kind: 'user_instruction', id: 'instruction:1', timestamp: '2026-11-16T09:00:00.000Z',
    revision: 1, text: 'Build it', delivery: 'used_for_routing', sessionIds: [] };
  const answers = stepAnswers([instruction, reply('attempt:a'), outcome('attempt:a'), reply('attempt:b', 'Still going')]);
  assert.deepEqual(answers.map(({ kind, id }) => `${kind}:${id}`),
    ['user_instruction:instruction:1', 'native_outcome:outcome:attempt:a', 'native_reply:event:attempt:b']);
  const merged = answers[1]!;
  assert.equal(merged.kind === 'native_outcome' && merged.reply?.answer, REPLY);
});

test('a reply opens on its first blocks, up to three and about four hundred characters, never inside code', () => {
  const { opening, rest } = replyOpening(REPLY);
  assert.equal(opening, ['## Results', 'The MVP fetches **11** assets each morning.', '- 40 tests pass\n- HSI added']
    .join('\n\n'));
  assert.equal(rest, [LONG, '```\nnpm run report\n```'].join('\n\n'));
  assert.deepEqual(replyOpening('One line.'), { opening: 'One line.', rest: '' });
  const fenced = replyOpening('```\na\n\nb\n```\n\nAfter');
  assert.equal(fenced.opening, '```\na\n\nb\n```\n\nAfter', 'a blank line inside a fence does not end its block');
});

test('the thread shows one answer per step: what it was asked, how it went, its reply rendered and folded after its '
  + 'opening, and no excerpt of it again', async () => {
  const page = await mount(React.createElement(Thread, {
    items: [reply('attempt:a'), outcome('attempt:a')],
    steps: new Map([['assignment:attempt:a', 'Build the finance data MVP']]),
  }));
  try {
    const answers = [...page.root.querySelectorAll('li.msg-team')];
    assert.equal(answers.length, 1, 'one answer for the step');
    const answer = answers[0]!;
    assert.match(text(answer.querySelector('.answer-step')), /^Build the finance data MVP Done$/);
    assert.equal(text(answer.querySelector('.answer-reply h2')), 'Results', 'the reply is rendered, not raw');
    assert.equal(text(answer.querySelector('.answer-reply strong')), '11');
    assert.doesNotMatch(text(answer), /Native reply excerpt|## Results/);
    assert.doesNotMatch(text(answer), /lag by one to three days/, 'the rest of the reply is folded');
    await page.click(page.find('li.msg-team button', 'Show the whole reply')!);
    assert.match(text(answer), /lag by one to three days/);
    assert.equal(text(answer.querySelector('.answer-reply pre')), 'npm run report');
  } finally { await page.unmount(); }
});

test('an outcome with no reply says its finding, and a failed step says how it went', async () => {
  const page = await mount(React.createElement(Thread, {
    items: [outcome('attempt:c', { reportedStatus: 'blocked', conciseFinding: 'The page asked to sign in.' })],
    steps: new Map([['assignment:attempt:c', 'Collect the morning prices']]),
  }));
  try {
    const answer = page.find('li.msg-team')!;
    assert.match(text(answer.querySelector('.answer-step')), /^Collect the morning prices Blocked$/);
    assert.match(text(answer), /The page asked to sign in\./);
  } finally { await page.unmount(); }
});

test('a cancelled step says it was cancelled, with why', async () => {
  const page = await mount(React.createElement(Thread, {
    items: [outcome('attempt:d', { reportedStatus: 'cancelled',
      conciseFinding: 'cancelled here; this app does not stop a reply on a browser page, so the provider may still ' +
        'finish it there' })],
    steps: new Map([['assignment:attempt:d', 'Write the essay']]),
  }));
  try {
    const answer = page.find('li.msg-team')!;
    assert.match(text(answer.querySelector('.answer-step')), /^Write the essay Cancelled$/);
    assert.match(text(answer), /cancelled here; this app does not stop a reply on a browser page/);
  } finally { await page.unmount(); }
});

// Every finish is accepted, an empty reply included: the thread says the reply was empty rather than drawing nothing.
test('an empty reply shows as empty: a step says its finding, a reply alone and an Ask\'s answer say it was empty',
  async () => {
    const asked: Item = {
      kind: 'side_question', id: 'input:1', timestamp: '2026-11-16T10:01:00.000Z', sessionId: 'session:1',
      producer: COWORK, question: 'Anything else?', answer: '', state: 'answered',
    };
    const page = await mount(React.createElement(Thread, {
      items: [reply('attempt:e', ''), outcome('attempt:e', { conciseFinding: 'The native reply was empty.' }),
        reply('attempt:f', ''), asked],
    }));
    try {
      const answers = [...page.root.querySelectorAll('li.msg-team')].map((answer) => text(answer));
      assert.equal(answers.length, 3, 'the step, the reply with no outcome yet, and the Ask\'s answer');
      assert.match(answers[0]!, /The native reply was empty\./, 'the step says its finding');
      assert.match(answers[1]!, /The reply was empty\./);
      assert.match(answers[2]!, /The reply was empty\./, 'the Ask\'s answer is shown, saying it was empty');
    } finally { await page.unmount(); }
  });

test('a reply past the markdown render bound opens rendered, and its whole is shown as plain text', async () => {
  const big = `## Results\n\nFirst paragraph.\n\n${'**word** '.repeat(70 * 1024)}\n\nthe very end`;
  assert.ok(new TextEncoder().encode(big).byteLength > 512 * 1024);
  const page = await mount(React.createElement(Thread, { items: [reply('attempt:big', big)] }));
  try {
    const answer = page.root.querySelector('li.msg-team')!;
    assert.equal(text(answer.querySelector('.answer-reply h2')), 'Results', 'its opening is rendered');
    await page.click(page.find('li.msg-team button', 'Show the whole reply')!);
    assert.match(text(answer), /too large to render as Markdown/);
    assert.match(text(answer), /the very end/, 'the whole reply is shown');
    assert.match(text(answer), /\*\*word\*\*/, 'the whole is shown as written, not rendered as markdown');
  } finally { await page.unmount(); }
});

// A finish's final files come first, as the result; the replies and files its steps left follow as working files.
test('a finished task shows its final files first as the result, and its other files under it as working files',
  async () => {
    const files = new Map([
      ['artifact:user:report', { artifactId: 'artifact:user:report', name: 'report.md', path: 'house/report.md' }],
      ['artifact:reply', { artifactId: 'artifact:reply', name: 'step-1.md', path: '.native-ai/tasks/t/step-1.md' }],
    ]);
    const completion: Item = {
      kind: 'completion', id: 'event:finish', timestamp: '2026-11-16T10:01:00.000Z', summary: 'Report written.',
      replies: [], files: ['artifact:user:report'], artifactIds: ['artifact:reply'], limitations: [],
    };
    const page = await mount(React.createElement(Thread, { items: [completion], files }));
    try {
      const answer = page.find('li.msg-team')!;
      const shown = text(answer);
      assert.match(shown, /Result\s*report\.md/);
      assert.match(shown, /Working files\s*step-1\.md/);
      assert.ok(shown.indexOf('report.md') < shown.indexOf("The planner's summary"),
        'the result leads the card, before the summary');
    } finally { await page.unmount(); }
  });
