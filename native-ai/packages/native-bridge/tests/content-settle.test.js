import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeContentOperation } from '../extension/content-operations.js';
import { TURN_FAILED } from '../extension/protocol-contract.js';
import { PLAN_STAGE_MS } from '../extension/turn-observe.js';
import { FakeElement, FakePage, UNIT_KEY, finishResponse, turnRecords } from './content-fixture.js';
import { validateSurfaceProfile } from './surface-check.js';
import { withTrustedInput } from './trusted-input.js';

// A surface with an explicit terminal response marker and a Gemini-shaped research profile with a
// transcript container that keeps the in-progress log, and a post-submit confirmation whose run is read by its own
// objects.
const binding = {
  surfaceKey: {
    providerId: 'google', accountBindingId: 'account-binding-1', nativeModeId: 'deep_research',
    modelId: 'provider_default', effortId: 'provider_default',
  },
  providerOrigin: 'https://gemini.google.com',
  browserProfileId: 'work-profile',
  accountId: 'account-1',
  conversationLocator: 'https://gemini.google.com/app/conversation-1',
  browserTargetId: 'tab:8',
};

const profile = {
  schemaVersion: 1,
  id: 'settle-fixture-v1',
  providerOrigin: binding.providerOrigin,
  newChatUrl: 'https://gemini.google.com/app',
  browserProfileId: binding.browserProfileId,
  identity: {
    account: { selector: '#account', attribute: 'aria-label' },
    conversation: { source: 'location_path', prefix: '/app/' },
  },
  selection: { nativeMode: { selector: '[data-mode]', attribute: 'data-mode' } },
  controls: {
    composer: '[data-composer]',
    submit: '[data-submit]',
    busy: null,
    userTurn: '[data-user-turn]',
    response: { selector: '[data-response]', finished: '[data-finished]' },
    turnUnit: { selector: `[${UNIT_KEY}]`, key: UNIT_KEY },
  },
};
const researchProfile = {
  ...profile,
  controls: {
    ...profile.controls,
    // Gemini's Stop, which shows while it drafts a plan and runs its research.
    busy: '[data-busy]',
    confirmAfterSubmit: [
      { selector: 'button', accessibleName: 'Start research' },
      { selector: 'button', accessibleName: 'Start now' },
    ],
    // The run's own objects: its status card, the card's state once the run ended, the control on the card that opens
    // a finished run's report, the report panel beside the chat, and the report read inside it.
    run: {
      card: '[data-run-card]', done: '.completed', open: '[data-run-open]', panel: '[data-report-panel]',
      report: '[data-report]',
    },
  },
};

/** Draws the run's report panel beside the chat, holding `reports`: the report, or none. */
function drawPanel(elements, ...reports) {
  const panel = new FakeElement({ holds: reports });
  elements.set('[data-report-panel]', [panel]);
  elements.set('[data-report]', reports);
  return panel;
}

function fixture() {
  const transcript = new FakeElement();
  const composer = new FakeElement({ value: '' });
  const submit = new FakeElement();
  // Like a provider page, Send takes the composer's text into the transcript as the user's message and clears it.
  submit.click = () => {
    submit.clicked += 1;
    elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'), new FakeElement({ text: composer.value })]);
    composer.value = '';
  };
  const elements = new FakePage([
    ['#account', [new FakeElement({ attributes: { 'aria-label': binding.accountId } })]],
    ['[data-mode]', [new FakeElement({ attributes: { 'data-mode': 'deep_research' } })]],
    ['[data-composer]', [composer]],
    ['[data-submit]', [submit]],
    ['[data-transcript]', [transcript]],
    ['[data-user-turn]', []],
    ['[data-response]', []],
    ['button', []],
  ]);
  let nowMs = 1_000;
  const environment = {
    href: binding.conversationLocator,
    loadedAtMs: 0,
    queryAll: (selector) => elements.get(selector) ?? [],
    createEvent: (type) => ({ type }),
    nowMs: () => nowMs,
  };
  // A press reaches the element drawn at its point as trusted input does (see trusted-input.js): Send's click.
  environment.trusted = withTrustedInput(environment);
  // The page keeps each reply it drew, its text as given, and draws a further one at its end.
  const responses = (...texts) => elements.set('[data-response]', texts.map((text, at) => {
    const reply = elements.get('[data-response]')[at] ?? new FakeElement();
    reply.textContent = text;
    return reply;
  }));
  return {
    environment, elements, transcript, responses,
    advance: (ms) => { nowMs += ms; },
  };
}

const sent = turnRecords();

function run(environment, selectedProfile, operation, payload) {
  // A submit runs after the write that leaves its text in the composer.
  if (operation === 'submit') environment.queryAll('[data-composer]')[0].value = payload.text;
  const request = sent({ requestId: `request-${operation}`, operation, binding, payload }, environment);
  return executeContentOperation(request, selectedProfile, environment);
}

/** The same tab after its page reloaded a second later: it remembers nothing, and loaded after the turn started. */
function reloaded(environment, advance) {
  advance(1_000);
  return { ...environment, loadedAtMs: environment.nowMs() };
}

function submit(environment, selectedProfile, attemptId, text = 'Start.') {
  const prepared = run(environment, selectedProfile, 'prepare', { attemptId });
  assert.equal(prepared.status, 'ok');
  const submitted = run(environment, selectedProfile, 'submit', {
    attemptId, text, nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  });
  assert.equal(submitted.status, 'ok');
}

test('a long streaming reply remains running through silence and completes only at its terminal marker', () => {
  const { environment, transcript, responses, advance } = fixture();
  submit(environment, profile, 'attempt-long');
  for (let elapsed = 0; elapsed <= 12_000; elapsed += 500) {
    transcript.textContent = `Streaming ${elapsed}`;
    responses(transcript.textContent);
    assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-long' }).value.state, 'running');
    advance(500);
  }
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-long' }).value.state, 'running');
  advance(1_001);
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-long' }).value.state, 'running');
  finishResponse(environment, profile);
  const terminal = run(environment, profile, 'observe', { attemptId: 'attempt-long' });
  assert.equal(terminal.value.state, 'completed');
  assert.equal(run(environment, profile, 'collect', {
    attemptId: 'attempt-long', responseId: terminal.value.responseId,
  }).value.text, 'Streaming 12000');
});

test('a stable reply and changing tool log do not complete without the reply terminal marker', () => {
  const { environment, transcript, responses, advance } = fixture();
  submit(environment, profile, 'attempt-tool-log');
  responses('The report.');
  // A tool's progress log in the one container keeps changing beside a reply whose own text has stopped.
  for (const step of [1, 2, 3]) {
    transcript.textContent = `Tool step ${step}. The report.`;
    assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-tool-log' }).value.state, 'running');
    advance(1_001);
  }
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-tool-log' }).value.state, 'running');
  finishResponse(environment, profile);
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-tool-log' }).value.state, 'completed');
});

