// The planner's six-field decision: what it may write, and how the harness resolves each step it sends.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ModelNotes, parse } from '@native-ai/shared';

import {
  parsePlannerDecision,
  plannerReplySchema,
  renderFullBrief,
  PlannerDecisionError,
  resolveSend,
  resolveStep,
  type PlannerStep,
  type RouterInput,
} from '../src/index.ts';
import { ARTIFACT, INPUT_HASH, routerInput, TARGET_A } from './planning-decision-fixtures.ts';

const NOTES = parse(ModelNotes, { version: 3, plannerInstructions: '', plans: {}, modes: [], vendors: [], models: [] }, 'model notes');

/** The names the brief gives TARGET_A and TARGET_B, which a step names them by. */
const OPTION_A = 'provider:a/work/model:a@high';
const OPTION_B = 'provider:b/cowork/model:b@high';

const send = (step: PlannerStep, input: RouterInput) => resolveSend({ kind: 'send', steps: [step] }, input, []);

const reply = (decision: unknown) => `Here is my decision.\n\`\`\`json\n${JSON.stringify(decision, null, 2)}\n\`\`\``;

// Told of a blocked step while others run, the planner may wait for them rather than ask or finish.
test('a planner decision to wait for the steps under way is read', () => {
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'wait' })), { kind: 'wait' });
});

// No bound the harness chose limits what a provider returns: a decision is read whatever its size.
test('a planner decision whose JSON object is over 256 KiB is read and acted on', () => {
  const answer = 'é'.repeat(200 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify({ kind: 'finish', answer })) > 256 * 1024);
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish', answer })), { kind: 'finish', answer });
  assert.throws(() => parsePlannerDecision('Ready and waiting.'),
    (error) => error instanceof PlannerDecisionError && error.message === 'planner reply holds no valid JSON object');
});

test('a planner decision\'s plan is read whatever its size', () => {
  const plan = `- ${'計'.repeat(100 * 1024)}`;
  assert.ok(Buffer.byteLength(plan) > 8 * 1024);
  for (const decision of [
    { kind: 'send', steps: [{ to: OPTION_A, instruction: 'Draft the design.' }], plan },
    { kind: 'ask', question: 'Which audience?', plan },
    { kind: 'finish', plan },
  ]) assert.deepEqual(parsePlannerDecision(reply(decision)), decision);
  assert.doesNotMatch(renderFullBrief(routerInput(), NOTES).text, /plan \(optional\).*at most/,
    'the reply format names no bound on the plan');
});

test('a planner reply is read as one of its kinds with six fields at most', () => {
  assert.deepEqual(parsePlannerDecision(reply({
    kind: 'send', steps: [{ to: OPTION_A, instruction: 'Draft the design.' }], plan: '- draft, then review',
  })), { kind: 'send', steps: [{ to: OPTION_A, instruction: 'Draft the design.' }], plan: '- draft, then review' });
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'ask', question: 'Which audience?' })),
    { kind: 'ask', question: 'Which audience?' });
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish' })), { kind: 'finish' });
  // A field the contract does not have is no reason to refuse the decision: it is dropped.
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish', answer: 'Done.', explanation: 'because' })),
    { kind: 'finish', answer: 'Done.' });
  // A finish names its final files by path from the workspace root; only a finish carries them.
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish', files: ['house/report.md'], answer: 'Done.' })),
    { kind: 'finish', files: ['house/report.md'], answer: 'Done.' });
  // Every finish is accepted (owner, 2026-10-26): a files field that is no list of paths loses what is not a path,
  // never the finish.
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish', files: 'house/report.md', answer: 'Done.' })),
    { kind: 'finish', answer: 'Done.' });
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish', files: ['', 'house/report.md', 7, null] })),
    { kind: 'finish', files: ['house/report.md'] });
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish', files: ['', 3] })), { kind: 'finish' });
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'finish', files: [' house/report.md ', '  '] })),
    { kind: 'finish', files: ['house/report.md'] });
  assert.deepEqual(parsePlannerDecision(reply({ kind: 'ask', question: 'Which audience?', files: ['house/report.md'] })),
    { kind: 'ask', question: 'Which audience?' });
  assert.throws(() => parsePlannerDecision(reply({ kind: 'send', steps: [] })),
    (error: unknown) => error instanceof PlannerDecisionError && /steps/.test(error.message));
  assert.throws(() => parsePlannerDecision(reply({ kind: 'ask' })),
    (error: unknown) => error instanceof PlannerDecisionError && /question/.test(error.message));
});

