import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { MODEL_NOTES_LIMITS, ModelNotes, parse, type ArtifactRef, type ResolvedTarget } from '@native-ai/shared';

import {
  MAX_OPTIONS_BYTES,
  optionNames,
  parsePlannerDecision,
  plannerTurnFiles,
  renderDelta,
  renderFullBrief,
  resolveSend,
  type RouterInput,
  validateFrontier,
} from '../src/index.ts';
import { parallelDecision, routerInput } from './planning-decision-fixtures.ts';
import { realSizeCatalog, type RealSizeCatalog } from './real-size-catalog.ts';

const NOW = '2026-09-20T00:00:00.000Z';

function target(id: string, providerId = 'provider:a', modelId = 'model:a', nativeModeId = 'coding'): ResolvedTarget {
  return {
    targetId: id, surfaceId: `surface:${id}`,
    key: { providerId, accountBindingId: `account:${providerId}`, nativeModeId, modelId, effortId: 'high' },
  };
}

const NOTES: ModelNotes = {
  version: 3,
  plannerInstructions: 'Prefer the browser chat for research.',
  plans: { 'provider:a': 'Plan Zeta' },
  modes: [{
    modeKind: 'coding_agent', strengths: 'works across many files', updatedAt: '2026-09-19T00:00:00.000Z', locked: false,
    origin: 'seed',
  }],
  vendors: [{
    providerId: 'provider:a', strengths: 'careful long refactors', weaknesses: 'slow on trivia',
    updatedAt: '2026-09-18T00:00:00.000Z', locked: false, origin: 'seed',
  }],
  models: [
    {
      providerId: 'provider:a', modelId: 'model:a', aliases: ['model:a-latest'], efforts: ['low', 'high'],
      strengths: 'edits the workspace in minutes', updatedAt: '2026-09-19T00:00:00.000Z', locked: true, origin: 'user',
    },
    {
      providerId: 'provider:unrelated', modelId: 'model:z', strengths: 'irrelevant',
      updatedAt: '2026-09-19T00:00:00.000Z', locked: false, origin: 'seed',
    },
  ],
};

/** The user's instructions to the task, oldest first. */
const INSTRUCTIONS = [
  { revision: 1, text: 'Produce a reviewed design.', createdAt: '2026-09-19T08:00:00.000Z' },
  { revision: 2, text: 'Cover the recovery path too.', createdAt: '2026-09-19T09:00:00.000Z' },
  { revision: 3, text: 'Use only the current scoped source.', createdAt: '2026-09-19T10:00:00.000Z' },
];

function input(): RouterInput {
  const worker = target('target:worker');
  const reviewer = target('target:reviewer', 'provider:b', 'model:b', 'chat');
  return {
    workspaceId: 'workspace:one', instructions: INSTRUCTIONS.map((instruction) => ({ ...instruction })),
    constraints: ['required operation: workspace_read'],
    eligible: [worker, reviewer],
    unavailable: [{
      targetId: 'target:spent', key: target('target:spent', 'provider:c', 'model:c').key,
      reason: '8% left, below the 15% reserve', until: '2026-09-20T05:00:00.000Z',
    }],
    operationSupportByTarget: {
      'target:worker': ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', 'workspace_read',
        'workspace_write'],
      'target:reviewer': ['create', 'attach', 'submit', 'observe', 'collect'],
    },
    targetContextById: {
      'target:worker': {
        reachesWorkspace: true,
        maturity: 'preview',
        allowance: {
          state: 'fresh', remainingPercent: 70,
          binding: { windowId: 'five-hour', kind: '5h', resetsAt: '2026-09-20T03:30:00.000Z' },
        },
      },
      'target:reviewer': { reachesWorkspace: false, allowance: 'unknown' },
    },
    activeSessions: [{ sessionId: 'session:worker', target: worker, state: 'ready' }],
    steps: [{ label: 'step-1', assignmentId: 'assignment:builder', sessionId: 'session:worker', artifactIds: ['artifact:one'] }],
    outcomeContext: [{
      assignmentId: 'assignment:builder', status: 'candidate_ready', finding: 'The candidate implementation is ready.',
      relevance: 'current', producerTarget: worker, artifactIds: ['artifact:one'],
    }],
    artifacts: [{
      artifactId: 'artifact:one', workspaceId: 'workspace:one',
      relativePath: 'working/result.md', revisionHash: 'a'.repeat(64), readiness: 'ready',
      producerAttemptId: 'attempt:one', producerAssignmentId: 'assignment:builder',
      provenance: 'native_write', accessMethod: 'live', sourceTimestamp: NOW,
    }],
    refused: [{ id: 'event:one', summary: 'your last decision was refused and not executed: no such option' }],
    planningPreferences: {
      maxConcurrentWorkers: 3,
      planner: null,
      preferredTargetIds: ['target:reviewer'], excludedTargetIds: [], maxNativeTurns: 12,
      allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 15 },
    },
    waitableDependencies: [{ dependencyId: 'job-7', kind: 'job' }],
    capacityNow: { now: NOW, availableTaskTurns: 7 },
  };
}

/** The section titled `title` in `text`, through the blank line that ends it; undefined when the brief has none. */
function section(text: string, title: string): string | undefined {
  const start = text.split('\n\n').findIndex((part) => part.startsWith(title) && /^[ :,]/.test(part.slice(title.length)));
  return start === -1 ? undefined : text.split('\n\n')[start];
}

test('the full brief states the planner decision\'s five fields, with an example of each kind that parses', () => {
  const { text } = renderFullBrief(input(), NOTES);
  const format = text.slice(text.indexOf('\nREPLY\n'), text.indexOf('\n\nTASK'));
  assert.ok(format.includes('\n- kind: send, ask, wait or finish\n'), format);
  assert.match(format, /\nThe harness .* waits for running steps before asking again, tells you of a blocked step at once/,
    'the planner told of a blocked step may wait for the rest');
  for (const field of ['steps (send)', 'question (ask)', 'answer (finish, optional)', 'plan (optional)']) {
    assert.ok(format.includes(`\n- ${field}: `), field);
  }
  assert.ok(format.includes('each {to, instruction, inputs, save_as}'), 'a step\'s fields');
  const examples = format.slice(format.indexOf('Examples:\n')).split('\n').slice(1);
  assert.deepEqual(examples.map((example) => parsePlannerDecision(example).kind), ['send', 'ask', 'finish']);
  assert.doesNotMatch(format, /version|assessment|criterionIds|artifactRevisions|actionId|explanation|purpose/);
  // Where the plan is shown and what the harness fills in are the harness's own.
  assert.doesNotMatch(format, /shown back as PLAN|PLAN is none|fills in everything else/);
  assert.doesNotMatch(text, /resourcePosture|requires=|quota_weight|effort_ladder|history=|shortlist/);
});

test('the brief carries every user instruction and adds no completion-check or scope rule', () => {
  const current = input();
  const first = renderFullBrief(current, NOTES);
  for (const instruction of INSTRUCTIONS) assert.ok(first.text.includes(instruction.text));
  assert.doesNotMatch(first.text, /name in the answer the check that decided it|what is out of scope/,
    'the brief must not narrow completion to one convenient observation');
  assert.match(first.text, /kind: send, ask, wait or finish/);
  assert.match(renderDelta({ ...current, instructions: [...current.instructions,
    { revision: 4, text: 'Preserve the remaining uncertainty.', createdAt: NOW }],
  }, NOTES, first.snapshot).text, /Preserve the remaining uncertainty\./);
});