/**
 * An answer's outcome: a turn that failed on the page by that outcome alone, without what the page showed, which the
 * tests of each failing reading read whole.
 */
const outcomeOf = (detail) => (detail?.startsWith(`${TURN_FAILED}: `) ? TURN_FAILED : detail);

/** What an observe reads of a research turn on `page`: its state and the stage it names, or the outcome it fails with. */
function planReading(page, attemptId) {
  const answer = run(page, researchProfile, 'observe', { attemptId });
  return answer.status === 'ok' ? [answer.value.state, answer.value.stage] : [answer.status, outcomeOf(answer.detail)];
}
const FAILED = ['unknown', TURN_FAILED];

// A turn of a mode that confirms a plan drafts that plan while its reply shows no text. While its Stop shows within
// the plan limit the page names nothing of it; once its reply shows text the plan rules are over, and the run its plan
// starts is read by the run's own objects.
test('a confirmed tool mode\'s turn drafting its plan reads running while its Stop shows within the plan limit, and ' +
  'a reply with text ends its plan rules; a mode that confirms nothing has none', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-plan-stage');
  elements.set('[data-busy]', [new FakeElement()]);
  const read = () => planReading(environment, 'attempt-plan-stage');
  assert.deepEqual(read(), ['running', undefined], 'no reply yet');
  // Gemini can draw a reply that holds only its "Generating research plan" overlay, no text, for 40 minutes.
  responses('');
  advance(PLAN_STAGE_MS - 1);
  assert.deepEqual(read(), ['running', undefined], 'a reply with no text, Stop showing, just within the plan limit');

  const start = new FakeElement({ attributes: { 'aria-label': 'Start research' } });
  start.click = () => {
    start.clicked += 1;
    start.setAttribute('aria-disabled', 'true');
    elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'), new FakeElement({ text: 'Start research' })]);
  };
  transcript.textContent = 'Here is the research plan.';
  responses('Here is the research plan.');
  elements.set('button', [start]);
  assert.deepEqual(read(), ['running', undefined], 'a plan with its confirmation showing');
  assert.equal(start.clicked, 1);
  elements.set('[data-busy]', []);
  const card = new FakeElement({ attributes: { class: 'selected' } });
  responses('Here is the research plan.');
  elements.set('[data-response]', [...elements.get('[data-response]'), new FakeElement({ holds: [card] })]);
  elements.set('[data-run-card]', [card]);
  read();
  advance(PLAN_STAGE_MS);
  assert.deepEqual(read(), ['running', undefined],
    'the run\'s card shows and its report no text yet, Stop gone past the limit: no plan rule applies');

  const plain = fixture();
  submit(plain.environment, profile, 'attempt-plain');
  plain.advance(PLAN_STAGE_MS);
  const observed = run(plain.environment, profile, 'observe', { attemptId: 'attempt-plain' });
  assert.deepEqual([observed.value.state, observed.value.stage], ['running', undefined],
    'a mode that confirms nothing has no plan rules');
});

// Gemini's Stop can go away a minute or so in with no plan drawn, the page never changing again. Stop gone with no
// plan and no reply text is not read as the provider having stopped: the turn waits for its plan as one showing Stop
// does, running within the plan limit on the page that sent it or on one loaded since. At the limit the page that sent
// it asks once to be loaded again, and a page loaded since that still shows no plan fails the turn.
test('a confirmed tool mode\'s turn whose Stop goes with no plan drawn reads running within the plan limit, on the ' +
  'page that sent it or one loaded since; at the limit the page that sent it asks once to be loaded again, and a page ' +
  'loaded since that shows no plan fails it', () => {
  const { environment, elements, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-plan-stopped');
  elements.set('[data-busy]', [new FakeElement()]);
  responses('');
  const read = (page) => planReading(page, 'attempt-plan-stopped');
  advance(60_000);
  assert.deepEqual(read(environment), ['running', undefined], 'drafting, Stop showing');
  elements.set('[data-busy]', []);
  assert.deepEqual(read(environment), ['running', undefined], 'Stop just gone');
  advance(1_000);
  assert.deepEqual(read(environment), ['running', undefined], 'Stop gone for one second');
  const loadedSince = reloaded(environment, advance);
  assert.deepEqual(read(loadedSince), ['running', undefined], 'a page loaded since, Stop gone there');
  advance(1_000);
  assert.deepEqual(read(loadedSince), ['running', undefined], 'a page loaded since, Stop gone there for one second');
  advance(PLAN_STAGE_MS - 63_000 - 1);
  assert.deepEqual(read(environment), ['running', undefined], 'just within the limit, Stop gone 4 minutes');
  assert.deepEqual(read(loadedSince), ['running', undefined], 'just within the limit, on the page loaded since');
  advance(1);
  assert.deepEqual(read(environment), ['running', 'plan_overdue'], 'at the limit, on the page that sent the turn');
  const loadedAgain = { ...environment, loadedAtMs: environment.nowMs() };
  assert.deepEqual(read(loadedAgain), FAILED, 'the page loaded again at the limit, still showing no plan');
  assert.deepEqual(read(loadedSince), FAILED, 'a page loaded before the limit, still showing no plan');
  const collected = run(loadedAgain, researchProfile, 'collect', { attemptId: 'attempt-plan-stopped' });
  assert.deepEqual([collected.status, collected.detail], ['unknown', `${TURN_FAILED}: no plan drawn by the plan limit, ` +
    '300 s after the turn started (this page loaded after the turn started); page unknown'], 'and says what it saw');
});

// A plan drawn after Stop went with no reply text, within the plan limit, is the turn's: the observe that finds it
// presses it once, and the run it starts is read by its own objects. The time Stop has stayed gone counts from the first
// reading after the press, never from before the plan was drawn.
test('a confirmed tool mode\'s plan drawn after its Stop went with no text, within the plan limit, is pressed once, ' +
  'and its run reads running until the card is done and the report appears', () => {
  const research = researchRun('attempt-plan-after-stop');
  research.stop(true);
  research.responses('');
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'drafting, Stop showing');
  research.advance(80_000);
  research.stop(false);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'Stop just seen gone, no text');
  research.advance(30_000);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'Stop gone 30 s, no plan drawn');
  research.plan();
  research.advance(30_000);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'the plan drawn, pressed');
  assert.equal(research.start.clicked, 1);
  research.advance(30_000);
  assert.deepEqual(reading(research.observe()), ['running', undefined],
    'pressed, no card yet: disappearance of Stop proves no terminal state');
  research.note();
  research.advance(30_000);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'its card running');
  research.card.setAttribute('class', 'completed');
  research.reportShows('The research report.');
  research.observe();
  research.advance(1_001);
  const done = research.observe();
  assert.equal(done.value.state, 'completed');
  assert.equal(research.collect(undefined, done.value.responseId).value.text, 'The research report.');
  assert.equal(research.start.clicked, 1, 'the run starts once');
});

