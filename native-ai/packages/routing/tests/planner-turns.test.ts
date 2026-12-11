// The planner's turns as a chat and a planner that reads the folder receive them, whole, on a representative state:
// one instruction, three options with notes, README.md as the user's one file, then one Claude Code step that replied
// and wrote answers.md. A turn gives the planner only what it decides with, each file once, and nothing the harness
// owns. Ids and paths are synthetic, and a session is named by the step it ran.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { formatTurnRequest } from '@native-ai/endpoint';
import {
  datedInstructions, MODEL_PROFILES_PATH, sha256, type ModelNotes, type ReadyFileArtifactRef, type ResolvedTarget,
} from '@native-ai/shared';
import { presentSource } from '@native-ai/workspace';

import {
  modelProfiles, plannerReplySchema, renderDelta, renderFullBrief, resolveStep, type RouterBrief, type RouterInput,
} from '../src/index.ts';

type TargetContext = NonNullable<RouterInput['targetContextById']>[string];

const DAY = '2026-11-04';

function target(targetId: string, providerId: string, nativeModeId: string, modelId: string): ResolvedTarget {
  return {
    targetId, surfaceId: targetId,
    key: { providerId, accountBindingId: `account:${providerId}`, nativeModeId, modelId, effortId: 'provider_default' },
  };
}
const HAIKU = target('official_client:anthropic/coding_agent/haiku', 'anthropic', 'coding_agent', 'haiku');
const DEEP_RESEARCH = target('browser:openai/deep_research', 'openai', 'deep_research', 'provider_default');
const DEEPSEEK = target('browser:deepseek/chat', 'deepseek', 'chat', 'provider_default');
const CHAT_OPERATIONS = ['create', 'attach', 'submit', 'observe', 'collect', 'workspace_read'] as const;

const state = { updatedAt: `${DAY}T00:00:00.000Z`, locked: false, origin: 'seed' as const };
const NOTES: ModelNotes = {
  version: 3, plannerInstructions: '', plans: {},
  modes: [
    {
      modeKind: 'coding_agent', strengths: "Runs shell commands, searches the web and fetches pages in its own turn, " +
        "each under auto mode's approval", ...state,
    },
    {
      modeKind: 'deep_research', strengths: 'Multi-step questions that combine and compare many sources, with ' +
        'citations', weaknesses: 'Slower than a chat for a quick lookup', ...state,
    },
  ],
  vendors: [{ providerId: 'deepseek', strengths: '1M-token context on every official service', ...state }],
  models: [{ providerId: 'anthropic', modelId: 'haiku', strengths: 'Simple tasks, fast and efficient', ...state }],
};

const README_TEXT = [
  '# Debt and growth',
  '',
  'For a reading group I want to know two things about Reinhart & Rogoff, "Growth in a Time of Debt" (AER Papers &',
  'Proceedings, 2010): whether its headline table (average real GDP growth by public-debt band, advanced economies) can',
  'be reproduced from public data, and whether later work disputed it.',
  '',
  'Anything computed should be reproducible from files in this folder.',
  '',
].join('\n');
const REPLY_TEXT = '(the reply, verbatim)\n';
const ANSWERS_TEXT = '(the file, verbatim)\n';

const TASK_FOLDER = '.native-ai/tasks/2026-11-04-7d4b3b82';
function file(
  artifactId: string, relativePath: string, text: string, extra: Partial<ReadyFileArtifactRef> = {},
): ReadyFileArtifactRef {
  return {
    artifactId, workspaceId: 'workspace:recorded', relativePath, revisionHash: sha256(text), readiness: 'ready',
    provenance: 'native_write', accessMethod: 'controller', sourceTimestamp: `${DAY}T21:45:50.000Z`, ...extra,
  };
}
const README = file('artifact:user:readme', 'README.md', README_TEXT, { provenance: 'user_supplied' });
const REPLY = file('artifact:attempt-1:reply', `${TASK_FOLDER}/step-1-5c2fef7b.md`, REPLY_TEXT,
  { provenance: 'native_export_to_local', producerAttemptId: 'attempt-1' });
const ANSWERS = file('artifact:attempt-1:answers', `${TASK_FOLDER}/output-73ca673c/answers.md`, ANSWERS_TEXT,
  { producerAttemptId: 'attempt-1' });
const TEXTS = new Map([[README.artifactId, README_TEXT], [REPLY.artifactId, REPLY_TEXT], [ANSWERS.artifactId, ANSWERS_TEXT]]);

/** The task's folder list, as the router writes it for a chat planner from the folder's top. */
const LIST_TEXT = [
  '# The top of this task\'s folder',
  '',
  'What the folder holds at its top, a folder marked with a trailing /. A step is handed any file in the folder, inside ' +
    'a folder too, by naming its path in its inputs.',
  '',
  '- README.md',
  '',
].join('\n');
const LIST = file('artifact:user:folder-list', `${TASK_FOLDER}/folder-files.md`, LIST_TEXT, { provenance: 'user_supplied' });
TEXTS.set(LIST.artifactId, LIST_TEXT);