test('the full brief names each option readably, with its notes, capabilities, usage, and the task state', () => {
  const { text } = renderFullBrief(input(), NOTES);
  assert.match(text, /^ROLE\nCoordinate the task: /);
  assert.equal(section(text, 'TASK'), [
    'TASK, oldest first; instruction 1 is the goal, and the latest wins where they conflict:',
    '- Instruction 1 (2026-09-19): Produce a reviewed design.',
    '- Instruction 2 (2026-09-19): Cover the recovery path too.',
    '- Instruction 3 (2026-09-19): Use only the current scoped source.',
    '- required operation: workspace_read',
  ].join('\n'));
  // A brief that showed "WORKSPACE: workspace:<id>" would lead the router to name a file
  // "workspace:<id>/working/p5b.md", and the client would make a folder with that literal name. Files are named by
  // their paths, and no decision takes the task's folder: the options say what each takes, the reply format how a step
  // names an earlier one, and the app's own task files are hidden from the folder's listing.
  assert.doesNotMatch(text, /WORKSPACE|\.native-ai\/tasks\//, 'no line names the workspace or the task\'s folder');
  assert.doesNotMatch(text, /workspace:one/);
  // By vendor: its notes, then a line per mode with what it can do and every exact name to choose. No model's or mode's
  // facts, which the profiles file holds. The title claims nothing of every option. Never unrelated notes or opaque ids.
  assert.equal(section(text, 'OPTIONS'), [
    'OPTIONS (a vendor\'s line is the user\'s dated notes on what sets it apart; .native-ai/model-profiles.md says what each ' +
      'kind of mode and each vendor\'s models are good and bad at; choose a name from a mode\'s line; @effort is the ' +
      'provider\'s own level, weakest first, with no rank across providers):',
    // The user's preferred option comes first.
    '- provider:b',
    '  mode chat, takes no file inputs: provider:b/chat/model:b@high (preferred by the user)',
    '- provider:a: strengths: careful long refactors | weaknesses: slow on trivia (2026-09-18)',
    '  mode coding, works in the folder; maturity preview: provider:a/coding/model:a@high',
  ].join('\n'));
  assert.doesNotMatch(text, /edits the workspace in minutes|works across many files/, 'model and mode facts are the profiles\'');
  assert.doesNotMatch(text, /Plan Zeta/, 'the plan the user holds is not sent to the planner');
  assert.doesNotMatch(text, /irrelevant|target:worker|target:reviewer|account:provider|operations=/);
  assert.equal(section(text, 'PLANNER INSTRUCTIONS'),
    'PLANNER INSTRUCTIONS (the user\'s standing guidance for planning):\n- Prefer the browser chat for research.');
  assert.equal(section(text, 'UNAVAILABLE NOW'), 'UNAVAILABLE NOW (out of usage):\n' +
    '- provider:c/coding/model:c@high: 8% left, below the 15% reserve; until 2026-09-20T05:00:00.000Z');
  // Only known usage is listed, by option, with no resource rows of ids, states and observation times.
  assert.equal(section(text, 'USAGE'), 'USAGE (where known; usable is what is left above the 15% reserve):\n' +
    '- provider:a/coding/model:a@high: remaining=70% usable=55% limited by five-hour, resets in 3h 30m (5h)');
  assert.doesNotMatch(text, /usage unknown|resource:one|observed=|state=fresh/);
  assert.equal(section(text, 'REFUSED'), 'REFUSED:\n- your last decision was refused and not executed: no such option');
  // A step that replied: its label and option, then what it wrote, by path when no file is attached.
  assert.equal(section(text, 'RESULTS'), 'RESULTS:\n- step-1, provider:a/coding/model:a@high: replied and wrote ' +
    'working/result.md.');
  assert.equal(section(text, 'SESSIONS'), 'SESSIONS (continue one by its step):\n- step-1: provider:a/coding/model:a@high');
  assert.doesNotMatch(text, /session:worker/, 'a session is named by the step it ran, not its id');
  assert.equal(section(text, 'UNDER WAY'), 'UNDER WAY (wait leaves these running, asked again when one ends; finish ends the task without them):\n- job job-7');
  assert.ok(text.endsWith('\n\nTURNS LEFT: 7, your own turns included'), text);
  // The seats, the new assignments left, the reserve when usage is unknown and every lifecycle word are the harness's.
  assert.doesNotMatch(text, /max_concurrent|PREFERENCES|new assignments left|CAPACITY NOW|PENDING EVENTS|ARTIFACTS/);
  assert.doesNotMatch(text, /artifact:one|readiness=|candidate_ready|assignment:builder|\[ready\]|revision /);
  assert.doesNotMatch(text, /ACCEPTANCE CRITERIA|\[object Object\]/);
});

/** The brief's OPTIONS section, from its title to the next blank line. */
function optionsOf(text: string): string {
  const start = text.indexOf('\n\nOPTIONS');
  return text.slice(start, text.indexOf('\n\n', start + 2));
}

/** Every exact name a mode's line offers to choose. */
function listedNames(text: string): string[] {
  return optionsOf(text).split('\n').filter((line) => line.startsWith('  mode ')).flatMap((line) =>
    optionParts(line).head.slice(line.indexOf(': ') + 2).replace(/ \([^)]*\)/g, '').split(', ').flatMap((name) => {
      // A model's efforts are written once, `name@{low|high}`.
      const [, base, efforts] = /^(.*)@\{(.*)\}$/.exec(name) ?? [];
      return base === undefined ? [name] : efforts!.split('|').map((effort) => `${base}@${effort}`);
    }));
}

/** A line's head (a vendor, a model, or a mode with what it can do and its names) and its note. */
function optionParts(line: string): { head: string; note: string; separator: string } {
  const mode = line.startsWith('  mode ');
  const separator = mode ? ' | ' : ': ';
  const at = mode ? line.indexOf(separator, line.indexOf(': ')) : line.indexOf(separator);
  return at === -1 ? { head: line, note: '', separator }
    : { head: line.slice(0, at), note: line.slice(at + separator.length), separator };
}

function realSizeInput(catalog: RealSizeCatalog): RouterInput {
  const { eligible, operationSupportByTarget, targetContextById } = catalog;
  return { ...routerInput(), eligible, operationSupportByTarget, targetContextById, activeSessions: [] };
}