test('the harness completes a step with its ids and pinned inputs', () => {
  const input = routerInput();
  const { actions } = resolveSend({
    kind: 'send', plan: 'draft first',
    steps: [{ to: OPTION_A, instruction: 'Draft the design.', inputs: ['inputs/brief.md'] }],
  }, input, []);
  assert.deepEqual(actions, [{
    actionId: 'step-1', kind: 'create_assignment', targetId: 'target:a',
    objective: 'Draft the design.', artifactIds: ['artifact:input'],
    artifactRevisions: { 'artifact:input': INPUT_HASH },
  }]);
});

// A step whose reply is the deliverable names the file its reply is saved as, in the task's working folder (owner,
// 2026-12-01).
test('a step\'s save_as is read and carried to its action, and the reply schema offers it', () => {
  const input = routerInput();
  const decision = parsePlannerDecision(reply({ kind: 'send',
    steps: [{ to: OPTION_A, instruction: 'Write the report.', save_as: ' final-report.md ' }] }));
  assert.ok(decision.kind === 'send');
  assert.equal((decision.steps[0] as Record<string, unknown>).save_as, 'final-report.md');
  const [action] = resolveSend(decision, input, []).actions;
  assert.equal((action as Record<string, unknown>).saveAs, 'final-report.md');
  const [plain] = send({ to: OPTION_A, instruction: 'Go.' }, input).actions;
  assert.ok(!('saveAs' in plain!), 'a step without save_as saves its reply as its step file');
  const step = ((plannerReplySchema(input).properties as Record<string, { anyOf: [{ items: {
    properties: Record<string, unknown> } }] }>).steps.anyOf[0].items.properties);
  assert.deepEqual(step.save_as, { anyOf: [{ type: 'string' }, { type: 'null' }] });
});

test('a step names its option by the brief\'s name, or a session that can take another turn', () => {
  const input = routerInput();
  const [named] = send({ to: 'provider:a/work/model:a@high', instruction: 'Go.' }, input).actions;
  assert.equal(named?.kind === 'create_assignment' && named.targetId, 'target:a');
  const [continued] = send({ to: 'session:b', instruction: 'Go on.' }, input).actions;
  assert.deepEqual([continued?.kind, continued?.kind === 'continue_session' && continued.sessionId],
    ['continue_session', 'session:b']);
});

// A session is named by the step it ran, and the harness resolves the step to the session, which the step's assignment
// links it to. The session's id, which the brief does not show once a step ran in it, is not a name for it.
test('a step continues a session by the step that ran in it, not by its id, which the brief does not show', () => {
  const input: RouterInput = { ...routerInput(), steps: [
    { label: 'step-1', assignmentId: 'assignment:one', sessionId: 'session:b', artifactIds: [] },
  ] };
  const [action] = send({ to: 'step-1', instruction: 'Go on.' }, input).actions;
  assert.deepEqual([action?.kind, action?.kind === 'continue_session' && action.sessionId],
    ['continue_session', 'session:b']);
  assert.throws(() => send({ to: 'session:b', instruction: 'Go on.' }, input), (error: unknown) =>
    error instanceof PlannerDecisionError && error.message.startsWith('"session:b" is not an option or session the ' +
      'brief offers; send to one of: ') && error.message.endsWith('step-1'));
});

/** The steps a task sent: step-1 and step-3 ran in session:b, step-2 in session:a, and step-4 reached no session. */
const ranSteps = (): RouterInput['steps'] => [
  { label: 'step-1', assignmentId: 'assignment:one', sessionId: 'session:b', artifactIds: [] },
  { label: 'step-2', assignmentId: 'assignment:two', sessionId: 'session:a', artifactIds: [] },
  { label: 'step-3', assignmentId: 'assignment:three', sessionId: 'session:b', artifactIds: [] },
  { label: 'step-4', assignmentId: 'assignment:four', artifactIds: [] },
];

// SESSIONS shows a session by its latest step and the earlier steps it also ran ('- step-3 (also ran step-1): ...'),
// and each continues it. A client that constrains its reply is offered every one of those names, as the parser takes.
test('a client that constrains its reply may continue each session by every step it ran, else by its id', () => {
    const choices = (input: RouterInput) =>
      (plannerReplySchema(input) as Schema).properties!.steps!.anyOf![0]!.items!.properties!.to!.enum;
    assert.deepEqual(choices({ ...routerInput(), steps: ranSteps() }),
      ['provider:a/work/model:a@high', 'provider:b/cowork/model:b@high', 'step-2', 'step-3', 'step-1']);
    // A session that ran none of the task's steps, as one the user pinned from outside it, keeps its id.
    assert.deepEqual(choices({ ...routerInput(), steps: ranSteps().slice(0, 1) }),
      ['provider:a/work/model:a@high', 'provider:b/cowork/model:b@high', 'session:a', 'step-1']);
  });

