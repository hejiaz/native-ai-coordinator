import assert from 'node:assert/strict';
import test from 'node:test';

import type { AttemptRecord, EventRecord, InstructionRecord, OutcomeRecord } from '@native-ai/shared';
import { Outcome, parse } from '@native-ai/shared';
import type { SessionInputRecord } from '@native-ai/coordinator';
import { taskConversationTimeline } from '../main/coordinator/reads.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import type { SeatIdentity } from '../shared/contracts.ts';

const NO_PRODUCERS = { sessionIdentities: new Map(), routerSessionByRun: new Map() };

const event = (type: string, payload: unknown, suffix: string): EventRecord => ({
  eventId: `event:${suffix}`,
  taskId: 'task:one',
  source: 'router',
  correlationId: `routing:${suffix}`,
  type,
  payload,
  receivedAt: `2026-09-19T00:00:0${suffix}.000Z`,
});

test('task conversation is one chronological stream and excludes malformed events', () => {
  const instructions: InstructionRecord[] = [{
    instructionId: 'instruction:one', taskId: 'task:one', revision: 1, text: 'Start',
    createdAt: '2026-09-19T00:00:01.000Z',
  }, {
    instructionId: 'instruction:two', taskId: 'task:one', revision: 2, text: 'Follow up',
    createdAt: '2026-09-19T00:00:04.000Z',
  }];
  const outcomes: OutcomeRecord[] = [{
    outcomeId: 'outcome:one', assignmentId: 'assignment:one', attemptId: 'attempt:one',
    instructionRevision: 1, reportedStatus: 'completed', conciseFinding: 'First result',
    artifactIds: ['artifact:one'], observedAt: '2026-09-19T00:00:03.000Z', disposition: 'late',
  }];
  const projected = taskConversationTimeline(instructions, [], outcomes, [
    event('user_question', { question: 'Which account should be included?' }, '2'),
    event('goal_finished', {
      answer: 'The requested comparison and review both completed.',
      outcomeIds: ['outcome:one'],
      artifactIds: ['artifact:one'],
      limitations: ['Native billing evidence remains external.'],
    }, '5'),
    event('direct_answer', {
      answer: 'A simple answer from the native router.', attribution: 'native_answer',
    }, '6'),
    event('user_question', { question: 42 }, '3'),
  ], [], NO_PRODUCERS);

  assert.deepEqual(projected.map(({ kind, id }) => ({ kind, id })), [
    { kind: 'user_instruction', id: 'instruction:one' },
    { kind: 'question', id: 'event:2' },
    { kind: 'native_outcome', id: 'outcome:one' },
    { kind: 'user_instruction', id: 'instruction:two' },
    { kind: 'completion', id: 'event:5' },
    { kind: 'direct_answer', id: 'event:6' },
  ]);
  const completion = projected.find(({ kind }) => kind === 'completion');
  assert.equal(completion?.kind, 'completion');
  if (completion?.kind === 'completion') {
    assert.equal(completion.summary, 'The requested comparison and review both completed.');
    assert.deepEqual(completion.replies.map(({ outcomeId }) => outcomeId), ['outcome:one']);
    assert.deepEqual(completion.artifactIds, ['artifact:one']);
    assert.deepEqual(completion.limitations, ['Native billing evidence remains external.']);
  }
  const direct = projected.at(-1);
  assert.equal(direct?.kind, 'direct_answer');
  if (direct?.kind === 'direct_answer') assert.equal(direct.attribution, 'native_answer');
  const late = projected.find(({ kind }) => kind === 'native_outcome');
  assert.equal(late?.kind === 'native_outcome' && late.relevance, 'late');

  const superseded = taskConversationTimeline(instructions, [], [{
    ...outcomes[0]!, disposition: 'superseded',
  }], [], [], NO_PRODUCERS);
  const supersededOutcome = superseded.find(({ kind }) => kind === 'native_outcome');
  assert.equal(supersededOutcome?.kind === 'native_outcome' && supersededOutcome.relevance, 'superseded');
});