test('a real-size catalog of two accounts lists every eligible model, and every name resolves', () => {
  const catalog = realSizeCatalog(2);
  const routed = realSizeInput(catalog);
  const { text } = renderFullBrief(routed, catalog.notes);
  assert.doesNotMatch(text, /omitted|…\[truncated\]/);
  const names = optionNames(routed);
  const nameOf = ({ targetId }: ResolvedTarget) => names.get(targetId)!;
  assert.equal(new Set(catalog.eligible.map(nameOf)).size, 182);
  assert.deepEqual(listedNames(text).sort(), catalog.eligible.map(nameOf).sort());
  for (const target of catalog.eligible) {
    const [action] = resolveSend({ kind: 'send', steps: [{ to: nameOf(target), instruction: 'Go.' }] }, routed, []).actions;
    assert.equal(action?.kind === 'create_assignment' && action.targetId, target.targetId, nameOf(target));
  }
  // The second account's usage is unknown, so only the first account's modes are listed under USAGE, a line each: all
  // of a mode's options read the same.
  const known = catalog.eligible.filter(({ targetId }) => catalog.targetContextById[targetId]!.allowance !== 'unknown');
  assert.equal(known.length, 91);
  // A mode of one option keeps that option's name; a line for more says it is every option of the mode.
  const modeOf = (name: string) => name.replace(/^([^/]+\/[^/~@]+)[^~]*(~\w{4}).*$/, '$1$2');
  const modes = known.map((target) => modeOf(nameOf(target)));
  const lineOf = (mode: string) => modes.filter((other) => other === mode).length > 1 ? `${mode}, every option`
    : nameOf(known[modes.indexOf(mode)]!);
  assert.deepEqual(section(text, 'USAGE')!.split('\n').slice(1).map((line) => line.slice(2, line.indexOf(': '))).sort(),
    [...new Set(modes)].map(lineOf).sort());
  assert.match(optionsOf(text), /^\n\nOPTIONS \([^\n]*; @effort is the provider's own level, weakest first, with no rank /,
    'efforts are explained where they appear');
});

test('vendor notes at their size limit are shortened to one length that fits the options, never the names', () => {
  // Twenty-two accounts, each model's efforts written once, make the names fill most of the options, past what the
  // vendors' notes at their limit leave.
  const catalog = realSizeCatalog(22, MODEL_NOTES_LIMITS.fact);
  assert.doesNotThrow(() => parse(ModelNotes, structuredClone(catalog.notes), 'model notes'), 'a legal notes document');
  const routed = realSizeInput(catalog);
  const { text } = renderFullBrief(routed, catalog.notes);
  const options = optionsOf(text);
  assert.ok(Buffer.byteLength(options, 'utf8') <= MAX_OPTIONS_BYTES + 1024, String(Buffer.byteLength(options, 'utf8')));
  const names = optionNames(routed);
  assert.deepEqual(listedNames(text).sort(), catalog.eligible.map(({ targetId }) => names.get(targetId)!).sort());
  assert.match(options, /\n- openai: strengths: openai strengths: detail[^\n]*…\[truncated\]\n/);
  const cut = options.split('\n').filter((line) => line.endsWith('…[truncated]')).map((line) => optionParts(line).note);
  assert.equal(cut.length, catalog.notes.vendors.length, 'every vendor\'s note is cut');
  assert.ok(cut.every((note) => note.startsWith('strengths: ')), 'only notes are cut');
  const lengths = new Set(cut.map((note) => Buffer.byteLength(note)));
  assert.equal(lengths.size, 1, 'every cut note has one length');
  assert.ok([...lengths][0]! > 96, 'the length that fits, above the shortest a note is cut to');
});

test('when the names nearly fill the options budget, every note keeps 96 bytes and still says its first fact', () => {
  const catalog = realSizeCatalog(27, MODEL_NOTES_LIMITS.fact);
  const { text } = renderFullBrief(realSizeInput(catalog), catalog.notes);
  // A line is its names (on a mode's line, and what it can do), then its separator and its note; the names are never cut.
  const lines = optionsOf(text).split('\n').slice(3).map(optionParts);
  const notes = lines.filter(({ note }) => note).map(({ note }) => note);
  const named = lines.reduce((total, { head, note, separator }) =>
    total + Buffer.byteLength(head) + 1 + (note ? separator.length : 0), 0);
  const share = (MAX_OPTIONS_BYTES - named) / notes.length;
  assert.ok(share < 96, `twenty-seven accounts leave each note ${share} bytes`);
  for (const note of notes) {
    assert.equal(Buffer.byteLength(note), 96, note);
    assert.match(note, /^strengths: [a-z0-9._-]+ strengths: [^\n]*…\[truncated\]$/);
  }
});

// The guard refuses a file input onto a target without workspace read, and three refusals in a row pause the task. So
// the brief says what a new assignment on each option can do, on that option's own line: a title that said what every
// option takes would state one mode's line and contradict the other lines.
test('an option\'s line says whether it works in the folder, gets only supplied text, or takes no file inputs, by the ' +
  'rule the guard holds it to, and the title claims nothing of every option', () => {
  const reads = ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', 'workspace_read'] as const;
  const routed: RouterInput = { ...routerInput(), activeSessions: [], operationSupportByTarget: {
    'target:a': [...reads, 'workspace_write'],
    'target:b': ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect'],
  }, targetContextById: {
    'target:a': { reachesWorkspace: true, allowance: 'unknown' },
    'target:b': { reachesWorkspace: false, allowance: 'unknown' },
  } };
  const { text } = renderFullBrief(routed, NOTES);
  assert.doesNotMatch(optionsOf(text), /every option|unless its line says/);
  assert.match(optionsOf(text), /\n {2}mode work, works in the folder: provider:a\/work\/model:a@high(\n|$)/);
  assert.ok(optionsOf(text).endsWith('\n  mode cowork, takes no file inputs: provider:b/cowork/model:b@high'), text);
  // The user's own file, which the user did not pick, is the folder's: FILES says a step is handed it by its path.
  assert.equal(section(text, 'OTHER FILES'), undefined);

  // A mode that does not reach the folder takes its inputs as text supplied to it.
  routed.operationSupportByTarget!['target:a'] = [...reads];
  routed.targetContextById!['target:a'] = { reachesWorkspace: false, allowance: 'unknown' };
  const readOnly = renderFullBrief(routed, NOTES).text;
  assert.match(optionsOf(readOnly), /\n {2}mode work, supplied text only: provider:a\/work\/model:a@high(\n|$)/);
  assert.doesNotMatch(optionsOf(readOnly), /works in the folder/);
});

// The guidance is fixed text: the job, what a new and a continued session see, one sentence on scaling effort, that a
// refused decision is not executed and the next brief says why, and that a planner answers only in its reply; every
// rule the guard enforces is left to its refusal. The choosing lines are the planner contract's, with no added line on
// the instructions owning the goal and scope, a session chosen by its access, judging and reading the results,
// delivering the findings, the guard's list of checks or a step waiting for a free turn, and no shortened effort line.
test('the full brief\'s guidance is its fixed text and its choosing lines are the planner contract\'s',
  () => {
  const { text } = renderFullBrief(input(), NOTES);
  const [guidance, choosing, writing] = text.split('\n\n');
  assert.deepEqual(guidance!.split('\n'), [
    "ROLE",
    "Coordinate the task: send, ask, wait or finish. Native AI sessions do all substantive work, including final synthesis.",
    "Use supplied inputs; delegate shell commands and file edits.",
    "Your no-write limit is yours alone; workers use offered writes or return their deliverable in replies.",
  ]);
  assert.deepEqual(choosing!.split('\n'), [
    "CHOOSING",
    "- Prefer one direct step for simple work. Group small related fixes in one step; split further only when worth handoff and verification cost.",
    "- Choose mode, then vendor, then model using the profiles, not brand. Scale effort to difficulty, risk and each subscription's allowance.",
    "- Run steps together only when independent and worth their usage.",
    "- For an independent plan, use a fresh session with the original request and necessary background facts; leave out your draft, preferred answer and earlier proposals.",
    "- When a result might be wrong, ask a different product to review it for concrete issues, their consequences and evidence; speculative improvements are suggestions. At most two review rounds per candidate unless the user asks for more.",
    "- Do not repeat completed work. Ask the user only for a sign-in, decision or missing fact no session can supply.",
  ]);
  assert.deepEqual(writing!.split('\n'), [
    "WRITING A STEP",
    "A new session sees only your step and the files in its inputs, never this chat or the user's instructions. Continued sessions keep their history; parallel steps see no sibling work.",
    "Each step is typed as is into the chosen product's own chat, on the chosen model (with no model listed, the product's own choice). Write the request itself, never how to reach, open or set up the product.",
    "Make it self-contained, as short labelled lines: goal, scope, interfaces, acceptance criteria, output form, and a path only for a mode that works in the folder. Never retell an input or say where the reply goes; the harness sends both.",
    "For copy or interaction advice, give the audience, user goal and current interface, and have promises checked against actual behavior.",
  ]);
  for (const rewritten of [
    "The user's instructions own the goal and scope", 'Delegate work that completes those requirements',
    'it does not replace the goal', 'Choose a session that can complete the task with its offered access',
    'self-contained without narrowing', 'Workers use the access their options offer',
    "Judge whether the results satisfy the user's goal", 'Read the supplied report files',
    'Deliver the actual findings', 'policy, identity, file revisions', 'finds no free turn',
    'Scale effort to difficulty and risk', 'already answered the need', 'what is out of scope',
  ]) assert.ok(!text.includes(rewritten), rewritten);
});

// The planner contract owns how a planner chooses its steps, and the SESSIONS heading owns the session preference: the
// brief adds no line telling a planner to keep the whole task in one session, to continue a session whatever the
// user's session setting says, or to seek another product only past an evidence threshold.
test('the brief\'s choosing lines are the planner contract\'s, and only the session setting speaks of continuing a '
  + 'session', () => {
  const off = renderFullBrief({ ...input(), preferExistingSession: false }, NOTES).text;
  const choosing = off.slice(off.indexOf('\n\nCHOOSING\n') + 2).split('\n\n')[0]!.split('\n');
  assert.equal(choosing[0], 'CHOOSING');
  assert.match(choosing.join('\n'), /Group small related fixes/);
  assert.match(choosing.join('\n'), /only when independent/);
  assert.match(choosing.join('\n'), /When a result might be wrong, ask a different product to review it/);
  // DELIVERY, which every turn repeats, asks for no review: it makes a doubt a step can settle a next step.
  assert.doesNotMatch(off.slice(off.indexOf('\nDELIVERY\n')).split('\n\n')[0]!, /review/);
  // The reply format and SESSIONS say how a step names a session to continue, and nothing more.
  assert.deepEqual(off.split('\n').filter((line) => /\bcontinu(?:e|ing)\b|holding|useful context/i.test(line))
    .map((line) => line.replace(/^- steps \(send\): [^\n]*to is an option from OPTIONS, or (a step from SESSIONS to continue its session);.*$/, '$1')),
  ['SESSIONS (continue one by its step):'],
  'with the session preference off, nothing tells the planner to continue a session');
  assert.doesNotMatch(off, /one capable session|the complete task/, 'no one-session default');
  assert.doesNotMatch(off, /warrants it|contradiction|meaningful uncertainty|agreement alone/,
    'no evidence threshold for asking another product');
});

// A worker is sent its step alone, so the user's own words reach it only as a file a step names: the TASK section says
// once which file holds them, and no other section lists it, as model-profiles.md is named by OPTIONS alone.
test('the TASK section names the task\'s instructions file once, as what a step may be handed for the user\'s words',
  () => {
  const path = '.native-ai/tasks/2026-09-19-0a1b2c3d/task.md';
  const recorded = { artifactId: 'artifact:task-md', workspaceId: 'workspace:one', relativePath: path,
    revisionHash: 'c'.repeat(64), readiness: 'ready' as const, provenance: 'user_supplied' as const,
    accessMethod: 'controller' as const, sourceTimestamp: NOW };
  const routed: RouterInput = { ...input(), instructionsFile: path, artifacts: [...input().artifacts, recorded] };
  const { text } = renderFullBrief(routed, NOTES);
  assert.equal(section(text, 'TASK')!.split('\n').at(-1), `- File ${path} holds these instructions word for word; ` +
    "name it in a step's inputs when the step needs the user's own words.");
  assert.equal(text.split(path).length - 1, 1, 'named once, in TASK');
  assert.equal(section(text, 'OTHER FILES'), undefined);
  const lone = renderFullBrief({ ...routed, instructions: routed.instructions.slice(0, 1) }, NOTES).text;
  assert.ok(section(lone, 'TASK')!.includes(`\n- File ${path} holds these instructions`), 'with one instruction too');
  assert.doesNotMatch(renderFullBrief(input(), NOTES).text, /holds these instructions/, 'none without the file');
});

// What the folder holds is named in a file of its own, never in the brief, so a large folder does not crowd the turn: a
// chat is attached the list of the folder's top, and a planner that reads the folder finds its files there. Any file in
// the folder is named by its path, which is checked against the folder when a step names it.
const LIST = '.native-ai/tasks/2026-09-20-task/folder-files.md';
const listFile = (hash: string) => ({ artifactId: `artifact:list:${hash}`, relativePath: LIST, revisionHash: hash.repeat(64) });
const HANDED = 'a step is handed any file in the folder by naming its path in its inputs';

test('FILES says where the folder\'s top is named and that any file in the folder is named by its path', () => {
  const routed: RouterInput = { ...input(), folderListFile: LIST };
  const attached = renderFullBrief(routed, NOTES, { files: [listFile('a')], attached: true });
  assert.equal(section(attached.text, 'FILES'),
    `FILES (the user's, in the folder):\n- The folder's top is named in ${LIST} (attached); ${HANDED}`);
  assert.equal(attached.headings['artifact:list:a'], LIST);
  assert.equal(section(renderFullBrief(routed, NOTES, { files: [], attached: true }).text, 'FILES'),
    `FILES (the user's, in the folder):\n- The folder's top is named in ${LIST}, which did not fit this turn; ${HANDED}`);
  assert.equal(section(renderFullBrief(routed, NOTES, { files: [], attached: false }).text, 'FILES'),
    `FILES (the user's, in the folder):\n- In the folder you read; ${HANDED}`);
  assert.match(attached.text, /inputs \(optional\): file paths, earlier steps' output files/);
  assert.equal(section(renderFullBrief(input(), NOTES).text, 'FILES'), undefined, 'no section without a folder list');
});

// The list is attached again at each new revision; FILES is shown again to introduce it, and not while the chat holds it.
test('a later turn shows FILES again when the folder list it attaches changed, and not while the chat holds it', () => {
  const routed: RouterInput = { ...input(), folderListFile: LIST };
  const full = renderFullBrief(routed, NOTES, { files: [listFile('a')], attached: true });
  assert.equal(section(renderDelta(routed, NOTES, full.snapshot, { files: [listFile('a')], attached: true }).text, 'FILES'),
    undefined);
  const changed = renderDelta(routed, NOTES, full.snapshot, { files: [listFile('b')], attached: true });
  assert.match(section(changed.text, 'FILES') ?? '', /- The folder's top is named in /);
  assert.deepEqual(changed.headings, { 'artifact:list:b': LIST });
  assert.match(renderDelta(input(), NOTES, full.snapshot).text, /\n\nFILES: none(\n|$)/);
});

// Pinning README.md for a worker records it as an artifact, but the user's file stays the folder's, never relisted in
// OTHER FILES by its id, readiness and revision. The fixture holds lines of that shape and the folder's files before and
// after the pin.
test('pinning a user\'s file for a worker leaves it the folder\'s, with no folder-removal notice', async () => {
  const capture = JSON.parse(await readFile(new URL('./fixtures/file-promotion.json', import.meta.url), 'utf8'));
  assert.equal(capture.input.unchanged, true);
  assert.match(capture.artifactLine, /file README\.md readiness=ready revision=/);
  assert.match(capture.folderFilesSection, /no longer listed: README\.md/);
  const before: RouterInput = { ...input(), folderListFile: LIST };
  const full = renderFullBrief(before, NOTES);
  const artifact: ArtifactRef = {
    artifactId: capture.artifact.artifact_id, workspaceId: before.workspaceId,
    relativePath: capture.input.path, revisionHash: capture.artifact.revision_hash,
    readiness: 'ready', provenance: 'user_supplied', accessMethod: 'controller', sourceTimestamp: NOW,
  };
  const delta = renderDelta({ ...before, artifacts: [...before.artifacts, artifact] }, NOTES, full.snapshot);
  assert.doesNotMatch(delta.text, /no longer listed|OTHER FILES|README\.md|FILES/);
});

// Each file has one section: the user's own folder files nowhere but the folder, a step's reply and written files in its result, and
// only the ready files no other section names in OTHER FILES, by path, the folder list itself never among them.
test('OTHER FILES lists only the ready files no other section names, never the folder list, each carried file ' +
  'under its heading', () => {
  const file = (artifactId: string, relativePath: string, hash: string, rest: Partial<ArtifactRef> = {}): ArtifactRef => ({
    artifactId, workspaceId: 'workspace:one', relativePath, revisionHash: hash.repeat(64), readiness: 'ready',
    provenance: 'native_write', accessMethod: 'live', sourceTimestamp: NOW, ...rest,
  });
  const routed = input();
  const written = routed.artifacts[0]!;
  const reply = file('artifact:reply', 'working/step-1.md', 'c', { producerAttemptId: 'attempt:one' });
  const readme = file('artifact:user:readme', 'README.md', 'd', { provenance: 'user_supplied', accessMethod: 'controller' });
  const old = file('artifact:old', 'working/old.md', 'e', { readiness: 'superseded' });
  const other = file('artifact:other', 'shared/notes.md', '1', { workspaceId: 'workspace:two' });
  const list = file('artifact:list', LIST, 'f', { provenance: 'user_supplied', accessMethod: 'controller' });
  routed.folderListFile = LIST;
  routed.artifacts = [written, reply, old, other, list];
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, artifactIds: [reply.artifactId, written.artifactId],
    replyArtifactId: reply.artifactId }];
  const carried = { files: [readme as never, reply as never, written as never, list as never], attached: true };

  const first = renderFullBrief(routed, NOTES, carried);
  assert.equal(section(first.text, 'OTHER FILES'), 'OTHER FILES:\n- shared/notes.md');
  // An attached file is not typed into the chat's text box, which turned a typed URL into a link, so the title is plain.
  assert.equal(section(first.text, 'RESULTS'), 'RESULTS:\n- step-1, provider:a/coding/model:a@high: replied and wrote ' +
    'working/result.md, both attached.');
  assert.deepEqual(first.headings, { 'artifact:user:readme': 'README.md', 'artifact:reply': `step-1's reply: ${reply.relativePath}`,
    'artifact:one': 'working/result.md, written by step-1', 'artifact:list': LIST });
  assert.doesNotMatch(first.text, /artifact:|readiness|working\/old\.md|revision/);

  // Recorded since, README.md stays the folder's, and a later turn says nothing of it while it is unchanged.
  const next: RouterInput = { ...routed, artifacts: [written, reply, readme, old, other, list] };
  const delta = renderDelta(next, NOTES, first.snapshot, carried).text;
  assert.doesNotMatch(delta, /README\.md|FILES|no longer listed|RESULTS/);
});

test('the brief asks for the decision in one fenced json code block, which the one JSON reader takes', () => {
  const full = renderFullBrief(input(), NOTES);
  // A code editor may render only part of one long line (GLM's does), so the object is asked for over many lines.
  assert.match(full.text,
    /\n\nREPLY\nOne JSON object, pretty-printed with each field on its own line, in one ```json code block:\n/);
  assert.doesNotMatch(full.text, /minified/);
  assert.doesNotMatch(full.text, /no prose or code fence/);
  const delta = renderDelta(input(), NOTES, full.snapshot);
  assert.match(delta.text,
    /^UPDATE since your last brief\. Reply as before: one pretty-printed JSON object in one ```json code block\.\n/,
    'a delta asks for the fence');
  const decision = '{"kind":"ask","question":"Which audience?"}';
  assert.deepEqual(parsePlannerDecision(`Here is my decision.\n\n\`\`\`json\n${decision}\n\`\`\`\n`),
    JSON.parse(decision));
});

test('a full brief lists every instruction oldest first, under the rule that the latest wins on a conflict', () => {
  const routed = input();
  routed.instructions = [...routed.instructions].reverse();
  const { text } = renderFullBrief(routed, NOTES);
  assert.equal(section(text, 'TASK'), 'TASK, oldest first; instruction 1 is the goal, and the latest wins where they conflict:\n' +
    '- Instruction 1 (2026-09-19): Produce a reviewed design.\n- Instruction 2 (2026-09-19): Cover the recovery path ' +
    'too.\n- Instruction 3 (2026-09-19): Use only the current scoped source.\n- required operation: workspace_read');
  assert.doesNotMatch(text, /GOAL:|CURRENT INSTRUCTION:/);
});

test('the instructions take at most 32 KiB: the first and the latest stay whole, the rest share what is left', () => {
  const routed = input();
  const at = '2026-09-19T08:00:00.000Z';
  const many = (count: number) => [
    { revision: 1, text: `goal ${'g'.repeat(6_000)}`, createdAt: at },
    ...Array.from({ length: count }, (_, index) =>
      ({ revision: index + 2, text: `middle-${index + 2} ${'m'.repeat(4_000)}`, createdAt: at })),
    { revision: count + 2, text: `latest ${'l'.repeat(6_000)}`, createdAt: at },
  ];
  routed.instructions = many(40);
  const shared = section(renderFullBrief(routed, NOTES).text, 'TASK')!;
  assert.ok(Buffer.byteLength(shared, 'utf8') <= 33 * 1024, String(Buffer.byteLength(shared, 'utf8')));
  assert.ok(shared.includes(`: goal ${'g'.repeat(6_000)}\n`), 'the goal is whole');
  assert.ok(shared.includes(`: latest ${'l'.repeat(6_000)}`), 'the latest is whole');
  const middle = shared.split('\n').filter((line) => line.includes(': middle-'));
  assert.equal(middle.length, 40, 'every instruction between them is listed');
  assert.equal(new Set(middle.map((line) => Buffer.byteLength(line, 'utf8'))).size, 1, 'cut to one length');
  assert.ok(middle.every((line) => line.endsWith('…[truncated]')));

  routed.instructions = many(400);
  const omitted = section(renderFullBrief(routed, NOTES).text, 'TASK')!;
  assert.ok(Buffer.byteLength(omitted, 'utf8') <= 33 * 1024, String(Buffer.byteLength(omitted, 'utf8')));
  const kept = omitted.split('\n').filter((line) => line.includes(': middle-'));
  const first = Number(/middle-(\d+)/.exec(kept[0]!)![1]);
  assert.match(omitted, new RegExp(`\\n- \\(instructions 2 to ${first - 1} omitted to fit\\)\\n`));
  assert.ok(kept.at(-1)!.includes(': middle-401 '), 'the newest are kept');
  assert.ok(omitted.includes(`: goal ${'g'.repeat(6_000)}\n`) && omitted.includes(`: latest ${'l'.repeat(6_000)}`));
});

// The model notes bound the planner instructions at 8,000 characters, and the brief adds no bound of its own: a cut at
// 8 KiB would leave text in a three-byte script at about a third of its length.
test('the planner instructions reach the brief whole within the notes\' own bound', () => {
  const guidance = '指'.repeat(8_000);
  const notes: ModelNotes = { ...NOTES, plannerInstructions: guidance };
  assert.doesNotThrow(() => parse(ModelNotes, structuredClone(notes), 'model notes'), 'within the notes\' own bound');
  const { text } = renderFullBrief(input(), notes);
  assert.ok(text.includes(`\n- ${guidance}\n`), 'the planner instructions are whole');
  assert.doesNotMatch(text, /\[truncated\]/);
});

// A lone instruction takes the whole of the instructions' budget, not a share as if a first and a latest split it, as a
// worker's charter carries it whole.
test('a lone instruction takes the whole of the instructions\' budget', () => {
  const lone = `Reconcile the ledgers. ${'w'.repeat(20_000)}`;
  const { text } = renderFullBrief({ ...input(), instructions: [{ revision: 1, text: lone, createdAt: NOW }] }, NOTES);
  assert.ok(text.includes(`\n\nTASK (2026-09-20): ${lone}\n`), 'the lone instruction is whole');
  assert.doesNotMatch(text, /\[truncated\]/);
  const longer = `Reconcile the ledgers. ${'w'.repeat(40_000)}`;
  const cut = renderFullBrief({ ...input(), instructions: [{ revision: 1, text: longer, createdAt: NOW }] }, NOTES).text
    .split('\n').find((line) => line.startsWith('TASK (2026-09-20): '))!.slice('TASK (2026-09-20): '.length);
  assert.ok(cut.endsWith('…[truncated]') && Buffer.byteLength(cut) > 30 * 1024 && Buffer.byteLength(cut) <= 32 * 1024,
    String(Buffer.byteLength(cut)));
});

// A chat holds the plan its own reply wrote, so a later turn does not echo it back. A plan is the planner's own while
// it is current; it is shown only once a newer instruction made it stale, and only once.
test('a later turn shows the plan once a newer instruction made it stale, and never while it is current', () => {
  const plan = '## Understanding\nA reviewed design of the recovery path.\n## Next\nReview the draft.';
  const routed = { ...input(), plan: { text: plan, instructionRevision: 3 } };
  const full = renderFullBrief(routed, NOTES);
  assert.equal(section(full.text, 'PLAN'), undefined, 'a current plan is not echoed');
  const restated = { ...routed, plan: { text: `${plan}\nThen finish.`, instructionRevision: 3 } };
  assert.doesNotMatch(renderDelta(restated, NOTES, full.snapshot).text, /PLAN|Review the draft\./,
    'nor is the planner\'s own newer plan');

  const next = { ...routed, instructions: [...routed.instructions,
    { revision: 4, text: 'Drop the failover.', createdAt: '2026-09-19T11:00:00.000Z' }] };
  const stale = `PLAN (yours, written before the latest instruction):\n${plan}`;
  assert.equal(section(renderFullBrief(next, NOTES).text, 'PLAN'), stale, 'a new chat is told the plan is stale');
  const told = renderDelta(next, NOTES, full.snapshot);
  assert.equal(section(told.text, 'PLAN'), stale, 'and so is the same chat');
  assert.doesNotMatch(renderDelta(next, NOTES, told.snapshot).text, /PLAN/, 'once');
  // The planner's next plan, for the latest instruction, ends it, and says nothing.
  const rewritten = { ...next, plan: { text: '- recovery path only', instructionRevision: 4 } };
  assert.doesNotMatch(renderDelta(rewritten, NOTES, told.snapshot).text, /PLAN/);
  assert.equal(section(renderFullBrief(input(), NOTES).text, 'PLAN'), undefined, 'nor is a missing plan asked for');
});

test('the full brief keeps only the newest results and refusals', () => {
  const routed = input();
  routed.outcomeContext = Array.from({ length: 100 }, (_, index) => ({ ...routed.outcomeContext[0]!,
    assignmentId: `assignment:${index}`, artifactIds: [] }));
  routed.steps = routed.outcomeContext.map(({ assignmentId }, index) =>
    ({ label: `step-${index + 1}`, assignmentId, artifactIds: [] }));
  routed.refused = Array.from({ length: 100 }, (_, index) => ({ id: `event:${index}`, summary: `refusal-${index}` }));
  const { text } = renderFullBrief(routed, NOTES);
  assert.doesNotMatch(text, /\n- step-1, /);
  assert.match(text, /\n- step-100, /);
  assert.doesNotMatch(text, /refusal-0\n/);
  assert.match(text, /refusal-99/);
  assert.match(text, /omitted 88 results/);
  assert.match(text, /omitted 84 earlier refusals/);
});

// OTHER FILES names the ready files no other section names: a file of a result RESULTS leaves out is one of them.
test('a file of a result too old for RESULTS is named under OTHER FILES', () => {
  const routed = input();
  routed.outcomeContext = Array.from({ length: 13 }, (_, index) => ({ ...routed.outcomeContext[0]!,
    assignmentId: `assignment:${index}`, artifactIds: index === 0 ? ['artifact:one'] : [] }));
  routed.steps = routed.outcomeContext.map(({ assignmentId }, index) =>
    ({ label: `step-${index + 1}`, assignmentId, artifactIds: [] }));
  const { text } = renderFullBrief(routed, NOTES);
  assert.match(section(text, 'RESULTS')!, /^RESULTS:\n- \(omitted 1 results\)\n/);
  assert.equal(section(text, 'OTHER FILES'), 'OTHER FILES:\n- working/result.md');
});

// Each section takes only its share of the brief, and those shares add up past 128 KiB. Whether the turn is too large
// to send is for the turn's composition to measure, so the brief is written whole however long it comes out.
test('a brief whose sections add up past 128 KiB is written whole, in full and as a delta', () => {
  const routed = input();
  routed.instructions = Array.from({ length: 4 }, (_, index) =>
    ({ revision: index + 1, text: `instruction-${index + 1}:${'i'.repeat(9_000)}`, createdAt: NOW }));
  routed.artifacts = [...routed.artifacts, ...Array.from({ length: 64 }, (_, index): ArtifactRef => ({
    artifactId: `artifact:note:${index}`, workspaceId: routed.workspaceId,
    relativePath: `notes/${String(index).padStart(3, '0')}-${'p'.repeat(480)}.md`, revisionHash: 'a'.repeat(64),
    readiness: 'ready', provenance: 'native_write', accessMethod: 'live', sourceTimestamp: NOW }))];
  routed.unavailable = Array.from({ length: 32 }, (_, index) =>
    ({ targetId: `target:gone-${index}`, key: target(`target:gone-${index}`, `provider:g${index}`, 'model:g').key,
      reason: `signed out ${'r'.repeat(900)}`, until: null }));
  routed.refused = Array.from({ length: 16 }, (_, index) => ({ id: `refused-${index}`, summary: 'q'.repeat(1_000) }));
  routed.constraints = Array.from({ length: 64 }, (_, index) => `constraint ${index}: ${'c'.repeat(240)}`);
  routed.jobResults = Array.from({ length: 12 }, (_, index) => ({ id: `job-${index}`, summary: 'j'.repeat(1_000) }));
  const briefs = [
    renderFullBrief(routed, NOTES).text,
    renderDelta(routed, NOTES, { version: 1, sections: {} }).text,
    renderDelta(routed, NOTES, renderFullBrief(input(), NOTES).snapshot).text,
  ];
  for (const text of briefs) {
    assert.ok(Buffer.byteLength(text, 'utf8') > 128 * 1024, String(Buffer.byteLength(text, 'utf8')));
    assert.match(text, /\n- notes\/063-p/, 'the last other file is listed');
    assert.match(text, /\n\nTURNS LEFT: 7, your own turns included(\n\n|$)/);
  }
});

test('the full brief keeps hard-pinned options and sessions ahead of its limits, and current results ahead of prior', () => {
  const routed = input();
  routed.taskConstraints = {
    pinProviders: ['provider:pinned'], pinSurfaces: ['mode:pinned'], pinModels: ['model:pinned'],
    pinEfforts: ['effort:pinned'],
  };
  routed.eligible = Array.from({ length: 40 }, (_, index) => index === 39
    ? { ...target('target:pinned', 'provider:pinned', 'model:pinned', 'mode:pinned'),
        key: { providerId: 'provider:pinned', accountBindingId: 'a', nativeModeId: 'mode:pinned', modelId: 'model:pinned', effortId: 'effort:pinned' } }
    : target(`target:${index}`, `provider:${index}`));
  const continues = ['attach', 'activate_idle_turn'] as const;
  routed.operationSupportByTarget = Object.fromEntries(routed.eligible.map(({ targetId }) => [targetId, [...continues]]));
  routed.activeSessions = routed.eligible.map((resolved, index) => ({
    sessionId: index === 39 ? 'session:pinned' : `session:${index}`, target: resolved, state: 'ready' as const,
  }));
  const prior = routed.outcomeContext[0]!;
  routed.outcomeContext = [
    ...Array.from({ length: 20 }, (_, index) => ({
      ...prior, assignmentId: `assignment:prior:${index}`, relevance: 'prior' as const, artifactIds: [],
    })),
    { ...prior, assignmentId: 'assignment:current', status: 'partial' as const, finding: 'current-result',
      artifactIds: [] },
  ];
  routed.steps = routed.outcomeContext.map(({ assignmentId }, index) =>
    ({ label: `step-${index + 1}`, assignmentId, artifactIds: [] }));
  const { text } = renderFullBrief(routed, NOTES);
  assert.match(text, /\n\nOPTIONS[^\n]*\n- provider:pinned\n {2}mode mode:pinned, takes no file inputs: provider:pinned\/mode:pinned\/model:pinned@effort:pinned\n/,
    'the pinned option comes first');
  assert.match(text, /\n\nSESSIONS[^\n]*\n- \(omitted 8 sessions\)\n- session:pinned: provider:pinned\/mode:pinned\/model:pinned@effort:pinned\n/);
  assert.match(text, /\n- step-21, [^\n]*: partly done; current-result\.\n/);
  assert.match(text, /\n- step-20, [^\n]*, for an earlier instruction: replied\.\n/);
  assert.doesNotMatch(text, /\n- step-1, /, 'the oldest prior result is left out');

  // Pinned to an exact session, the task opens no new chat, so no option is listed; its session still leads.
  routed.taskConstraints = { pinSessionIds: ['session:pinned'] };
  const pinned = renderFullBrief(routed, NOTES).text;
  assert.doesNotMatch(pinned, /\n\nOPTIONS/);
  assert.match(pinned, /\nSESSIONS[^\n]*:\n- \(omitted 8 sessions\)\n- session:pinned: provider:pinned\/mode:pinned\/model:pinned@effort:pinned\n/);
});

// Only the menu says what a mode can do. A task pinned to exact sessions offers no option to open a new chat on, and
// its planner still needs to know what its sessions' options can do before it asks one of them for anything.
test('under an exact-session pin the brief still says what the pinned session\'s option can do, as no send choice', () => {
  const unpinned = input();
  const reviewer = unpinned.eligible[1]!;
  const routed: RouterInput = {
    ...input(),
    taskConstraints: { pinSessionIds: ['session:reviewer'] },
    eligible: [reviewer],
    operationSupportByTarget: {
      'target:reviewer': ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect'],
    },
    activeSessions: [{ sessionId: 'session:reviewer', target: reviewer, state: 'ready' }],
  };
  const { text } = renderFullBrief(routed, NOTES);
  assert.doesNotMatch(text, /\n\nOPTIONS/, 'no option is offered to open a new chat on');
  const described = section(text, 'SESSION OPTIONS');
  assert.ok(described, 'the pinned session\'s option is described');
  assert.match(described, /^[^\n]*a step goes to a session from SESSIONS, never to a name here/);
  assert.match(described, /\n- provider:b\n {2}mode chat, takes no file inputs: provider:b\/chat\/model:b@high \(preferred by the user\)$/);
  assert.doesNotMatch(described, /choose a name/, 'no name here is one to send to');
  // Pinned from outside the task, the session ran none of its steps, so it keeps its id.
  assert.equal(section(text, 'SESSIONS'), 'SESSIONS (continue one by its step):\n- session:reviewer: provider:b/chat/model:b@high');

  // Pinned after its chat saw the options, the task's next brief says no option is left and describes the pinned one.
  const delta = renderDelta(routed, NOTES, renderFullBrief(unpinned, NOTES).snapshot).text;
  assert.match(delta, /\n\nOPTIONS: none\n\n/);
  assert.match(delta,
    /\n\nSESSION OPTIONS \([^\n]*\):\n- provider:b\n {2}mode chat, takes no file inputs: provider:b\/chat\/model:b@high \(preferred by the user\)/);
});

// A session is continued only by the name the brief gives it: a session pinned from outside the task by its id until it
// runs one of the task's steps, which refuses the id, then by its latest step. So a later turn shows SESSIONS again
// whenever a session's name changes, though its option did not, or a chat never shown the new name would lose a turn.
test('a later turn shows SESSIONS again once a session\'s name changes, from its id to its step and to its next step',
  () => {
  const reviewer = input().eligible[1]!;
  const pinned: RouterInput = {
    ...input(),
    taskConstraints: { pinSessionIds: ['session:reviewer'] },
    eligible: [reviewer],
    operationSupportByTarget: {
      'target:reviewer': ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect'],
    },
    activeSessions: [{ sessionId: 'session:reviewer', target: reviewer, state: 'ready' }],
  };
  const full = renderFullBrief(pinned, NOTES);
  assert.equal(section(full.text, 'SESSIONS'),
    'SESSIONS (continue one by its step):\n- session:reviewer: provider:b/chat/model:b@high');
  const ran = (labels: string[]): RouterInput => ({ ...pinned, steps: [...pinned.steps, ...labels.map((label) =>
    ({ label, assignmentId: `assignment:${label}`, sessionId: 'session:reviewer', artifactIds: [] }))] });

  const first = renderDelta(ran(['step-2']), NOTES, full.snapshot);
  assert.equal(section(first.text, 'SESSIONS'),
    'SESSIONS (continue one by its step):\n- step-2: provider:b/chat/model:b@high');
  const second = renderDelta(ran(['step-2', 'step-3']), NOTES, first.snapshot);
  assert.equal(section(second.text, 'SESSIONS'),
    'SESSIONS (continue one by its step):\n- step-3 (also ran step-2): provider:b/chat/model:b@high');
  assert.equal(section(renderDelta(ran(['step-2', 'step-3']), NOTES, second.snapshot).text, 'SESSIONS'), undefined,
    'an unchanged name is not shown again');
});

// The collector names each step's reply on its outcome; the brief supplies the file it names, whatever its id reads.
// No excerpt stands in for a reply: a chat is told which files follow the brief, and a planner that reads the folder
// opens each by its path.
test('a current result\'s reply is carried whole, and its line says where it is, with no excerpt', () => {
  const routed = input();
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, replyArtifactId: 'artifact:one' }];
  const files = plannerTurnFiles(routed, { attached: false });
  assert.deepEqual(files.map(({ artifactId }) => artifactId), ['artifact:one']);
  const line = (attached: boolean) => section(renderFullBrief(routed, NOTES, { files, attached }).text, 'RESULTS');
  assert.equal(line(false), 'RESULTS:\n- step-1, provider:a/coding/model:a@high: replied in working/result.md.');
  assert.equal(line(true), 'RESULTS:\n- step-1, provider:a/coding/model:a@high: replied, attached.');
});