test('each step a session ran still continues it, and a step that reached no session names none', () => {
  const input: RouterInput = { ...routerInput(), steps: ranSteps() };
  const [earlier] = send({ to: 'step-1', instruction: 'Go on.' }, input).actions;
  assert.deepEqual(earlier?.kind === 'continue_session' && earlier.sessionId, 'session:b');
  assert.throws(() => send({ to: 'step-4', instruction: 'Go on.' }, input), (error: unknown) =>
    error instanceof PlannerDecisionError && error.message === '"step-4" is not an option or session the brief offers; ' +
      'send to one of: provider:a/work/model:a@high, provider:b/cowork/model:b@high, step-2, step-3, step-1');
});

// A step that waits for an earlier step of its decision is resolved again when it is released, by the same name.
test('a deferred step continues the session of the step it names once it is released', () => {
  const input: RouterInput = { ...routerInput(), steps: ranSteps() };
  const { actionIds } = resolveSend({ kind: 'send', steps: [
    { to: OPTION_A, instruction: 'Draft it.' }, { to: 'step-3', instruction: 'Review the draft.', inputs: ['#1'] },
  ] }, input, ['step-4']);
  const released = resolveStep({ to: 'step-3', instruction: 'Review the draft.', inputs: ['#1'] }, actionIds[1]!, input,
    new Map([[1, ['artifact:input']]]));
  assert.deepEqual([released.kind, released.kind === 'continue_session' && released.sessionId],
    ['continue_session', 'session:b']);
});

test('a session that cannot take another turn is a new chat on its option, never a refusal', () => {
  const oneTurn: RouterInput = {
    ...routerInput(),
    operationSupportByTarget: {
      ...routerInput().operationSupportByTarget,
      'target:a': ['create', 'attach', 'submit', 'observe', 'collect', 'workspace_write', 'workspace_read'],
    },
  };
  const closed = (state: 'disconnected' | 'closed'): RouterInput => ({ ...routerInput(),
    activeSessions: routerInput().activeSessions.map((session) => ({ ...session, state })) });
  const replaced: RouterInput = { ...routerInput(), taskConstraints: { excludeSessionIds: ['session:a'] } };
  for (const input of [oneTurn, closed('disconnected'), closed('closed'), replaced]) {
    const [action] = send({ to: 'session:a', instruction: 'Again.' }, input).actions;
    assert.deepEqual([action?.kind, action?.kind === 'create_assignment' && action.targetId],
      ['create_assignment', TARGET_A.targetId]);
  }
});

test('a step that takes another step\'s output waits for it, and an earlier step\'s output is handed in', () => {
  const input: RouterInput = {
    ...routerInput(),
    steps: [{ label: 'step-1', assignmentId: 'assignment:one', artifactIds: ['artifact:input'] }],
  };
  const { actionIds, actions } = resolveSend({
    kind: 'send',
    steps: [
      { to: OPTION_A, instruction: 'Revise it.', inputs: ['step-1'] },
      { to: OPTION_B, instruction: 'Review the revision.', inputs: ['#1'] },
    ],
  }, input, ['step-1']);
  assert.deepEqual(actionIds, ['step-2', 'step-3'], 'each step is numbered after the task\'s earlier steps');
  assert.deepEqual(actions.map(({ actionId }) => actionId), ['step-2'], 'the step that takes #1 is not resolved yet');
  assert.deepEqual(actions[0]?.kind === 'create_assignment' && actions[0].artifactIds, ['artifact:input']);
});