test('a finish shows the planner\'s answer as its summary beside each reply it names, by the session that gave it', () => {
  const cowork: SeatIdentity = {
    targetId: 'session:cowork#high', displayName: 'Claude Cowork', providerId: 'anthropic', accountBindingId: 'account:one',
    accountGroup: { id: 'anthropic', label: 'Claude' },
    nativeModeId: 'cowork', modelId: 'claude', effortId: 'high', observedModel: null, observedEffort: null,
  };
  const projected = taskConversationTimeline([], [
    { attemptId: 'attempt:one', sessionId: 'session:cowork' } as AttemptRecord,
  ], [{
    outcomeId: 'outcome:one', assignmentId: 'assignment:one', attemptId: 'attempt:one', instructionRevision: 1,
    reportedStatus: 'completed', conciseFinding: 'Node.js 24 is the active LTS.', artifactIds: [],
    observedAt: '2026-09-19T00:00:00.000Z', disposition: 'incorporated',
  }], [
    event('goal_finished', {
      answer: 'Node.js 24.', outcomeIds: ['outcome:one'], artifactIds: [], limitations: [],
    }, '1'),
  ], [], { sessionIdentities: new Map([['session:cowork', cowork]]), routerSessionByRun: new Map() });
  const completion = projected.find(({ kind }) => kind === 'completion');
  assert.deepEqual(completion, {
    kind: 'completion', id: 'event:1', timestamp: '2026-09-19T00:00:01.000Z', summary: 'Node.js 24.',
    replies: [{
      outcomeId: 'outcome:one', producer: cowork, producerSessionId: 'session:cowork',
      finding: 'Node.js 24 is the active LTS.',
    }],
    files: [], artifactIds: [], limitations: [],
  });
});

// The final files a finish names lead its card as the result; the files its steps wrote follow as working files.
test('a finish projects the final files it names apart from its working files', () => {
  const [completion] = taskConversationTimeline([], [], [], [
    event('goal_finished', {
      outcomeIds: [], files: ['artifact:user:report'], artifactIds: ['artifact:reply'], limitations: [],
    }, '1'),
  ], [], NO_PRODUCERS);
  assert.equal(completion?.kind, 'completion');
  if (completion?.kind === 'completion') {
    assert.deepEqual(completion.files, ['artifact:user:report']);
    assert.deepEqual(completion.artifactIds, ['artifact:reply']);
  }
});

test('an outcome observed after Stop is late even when its instruction revision is current', () => {
  const projected = taskConversationTimeline([], [], [{
    outcomeId: 'outcome:after-stop', assignmentId: 'assignment:one', attemptId: 'attempt:one',
    instructionRevision: 2, reportedStatus: 'completed', conciseFinding: 'Finished after Stop.',
    artifactIds: [], observedAt: '2026-09-19T00:00:03.000Z', disposition: 'late',
  }], [], [], NO_PRODUCERS);

  assert.equal(projected[0]?.kind === 'native_outcome' && projected[0].relevance, 'late');
});

test('side-question state and attributable answer appear without a new task instruction', () => {
  const projected = taskConversationTimeline([], [], [], [], [{
    inputId: 'input:ask', taskId: 'task:one', sessionId: 'session:one', mode: 'ask',
    expectedSessionRevision: 3, state: 'answered', content: 'Why this result?',
    answer: 'Because the cited evidence passed.', createdAt: '2026-09-19T00:00:01.000Z',
    updatedAt: '2026-09-19T00:00:02.000Z',
  }], NO_PRODUCERS);

  assert.deepEqual(projected, [{
    kind: 'side_question', id: 'input:ask', timestamp: '2026-09-19T00:00:01.000Z',
    sessionId: 'session:one', question: 'Why this result?',
    answer: 'Because the cited evidence passed.', state: 'answered',
  }]);
});

test('an Ask that ends without an answer shows why', () => {
  const projected = taskConversationTimeline([], [], [], [], [{
    inputId: 'input:refused', taskId: 'task:one', sessionId: 'session:one', mode: 'ask',
    expectedSessionRevision: 3, state: 'cancelled', content: 'Say date.', detail: 'task turn budget is exhausted',
    createdAt: '2026-09-19T00:00:01.000Z', updatedAt: '2026-09-19T00:00:02.000Z',
  }], NO_PRODUCERS);

  assert.deepEqual(projected, [{
    kind: 'side_question', id: 'input:refused', timestamp: '2026-09-19T00:00:01.000Z',
    sessionId: 'session:one', question: 'Say date.', state: 'cancelled', detail: 'task turn budget is exhausted',
  }]);
});