// A saved reply edited after collection is omitted from a chat's carrier. Its recorded path still tells the planner
// which result was left out; the brief must not imply that the old revision is attached.
test('an attached result names its recorded reply path when that reply is not supplied', () => {
  const routed = input();
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, replyArtifactId: 'artifact:one' }];
  const { text, headings } = renderFullBrief(routed, NOTES, { files: [], attached: true });
  assert.equal(section(text, 'RESULTS'),
    'RESULTS:\n- step-1, provider:a/coding/model:a@high: replied in working/result.md (not supplied).');
  assert.deepEqual(headings, {});
  assert.doesNotMatch(section(text, 'RESULTS')!, /attached/);
});

// A reply file found missing at startup, or replaced by a newer revision, is no ready file: the turn's send would
// refuse it as a carried input, so the brief neither carries it nor names it, and the turn goes ahead.
test('a current result\'s reply whose file is superseded or found missing is not carried, and its line says only ' +
  'that the step replied', () => {
  for (const readiness of ['superseded', 'unavailable'] as const) {
    const routed = input();
    routed.outcomeContext = [{ ...routed.outcomeContext[0]!, replyArtifactId: 'artifact:one' }];
    routed.artifacts = [{ ...routed.artifacts[0]!, readiness }];
    const files = plannerTurnFiles(routed, { attached: true });
    assert.deepEqual(files, [], `a ${readiness} reply file is not carried`);
    const { text } = renderFullBrief(routed, NOTES, { files, attached: true });
    assert.equal(section(text, 'RESULTS'), 'RESULTS:\n- step-1, provider:a/coding/model:a@high: replied.');
  }
});