test('a step the menu does not offer is refused with what the menu holds', () => {
  assert.throws(() => send({ to: 'nowhere', instruction: 'Go.' }, routerInput()), (error: unknown) => error instanceof PlannerDecisionError &&
    /nowhere/.test(error.message) && /provider:a\/work\/model:a@high/.test(error.message));
  assert.throws(() => send({ to: OPTION_A, instruction: 'Go.', inputs: ['#1'] }, routerInput()), (error: unknown) => error instanceof PlannerDecisionError && /#1/.test(error.message));
  // A path comes from either section that lists files by path, so the refusal names each by its title; a file a step
  // wrote is handed on as that step's output.
  assert.throws(() => send({ to: OPTION_A, instruction: 'Go.', inputs: ['missing.md'] }, routerInput()),
    (error: unknown) => error instanceof PlannerDecisionError && error.message === 'input "missing.md" is no file in ' +
      'the folder or the brief and no step; name a file path in the folder or the brief, a step such as step-1 for its ' +
      'output files, or #n for step n of this decision');
});

// A step is handed its inputs pinned at the revisions the brief showed, and only a ready file has a revision to hand in:
// one still being written, or no longer available, is refused when its decision is made, saying why. A path names its
// current revision, so a superseded one is named by its id. The refusal names the file by its path, as the brief does.
test('a step naming a file that is not ready is refused when its decision is made', () => {
  for (const readiness of ['writing', 'unavailable'] as const) {
    const input: RouterInput = { ...routerInput(), artifacts: [{ ...ARTIFACT, readiness }] };
    assert.throws(() => send({ to: OPTION_A, instruction: 'Read it.', inputs: [ARTIFACT.relativePath] }, input),
      (error: unknown) => error instanceof PlannerDecisionError &&
        error.message === `input inputs/brief.md is not a ready file to hand in (${readiness})`, readiness);
  }
});

// The artifacts are listed by id, and a revision's id carries no order, so the superseded revision at a path may come
// first; a step naming the path is handed the revision now at it.
test('a step naming a path is handed the revision now at it, not one it superseded', () => {
  const current = { ...ARTIFACT, artifactId: 'artifact:new', revisionHash: 'e'.repeat(64) };
  const input: RouterInput = {
    ...routerInput(), artifacts: [{ ...ARTIFACT, readiness: 'superseded' }, current],
  };
  const [action] = send({ to: OPTION_A, instruction: 'Read it.', inputs: [ARTIFACT.relativePath] }, input).actions;
  assert.deepEqual(action?.kind === 'create_assignment' && [action.artifactIds, action.artifactRevisions],
    [['artifact:new'], { 'artifact:new': 'e'.repeat(64) }]);
});

// A deferred step is resolved against the menu its decision was made on, as every other step is; only its #n inputs
// wait. Otherwise a choice the menu does not offer is accepted, and the step is silently not sent once released.
test('a deferred step the menu does not offer, or with an input that names nothing, refuses its decision', () => {
  const deferred = (step: PlannerStep) => () => resolveSend({
    kind: 'send', steps: [{ to: OPTION_A, instruction: 'Draft it.' }, step],
  }, routerInput(), []);
  assert.throws(deferred({ to: 'nowhere', instruction: 'Review the draft.', inputs: ['#1'] }),
    (error: unknown) => error instanceof PlannerDecisionError && /"nowhere" is not an option/.test(error.message) &&
      /provider:a\/work\/model:a@high/.test(error.message));
  assert.throws(deferred({ to: OPTION_B, instruction: 'Compare.', inputs: ['#1', 'missing.md'] }),
    (error: unknown) => error instanceof PlannerDecisionError && /missing\.md/.test(error.message));
  assert.deepEqual(deferred({ to: OPTION_B, instruction: 'Review the draft.', inputs: ['#1'] })().actionIds,
    ['step-1', 'step-2'], 'a deferred step the menu offers is accepted, to be sent once #1 is ready');
});

test('a client that constrains its reply is given the six fields, with every step sent to a choice the menu offers', () => {
  const input = routerInput();
  const schema = plannerReplySchema(input) as Schema;
  // Every object lists all its fields as required and allows no other, which a strict structured output requires; a
  // field the decision leaves out is written as null, which the parse reads as absent.
  const objects = [schema, schema.properties!.steps!.anyOf![0]!.items!];
  for (const object of objects) {
    assert.equal(object.additionalProperties, false);
    assert.deepEqual(object.required, Object.keys(object.properties!));
  }
  assert.deepEqual(Object.keys(schema.properties!), ['kind', 'steps', 'question', 'answer', 'files', 'plan']);
  assert.deepEqual(schema.properties!.files, { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }] });
  assert.deepEqual(schema.properties!.kind!.enum, ['send', 'ask', 'wait', 'finish']);
  const choices = objects[1]!.properties!.to!.enum!;
  assert.ok(choices.includes('provider:a/work/model:a@high') && choices.includes('session:b'));
  for (const to of choices) {
    assert.doesNotThrow(() => send({ to, instruction: 'Go.' }, input), to);
  }
  assert.deepEqual(parsePlannerDecision(JSON.stringify({
    kind: 'send', steps: [{ to: 'session:b', instruction: 'Go on.', inputs: null }], question: null, answer: null, files: null,
    plan: null,
  })), { kind: 'send', steps: [{ to: 'session:b', instruction: 'Go on.' }] });
});