// Neither an earlier turn's silence nor the current turn's silence supplies terminal evidence. Each needs its own run card.
test('successive research turns with no run card remain running despite silence and a missing Stop', () => {
  const research = researchRun('attempt-stalled');
  const { environment, elements, responses, advance } = research;
  research.plan();
  research.start.setAttribute('aria-disabled', 'true');
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'its plan started, no card, Stop just seen gone');
  advance(1_000);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'silence is not failure');

  advance(60_000);
  submit(environment, researchProfile, 'attempt-next', 'Compare searching.');
  responses('Here is the research plan.', 'A plan for the next run.');
  elements.set('button', [research.start,
    new FakeElement({ text: 'Start research', attributes: { 'aria-disabled': 'true' } })]);
  assert.deepEqual(planReading(environment, 'attempt-next'), ['running', undefined],
    'its own plan started, its own Stop just seen gone');
  advance(1_000);
  assert.deepEqual(planReading(environment, 'attempt-next'), ['running', undefined], 'its own silence is not failure');
});

// Gemini's sending tab can keep showing "Generating research plan", Stop and all, past the plan limit with no plan
// drawn, and whether loading the page again draws one is not known. So at the limit the page that sent the turn asks
// once to be loaded again, and any page loaded since that still shows no plan by then fails the turn.
test('a confirmed tool mode\'s turn still showing Stop and no plan at the plan limit asks once for the page that sent ' +
  'it to be loaded again, and a page loaded since that shows no plan at or past the limit fails it', () => {
  const { environment, elements, advance } = fixture();
  submit(environment, researchProfile, 'attempt-plan-limit');
  elements.set('[data-busy]', [new FakeElement()]);
  const read = (page) => planReading(page, 'attempt-plan-limit');
  advance(90_000);
  const loadedEarly = { ...environment, loadedAtMs: environment.nowMs() };
  advance(PLAN_STAGE_MS - 90_000 - 1);
  assert.deepEqual(read(environment), ['running', undefined], 'before it');
  assert.deepEqual(read(loadedEarly), ['running', undefined], 'a page loaded since, before it');
  advance(1);
  assert.deepEqual(read(environment), ['running', 'plan_overdue'], 'at it, on the page that sent the turn');
  const loadedAgain = { ...environment, loadedAtMs: environment.nowMs() };
  assert.deepEqual(read(loadedAgain), FAILED, 'the page loaded at the limit, still showing Stop and no plan');
  assert.deepEqual(read(loadedEarly), FAILED, 'a page loaded before the limit, still showing Stop and no plan');

  // A contract that names no Stop keeps the same plan limit.
  const unmarked = fixture();
  const noStop = { ...researchProfile, controls: { ...researchProfile.controls, busy: null } };
  submit(unmarked.environment, noStop, 'attempt-no-stop');
  const readUnmarked = (page) => {
    const answer = run(page, noStop, 'observe', { attemptId: 'attempt-no-stop' });
    return answer.status === 'ok' ? [answer.value.state, answer.value.stage] : [answer.status, outcomeOf(answer.detail)];
  };
  unmarked.advance(60_000);
  readUnmarked(unmarked.environment);
  unmarked.advance(1_000);
  assert.deepEqual(readUnmarked(unmarked.environment), ['running', undefined], 'no Stop to see gone, within the limit');
  unmarked.advance(PLAN_STAGE_MS - 61_000);
  assert.deepEqual(readUnmarked(unmarked.environment), ['running', 'plan_overdue'], 'at the limit');
  const unmarkedAgain = { ...unmarked.environment, loadedAtMs: unmarked.environment.nowMs() };
  assert.deepEqual(readUnmarked(unmarkedAgain), FAILED, 'loaded again at the limit, still no plan');
});

test('a page loaded again for its plan activates the confirmation of its turn\'s own plan, once', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-plan-reload');
  elements.set('[data-busy]', [new FakeElement()]);
  advance(PLAN_STAGE_MS);
  assert.deepEqual(planReading(environment, 'attempt-plan-reload'), ['running', 'plan_overdue']);
  const loadedAgain = { ...environment, loadedAtMs: environment.nowMs() };
  transcript.textContent = 'Here is the research plan.';
  responses('Here is the research plan.');
  const start = new FakeElement({ text: 'Start research' });
  elements.set('button', [start]);
  for (const _ of [1, 2]) {
    assert.deepEqual(planReading(loadedAgain, 'attempt-plan-reload'), ['running', undefined]);
  }
  assert.equal(start.clicked, 1, 'the run the turn asked for starts once');
});

// A page loaded since the send that shows no plan by the plan limit fails its turn; one that draws the plan has it
// confirmed, and the run it starts is the turn's answer however long past the limit it runs on that page.
test('on a page loaded again past the plan limit, a plan drawn is confirmed once and its run reads running to its ' +
  'report, which completes and is collected', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-plan-run', 'Compare sorting.');
  const stop = new FakeElement();
  elements.set('[data-busy]', [stop]);
  advance(PLAN_STAGE_MS);
  assert.deepEqual(planReading(environment, 'attempt-plan-run'), ['running', 'plan_overdue']);
  const loadedAgain = { ...environment, loadedAtMs: environment.nowMs() };
  const start = new FakeElement({ text: 'Start research' });
  start.click = () => {
    start.clicked += 1;
    start.setAttribute('aria-disabled', 'true');
    elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'),
      new FakeElement({ text: 'You said Start research Start research' })]);
  };
  elements.set('[data-busy]', []);
  transcript.textContent = 'Here is the research plan.';
  responses('Here is the research plan.');
  elements.set('button', [start]);
  const read = () => planReading(loadedAgain, 'attempt-plan-run');
  assert.deepEqual(read(), ['running', undefined], 'the observe that presses');
  assert.equal(start.clicked, 1);
  elements.set('[data-busy]', [stop]);
  const card = new FakeElement({ attributes: { class: 'selected' } });
  elements.set('[data-response]', [...elements.get('[data-response]'),
    new FakeElement({ text: 'Starting now.', holds: [card] })]);
  elements.set('[data-run-card]', [card]);
  for (const _ of [1, 2, 3]) {
    advance(60_000);
    assert.deepEqual(read(), ['running', undefined], 'the run, its Stop showing, past the plan limit');
  }
  elements.set('[data-busy]', []);
  transcript.textContent = 'The research report.';
  drawPanel(elements, new FakeElement({ text: 'The research report.' }));
  assert.deepEqual(read(), ['running', undefined], 'report text alone is not completion');
  card.setAttribute('class', 'completed');
  advance(1_001);
  const done = run(loadedAgain, researchProfile, 'observe', { attemptId: 'attempt-plan-run' });
  assert.equal(done.value.state, 'completed');
  const collected = run(loadedAgain, researchProfile, 'collect',
    { attemptId: 'attempt-plan-run', responseId: done.value.responseId });
  assert.equal(collected.value.text, 'The research report.');
  assert.equal(start.clicked, 1, 'the run starts once');
});