// A finish delivers a reply the provider marked incomplete, beside any later reply of its session (the finish's
// executor), so the format says so, in the words RESULTS gives such a step: told only that a finish delivers each
// session's latest reply, a planner could take an earlier partly done reply for one the finish leaves out, and re-type
// it into its answer.
test('the format says a finish delivers each partly done reply, as RESULTS names a step whose reply was cut off', () => {
  const routed = input();
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, status: 'partial',
    finding: 'The native response offers Continue; its reply may be incomplete.' }];
  const { text } = renderFullBrief(routed, NOTES);
  assert.match(section(text, 'RESULTS') ?? '', /: partly done; The native response offers Continue/);
  const answer = text.split('\n').find((line) => line.startsWith('- answer (finish'));
  assert.match(answer ?? '', /\bThe finish delivers\b[^;]*\blatest reply\b[^;]*\beach partly done reply\b[^;]*\bwhole\b/,
    `the format's finish clause names the partly done replies it delivers: ${answer}`);
});

// The planner does none of the task's work itself (owner, 2026-11-15): every part of a task, however small, goes to a
// native session. A brief that offered the finish answer as "the answer itself when no step has a result" invited a
// planner to answer a small task in its own reply; the format calls the answer only a summary.
test('the brief tells the planner to do none of the work itself, and offers no way to answer the task in its reply', () => {
  const { text } = renderFullBrief(input(), NOTES);
  assert.match(text, /^ROLE\nCoordinate the task: send, ask, wait or finish\. Native AI sessions do all substantive work, including final synthesis\./);
  const answer = text.split('\n').find((line) => line.startsWith('- answer (finish'));
  assert.match(answer ?? '', /a short delivery summary.*never the task's work itself/, `${answer}`);
  assert.doesNotMatch(text, /the answer itself|answer directly|You answer only in your reply/);
});

test('a missing-receipt outcome does not order the planner to repeat substantive work', () => {
  const routed = input();
  // The outcome's finding, that no receipt was observed, is shown as it is; the brief adds no order to repeat the step.
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, status: 'partial',
    finding: 'Native reply is available; no attributable native outcome receipt was observed.' }];
  const { text } = renderFullBrief(routed, NOTES);
  assert.ok(text.includes(': partly done; Native reply is available; no attributable native ' +
    'outcome receipt was observed; wrote working/result.md.'),
    'the outcome\'s limitation is still visible');
  assert.doesNotMatch(text, /ask the same session to repeat|repeat its answer with the receipt|never to drop extra text/);
});