/** The task as its planner's first turn finds it: nothing sent yet. */
function firstInput(): RouterInput {
  return {
    workspaceId: 'workspace:recorded',
    instructions: [{ revision: 1, text: 'Read README.md and answer both questions in it.', createdAt: `${DAY}T21:44:23.170Z` }],
    eligible: [HAIKU, DEEP_RESEARCH, DEEPSEEK],
    operationSupportByTarget: {
      [HAIKU.targetId]: [...CHAT_OPERATIONS, 'workspace_write', 'activate_idle_turn'],
      [DEEP_RESEARCH.targetId]: [...CHAT_OPERATIONS],
      [DEEPSEEK.targetId]: [...CHAT_OPERATIONS, 'activate_idle_turn'],
    },
    targetContextById: {
      [HAIKU.targetId]: { reachesWorkspace: true, maturity: 'experimental', allowance: 'unknown', modeKind: 'coding_agent' },
      [DEEP_RESEARCH.targetId]: {
        reachesWorkspace: false, nativeExport: 'pdf', allowance: 'unknown', modeKind: 'deep_research',
      },
      [DEEPSEEK.targetId]: { reachesWorkspace: false, allowance: 'unknown', modeKind: 'chat' },
    },
    activeSessions: [], steps: [], outcomeContext: [], artifacts: [],
    folderListFile: LIST.relativePath,
    planningPreferences: {
      maxConcurrentWorkers: 2, planner: null, preferredTargetIds: [], excludedTargetIds: [], maxNativeTurns: 20,
      allowance: { reservePercent: 10, unknownBehavior: 'allow_with_local_budget' },
    },
    preferExistingSession: true,
    capacityNow: { now: `${DAY}T21:44:24.000Z`, availableTaskTurns: 13 },
  };
}

/** The task once its one Claude Code step replied and wrote answers.md, under the plan the planner wrote for it. */
function laterInput(): RouterInput {
  return {
    ...firstInput(),
    plan: { instructionRevision: 1, text: '- Read README.md and answer both questions\n- Deliver the answers' },
    activeSessions: [{ sessionId: 'session:haiku', target: HAIKU, state: 'ready' }],
    steps: [{
      label: 'step-1', assignmentId: 'assignment-1', sessionId: 'session:haiku',
      artifactIds: [REPLY.artifactId, ANSWERS.artifactId],
    }],
    outcomeContext: [{
      assignmentId: 'assignment-1', status: 'candidate_ready', finding: 'Native reply excerpt: (the reply',
      relevance: 'current', producerTarget: HAIKU,
      artifactIds: [REPLY.artifactId, ANSWERS.artifactId], replyArtifactId: REPLY.artifactId,
    }],
    artifacts: [REPLY, ANSWERS, README],
    capacityNow: { now: `${DAY}T21:45:53.000Z`, availableTaskTurns: 11 },
  };
}

/** The model profiles the router writes as the folder's one profile file and carries after the user's files. */
const PROFILES_TEXT = modelProfiles(firstInput().eligible.map((option) =>
  ({ ...option, modeKind: firstInput().targetContextById?.[option.targetId]?.modeKind })), NOTES);
const PROFILES = file('artifact:user:profiles', MODEL_PROFILES_PATH, PROFILES_TEXT,
  { provenance: 'user_supplied' });
TEXTS.set(PROFILES.artifactId, PROFILES_TEXT);

/**
 * The turn a chat planner receives: the brief, then the list of the files attached to it under the headings the brief
 * gives them, as the snapshot transport presents a router turn's files, leaving out each file the chat already
 * `received`; and each attached file, by the name it is attached under, with its text.
 */