// Gemini can stop drafting its plan without drawing one; loaded again, its page may show "Sorry, something went wrong"
// as the turn's one reply, and a refusal of the brief, before any plan, looks the same. A confirmed run answers its
// plan with a further reply, so reply text without a confirmation or run object establishes neither completion nor
// failure.
test('a confirmed mode with reply text but no run evidence stays uncollected through silence', () => {
  const { environment, transcript, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-no-run', 'Compare sorting.');
  transcript.textContent = 'Sorry, something went wrong.';
  responses('Sorry, something went wrong.');
  run(environment, researchProfile, 'observe', { attemptId: 'attempt-no-run' });
  advance(1_001);
  for (const operation of ['observe', 'collect']) {
    const ended = run(environment, researchProfile, operation, { attemptId: 'attempt-no-run' });
    if (operation === 'observe') assert.equal(ended.value.state, 'running');
    else assert.match(ended.detail, /^the turn has not completed on the page: it reads as running/);
  }
  finishResponse(environment, researchProfile);
  for (const operation of ['observe', 'collect']) {
    const ended = run(environment, researchProfile, operation, { attemptId: 'attempt-no-run' });
    assert.equal(outcomeOf(ended.detail), TURN_FAILED, 'an explicit finished reply without a plan proves failure');
    assert.match(ended.detail, /reply finished with no plan/);
  }

  const plain = fixture();
  submit(plain.environment, profile, 'attempt-plain-one', 'Compare sorting.');
  plain.transcript.textContent = 'An answer.';
  plain.responses('An answer.');
  run(plain.environment, profile, 'observe', { attemptId: 'attempt-plain-one' });
  plain.advance(1_001);
  assert.equal(run(plain.environment, profile, 'observe', { attemptId: 'attempt-plain-one' }).value.state, 'running');
  finishResponse(plain.environment, profile);
  assert.equal(run(plain.environment, profile, 'observe', { attemptId: 'attempt-plain-one' }).value.state, 'completed',
    'a plain mode completes only with the reply marker');
});

// The plan limit is for a turn whose reply shows no text. A reply that shows text and no plan is read as a reply, past
// the limit too: running while Stop shows or disappears, naming no stage on any page.
test('a confirmed tool mode\'s reply that shows text and no plan past the plan limit is read as a reply, never asking ' +
  'to be loaded again', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-plan-text', 'Compare sorting.');
  elements.set('[data-busy]', [new FakeElement()]);
  transcript.textContent = 'Researching the question.';
  responses('Researching the question.');
  advance(PLAN_STAGE_MS);
  const read = (page) => planReading(page, 'attempt-plan-text');
  assert.deepEqual(read(environment), ['running', undefined], 'Stop showing, at the limit, on the page that sent it');
  assert.deepEqual(read({ ...environment, loadedAtMs: environment.nowMs() }), ['running', undefined],
    'Stop showing, at the limit, on a page loaded since');
  elements.set('[data-busy]', []);
  assert.deepEqual(read(environment), ['running', undefined], 'Stop gone, no terminal evidence');
  advance(1_001);
  const settled = run(environment, researchProfile, 'observe', { attemptId: 'attempt-plan-text' });
  assert.equal(settled.value.state, 'running', 'silence does not prove the plan failed');
});

test('a collect never activates a mode confirmation: the plan reads as not completed until an observe confirms', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-collect-plan');
  const start = new FakeElement({ attributes: { 'aria-label': 'Start research' } });
  transcript.textContent = 'Here is the research plan.';
  responses('Here is the research plan.');
  elements.set('button', [start]);
  advance(5_000);

  const collected = run(environment, researchProfile, 'collect', { attemptId: 'attempt-collect-plan' });
  assert.equal(collected.status, 'unknown');
  assert.match(collected.detail, /^the turn has not completed on the page: it reads as running/);
  assert.equal(start.clicked, 0, 'a collect presses nothing');
  assert.equal(run(environment, researchProfile, 'observe', { attemptId: 'attempt-collect-plan' }).value.state,
    'running');
  assert.equal(start.clicked, 1, 'the observe activates it');
});

test('a mode confirmation is never activated for a turn this tab has not submitted, nor when it is ambiguous', () => {
  const { environment, elements, responses } = fixture();
  const start = new FakeElement({ text: 'Start research' });
  const prepared = run(environment, researchProfile, 'prepare', { attemptId: 'attempt-unsent' });
  assert.equal(prepared.status, 'ok');
  responses('An earlier plan.');
  elements.set('button', [start]);
  const unsent = run(environment, researchProfile, 'observe', {
    attemptId: 'attempt-unsent', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor, textStart: 'Start.',
    startedAtMs: environment.nowMs(),
  });
  assert.equal(unsent.value.state, 'sending');
  assert.equal(start.clicked, 0);

  const other = fixture();
  submit(other.environment, researchProfile, 'attempt-ambiguous');
  other.responses('Here is the research plan.');
  const twins = [new FakeElement({ text: 'Start research' }), new FakeElement({ text: 'Start research' })];
  other.elements.set('button', twins);
  assert.equal(run(other.environment, researchProfile, 'observe', { attemptId: 'attempt-ambiguous' }).status, 'unknown');
  assert.deepEqual(twins.map(({ clicked }) => clicked), [0, 0]);
});

// A confirmation the page does not render is none of the turn's. A disabled one in the turn's own replies is its plan
// pressed, by this page or another: its run has started, and is read by its own objects, whoever started it.
test('a hidden confirmation is not the turn\'s plan, and a disabled one is its run started, read by its own objects ' +
  'without a press', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  submit(environment, researchProfile, 'attempt-hidden');
  const hidden = new FakeElement({ text: 'Start now' });
  hidden.checkVisibility = () => false;
  responses('Here is the research plan.');
  elements.set('button', [hidden]);
  advance(1_000);
  assert.equal(run(environment, researchProfile, 'observe', { attemptId: 'attempt-hidden' }).value.state, 'running');
  assert.equal(hidden.clicked, 0, 'a confirmation the page does not render is never pressed');
  const disabled = new FakeElement({ text: 'Start research', attributes: { 'aria-disabled': 'true' } });
  elements.set('button', [hidden, disabled]);
  const card = new FakeElement({ attributes: { class: 'selected completed' } });
  elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'), new FakeElement({ text: 'Start research' })]);
  elements.set('[data-response]', [...elements.get('[data-response]'), new FakeElement({ holds: [card] })]);
  elements.set('[data-run-card]', [card]);
  transcript.textContent = 'The research report.';
  drawPanel(elements, new FakeElement({ text: 'The research report.' }));
  run(environment, researchProfile, 'observe', { attemptId: 'attempt-hidden' });
  advance(1_001);
  const done = run(environment, researchProfile, 'observe', { attemptId: 'attempt-hidden' });
  assert.equal(done.value.state, 'completed');
  assert.equal(run(environment, researchProfile, 'collect', { attemptId: 'attempt-hidden', responseId: done.value.responseId })
    .value.text, 'The research report.');
  assert.deepEqual([disabled.clicked, hidden.clicked], [0, 0]);
});