// Lifecycle tokens such as "candidate_ready", or a stand-in such as "Native reply is saved in the report file.", would
// give a planner a second account of the step's result beside its reply, which it could take as the check that decided
// its answer. A step's line says what happened: its step and option, how it ended when it did not simply reply, and the
// files it wrote.
test('a result line says what the step did, with no lifecycle token, assignment id or stand-in for its reply', () => {
  const routed = input();
  const reply: ArtifactRef = { ...routed.artifacts[0]! as ArtifactRef, artifactId: 'artifact:reply',
    relativePath: 'working/step-1.md', revisionHash: 'c'.repeat(64) };
  routed.artifacts = [...routed.artifacts, reply];
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, artifactIds: ['artifact:reply', 'artifact:one'],
    replyArtifactId: 'artifact:reply' }];
  const files = plannerTurnFiles(routed, { attached: true });
  const line = (text: string) => text.split('\n').find((candidate) => candidate.startsWith('- step-1, '))!;
  assert.equal(line(renderFullBrief(routed, NOTES, { files, attached: true }).text),
    '- step-1, provider:a/coding/model:a@high: replied and wrote working/result.md, both attached.');
  assert.equal(line(renderFullBrief(routed, NOTES, { files: files.slice(0, 1), attached: true }).text),
    '- step-1, provider:a/coding/model:a@high: replied and wrote working/result.md; the reply is attached.');
  assert.equal(line(renderFullBrief(routed, NOTES, { files: [], attached: true }).text),
    '- step-1, provider:a/coding/model:a@high: replied in working/step-1.md (not supplied) and wrote working/result.md.',
    'a file the turn does not carry is named');
  for (const text of [renderFullBrief(routed, NOTES, { files, attached: true }).text, renderFullBrief(routed, NOTES).text]) {
    assert.doesNotMatch(line(text), /candidate_ready|current|revision|assignment:builder|saved in the report file|session/);
  }

  // A step that did not reply says how it ended and its failure class, then why.
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, status: 'blocked', artifactIds: [], replyArtifactId: undefined,
    failureClassification: 'authentication', finding: 'Claude Code asked for a sign-in before it ran.' }];
  assert.equal(line(renderFullBrief(routed, NOTES).text), '- step-1, provider:a/coding/model:a@high: blocked, failure ' +
    'class authentication; Claude Code asked for a sign-in before it ran.');
  // A step sent for an earlier instruction says so.
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, relevance: 'prior' }];
  assert.match(line(renderFullBrief(routed, NOTES).text),
    /^- step-1, provider:a\/coding\/model:a@high, for an earlier instruction: blocked/);
});