test('every native reply and Ask answer reaches the task read whole', async () => {
  const { validateUtilityResponse } = await import('../main/ipc/utility-protocol.ts');
  const long = '界'.repeat(150_000);
  const replies = Array.from({ length: 12 }, (_, index) => ({
    ...event('native_reply', {
      attemptId: `attempt:${index}`, assignmentId: `assignment:${index}`, reply: long,
    }, String(index)),
    source: 'native',
    receivedAt: `2026-09-19T00:00:${String(10 + index)}.000Z`,
  }));
  const asked: SessionInputRecord = {
    inputId: 'input:long', taskId: 'task:one', sessionId: 'session:one', mode: 'ask', expectedSessionRevision: 3,
    state: 'answered', content: 'Say more.', answer: long,
    createdAt: '2026-09-19T00:00:09.000Z', updatedAt: '2026-09-19T00:00:09.500Z',
  };
  const conversation = taskConversationTimeline([], [], [], replies, [asked], NO_PRODUCERS);
  assert.equal(conversation.length, 13, 'every reply stays in the timeline');
  for (const item of conversation) {
    assert.ok(item.kind === 'native_reply' || item.kind === 'side_question');
    assert.equal(item.answer, long, 'no reply is cut');
    assert.equal('truncated' in item, false);
  }
  const { api } = createVisualFixture('?fixture=build-review');
  const task = await api.read({ requestId: 'visual-task', read: 'task', params: { taskId: 'task:launch' } });
  const response = validateUtilityResponse({ id: 1, ok: true, value: { ...task, conversation } },
    { kind: 'read', operation: 'task' });
  assert.ok(response.ok);
  assert.deepEqual((response.value as typeof task).conversation, conversation);
});

test('the task read carries provider text whatever its length: the planner\'s answer, question and plan, and replies',
  async () => {
    const { validateUtilityResponse } = await import('../main/ipc/utility-protocol.ts');
    const long = '界'.repeat(200 * 1024);
    const at = '2026-09-19T00:00:01.000Z';
    const { api } = createVisualFixture('?fixture=build-review');
    const task = await api.read({ requestId: 'visual-task', read: 'task', params: { taskId: 'task:launch' } });
    const value = {
      ...task,
      planning: { ...task.planning, plan: { text: long, instructionRevision: 1, stale: false } },
      conversation: [
        { kind: 'question', id: 'event:question', timestamp: at, question: long },
        { kind: 'direct_answer', id: 'event:answer', timestamp: at, answer: long, attribution: 'native_answer' },
        { kind: 'native_reply', id: 'event:reply', timestamp: at, answer: long, attemptId: 'attempt:one',
          assignmentId: 'assignment:one', attribution: 'native_answer' },
        { kind: 'side_question', id: 'input:one', timestamp: at, sessionId: 'session:one', question: 'Why?',
          answer: long, state: 'answered' },
        { kind: 'completion', id: 'event:finish', timestamp: at, summary: long,
          replies: [{ outcomeId: 'outcome:one', finding: long }], files: [], artifactIds: [], limitations: [] },
      ],
    };
    const response = validateUtilityResponse({ id: 1, ok: true, value }, { kind: 'read', operation: 'task' });
    assert.ok(response.ok);
    const read = response.value as typeof task;
    assert.equal(read.planning.plan?.text, long);
    assert.deepEqual(read.conversation, value.conversation);

    // A reply is shown as the provider returned it, a NUL included.
    const nul = { ...value, conversation: [{ kind: 'side_question', id: 'input:nul', timestamp: at,
      sessionId: 'session:one', question: 'Why?', answer: 'before\0after', state: 'answered' }] };
    const kept = validateUtilityResponse({ id: 1, ok: true, value: nul }, { kind: 'read', operation: 'task' });
    assert.ok(kept.ok);
    assert.deepEqual((kept.value as typeof task).conversation, nul.conversation);
  });

// A worker's reply is shown as the provider returned it, a NUL included: its stored outcome and reply read back whole.
test('a task read carrying a reply past 32 MiB reaches the desktop whole', async () => {
  const { validateUtilityResponse } = await import('../main/ipc/utility-protocol.ts');
  const reply = 'x'.repeat(33 * 1024 * 1024);
  const replied = { ...event('native_reply', { attemptId: 'attempt:big', assignmentId: 'assignment:big', reply }, '2'),
    source: 'native' };
  const conversation = taskConversationTimeline([], [], [], [replied], [], NO_PRODUCERS);
  const { api } = createVisualFixture('?fixture=build-review');
  const task = await api.read({ requestId: 'visual-task', read: 'task', params: { taskId: 'task:launch' } });
  const response = validateUtilityResponse({ id: 1, ok: true, value: { ...task, conversation } },
    { kind: 'read', operation: 'task' });
  assert.ok(response.ok);
  const [item] = (response.value as typeof task).conversation;
  assert.ok(item?.kind === 'native_reply' && item.answer.length === reply.length, 'the reply arrives whole');
});