test('a mode confirmation descriptor is bounded to named controls', () => {
  assert.deepEqual(validateSurfaceProfile(researchProfile).controls.confirmAfterSubmit,
    researchProfile.controls.confirmAfterSubmit);
  const withConfirm = (confirmAfterSubmit) => ({ ...profile,
    controls: { ...profile.controls, confirmAfterSubmit, run: researchProfile.controls.run } });
  for (const invalid of [[], 'button', [{ selector: 'button' }], [{ selector: 'button', accessibleName: 'Go', script: 1 }],
    Array.from({ length: 9 }, () => ({ selector: 'button', accessibleName: 'Go' }))]) {
    assert.throws(() => validateSurfaceProfile(withConfirm(invalid)), /confirm/);
  }
});

test('a reloaded turn needs its own terminal marker before collecting by its durable record', () => {
  const { environment, transcript, responses, advance } = fixture();
  const prepared = run(environment, profile, 'prepare', { attemptId: 'attempt-restored' });
  assert.equal(run(environment, profile, 'submit', {
    attemptId: 'attempt-restored', text: 'Start.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }).status, 'ok');
  transcript.textContent = 'The answer';
  responses('The answer');

  const restarted = reloaded(environment, advance);
  assert.equal(run(restarted, profile, 'observe', { attemptId: 'attempt-restored' }).value.state, 'running',
    'a reload cannot manufacture a terminal marker');
  advance(600);
  transcript.textContent = 'The answer, streamed further.';
  responses('The answer, streamed further.');
  assert.equal(run(restarted, profile, 'observe', { attemptId: 'attempt-restored' }).value.state, 'running');
  advance(600);
  assert.equal(run(restarted, profile, 'observe', { attemptId: 'attempt-restored' }).value.state, 'running',
    'a reply with no terminal marker is still running');
  advance(500);
  assert.equal(run(restarted, profile, 'observe', { attemptId: 'attempt-restored' }).value.state, 'running');
  finishResponse(restarted, profile);
  const terminal = run(restarted, profile, 'observe', { attemptId: 'attempt-restored' });
  assert.equal(terminal.value.state, 'completed');
  assert.equal(run(restarted, profile, 'collect', {
    attemptId: 'attempt-restored', responseId: terminal.value.responseId,
  }).value.text, 'The answer, streamed further.');
});

// A reply is known by the key of the unit its provider draws it in, which a page loaded again draws it under too, so a
// page loaded after the turn was sent names the turn's reply as the page that sent it does.
test('a reloaded page names the turn\'s reply by the key of the unit it is drawn in', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  submit(environment, profile, 'attempt-reloaded');
  transcript.textContent = 'The answer.';
  responses('The answer.');
  const key = elements.get('[data-response]')[0].getAttribute(UNIT_KEY);

  const restarted = reloaded(environment, advance);
  finishResponse(restarted, profile);
  const terminal = run(restarted, profile, 'observe', { attemptId: 'attempt-reloaded' });
  assert.equal(terminal.status, 'ok', terminal.detail);
  assert.deepEqual([terminal.value.state, terminal.value.responseId], ['completed', key]);
  assert.deepEqual(run(restarted, profile, 'collect', { attemptId: 'attempt-reloaded', responseId: key }).value,
    { attemptId: 'attempt-reloaded', responseId: key, text: 'The answer.' });
});

// A turn is read from its record on any page, and its own plan is the reply after its anchor, so the confirmation that
// reply shows is the turn's own on a reloaded page too, as on the page that sent it; one shown before it is not.
test('a page reloaded after its turn was sent activates a confirmation only once the turn\'s own reply shows', () => {
  const { environment, elements, transcript, responses, advance } = fixture();
  responses('An earlier plan.');
  const prepared = run(environment, researchProfile, 'prepare', { attemptId: 'attempt-plan' });
  assert.equal(run(environment, researchProfile, 'submit', {
    attemptId: 'attempt-plan', text: 'Start.', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
  }).status, 'ok');
  const start = new FakeElement({ text: 'Start research' });
  elements.set('button', [start]);

  const restarted = reloaded(environment, advance);
  assert.equal(run(restarted, researchProfile, 'observe', { attemptId: 'attempt-plan' }).value.state, 'running');
  assert.equal(start.clicked, 0, 'a confirmation showing before the turn\'s reply is not the turn\'s');
  transcript.textContent = 'Here is the research plan.';
  responses('An earlier plan.', 'Here is the research plan.');
  for (const _ of [1, 2]) {
    assert.equal(run(restarted, researchProfile, 'observe', { attemptId: 'attempt-plan' }).value.state, 'running');
    advance(1_001);
  }
  assert.equal(start.clicked, 1, 'the turn\'s own plan is confirmed once');
});

// A ChatGPT reply element can show no text and stay quiet past the settle window while its page still shows Stop. A
// blank reply never completes, since a collect of it would find no text.
test('a reply that shows no text never completes, however long it stays blank', () => {
  const { environment, transcript, responses, advance } = fixture();
  responses('An earlier reply.');
  submit(environment, profile, 'attempt-blank');
  transcript.textContent = 'Start.';
  responses('An earlier reply.', '');
  for (let elapsed = 0; elapsed < 5_000; elapsed += 1_000) {
    const observed = run(environment, profile, 'observe', { attemptId: 'attempt-blank' });
    assert.equal(observed.value.state, 'running', 'a blank reply is not a finished one');
    assert.match(observed.value.detail, /^sent; no reply or busy control seen \d+ s after the turn started; page /);
    advance(1_000);
  }
  const collected = run(environment, profile, 'collect', { attemptId: 'attempt-blank' });
  assert.equal(collected.status, 'unknown');
  assert.match(collected.detail, /^the turn has not completed on the page: it reads as running/);

  advance(10 * 60_000);
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-blank' }).value.state, 'running',
    'a sent turn is never guessed lost by time');
  responses('An earlier reply.', 'The answer.');
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-blank' }).value.state, 'running');
  advance(1_001);
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-blank' }).value.state, 'running');
  finishResponse(environment, profile);
  assert.equal(run(environment, profile, 'observe', { attemptId: 'attempt-blank' }).value.state, 'completed');
});

// ---- A confirmed run, read from the provider's own run objects. Gemini's Deep Research answers a turn with a plan
// and its Start research, which once pressed is disabled and posts "Start research" as a user message after the turn's
// own; the run then answers that message with a note holding the run's status card, and draws its report in a panel
// beside the chat, no reply of it. No count of replies, and no words of the report, say how the run stands. A page
// loaded again after the run ended shows its card done and no report panel drawn, and a press on the card opens it; a
// panel drawn is open, whatever it holds, and its card is never pressed.
/**
 * A research turn sent on a fixture page, and the steps Gemini's page takes through its run. The card holds the control
 * that opens its report (`open`), which draws nothing unless a test gives it a press of its own.
 */
function researchRun(attemptId, text = 'Compare sorting.') {
  const page = fixture();
  const { environment, elements, transcript, responses } = page;
  submit(environment, researchProfile, attemptId, text);
  const start = new FakeElement({ text: 'Start research' });
  start.click = () => {
    start.clicked += 1;
    start.setAttribute('aria-disabled', 'true');
    elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'),
      new FakeElement({ text: 'You said Start research Start research' })]);
  };
  const open = new FakeElement();
  const card = new FakeElement({ attributes: { class: 'selected' }, holds: [open] });
  const report = new FakeElement();
  const stop = new FakeElement();
  const observe = (shown = environment) => run(shown, researchProfile, 'observe', { attemptId });
  const collect = (shown = environment, responseId = undefined) =>
    run(shown, researchProfile, 'collect', { attemptId, ...responseId ? { responseId } : {} });
  return {
    ...page, start, card, open, report, observe, collect,
    stop: (showing) => elements.set('[data-busy]', showing ? [stop] : []),
    plan() {
      transcript.textContent = 'Here is the research plan.';
      responses('Here is the research plan.');
      elements.set('button', [start]);
    },
    note() {
      transcript.textContent += ' I have completed your research.';
      elements.set('[data-response]', [...elements.get('[data-response]'),
        new FakeElement({ text: 'I have completed your research.', holds: [card] })]);
      elements.set('[data-run-card]', [card]);
      elements.set('[data-run-open]', [open]);
    },
    /** The report panel drawn beside the chat, holding the report, which shows `text`. */
    reportShows(text) {
      report.textContent = text;
      transcript.textContent += ` ${text}`;
      drawPanel(elements, report);
    },
    /** The report panel drawn beside the chat with no report in it. */
    panelShows: () => drawPanel(elements),
  };
}
const reading = ({ status, value, detail }) => (status === 'ok' ? [value.state, value.stage]
  : [status, outcomeOf(detail)]);