// A step that wrote two files beside its reply, all three attached: its line says every one is attached.
test('a result line says all of a step\'s files are attached when the turn carries its reply and every file it wrote',
  () => {
  const routed = input();
  const file = (artifactId: string, relativePath: string): ArtifactRef =>
    ({ ...routed.artifacts[0]! as ArtifactRef, artifactId, relativePath });
  routed.artifacts = [file('artifact:reply', 'working/step-1.md'), file('artifact:one', 'working/out/a.md'),
    file('artifact:two', 'working/out/b.md')];
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, artifactIds: ['artifact:reply', 'artifact:one', 'artifact:two'],
    replyArtifactId: 'artifact:reply' }];
  const files = plannerTurnFiles(routed, { attached: true });
  assert.equal(section(renderFullBrief(routed, NOTES, { files, attached: true }).text, 'RESULTS'),
    'RESULTS:\n- step-1, provider:a/coding/model:a@high: replied and wrote working/out/a.md and working/out/b.md, all ' +
    'attached.');
});

// Scanning the task's artifacts once for every carried file and every file a step wrote would grow with the square of
// the files a task holds, so a render reads each artifact a bounded number of times.
test('a brief render reads each of the task\'s artifacts a bounded number of times, however many steps wrote files', () => {
  const routed = input();
  const outcome = routed.outcomeContext[0]!;
  const artifacts: ArtifactRef[] = [];
  routed.outcomeContext = Array.from({ length: 10 }, (_, step) => {
    const files = Array.from({ length: 256 }, (_, index) => ({ ...routed.artifacts[0]! as ArtifactRef,
      artifactId: `artifact:${step}:${index}`, relativePath: `out-${step}/file-${index}.txt` }));
    artifacts.push(...files);
    return { ...outcome, assignmentId: `assignment:${step}`, artifactIds: files.map(({ artifactId }) => artifactId) };
  });
  routed.steps = routed.outcomeContext.map(({ assignmentId }, step) => ({ ...routed.steps[0]!, label: `step-${step + 1}`,
    assignmentId, sessionId: `session:${step}` }));
  let reads = 0;
  routed.artifacts = new Proxy(artifacts, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
    return Reflect.get(target, key, receiver);
  } });
  const files = plannerTurnFiles(routed, { attached: true }).slice(-32);
  reads = 0;
  renderFullBrief(routed, NOTES, { files, attached: true });
  assert.ok(reads <= 10 * artifacts.length, `${reads} reads of ${artifacts.length} artifacts`);
});

// The retry bound's count is the bound's own: it refuses a send once the count reaches it, and its refusal says the
// count. A step that did not reply says only how it ended, in plain words, with its failure class; a step that replied
// says none of these.
test('a step that did not reply says only its state and failure class, and no count of sends', () => {
  const routed = input();
  const line = () => renderFullBrief(routed, NOTES).text.split('\n').find((text) => text.startsWith('- step-1, '))!;
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, status: 'blocked', artifactIds: [],
    failureClassification: 'native_turn_failed', finding: 'The native turn failed.' }];
  assert.equal(line(), '- step-1, provider:a/coding/model:a@high: blocked, failure class native_turn_failed; ' +
    'The native turn failed.');
  routed.outcomeContext = [{ ...routed.outcomeContext[0]!, status: 'candidate_ready', failureClassification: undefined }];
  assert.doesNotMatch(line(), /blocked|failure class|was sent/, 'a step that replied says none of them');
});

test('a later turn after an unchanged one says only the turns left, under the format reminder', () => {
  const full = renderFullBrief(input(), NOTES);
  const delta = renderDelta(input(), NOTES, full.snapshot);
  assert.equal(delta.text, "UPDATE since your last brief. Reply as before: one pretty-printed JSON object in one ```json code block.\n\nUse supplied inputs; delegate shell commands and file edits.\n\nDELIVERY\nBefore finish, judge from the steps' replies, not your own reading, whether the requested deliverable is ready; a doubt a step can settle is a next step. If results are only parts of one deliverable, send a native worker to integrate them with all relevant inputs and the required output form (its path as save_as, or in its text for a mode that works in the folder), unless a result already meets the goal or the user asks for separate outputs. Finish once the deliverable is ready; report as limitations every doubt no step settled.\nDeliverables go in the task's working folder, the folder's top, as ordinary files; paths are from the workspace root. Only a mode that works in the folder writes a deliverable (named path, no save_as); other replies reach it by save_as or a finish naming them.\n\nTURNS LEFT: 7, your own turns included");
  assert.deepEqual(delta.snapshot, full.snapshot, 'nothing new was shown');
});

// A full brief leaves an empty section out rather than showing "UNAVAILABLE NOW: none", "UNDER WAY: none" or a USAGE
// section saying only that usage is unknown for every option. A later turn shows a section whole once it changed, which
// withdraws an item it no longer lists, and says it is none once when the chat was last shown items in it.
test('an empty section is left out, and said to be none once after the chat was shown items in it', () => {
  const quiet: RouterInput = {
    ...input(), unavailable: [], waitableDependencies: [],
    targetContextById: {
      'target:worker': { reachesWorkspace: true, allowance: 'unknown' },
      'target:reviewer': { reachesWorkspace: false, allowance: 'unknown' },
    },
  };
  const empty = /UNAVAILABLE NOW|UNDER WAY|USAGE/;
  const full = renderFullBrief(quiet, NOTES);
  assert.doesNotMatch(full.text, empty);
  assert.doesNotMatch(renderDelta(quiet, NOTES, full.snapshot).text, empty, 'nor does a delta to a chat shown none');

  const busy = renderFullBrief(input(), NOTES);
  const cleared = renderDelta(quiet, NOTES, busy.snapshot);
  for (const title of ['UNAVAILABLE NOW', 'USAGE', 'UNDER WAY']) {
    assert.equal(cleared.text.split(`\n\n${title}: none\n\n`).length - 1, 1, `${title}:\n${cleared.text}`);
  }
  assert.doesNotMatch(renderDelta(quiet, NOTES, cleared.snapshot).text, empty, 'none is said once');

  const replaced = renderDelta({ ...input(), unavailable: [{
    targetId: 'target:other', key: target('target:other', 'provider:d', 'model:d').key, reason: 'reported exhausted',
    until: null,
  }] }, NOTES, busy.snapshot).text;
  assert.equal(section(replaced, 'UNAVAILABLE NOW'),
    'UNAVAILABLE NOW (out of usage):\n- provider:d/coding/model:d@high: reported exhausted; no known end');
  assert.doesNotMatch(replaced, /provider:c\/coding\/model:c@high:/, 'the section shown whole withdraws the option');
});

test('a later turn shows each changed section whole and only the new results and refusals, and advances the snapshot',
  () => {
  const full = renderFullBrief(input(), NOTES);
  const next = input();
  next.instructions = [...next.instructions,
    { revision: 4, text: 'Now also cover the failover.', createdAt: '2026-09-19T11:00:00.000Z' }];
  next.activeSessions = [];
  next.refused = [...next.refused!, { id: 'event:two', summary: 'the user declined step-2, so it was not sent' }];
  next.outcomeContext = [...next.outcomeContext, {
    ...next.outcomeContext[0]!, assignmentId: 'assignment:review', status: 'partial', finding: 'Two issues found.',
    artifactIds: [],
  }];
  next.steps = [...next.steps, { label: 'step-2', assignmentId: 'assignment:review', artifactIds: [] }];
  const notes: ModelNotes = { ...NOTES, plannerInstructions: 'Prefer the CLI for code.' };
  const delta = renderDelta(next, notes, full.snapshot);
  // A new instruction shows TASK whole, its rule with it.
  assert.equal(section(delta.text, 'TASK'), 'TASK, oldest first; instruction 1 is the goal, and the latest wins where they conflict:\n' +
    '- Instruction 1 (2026-09-19): Produce a reviewed design.\n- Instruction 2 (2026-09-19): Cover the recovery path ' +
    'too.\n- Instruction 3 (2026-09-19): Use only the current scoped source.\n- Instruction 4 (2026-09-19): Now also ' +
    'cover the failover.\n- required operation: workspace_read');
  assert.equal(section(delta.text, 'REFUSED'), 'REFUSED:\n- the user declined step-2, so it was not sent');
  assert.equal(section(delta.text, 'RESULTS'),
    'RESULTS:\n- step-2, provider:a/coding/model:a@high: partly done; Two issues found.');
  assert.match(delta.text, /\n\nSESSIONS: none\n\n/);
  assert.equal(section(delta.text, 'PLANNER INSTRUCTIONS'),
    'PLANNER INSTRUCTIONS (the user\'s standing guidance for planning):\n- Prefer the CLI for code.');
  assert.doesNotMatch(delta.text, /OPTIONS/, 'unchanged options and their notes are not repeated');

  const after = renderDelta(next, notes, delta.snapshot);
  assert.doesNotMatch(after.text, /declined|step-2|Prefer the CLI/, 'a shown item is not shown again');

  // A refusal leaves REFUSED once it is handled, which tells the planner nothing.
  const handled = renderDelta({ ...next, refused: [] }, notes, after.snapshot);
  assert.doesNotMatch(handled.text, /REFUSED|declined/);
});