test('a worker reply holding a NUL, and the outcome built from it, read back on the desktop', async () => {
  const { validateUtilityResponse } = await import('../main/ipc/utility-protocol.ts');
  const reply = 'before\0after';
  const outcome = parse(Outcome, {
    outcomeId: 'outcome:nul', assignmentId: 'assignment:nul', attemptId: 'attempt:nul', instructionRevision: 1,
    reportedStatus: 'candidate_ready', conciseFinding: `Native reply excerpt: ${reply}`, artifactIds: [],
    observedAt: '2026-09-19T00:00:03.000Z', disposition: 'incorporated',
  }, 'outcome');
  const replied = { ...event('native_reply', { attemptId: 'attempt:nul', assignmentId: 'assignment:nul', reply }, '2'),
    source: 'native' };
  const conversation = taskConversationTimeline([], [], [outcome], [replied], [], NO_PRODUCERS);
  const { api } = createVisualFixture('?fixture=build-review');
  const task = await api.read({ requestId: 'visual-task', read: 'task', params: { taskId: 'task:launch' } });
  const response = validateUtilityResponse({ id: 1, ok: true, value: { ...task, conversation } },
    { kind: 'read', operation: 'task' });
  assert.ok(response.ok);
  const read = (response.value as typeof task).conversation;
  assert.deepEqual(read.map((item) => item.kind === 'native_outcome' ? item.conciseFinding
    : item.kind === 'native_reply' ? item.answer : undefined), [reply, outcome.conciseFinding]);
});

test('an outcome names the session whose turn produced it, and a direct answer the planner chat that gave it', () => {
  const seat = (sessionId: string, displayName: string): SeatIdentity => ({
    targetId: `${sessionId}#high`, displayName, providerId: 'openai', accountBindingId: 'account:one',
    accountGroup: { id: 'openai-chat', label: 'ChatGPT Chat' },
    nativeModeId: 'chat', modelId: 'gpt-6', effortId: 'high', observedModel: null, observedEffort: null,
  });
  const codex = seat('session:codex', 'Codex');
  const planner = seat('session:planner', 'ChatGPT');
  const answer: EventRecord = {
    ...event('direct_answer', { answer: 'Forty-two.', attribution: 'native_answer' }, '6'),
    eventId: 'routing-effect:routing:six', correlationId: 'routing-effect:routing:six',
  };
  const projected = taskConversationTimeline([], [
    { attemptId: 'attempt:one', sessionId: 'session:codex' } as AttemptRecord,
  ], [{
    outcomeId: 'outcome:one', assignmentId: 'assignment:one', attemptId: 'attempt:one', instructionRevision: 1,
    reportedStatus: 'completed', conciseFinding: 'Done.', artifactIds: [], observedAt: '2026-09-19T00:00:03.000Z',
    disposition: 'incorporated',
  }], [answer], [], {
    sessionIdentities: new Map([['session:codex', codex], ['session:planner', planner]]),
    routerSessionByRun: new Map([['routing:six', 'session:planner']]),
  });
  const outcome = projected.find(({ kind }) => kind === 'native_outcome');
  const direct = projected.find(({ kind }) => kind === 'direct_answer');
  assert.deepEqual(outcome?.kind === 'native_outcome' && outcome.producer, codex);
  assert.equal(outcome?.kind === 'native_outcome' && outcome.producerSessionId, 'session:codex',
    'the exact session, which two seats of one target do not share');
  assert.deepEqual(direct?.kind === 'direct_answer' && direct.producer, planner);
});

test('a native reply names the session whose turn replied, and a session question the session asked', () => {
  const seat = (sessionId: string, displayName: string): SeatIdentity => ({
    targetId: `${sessionId}#high`, displayName, providerId: 'google', accountBindingId: 'account:one',
    accountGroup: { id: 'google', label: 'Gemini' },
    nativeModeId: 'deep_research', modelId: 'gemini-pro', effortId: 'high', observedModel: null, observedEffort: null,
  });
  const codex = seat('session:codex', 'Codex');
  const research = seat('session:research', 'Gemini Deep Research');
  const projected = taskConversationTimeline([], [
    { attemptId: 'attempt:one', sessionId: 'session:codex' } as AttemptRecord,
  ], [], [
    event('native_reply', { attemptId: 'attempt:one', assignmentId: 'assignment:one', reply: 'Drafted.' }, '5'),
  ], [{
    inputId: 'input:ask', taskId: 'task:one', sessionId: 'session:research', mode: 'ask',
    expectedSessionRevision: 3, state: 'answered', content: 'Which source?', answer: 'The survey.',
    createdAt: '2026-09-19T00:00:01.000Z', updatedAt: '2026-09-19T00:00:02.000Z',
  }], {
    sessionIdentities: new Map([['session:codex', codex], ['session:research', research]]),
    routerSessionByRun: new Map(),
  });
  const reply = projected.find(({ kind }) => kind === 'native_reply');
  const question = projected.find(({ kind }) => kind === 'side_question');
  assert.deepEqual(reply?.kind === 'native_reply' && reply.producer, codex);
  assert.deepEqual(question?.kind === 'side_question' && question.producer, research);
});