test('a confirmed run reads running while its status card shows and its report shows no text, whatever Stop shows; ' +
  'its report needs the card to show done before it becomes the turn\'s answer', () => {
  const research = researchRun('attempt-run');
  research.stop(true);
  research.plan();
  assert.equal(reading(research.observe())[0], 'running', 'the observe that presses');
  assert.equal(research.start.clicked, 1);
  research.note();
  assert.equal(reading(research.observe())[0], 'running', 'the run, its Stop showing');
  research.stop(false);
  for (const _ of [1, 2, 3]) {
    research.advance(60_000);
    assert.equal(reading(research.observe())[0], 'running', 'its card running, its Stop gone');
  }
  const loadedSince = reloaded(research.environment, research.advance);
  research.advance(60_000);
  assert.equal(reading(research.observe(loadedSince))[0], 'running', 'a page loaded since, its card running');
  research.reportShows('The research report.');
  research.stop(true);
  for (const _ of [1, 2]) {
    assert.equal(reading(research.observe())[0], 'running', 'a report drawn while Stop shows, however quiet');
    research.advance(5_000);
  }
  research.stop(false);
  assert.equal(reading(research.observe())[0], 'running', 'report text alone is not completion');
  research.card.setAttribute('class', 'completed');
  research.advance(1_001);
  const done = research.observe();
  assert.equal(done.value.state, 'completed');
  assert.equal(run(research.environment, researchProfile, 'collect', { attemptId: 'attempt-run', responseId: done.value.responseId })
    .value.text, 'The research report.');
  assert.equal(research.start.clicked, 1, 'the run starts once');
});

// Google's help for Deep Research: "When your report is ready, click Open". A page loaded again between the run's end
// and its collection shows the run's card done and its report panel closed, so no panel is drawn; the card's own
// control opens it, and the report it draws is read as any report. A panel the page keeps but does not render is not
// drawn.
test('a finished run whose report panel is not drawn has its own card\'s open control pressed once by an observe, ' +
  'and its done card and the report the press draws permit collection', () => {
  const research = researchRun('attempt-open-report');
  research.plan();
  research.observe();
  research.note();
  research.card.setAttribute('class', 'completed');
  drawPanel(research.elements).checkVisibility = () => false;
  research.open.click = () => {
    research.open.clicked += 1;
    research.reportShows('The research report.');
  };
  const elsewhere = new FakeElement();
  research.elements.set('[data-run-open]', [elsewhere, research.open]);
  const loadedAgain = reloaded(research.environment, research.advance);
  assert.deepEqual(reading(research.observe(loadedAgain)), ['running', undefined], 'the observe that presses');
  assert.equal(research.open.clicked, 1);
  assert.deepEqual(reading(research.observe(loadedAgain)), ['completed', undefined], 'the done card and report agree');
  research.advance(1_001);
  const done = research.observe(loadedAgain);
  assert.equal(done.value.state, 'completed');
  assert.equal(research.collect(loadedAgain, done.value.responseId).value.text, 'The research report.');
  assert.deepEqual([research.open.clicked, research.start.clicked], [1, 1], 'each pressed once');
  assert.equal(elsewhere.clicked, 0, 'a control the card does not hold is not its own');
});

// Only an observation presses, as only an observation starts the plan's run: a collect that finds the card done and no
// report reads the run not completed, so the turn goes back to being observed, however long the page stays so.
test('a collect never presses a finished run\'s card: it reads the run not completed, and the next observe presses',
  () => {
    const research = researchRun('attempt-open-collect');
    research.plan();
    research.observe();
    research.note();
    research.card.setAttribute('class', 'selected completed');
    for (const _ of [1, 2]) {
      const collected = research.collect();
      assert.equal(collected.status, 'unknown');
      assert.match(collected.detail, /^the turn has not completed on the page: it reads as running/);
      research.advance(60_000);
    }
    assert.equal(research.open.clicked, 0, 'a collect presses nothing');
    assert.deepEqual(reading(research.observe()), ['running', undefined]);
    assert.equal(research.open.clicked, 1, 'the observe presses it');
  });