async function chatTurn(
  brief: RouterBrief, files: readonly ReadyFileArtifactRef[], received: readonly ReadyFileArtifactRef[] = [],
): Promise<{ text: string; attached: [string, string][] }> {
  const root = await mkdtemp(join(tmpdir(), 'planner-turns-'));
  try {
    for (const carried of files) {
      await mkdir(dirname(join(root, carried.relativePath)), { recursive: true });
      await writeFile(join(root, carried.relativePath), TEXTS.get(carried.artifactId)!);
    }
    const { text, attachments } = await presentSource({
      tier: 'snapshot', workspaceDir: root, body: brief.text, headings: brief.headings,
      artifacts: files.map((carried) => ({ ...carried, sourceRoot: root })),
      received: new Set(received.map(({ artifactId, revisionHash }) => `${artifactId}@${revisionHash}`)),
    });
    return { text, attached: attachments.map(({ name, text: file }) => [name, file]) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * The turn a planner that reads the folder receives: the brief as its official client is handed it, with the files the
 * turn pins, which it opens in the folder by the paths the brief names.
 */
function folderTurn(brief: RouterBrief, files: readonly ReadyFileArtifactRef[]): string {
  return formatTurnRequest({
    version: 1, requestKind: 'router', attemptId: 'attempt-router', taskId: 'task:recorded', assignmentId: 'routing:run-1',
    agentFolder: '.', taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d', objective: brief.text, inputArtifactIds: files.map(({ artifactId }) => artifactId),
    inputArtifactRevisions: Object.fromEntries(files.map(({ artifactId, revisionHash }) => [artifactId, revisionHash])),
    inputHeadings: brief.headings,
  }, files, 'official_client', '/workspace');
}

const FIRST_TURN = [
  "ROLE",
  "Coordinate the task: send, ask, wait or finish. Native AI sessions do all substantive work, including final synthesis.",
  "Use supplied inputs; delegate shell commands and file edits.",
  "Your no-write limit is yours alone; workers use offered writes or return their deliverable in replies.",
  "",
  "CHOOSING",
  "- Prefer one direct step for simple work. Group small related fixes in one step; split further only when worth handoff and verification cost.",
  "- Choose mode, then vendor, then model using the profiles, not brand. Scale effort to difficulty, risk and each subscription's allowance.",
  "- Run steps together only when independent and worth their usage.",
  "- For an independent plan, use a fresh session with the original request and necessary background facts; leave out your draft, preferred answer and earlier proposals.",
  "- When a result might be wrong, ask a different product to review it for concrete issues, their consequences and evidence; speculative improvements are suggestions. At most two review rounds per candidate unless the user asks for more.",
  "- Do not repeat completed work. Ask the user only for a sign-in, decision or missing fact no session can supply.",
  "",
  "WRITING A STEP",
  "A new session sees only your step and the files in its inputs, never this chat or the user's instructions. Continued sessions keep their history; parallel steps see no sibling work.",
  "Each step is typed as is into the chosen product's own chat, on the chosen model (with no model listed, the product's own choice). Write the request itself, never how to reach, open or set up the product.",
  "Make it self-contained, as short labelled lines: goal, scope, interfaces, acceptance criteria, output form, and a path only for a mode that works in the folder. Never retell an input or say where the reply goes; the harness sends both.",
  "For copy or interaction advice, give the audience, user goal and current interface, and have promises checked against actual behavior.",
  "",
  "DELIVERY",
  "Before finish, judge from the steps' replies, not your own reading, whether the requested deliverable is ready; a doubt a step can settle is a next step. If results are only parts of one deliverable, send a native worker to integrate them with all relevant inputs and the required output form (its path as save_as, or in its text for a mode that works in the folder), unless a result already meets the goal or the user asks for separate outputs. Finish once the deliverable is ready; report as limitations every doubt no step settled.",
  "Deliverables go in the task's working folder, the folder's top, as ordinary files; paths are from the workspace root. Only a mode that works in the folder writes a deliverable (named path, no save_as); other replies reach it by save_as or a finish naming them.",
  "",
  "REPLY",
  "One JSON object, pretty-printed with each field on its own line, in one ```json code block:",
  "- kind: send, ask, wait or finish",
  "- steps (send): a nonempty array, each {to, instruction, inputs, save_as}. to: OPTIONS name or SESSIONS step. inputs (optional): file paths, earlier steps' output files, or #n to wait for an earlier step of this reply. Text-only sessions get text files. save_as (optional): only when the reply itself is the deliverable, its path in the working folder.",
  "- question (ask): what only the user can answer",
  "- answer (finish, optional): a short delivery summary and limitations, never the task's work itself. The finish delivers each session's latest reply, each partly done reply whole, and the files their steps wrote.",
  "- files (finish): the final files' paths, shown first as the result; a named step result is saved in the working folder.",
  "- plan (optional): done, under way and next, as Markdown",
  "The harness checks each decision; refusals do not run, and your next brief says why. It waits for running steps before asking again, tells you of a blocked step at once, and asks the user after 2 sends to one option on this instruction without a successful reply.",
  "Examples:",
  "{\"kind\": \"send\", \"steps\": [{\"to\": \"<option>\", \"instruction\": \"Part A\"}, {\"to\": \"<option>\", \"instruction\": \"Part B\"}, {\"to\": \"<option>\", \"instruction\": \"Integrate A and B into final report\", \"inputs\": [\"#1\", \"#2\"], \"save_as\": \"<path>\"}]}",
  "{\"kind\": \"ask\", \"question\": \"Audience?\"}",
  "{\"kind\": \"finish\", \"files\": [\"<path>\"], \"answer\": \"Done\"}",
  "",
  "TASK (2026-11-04): Read README.md and answer both questions in it.",
  "",
  "OPTIONS (a vendor's line is the user's dated notes on what sets it apart; .native-ai/model-profiles.md says what each kind of mode and each vendor's models are good and bad at; choose a name from a mode's line):",
  "- anthropic",
  "  mode coding_agent, works in the folder; maturity experimental: anthropic/coding_agent/haiku",
  "- openai",
  "  mode deep_research, supplied text only; the app saves its PDF export: openai/deep_research",
  "- deepseek: strengths: 1M-token context on every official service (2026-11-04)",
  "  mode chat, supplied text only: deepseek/chat",
  "",
  "TURNS LEFT: 13, your own turns included",
  "",
  "FILES (the user's, in the folder):",
  `- The folder's top is named in ${LIST.relativePath} (attached); a step is handed any file in the folder by naming its path in its inputs`,
  "",
  "Attached to this message:",
  "- README.md (attached)",
  `- ${LIST.relativePath} (attached as folder-files.md)`,
  `- ${MODEL_PROFILES_PATH} (attached as model-profiles.md)`,
].join('\n');

/** The model profiles as the first turn attaches them, whole. */
const PROFILES_ATTACHED = [
  "# Model profiles",
  "",
  "Native AI Coordinator writes this file from the user's model notes; an edit here is overwritten. Choose the kind of mode first, then a vendor in OPTIONS that offers it, then that vendor's model here. A fact left out is unknown, not a weakness.",
  "",
  "## Modes",
  "",
  "### Chat",
  "- no notes yet",
  "",
  "### Deep research",
  "- strengths: Multi-step questions that combine and compare many sources, with citations",
  "- weaknesses: Slower than a chat for a quick lookup",
  "- as of 2026-11-04",
  "",
  "### Coding agent",
  "- strengths: Runs shell commands, searches the web and fetches pages in its own turn, each under auto mode's approval",
  "- as of 2026-11-04",
  "",
  "## anthropic",
  "",
  "Offers: Coding agent.",
  "- no notes yet",
  "",
  "### haiku",
  "- strengths: Simple tasks, fast and efficient",
  "- as of 2026-11-04",
  "",
  "## deepseek",
  "",
  "Offers: Chat.",
  "- strengths: 1M-token context on every official service",
  "- as of 2026-11-04",
  "",
  "## openai",
  "",
  "Offers: Deep research.",
  "- no notes yet",
  "",
].join('\n');

const LATER_TURN = [
  "UPDATE since your last brief. Reply as before: one pretty-printed JSON object in one ```json code block.",
  "",
  "Use supplied inputs; delegate shell commands and file edits.",
  "",
  "DELIVERY",
  "Before finish, judge from the steps' replies, not your own reading, whether the requested deliverable is ready; a doubt a step can settle is a next step. If results are only parts of one deliverable, send a native worker to integrate them with all relevant inputs and the required output form (its path as save_as, or in its text for a mode that works in the folder), unless a result already meets the goal or the user asks for separate outputs. Finish once the deliverable is ready; report as limitations every doubt no step settled.",
  "Deliverables go in the task's working folder, the folder's top, as ordinary files; paths are from the workspace root. Only a mode that works in the folder writes a deliverable (named path, no save_as); other replies reach it by save_as or a finish naming them.",
  "",
  "RESULTS:",
  `- step-1, anthropic/coding_agent/haiku: replied and wrote ${ANSWERS.relativePath}, both attached.`,
  "",
  "SESSIONS (continue one by its step; the user prefers continuing the one holding the context):",
  "- step-1: anthropic/coding_agent/haiku",
  "",
  "TURNS LEFT: 11, your own turns included",
  "",
  "Attached to this message:",
  `- step-1's reply: ${REPLY.relativePath} (attached as step-1-5c2fef7b.md)`,
  `- ${ANSWERS.relativePath}, written by step-1 (attached as answers.md)`,
].join('\n');

const firstBrief = (input = firstInput()) =>
  renderFullBrief(input, NOTES, { files: [README, LIST, PROFILES], attached: true });

test('a chat planner\'s first turn is the guidance, the task, the options, the turns left, and the user\'s file, ' +
  'the folder list and the model profiles attached', async () => {
  assert.deepEqual(await chatTurn(firstBrief(), [README, LIST, PROFILES]), { text: FIRST_TURN,
    attached: [['README.md', README_TEXT], ['folder-files.md', LIST_TEXT], ['model-profiles.md', PROFILES_ATTACHED]] });
  assert.equal(PROFILES_ATTACHED, PROFILES_TEXT, 'the profiles are attached whole, as the router writes them');
});

test('a chat planner\'s later turn says what came back and what it may continue, and carries each new file once',
  async () => {
    // The profiles are carried again unchanged, and the chat, which holds them, is not handed them twice.
    const carried = [README, REPLY, ANSWERS, LIST, PROFILES];
    const later = renderDelta(laterInput(), NOTES, firstBrief().snapshot, { files: carried, attached: true });
    assert.deepEqual(await chatTurn(later, carried, [README, LIST, PROFILES]), { text: LATER_TURN,
      attached: [['step-1-5c2fef7b.md', REPLY_TEXT], ['answers.md', ANSWERS_TEXT]] });
  });

// FORMAT asks for "file paths shown in this brief". Each carried file's heading shows its path, and a step whose inputs
// name that path is handed that one file.
test('each file a chat planner\'s later turn carries is named by the path a step\'s inputs take', () => {
  const carried = [README, REPLY, ANSWERS];
  const later = renderDelta(laterInput(), NOTES, firstBrief().snapshot, { files: carried, attached: true });
  for (const file of [REPLY, ANSWERS]) {
    const shown = later.headings[file.artifactId]!;
    const path = carried.map(({ relativePath }) => relativePath).find((candidate) => shown.includes(candidate));
    assert.ok(path, `the heading "${shown}" shows a path`);
    assert.ok(later.text.includes(file === REPLY ? 'replied' : path), `RESULTS names ${path}`);
    const action = resolveStep({ to: 'deepseek/chat', instruction: 'Review it.', inputs: [path] }, 'step-2', laterInput());
    assert.deepEqual(action.artifactIds, [file.artifactId], `"${path}" names that file alone`);
  }
});

test('a planner that reads the folder gets the user\'s files and each step\'s results as paths, none inline', () => {
  const first = renderFullBrief(firstInput(), NOTES, { files: [], attached: false });
  // The router carries the profiles to it too, by path; the title names the folder's one profile file either way.
  // Its FILES names no list: it reads the folder itself.
  const folderFiles = FIRST_TURN.slice(0, FIRST_TURN.indexOf('\n\nAttached to this message:')).replace(/\n- The folder's top .*$/,
    '\n- In the folder you read; a step is handed any file in the folder by naming its path in its inputs');
  assert.equal(folderTurn(first, []), folderFiles);
  // The turn pins the reply it hands on; the brief already names it by path, so the turn does not list it again.
  const later = renderDelta(laterInput(), NOTES, first.snapshot, { files: [REPLY], attached: false });
  assert.equal(folderTurn(later, [REPLY]), [
    'UPDATE since your last brief. Reply as before: one pretty-printed JSON object in one ```json code block.',
    '',
    "Use supplied inputs; delegate shell commands and file edits.",
  "",
  "DELIVERY",
    "Before finish, judge from the steps' replies, not your own reading, whether the requested deliverable is ready; a doubt a step can settle is a next step. If results are only parts of one deliverable, send a native worker to integrate them with all relevant inputs and the required output form (its path as save_as, or in its text for a mode that works in the folder), unless a result already meets the goal or the user asks for separate outputs. Finish once the deliverable is ready; report as limitations every doubt no step settled.",
    "Deliverables go in the task's working folder, the folder's top, as ordinary files; paths are from the workspace root. Only a mode that works in the folder writes a deliverable (named path, no save_as); other replies reach it by save_as or a finish naming them.",
    "",
    'RESULTS:',
    `- step-1, anthropic/coding_agent/haiku: replied in ${REPLY.relativePath} and wrote ${ANSWERS.relativePath}.`,
    '',
    'SESSIONS (continue one by its step; the user prefers continuing the one holding the context):',
    '- step-1: anthropic/coding_agent/haiku',
    '',
    'TURNS LEFT: 11, your own turns included',
  ].join('\n'));
});

/** The section titled `title` in `text`, through the blank line that ends it; undefined when the brief has none. */
function section(text: string, title: string): string | undefined {
  return text.split('\n\n').find((part) => part.startsWith(title) && /^[ :,]/.test(part.slice(title.length)));
}

// Several instructions read together as every turn that carries them says: task.md and a chat worker's turn list them
// under one rule, numbered and dated, and the planner's TASK says it in the same words.
test('TASK lists several instructions oldest first, each with its date, under the rule every turn states', () => {
  const text = renderFullBrief({ ...firstInput(), instructions: [
    { revision: 1, text: 'Read README.md and answer both questions in it.', createdAt: '2026-11-03T21:44:23.170Z' },
    { revision: 2, text: 'Also say who disputed it first.', createdAt: `${DAY}T09:00:00.000Z` },
  ] }, NOTES).text;
  assert.equal(section(text, 'TASK'), [
    'TASK, oldest first; instruction 1 is the goal, and the latest wins where they conflict:',
    '- Instruction 1 (2026-11-03): Read README.md and answer both questions in it.',
    `- Instruction 2 (${DAY}): Also say who disputed it first.`,
  ].join('\n'));
  const workerTurn = datedInstructions('TASK', [
    { revision: 1, text: 'Read README.md and answer both questions in it.', createdAt: '2026-11-03T21:44:23.170Z' },
    { revision: 2, text: 'Also say who disputed it first.', createdAt: `${DAY}T09:00:00.000Z` },
  ]);
  assert.equal(section(text, 'TASK'), workerTurn, 'in the words a worker\'s turn states them');
});

test('PLAN shows the planner\'s own plan only once a newer instruction made it stale', () => {
  assert.equal(section(renderFullBrief(laterInput(), NOTES).text, 'PLAN'), undefined, 'a current plan is not echoed');
  const stale = renderFullBrief({ ...laterInput(), instructions: [...laterInput().instructions,
    { revision: 2, text: 'Also say who disputed it first.', createdAt: `${DAY}T22:00:00.000Z` }] }, NOTES).text;
  assert.equal(section(stale, 'PLAN'),
    'PLAN (yours, written before the latest instruction):\n- Read README.md and answer both questions\n- Deliver the answers');
});

test('SESSIONS lists each session a step may continue, and says the user prefers continuing one only when the ' +
  'setting is on', () => {
  assert.equal(section(renderFullBrief(firstInput(), NOTES).text, 'SESSIONS'), undefined);
  // A Deep research chat takes no next turn, so a step cannot continue it.
  const sessions = [...laterInput().activeSessions, { sessionId: 'session:research', target: DEEP_RESEARCH, state: 'ready' as const }];
  assert.equal(section(renderFullBrief({ ...laterInput(), activeSessions: sessions }, NOTES).text, 'SESSIONS'),
    'SESSIONS (continue one by its step; the user prefers continuing the one holding the context):\n' +
    '- step-1: anthropic/coding_agent/haiku');
  assert.equal(section(renderFullBrief({ ...laterInput(), preferExistingSession: false }, NOTES).text, 'SESSIONS'),
    'SESSIONS (continue one by its step):\n- step-1: anthropic/coding_agent/haiku');
});

test('SESSIONS names a session that ran several steps by its latest, and says which others it ran', () => {
  const input = laterInput();
  const ran = (label: string, assignmentId: string) =>
    ({ label, assignmentId, sessionId: 'session:haiku', artifactIds: [] });
  const text = renderFullBrief({ ...input, steps: [...input.steps, ran('step-2', 'assignment-2'),
    ran('step-3', 'assignment-3')] }, NOTES).text;
  assert.equal(section(text, 'SESSIONS'), 'SESSIONS (continue one by its step; the user prefers continuing the one ' +
    'holding the context):\n- step-3 (also ran step-1 and step-2): anthropic/coding_agent/haiku');
});

/** The later state with step-2 still running, and a job step-1 started. */
function underWay(): RouterInput {
  const input = laterInput();
  return {
    ...input, steps: [...input.steps, { label: 'step-2', assignmentId: 'assignment-2', artifactIds: [] }],
    waitableDependencies: [
      { dependencyId: 'assignment-2', kind: 'assignment' },
      { dependencyId: 'job-9', kind: 'job' },
    ],
  };
}

test('UNDER WAY names each step and job still running, and is left out when nothing is', () => {
  assert.equal(section(renderFullBrief(underWay(), NOTES).text, 'UNDER WAY'), 'UNDER WAY (wait leaves these running, asked again when one ends; finish ends the task without them):\n- step-2\n- job job-9');
  assert.equal(section(renderFullBrief(laterInput(), NOTES).text, 'UNDER WAY'), undefined);
});

test('UNAVAILABLE NOW names each option out of usage with its reset, and is left out when none is', () => {
  const chat = target('browser:openai/chat', 'openai', 'chat', 'provider_default');
  const text = renderFullBrief({ ...firstInput(), unavailable: [
    { targetId: chat.targetId, key: chat.key, reason: 'no usage left', until: '2026-11-05T02:00:00.000Z' },
  ] }, NOTES).text;
  assert.equal(section(text, 'UNAVAILABLE NOW'),
    'UNAVAILABLE NOW (out of usage):\n- openai/chat: no usage left; until 2026-11-05T02:00:00.000Z');
  assert.equal(section(renderFullBrief(firstInput(), NOTES).text, 'UNAVAILABLE NOW'), undefined);
});

test('USAGE lists only the options whose usage is known, and is left out when none is', () => {
  assert.equal(section(renderFullBrief(firstInput(), NOTES).text, 'USAGE'), undefined, 'every option\'s is unknown');
  const input = firstInput();
  const known = renderFullBrief({ ...input, targetContextById: { ...input.targetContextById,
    [HAIKU.targetId]: { reachesWorkspace: true, maturity: 'experimental', allowance: { state: 'fresh', remainingPercent: 70,
      binding: { windowId: 'five-hour', kind: '5h', resetsAt: '2026-11-05T01:14:24.000Z' } } },
  } }, NOTES).text;
  assert.equal(section(known, 'USAGE'), 'USAGE (where known; usable is what is left above the 10% reserve):\n' +
    '- anthropic/coding_agent/haiku: remaining=70% usable=60% limited by five-hour, resets in 3h 30m (5h)');
});

// One account's usage window limits every model and effort of a mode alike: the live brief of 2026-12-06 listed 47
// Claude lines with one reading. A mode whose options all read the same is one line, which says it is every option of
// the mode, as its name alone is the mode's default option's; the profile file names models.
test('USAGE gives one line to a mode whose options all read the same', () => {
  const input = firstInput();
  const effort = (effortId: string) => {
    const option = target(`official_client:anthropic/coding_agent/claude-opus-5@${effortId}`, 'anthropic', 'coding_agent',
      'claude-opus-5');
    return { ...option, key: { ...option.key, effortId } };
  };
  const options = [HAIKU, effort('low'), effort('high')];
  const context: TargetContext = { reachesWorkspace: true, maturity: 'experimental', modeKind: 'coding_agent',
    allowance: { state: 'fresh', remainingPercent: 70,
      binding: { windowId: 'five-hour', kind: '5h', resetsAt: '2026-11-05T01:14:24.000Z' } } };
  const text = renderFullBrief({ ...input, eligible: [...options, DEEP_RESEARCH, DEEPSEEK],
    operationSupportByTarget: { ...input.operationSupportByTarget, ...Object.fromEntries(options.map(({ targetId }) =>
      [targetId, input.operationSupportByTarget![HAIKU.targetId]!])) },
    targetContextById: { ...input.targetContextById, ...Object.fromEntries(options.map(({ targetId }) =>
      [targetId, context])) },
  }, NOTES).text;
  assert.equal(section(text, 'USAGE'), 'USAGE (where known; usable is what is left above the 10% reserve):\n' +
    '- anthropic/coding_agent, every option: remaining=70% usable=60% limited by five-hour, resets in 3h 30m (5h)');
});

test('USAGE keeps a line per option of a mode whose options read differently', () => {
  const input = firstInput();
  const opus = target('official_client:anthropic/coding_agent/claude-opus-5', 'anthropic', 'coding_agent', 'claude-opus-5');
  const context = (remainingPercent: number): TargetContext => ({ reachesWorkspace: true, maturity: 'experimental',
    modeKind: 'coding_agent', allowance: { state: 'fresh', remainingPercent,
      binding: { windowId: 'five-hour', kind: '5h', resetsAt: '2026-11-05T01:14:24.000Z' } } });
  const text = renderFullBrief({ ...input, eligible: [HAIKU, opus, DEEP_RESEARCH, DEEPSEEK],
    operationSupportByTarget: { ...input.operationSupportByTarget,
      [opus.targetId]: input.operationSupportByTarget![HAIKU.targetId]! },
    targetContextById: { ...input.targetContextById, [HAIKU.targetId]: context(70), [opus.targetId]: context(40) },
  }, NOTES).text;
  assert.equal(section(text, 'USAGE'), 'USAGE (where known; usable is what is left above the 10% reserve):\n' +
    '- anthropic/coding_agent/haiku: remaining=70% usable=60% limited by five-hour, resets in 3h 30m (5h)\n' +
    '- anthropic/coding_agent/claude-opus-5: remaining=40% usable=30% limited by five-hour, resets in 3h 30m (5h)');
});

// The brief of 2026-12-06 named about fifty Claude Code options, each model once per effort. A model's efforts are
// written once in the brief; the reply schema still holds every exact name, and only those.
test('OPTIONS writes a model\'s efforts once, and the reply schema keeps every exact name', () => {
  const input = firstInput();
  const effort = (effortId: string) => {
    const option = target(`official_client:anthropic/coding_agent/claude-opus-5@${effortId}`, 'anthropic', 'coding_agent',
      'claude-opus-5');
    return { ...option, key: { ...option.key, effortId } };
  };
  const options = [effort('low'), effort('high')];
  const routed: RouterInput = { ...input, eligible: [HAIKU, ...options, DEEP_RESEARCH, DEEPSEEK],
    operationSupportByTarget: { ...input.operationSupportByTarget, ...Object.fromEntries(options.map(({ targetId }) =>
      [targetId, input.operationSupportByTarget![HAIKU.targetId]!])) },
    targetContextById: { ...input.targetContextById, ...Object.fromEntries(options.map(({ targetId }) =>
      [targetId, input.targetContextById![HAIKU.targetId]!])) },
  };
  const text = renderFullBrief(routed, NOTES).text;
  const optionsText = section(text, 'OPTIONS')!;
  assert.match(optionsText, /: anthropic\/coding_agent\/haiku, anthropic\/coding_agent\/claude-opus-5@\{low\|high\}/);
  assert.doesNotMatch(optionsText, /claude-opus-5@low|claude-opus-5@high/);
  assert.match(optionsText.split('\n')[0]!, /; name@\{low\|high\} is name@low or name@high/);
  const schema = plannerReplySchema(routed) as { properties: { steps: { anyOf: [{ items: { properties: {
    to: { enum: string[] } } } }] } } };
  const names = schema.properties.steps.anyOf[0].items.properties.to.enum;
  assert.ok(names.includes('anthropic/coding_agent/claude-opus-5@low') &&
    names.includes('anthropic/coding_agent/claude-opus-5@high'), names.join(', '));
  assert.ok(!names.some((name) => name.includes('{')), names.join(', '));
});

// A usage record that allows no ordinary use, or whose window reset since its reading, gives no remaining share: what
// is left is unknown, and USAGE lists known readings only.
test('USAGE leaves out an option whose usage record gives no remaining share', () => {
  const input = firstInput();
  const text = renderFullBrief({ ...input, targetContextById: { ...input.targetContextById,
    [HAIKU.targetId]: { reachesWorkspace: true, maturity: 'experimental', allowance: { state: 'stale', remainingPercent: null } },
  } }, NOTES).text;
  assert.equal(section(text, 'USAGE'), undefined);
});

test('REFUSED says why the last decision or a chat\'s open was refused, and is left out when nothing was', () => {
  const text = renderFullBrief({ ...laterInput(), refused: [
    { id: 'event:refused', summary: 'your last decision was refused and not executed: "x" is not an option' },
    { id: 'open-refused:1', summary: 'the chat for step-2 was refused before it opened, so nothing was sent in it: ' +
      'the conversation is taken' },
  ] }, NOTES).text;
  assert.equal(section(text, 'REFUSED'), [
    'REFUSED:',
    '- your last decision was refused and not executed: "x" is not an option',
    '- the chat for step-2 was refused before it opened, so nothing was sent in it: the conversation is taken',
  ].join('\n'));
  assert.equal(section(renderFullBrief(laterInput(), NOTES).text, 'REFUSED'), undefined);
});

test('the user\'s planner instructions show only when there are some', () => {
  assert.equal(section(renderFullBrief(firstInput(), NOTES).text, 'PLANNER INSTRUCTIONS'), undefined);
  const text = renderFullBrief(firstInput(), { ...NOTES, plannerInstructions: 'Prefer Claude Code for files.' }).text;
  assert.equal(section(text, 'PLANNER INSTRUCTIONS'),
    'PLANNER INSTRUCTIONS (the user\'s standing guidance for planning):\n- Prefer Claude Code for files.');
});

test('a step that did not reply says so in plain words, with its failure class', () => {
  const input = laterInput();
  const text = renderFullBrief({ ...input, outcomeContext: [{
    assignmentId: 'assignment-1', status: 'blocked', finding: 'Claude Code asked for a sign-in before it ran',
    relevance: 'current', producerTarget: HAIKU, failureClassification: 'needs_sign_in', artifactIds: [],
  }] }, NOTES).text;
  // A step that left no reply says why in its outcome's own words; a reply is never stood in for by an excerpt.
  assert.equal(section(text, 'RESULTS'), 'RESULTS:\n- step-1, anthropic/coding_agent/haiku: blocked, failure class ' +
    'needs_sign_in; Claude Code asked for a sign-in before it ran.');
});

test('a later turn shows SESSIONS again when the user turns the session preference off or on', () => {
  const on = renderFullBrief(laterInput(), NOTES);
  const off = renderDelta({ ...laterInput(), preferExistingSession: false }, NOTES, on.snapshot);
  assert.equal(section(off.text, 'SESSIONS'), 'SESSIONS (continue one by its step):\n- step-1: anthropic/coding_agent/haiku');
  assert.equal(section(renderDelta(laterInput(), NOTES, off.snapshot).text, 'SESSIONS'),
    'SESSIONS (continue one by its step; the user prefers continuing the one holding the context):\n' +
    '- step-1: anthropic/coding_agent/haiku');
});

test('a later turn shows a changed section whole, and a section that emptied as none once', () => {
  const running = renderFullBrief(underWay(), NOTES);
  const done = renderDelta(laterInput(), NOTES, running.snapshot);
  assert.match(done.text, /\n\nUNDER WAY: none(?:\n|$)/);
  assert.doesNotMatch(renderDelta(laterInput(), NOTES, done.snapshot).text, /UNDER WAY/, 'said once');
  const research = { sessionId: 'session:deepseek', target: DEEPSEEK, state: 'ready' as const };
  const more = renderDelta({ ...laterInput(), activeSessions: [...laterInput().activeSessions, research] }, NOTES,
    done.snapshot);
  assert.equal(section(more.text, 'SESSIONS'), 'SESSIONS (continue one by its step; the user prefers continuing the one ' +
    'holding the context):\n- step-1: anthropic/coding_agent/haiku\n- session:deepseek: deepseek/chat');
});