test('a changed vendor note sends OPTIONS again whole in a later turn; a changed model note does not', () => {
  const full = renderFullBrief(input(), NOTES);
  const model: ModelNotes = { ...NOTES, models: [{ ...NOTES.models[0]!, weaknesses: 'now slower' }] };
  assert.doesNotMatch(renderDelta(input(), model, full.snapshot).text, /\nOPTIONS/, 'a model\'s note is the profiles\'');
  const notes: ModelNotes = { ...NOTES, vendors: [{ ...NOTES.vendors[0]!, weaknesses: 'now slower' }] };
  const delta = renderDelta(input(), notes, full.snapshot);
  assert.match(optionsOf(delta.text),
    /^\n\nOPTIONS \([^\n]*\):\n- provider:b\n[^\n]*\n- provider:a: strengths: [^\n]*\| weaknesses: now slower \(/);
  assert.equal(optionsOf(delta.text).split('\n').filter((line) => line.startsWith('  mode ')).length, 2,
    'the section is shown whole');
});

// The guard checks every decision before it runs, and its refusal reaches the router: the next brief shows why the
// decision was refused and not executed. So a rule the guard or parser enforces is taught by that refusal and is not
// restated, and the brief states only what no refusal can teach: that refusals teach, and what a session sees. Nor may
// it forbid what the guard accepts, which would steer the router away from a decision that runs.
test('the brief states what a refusal cannot teach and never forbids what the guard accepts', () => {
  const brief = (routed: RouterInput) => renderFullBrief(routed, NOTES).text;
  const refusal = (routed: RouterInput, decision: ReturnType<typeof parallelDecision>) =>
    validateFrontier(decision.actions, routed).reason ?? '';
  /** Each rule the guard or parser enforces: its refusal's reason, and how the brief would restate it. */
  const taught: { routed: RouterInput; reason: string; rule: RegExp; restated: RegExp }[] = [];

  const required = routerInput();
  required.artifacts = [...required.artifacts, { ...required.artifacts[0]!, artifactId: 'artifact:required',
    relativePath: 'inputs/required.md' }];
  required.taskConstraints = { requiredArtifactIds: ['artifact:required'] };
  taught.push({ routed: required, reason: refusal(required, parallelDecision()),
    rule: /required file is missing: inputs\/required\.md$/, restated: /must include each required (?:artifact|file)/i });

  for (const { routed, reason, rule, restated } of taught) {
    assert.match(reason, rule, 'the guard or parser refuses the decision, saying why');
    const refused = { ...routed, refused: [{ id: 'event:refused',
      summary: `your last decision was refused and not executed: ${reason}` }] };
    assert.ok(renderDelta(refused, NOTES, renderFullBrief(routed, NOTES).snapshot).text.includes(reason),
      `the next brief says why: ${reason}`);
    assert.doesNotMatch(brief(routed), restated, `the brief leaves "${reason}" to its refusal`);
  }

  // What no refusal teaches: that refusals teach, and what a new session and steps sent together see.
  const full = brief(input());
  assert.match(full, /The harness checks each decision; refusals do not run, and your next brief says why\./);
  // Capacity refuses nothing: a step waits for a free turn, so the brief neither counts free turns nor names capacity
  // among the checks that refuse.
  assert.doesNotMatch(full, /native turns free now|and capacity before it runs/);
  assert.match(full, /A new session sees only your step and the files in its inputs, never this chat or the user's instructions/);
  assert.match(full, /Each step is typed as is into the chosen product's own chat/);
  assert.match(full, /parallel steps see no sibling work/);
});

// A planner's own turn spends one of the task's turns as a worker turn does, so TURNS LEFT says so. The new assignments
// a task may still make are the harness's to count where each is recorded.
test('TURNS LEFT says the planner\'s own turns spend task turns, and no count of new assignments is shown', () => {
  const turns = (availableTaskTurns: number | undefined) =>
    section(renderFullBrief({ ...input(), capacityNow: { now: NOW, availableTaskTurns } }, NOTES).text, 'TURNS LEFT');
  assert.equal(turns(7), 'TURNS LEFT: 7, your own turns included');
  assert.equal(turns(undefined), 'TURNS LEFT: unknown, your own turns included');
  assert.doesNotMatch(renderFullBrief(input(), NOTES).text, /new assignments/);
});

test('independent planning starts from the user request and facts without anchoring on another draft', () => {
  const { text } = renderFullBrief(input(), NOTES);
  assert.match(text, /independent plan.*fresh session/);
  assert.match(text, /original request and necessary background facts/);
  assert.match(text, /leave out your draft, preferred answer and earlier proposals/);
  assert.ok(text.includes(INSTRUCTIONS[0]!.text), 'the original task still reaches the planner');
});

test('the planner contract is concise and groups role, choices, delivery and reply instructions', () => {
  const { text } = renderFullBrief(input(), NOTES);
  const contract = text.split('\n\nTASK')[0]!;
  assert.match(contract, /^ROLE\n/);
  assert.match(contract, /Use supplied inputs; delegate shell commands and file edits/);
  assert.match(contract, /\n\nCHOOSING\n/);
  assert.match(contract, /\n\nWRITING A STEP\n/);
  assert.match(contract, /\n\nDELIVERY\n/);
  assert.match(contract, /\n\nREPLY\nOne JSON object/);
  // 3300 bytes until the 2026-11-28 lines on who reads a step, which the owner chose ("Step alone"); 3600 until the
  // 2026-12-01 lines on the folder deliverables go in and save_as (the owner's ruling on the hidden folder); 3900 until
  // the 2026-12-02 lines on paths from the workspace root, save_as only for a reply that is the deliverable, and a
  // finish's final files (the owner's ruling on the house folder); 4050 until the 2026-12-04 line asking for a step as
  // short labelled lines that retell no input (the owner: "Yes, trim it"); 4150 until the same day's regrouping under
  // one heading each for role, choosing, writing a step, delivery and reply, each said once (the owner: "Both"); 4000
  // until the 2026-12-06 lines asking a step's reply for a report against its criteria and sending a doubtful result to
  // review, never the planner's own (the owner: "Yes, make them").
  assert.ok(Buffer.byteLength(contract) <= 4350, `contract is ${Buffer.byteLength(contract)} bytes`);
});

test('parallel parts of one requested deliverable prompt native integration before finish, including later turns', () => {
  const routed = input();
  routed.instructions = [{ revision: 1, text: 'Deliver one integrated comparison report.' }];
  const first = renderFullBrief(routed, NOTES);
  const next = { ...routed, steps: [...routed.steps, { label: 'step-2', assignmentId: 'assignment:second', artifactIds: [] }], outcomeContext: [...routed.outcomeContext!, {
    ...routed.outcomeContext![0]!, assignmentId: 'assignment:second', finding: 'Second branch is ready.',
  }] };
  for (const text of [first.text, renderDelta(next, NOTES, first.snapshot).text]) {
    assert.match(text, /Use supplied inputs; delegate shell commands and file edits/);
    assert.match(text, /parts of one deliverable/);
    assert.match(text, /send a native worker to integrate them/);
    assert.match(text, /all relevant inputs and the required output form \(its path as save_as/);
    assert.match(text, /already meets the goal|requests separate outputs/);
    assert.match(text, /Finish once the deliverable is ready; report as limitations every doubt no step settled\./, 'every turn says when to finish');
  }
  const format = first.text.slice(first.text.indexOf('Examples:'));
  assert.match(format, /"inputs": \["#1", "#2"\]/, 'the example joins both parallel branches');
});

// A step's text carries an output path only for a mode that works in the folder; the reply's path is the step's
// save_as field, which the REPLY example shows beside instruction.
test("a step's reply path is its save_as field, not a labelled line of its instruction", () => {
  const { text } = renderFullBrief(input(), NOTES);
  const writing = text.split('\n').find((line) => line.startsWith('Make it self-contained'))!;
  assert.doesNotMatch(writing, /output form\/path/, 'the labelled lines ask for no path of their own');
  assert.match(writing, /output form, and a path only for a mode that works in the folder/);
  const format = text.slice(text.indexOf('Examples:'));
  assert.match(format, /"instruction": "Integrate A and B into final report", "inputs": \["#1", "#2"\], "save_as": "<path>"/);
  for (const turn of [text, renderDelta(input(), NOTES, renderFullBrief(input(), NOTES).snapshot).text]) {
    const delivery = turn.split('\n').find((line) => line.startsWith('Before finish'))!;
    assert.doesNotMatch(delivery, /output form\/path/, 'every turn names the integrating step\'s path as its save_as');
    assert.match(delivery, /the required output form \(its path as save_as, or in its text for a mode that works in the folder\)/);
  }
});

test('delegation stays bounded and small related fixes stay together', () => {
  const { text } = renderFullBrief(input(), NOTES);
  assert.match(text, /Group small related fixes in one step/);
  assert.match(text, /scope, interfaces, acceptance criteria/);
  assert.match(text, /Never retell an input or say where the reply goes/);
  assert.match(text, /handoff and verification cost/);
  assert.match(text, /Native AI sessions do all substantive work/, 'substantive work stays in native sessions');
});

test('review guidance has a default budget and asks for evidence without adding a finish gate', () => {
  const { text } = renderFullBrief(input(), NOTES);
  assert.match(text, /At most two review rounds per candidate unless the user asks for more/);
  assert.match(text, /concrete issues, their consequences and evidence/);
  assert.match(text, /audience, user goal and current interface/);
  assert.match(text, /promises checked against actual behavior/);
  assert.equal(parsePlannerDecision('{"kind":"finish","answer":"The requested work is ready."}').kind, 'finish');
});

test('the brief states the retry bound, which a harness ask enforces', () => {
  const { text } = renderFullBrief(input(), NOTES);
  assert.ok(text.includes('asks the user after 2 sends to one option on this instruction without a successful reply.'));
});