// A report panel the page draws is open, whether or not its report shows text yet, and the press is never made on it.
test('a run\'s card is pressed only while it shows done with no report panel drawn: a card still running, one whose ' +
  'report shows no text, or one beside its report, never', () => {
  const research = researchRun('attempt-open-only-done');
  research.plan();
  research.observe();
  research.note();
  for (const _ of [1, 2, 3]) {
    research.advance(60_000);
    assert.deepEqual(reading(research.observe()), ['running', undefined], 'its card running, Stop gone');
  }
  research.card.setAttribute('class', 'selected completed');
  research.reportShows('');
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'its report drawn with no text, Stop just gone');
  research.advance(999);
  assert.deepEqual(reading(research.observe()), ['running', undefined]);
  research.reportShows('The research report.');
  research.observe();
  research.advance(1_001);
  assert.equal(research.observe().value.state, 'completed');
  assert.equal(research.open.clicked, 0);

  const blank = researchRun('attempt-open-blank');
  blank.plan();
  blank.observe();
  blank.note();
  blank.card.setAttribute('class', 'selected completed');
  blank.reportShows('');
  blank.observe();
  blank.advance(1_000);
  const failed = blank.observe();
  assert.equal(failed.value.state, 'running', 'missing report evidence is never a native failure');
  assert.equal(blank.open.clicked, 0);
});

// A panel drawn is open, whatever it holds: the press exists to open a closed one. A panel drawn without its report is
// a done run whose report shows no text, never pressed, so a press can never close a panel still drawing its report:
// the turn remains running while report evidence is absent, on its page and on a page loaded again.
test('a finished run whose report panel is drawn without its report is never pressed, on its page or one loaded ' +
  'again, and missing report evidence leaves the turn running', () => {
  const research = researchRun('attempt-open-empty-panel');
  research.plan();
  research.observe();
  research.note();
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'its card running, Stop gone');
  research.card.setAttribute('class', 'selected completed');
  research.panelShows();
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'its panel drawn with no report, Stop just gone');
  assert.equal(research.open.clicked, 0, 'a drawn panel is open: its card is not pressed');
  research.advance(999);
  assert.deepEqual(reading(research.observe()), ['running', undefined]);
  research.advance(1);
  const failed = research.observe();
  assert.equal(failed.value.state, 'running', 'missing report evidence is never a native failure');
  const loadedAgain = reloaded(research.environment, research.advance);
  assert.deepEqual(reading(research.observe(loadedAgain)), ['running', undefined], 'a page loaded again');
  research.advance(1_000);
  assert.deepEqual(reading(research.observe(loadedAgain)), ['running', undefined]);
  assert.equal(research.open.clicked, 0, 'never pressed');
});

// The press opens a report the page already holds. One that draws none leaves the turn as a run whose report is not
// shown: it remains running after the press, never sent again,
// and its page never presses again. A page loaded again is a new page, and presses once more.
test('a press that draws no report is never made again on its page, and silence does not finish the turn', () => {
  const research = researchRun('attempt-open-nothing');
  research.plan();
  research.observe();
  research.stop(false);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'no card yet, Stop just gone');
  research.advance(999);
  research.note();
  research.card.setAttribute('class', 'completed');
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'the observe that presses');
  assert.equal(research.open.clicked, 1);
  research.advance(999);
  assert.deepEqual(reading(research.observe()), ['running', undefined],
    'the press and elapsed silence prove no report exists yet');
  research.advance(1);
  const failed = research.observe();
  assert.equal(failed.value.state, 'running', 'missing report evidence is never a native failure');
  assert.deepEqual(reading(research.observe()), ['running', undefined]);
  assert.equal(research.open.clicked, 1, 'never pressed again on its page');
  const loadedAgain = reloaded(research.environment, research.advance);
  for (const _ of [1, 2]) assert.deepEqual(reading(research.observe(loadedAgain)), ['running', undefined]);
  assert.equal(research.open.clicked, 2, 'a page loaded again presses once');
  research.advance(1_000);
  assert.deepEqual(reading(research.observe(loadedAgain)), ['running', undefined]);
});

// The page remembers the press by the turn, not by the card it pressed: a card the page draws again after the press,
// done and holding an open control of its own, is the same run's card, and is never pressed on that page.
test('a run\'s card the page draws again after the press is never pressed on its page, and silence does not finish the turn', () => {
  const research = researchRun('attempt-open-redrawn');
  research.plan();
  research.observe();
  research.stop(false);
  research.note();
  research.card.setAttribute('class', 'completed');
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'the observe that presses');
  assert.equal(research.open.clicked, 1);
  const open = new FakeElement();
  const card = new FakeElement({ attributes: { class: 'selected completed' }, holds: [open] });
  research.elements.get('[data-response]').find((reply) => reply.contains(research.card)).holds = [card];
  research.elements.set('[data-run-card]', [card]);
  research.elements.set('[data-run-open]', [open]);
  research.advance(999);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'its card drawn again, no report yet');
  research.advance(1);
  assert.deepEqual(reading(research.observe()), ['running', undefined], 'no report after the press');
  assert.deepEqual([research.open.clicked, open.clicked], [1, 0], 'the card drawn again is not pressed');
});

// Only the turn's own card is pressed: a next run whose card is not drawn yet never presses the card an earlier run left.
test('an earlier run\'s finished card is never pressed for a next run whose own card is not drawn', () => {
  const research = researchRun('attempt-open-earlier');
  research.plan();
  research.observe();
  research.note();
  research.card.setAttribute('class', 'completed');
  research.reportShows('The research report.');
  research.observe();
  research.advance(1_001);
  assert.equal(research.observe().value.state, 'completed');

  const { environment, elements, responses, transcript } = research;
  const prepared = run(environment, researchProfile, 'prepare', { attemptId: 'attempt-open-next' });
  const next = { attemptId: 'attempt-open-next', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    textStart: 'Compare searching.', startedAtMs: environment.nowMs() };
  elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'), new FakeElement({ text: 'Compare searching.' })]);
  transcript.textContent += ' A plan for the next run.';
  responses(...elements.get('[data-response]').map(({ textContent }) => textContent), 'A plan for the next run.');
  const plan = new FakeElement({ text: 'Start research', attributes: { 'aria-disabled': 'true' } });
  elements.set('button', [research.start, plan]);
  elements.set('[data-report]', []);
  assert.equal(run(environment, researchProfile, 'observe', next).value.state, 'running', 'its plan pressed, no card');
  research.advance(1_000);
  assert.deepEqual(reading(run(environment, researchProfile, 'observe', next)), ['running', undefined]);
  assert.equal(research.open.clicked, 0, 'the earlier run\'s card is not the next run\'s');
});