// A task pinned to exact sessions only continues them, so its menu offers no option as a new chat: neither the reply
// schema nor the brief lists one.
test('under an exact-session pin the menu holds only the pinned session, in the reply schema and the brief', () => {
  const input: RouterInput = {
    ...routerInput(), taskConstraints: { pinSessionIds: ['session:a'] }, activeSessions: [routerInput().activeSessions[0]!],
  };
  const schema = plannerReplySchema(input) as Schema;
  assert.deepEqual(schema.properties!.steps!.anyOf![0]!.items!.properties!.to!.enum, ['session:a']);
  const { text } = renderFullBrief(input, NOTES);
  assert.doesNotMatch(text, /\n\nOPTIONS/, 'no option is listed to open a new chat on');
  assert.match(text, /\nSESSIONS \([^\n]*\):\n- session:a: provider:a\/work\/model:a@high\n/);
  // Pinned from outside the task, the session ran none of its steps and keeps its id; once it ran one, it is named by it.
  const continued: RouterInput = { ...input,
    steps: [{ label: 'step-1', assignmentId: 'assignment:one', sessionId: 'session:a', artifactIds: [] }] };
  assert.deepEqual((plannerReplySchema(continued) as Schema).properties!.steps!.anyOf![0]!.items!.properties!.to!.enum,
    ['step-1']);
  assert.match(renderFullBrief(continued, NOTES).text, /\nSESSIONS \([^\n]*\):\n- step-1: provider:a\/work\/model:a@high\n/);
});

interface Schema {
  type?: string;
  enum?: string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  anyOf?: Schema[];
  items?: Schema;
}

test('the brief states the six fields and lists only the sessions a step may continue', () => {
  const input: RouterInput = {
    ...routerInput(),
    operationSupportByTarget: {
      ...routerInput().operationSupportByTarget,
      'target:a': ['create', 'attach', 'submit', 'observe', 'collect', 'workspace_write', 'workspace_read'],
    },
  };
  const { text } = renderFullBrief(input, NOTES);
  for (const field of ['kind', 'steps', 'question', 'answer', 'files', 'plan', 'to', 'instruction', 'inputs']) {
    assert.match(text, new RegExp(`\\b${field}\\b`));
  }
  for (const gone of ['assessment', 'criterionIds', 'explanation', 'artifactRevisions', 'actionId', 'purpose']) {
    assert.doesNotMatch(text, new RegExp(gone));
  }
  // A session that cannot take a turn is not offered; its option still is, as a new chat.
  assert.match(text, /\nSESSIONS \([^\n]*\):\n- session:b: provider:b\/cowork\/model:b@high\n/);
  assert.doesNotMatch(text, /session:a/);
});

// Seen 2026-11-17: the planner gave ChatGPT's and Gemini's chats, which read supplied text only, the inputs
// step-1 and step-2. step-1 was a Deep research step whose files were its reply and its PDF export, so both turns were
// refused before sending ("is not text"), and a planner turn went on naming the replies by path.
test('a step reference gives a session that reads supplied text only the step\'s text files, and the folder its ' +
  'every file; a file named by its path is given as named', () => {
  const PDF_HASH = 'e'.repeat(64);
  const pdf = { ...ARTIFACT, artifactId: 'artifact:pdf', relativePath: 'tasks/step-1.pdf', revisionHash: PDF_HASH,
    provenance: 'native_export_to_local' as const };
  const context = (reaches: boolean) => ({ ...routerInput().targetContextById?.[TARGET_A.targetId],
    reachesWorkspace: reaches }) as NonNullable<RouterInput['targetContextById']>[string];
  const input = (reaches: boolean): RouterInput => ({
    ...routerInput(),
    artifacts: [ARTIFACT, pdf],
    notInlineArtifactIds: [pdf.artifactId],
    targetContextById: { ...routerInput().targetContextById, [TARGET_A.targetId]: context(reaches) },
    steps: [{ label: 'step-1', assignmentId: 'assignment:one', artifactIds: [ARTIFACT.artifactId, pdf.artifactId] }],
  });
  const given = (reaches: boolean, inputs: string[]) => {
    const [action] = send({ to: OPTION_A, instruction: 'Synthesize it.', inputs }, input(reaches)).actions;
    return action?.kind === 'create_assignment' ? action.artifactIds : undefined;
  };
  assert.deepEqual(given(false, ['step-1']), [ARTIFACT.artifactId], 'a text-only chat gets the reply, not the PDF');
  assert.deepEqual(given(true, ['step-1']), [ARTIFACT.artifactId, pdf.artifactId], 'a folder worker gets every file');
  assert.deepEqual(given(false, ['tasks/step-1.pdf']), [pdf.artifactId],
    'a file the planner names by its path is given as named, and its send says what it cannot take');
});