test('a pressed plan with no run card stays running whether Stop shows or disappears', () => {
  const research = researchRun('attempt-no-card');
  research.plan();
  research.observe();
  research.stop(true);
  research.advance(60_000);
  assert.equal(reading(research.observe())[0], 'running', 'Stop showing, no card yet');
  research.stop(false);
  assert.equal(reading(research.observe())[0], 'running', 'Stop just gone');
  research.advance(999);
  assert.equal(reading(research.observe())[0], 'running', 'still no terminal evidence');
  research.advance(1);
  const failed = research.observe();
  assert.equal(failed.value.state, 'running', 'missing run evidence is not failure');
});

// Neither a missing Stop nor a pause after the plan started (30 s here) proves the run failed natively, whether its
// plan was started on this page or elsewhere.
test('a plan started here or elsewhere is not declared failed from silence without run evidence', () => {
  const pressed = researchRun('attempt-pressed-late');
  pressed.plan();
  pressed.advance(92_000);
  assert.equal(reading(pressed.observe())[0], 'running', 'the acknowledging observe presses the plan');
  assert.equal(pressed.start.clicked, 1);
  pressed.advance(30_000);
  assert.equal(reading(pressed.observe())[0], 'running', 'the next observe: no card, Stop just seen gone');

  const unpressed = researchRun('attempt-unpressed');
  unpressed.plan();
  unpressed.start.setAttribute('aria-disabled', 'true');
  unpressed.advance(92_000);
  assert.equal(reading(unpressed.observe())[0], 'running', 'acknowledged: its plan reads started, Stop just seen gone');
  unpressed.advance(30_000);
  const failed = unpressed.observe();
  assert.equal(failed.value.state, 'running', 'missing run evidence is not failure');
  assert.equal(unpressed.start.clicked, 0);
});

test('a chat that shows more than one run card is unreadable, and never collects a report', () => {
  const research = researchRun('attempt-two-runs');
  research.plan();
  research.observe();
  research.note();
  research.elements.set('[data-run-card]', [new FakeElement({ attributes: { class: 'completed' } }), research.card]);
  research.card.setAttribute('class', 'completed');
  assert.match(reading(research.observe())[1], /more than one run/, 'both done, no report on the page');
  assert.equal(research.open.clicked, 0, 'neither card is pressed');
  research.reportShows('An earlier run\'s report.');
  research.advance(1_001);
  const [status, detail] = reading(research.observe());
  assert.equal(status, 'unknown');
  assert.match(detail, /more than one run/);
  assert.equal(run(research.environment, researchProfile, 'collect', { attemptId: 'attempt-two-runs' }).status, 'unknown');
});

// The run's one card names one report panel and one report in it: a page drawing two cannot say which is the run's
// answer.
test('a run whose page shows more than one report is unreadable, and never collects either', () => {
  const research = researchRun('attempt-two-reports');
  research.plan();
  research.observe();
  research.note();
  research.reportShows('The research report.');
  drawPanel(research.elements, research.report, new FakeElement({ text: 'Another report.' }));
  research.observe();
  research.advance(1_001);
  const [status, detail] = reading(research.observe());
  assert.equal(status, 'unknown');
  assert.match(detail, /the run report is ambiguous/);
  assert.equal(run(research.environment, researchProfile, 'collect', { attemptId: 'attempt-two-reports' }).status,
    'unknown');
});

test('a run whose page draws more than one report panel is unreadable, never pressed, and never collects a report',
  () => {
    const research = researchRun('attempt-two-panels');
    research.plan();
    research.observe();
    research.note();
    research.card.setAttribute('class', 'completed');
    research.elements.set('[data-report-panel]', [new FakeElement(), new FakeElement()]);
    assert.match(reading(research.observe())[1], /the run report panel is ambiguous/, 'neither panel holds a report');
    research.reportShows('The research report.');
    research.elements.set('[data-report-panel]', [...research.elements.get('[data-report-panel]'), new FakeElement()]);
    research.advance(1_001);
    const [status, detail] = reading(research.observe());
    assert.equal(status, 'unknown');
    assert.match(detail, /the run report panel is ambiguous/, 'one panel holds the report');
    assert.equal(research.collect().status, 'unknown');
    assert.equal(research.open.clicked, 0, 'never pressed');
  });

test('a plan is the confirmation among the turn\'s own replies: one an earlier turn left on the page is never pressed ' +
  'for a new turn', () => {
  const { environment, elements, responses, advance } = fixture();
  const earlier = new FakeElement({ text: 'Start research' });
  responses('An earlier plan.');
  elements.set('button', [earlier]);
  submit(environment, researchProfile, 'attempt-later', 'Compare searching.');
  advance(1_000);
  assert.equal(run(environment, researchProfile, 'observe', { attemptId: 'attempt-later' }).value.state, 'running');
  responses('An earlier plan.', 'Here is this turn\'s plan.');
  assert.equal(run(environment, researchProfile, 'observe', { attemptId: 'attempt-later' }).value.state, 'running');
  assert.equal(earlier.clicked, 0, 'the earlier turn\'s plan is not this turn\'s');
});

test('after a confirmed run, the next turn reads sending until its own message shows, then its own reply, never the ' +
  'run\'s report, with no case for the run\'s echo', () => {
  const research = researchRun('attempt-first-run');
  research.card.setAttribute('class', 'completed');
  research.plan();
  research.observe();
  research.note();
  research.reportShows('The research report.');
  research.observe();
  research.advance(1_001);
  assert.equal(research.observe().value.state, 'completed');

  const { environment, elements, responses, transcript, advance } = research;
  const prepared = run(environment, researchProfile, 'prepare', { attemptId: 'attempt-next-run' });
  const next = { attemptId: 'attempt-next-run', nativeAttemptAnchor: prepared.value.nativeAttemptAnchor,
    textStart: 'Compare sorting.', startedAtMs: environment.nowMs() };
  assert.equal(run(environment, researchProfile, 'observe', next).value.state, 'sending',
    'the run\'s own message starts as the next turn does, and is not the next turn\'s');
  elements.set('[data-user-turn]', [...elements.get('[data-user-turn]'), new FakeElement({ text: 'Compare sorting.' })]);
  assert.equal(run(environment, researchProfile, 'observe', next).value.state, 'running', 'once it shows, it is sent');
  const replies = elements.get('[data-response]').map(({ textContent }) => textContent);
  transcript.textContent += ' A plan for the next turn.';
  responses(...replies, 'A plan for the next turn.');
  const plan = new FakeElement({ text: 'Start research' });
  elements.set('button', [research.start, plan]);
  assert.equal(run(environment, researchProfile, 'observe', next).value.state, 'running');
  assert.equal(plan.clicked, 1, 'the next turn\'s own plan is pressed');
  assert.equal(research.start.clicked, 1, 'the run\'s pressed plan is not pressed again');
  advance(1_001);
  assert.equal(run(environment, researchProfile, 'collect', next).status, 'unknown', 'a plan awaiting its run is no answer');
});
