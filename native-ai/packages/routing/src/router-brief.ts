// The planner's brief. The first turn of a task's planner chat gets the full brief; a later turn gets what changed since
// the last brief the chat saw. It gives the planner what it decides with: the task, the options and the sessions a
// step may go to, what came back and what is under way, the turns left and the user's files. Every id, revision,
// lifecycle state and capacity mechanic stays the harness's. The reply format it states is the planner decision's six
// fields that `parsePlannerDecision` reads.

import {
  AGENT_FOLDER_ROOT, boundedText, datedInstructionLines, exactly, map, MODEL_PROFILES_PATH, record,
  resetCountdown, returnedAnswer, sha256, sharedLength, v, type ArtifactRef, type ModelNotes, type ReadyFileArtifactRef,
  type ResolvedTarget,
} from '@native-ai/shared';

import { newChatOptions, sessionName, sessionTakesTurn } from './planner-decision.ts';
import {
  inBriefWords, optionEntries, optionLineText, optionName, optionNames, usageEntries, type OptionLine,
} from './router-options.ts';
import { isPlanStale, type RouterInput, type RouterOutcomeContext, type TargetDecisionContext } from './types.ts';

/** What the user's instructions may take of the brief. */
const MAX_INSTRUCTIONS_BYTES = 32 * 1024;
const MAX_LINE_BYTES = 1024;
const MAX_OUTCOMES = 12;
const MAX_REFUSALS = 16;
/** What the options may take of the brief; every option is listed even past it, and only its notes shrink to fit. */
export const MAX_OPTIONS_BYTES = 48 * 1024;
/** The shortest a note is cut to, so it still says its first fact. */
const MIN_NOTE_BYTES = 96;

const anyString = () => v.string('must be a string');
/**
 * What a router chat has been shown: per section, each item's key and a digest of what it showed. A router turn stores
 * it, and its record is refused where it is stored unless it is exactly this.
 */
export const BriefSnapshot = record({ version: exactly(1), sections: map(anyString(), map(anyString(), anyString())) });
export type BriefSnapshot = v.InferOutput<typeof BriefSnapshot>;

export interface RouterBrief {
  text: string;
  snapshot: BriefSnapshot;
  /**
   * The heading each carried file is named by where the turn lists its attachments, by its id: its path, with the step
   * that produced it for a step's reply and each file the step wrote.
   */
  headings: Record<string, string>;
}

/**
 * The files a planner turn carries whole (plannerTurnFiles): attached to its message, as a chat takes them, or handed
 * by path to a planner that reads the folder itself.
 */
export interface CarriedFiles {
  files: readonly Pick<ReadyFileArtifactRef, 'artifactId' | 'relativePath' | 'revisionHash'>[];
  attached: boolean;
  /** The ids of the files the chat already holds, which its turn does not send again; none unless named. */
  held?: readonly string[];
}
const NONE_CARRIED: CarriedFiles = { files: [], attached: false };

interface Item {
  key: string;
  /** What the brief shows. */
  line: string;
  /** What a later turn compares to tell whether the item changed, when that is not its line. */
  shown?: string;
}
interface Section {
  id: string;
  /** Its heading; the contract has none. */
  title?: string;
  items: Item[];
  /** Its first item on the heading's own line, as TASK with one instruction and TURNS LEFT show it. */
  lead?: boolean;
  /**
   * What a later turn shows of it: the whole section once any item changed, by default; its new items alone (`new`); or
   * the whole section every turn (`always`).
   */
  update?: 'new' | 'always';
  /** A section a later turn does not say emptied: PLAN empties once the planner's plan is current again. */
  quiet?: boolean;
}

/** The brief of a router chat's first turn, for the files the turn carries, none unless named. */
export function renderFullBrief(input: RouterInput, notes: ModelNotes, carried = NONE_CARRIED): RouterBrief {
  const sections = briefSections(input, notes, carried);
  const text = sections.map((section) => renderSection(section)).filter(Boolean).join('\n\n');
  return { text, snapshot: snapshotOf(sections), headings: carriedHeadings(input, carried) };
}

/**
 * A later turn's brief: what changed since the chat saw `seen`, with `carried` as for renderFullBrief. A section whose
 * items changed is shown whole, results and refusals only their new items, a section that emptied as none once, and the
 * turns left every turn.
 */
export function renderDelta(
  input: RouterInput, notes: ModelNotes, seen: BriefSnapshot, carried = NONE_CARRIED,
): RouterBrief {
  const sections = briefSections(input, notes, carried);
  const parts = [
    'UPDATE since your last brief. Reply as before: one pretty-printed JSON object in one ```json code block.',
    COORDINATOR_SCOPE,
    delivery(input).join('\n'),
  ];
  for (const section of sections) {
    const shown = seen.sections[section.id] ?? {};
    const changed = section.items.filter((item) => shown[item.key] !== digestOf(section, item));
    if (section.update === 'always') {
      parts.push(renderSection(section));
    } else if (section.update === 'new') {
      parts.push(renderSection(section, changed));
    } else if (section.items.length === 0) {
      if (Object.keys(shown).length > 0 && !section.quiet) parts.push(`${section.title!.split(' (')[0]}: none`);
    } else if (changed.length > 0 || Object.keys(shown).some((key) => !section.items.some((item) => item.key === key))) {
      parts.push(renderSection(section));
    }
  }
  return {
    text: parts.filter(Boolean).join('\n\n'), snapshot: snapshotOf(sections, seen), headings: carriedHeadings(input, carried),
  };
}

/** A section as the brief shows `items` of it: nothing when there are none. */
function renderSection(section: Section, items = section.items): string {
  if (section.title === undefined) return items.map(({ line }) => line).join('\n');
  if (items.length === 0) return '';
  const [first, ...rest] = items;
  return [
    section.lead ? `${section.title}: ${first!.line}` : `${section.title}:`,
    ...(section.lead ? rest : items).map(({ line }) => line).filter(Boolean),
  ].join('\n');
}

function snapshotOf(sections: Section[], previous?: BriefSnapshot): BriefSnapshot {
  const snapshot: BriefSnapshot = { version: 1, sections: {} };
  for (const section of sections) {
    snapshot.sections[section.id] = Object.fromEntries(section.items.map((item) => [item.key, digestOf(section, item)]));
  }
  // An identical snapshot keeps the previous object's key order, so an unchanged turn stores an equal value.
  return previous && JSON.stringify(previous) === JSON.stringify(snapshot) ? previous : snapshot;
}

/** What a later turn compares of an item: what it showed, under its section's heading, whose change shows it again. */
function digestOf(section: Section, item: Item): string {
  return sha256(`${section.title ?? ''}\n${item.shown ?? item.line}`).slice(0, 16);
}

/** A session's line in SESSIONS: its name (`sessionName`), the other steps it ran, and its option. */
function sessionLine(input: RouterInput, sessionId: string, option: string): string {
  const { name, earlier } = sessionName(input.steps, sessionId);
  return `- ${name}${earlier.length ? ` (also ran ${listed(earlier)})` : ''}: ${option}`;
}

function briefSections(input: RouterInput, notes: ModelNotes, carried: CarriedFiles): Section[] {
  // What the turn attaches: the files it carries but those the chat holds. A line says only of these that they are
  // attached; whether it changed is read on every carried file, so a file the chat came to hold does not show it again.
  const follows = { ...carried, files: carried.files.filter(({ artifactId }) => !carried.held?.includes(artifactId)) };
  const preferences = input.planningPreferences;
  const reserve = preferences?.allowance.reservePercent;
  const { now, availableTaskTurns: turns } = input.capacityNow;
  const optionScore = (target: ResolvedTarget) =>
    10 * targetPinScore(input, target) + Number(preferences?.preferredTargetIds.includes(target.targetId) ?? false);
  const options = prioritize(input.eligible, optionScore);
  // OPTIONS lists what a new chat may open on. The rest are the options of sessions a task pinned to them continues:
  // SESSION OPTIONS says what they can do and offers them to no step. Usage is shown for every option.
  const offered = newChatOptions(input);
  const profiles = MODEL_PROFILES_PATH;
  const optionsSection = (id: string, head: string, targets: readonly ResolvedTarget[]): Section => {
    const entries = optionEntries(targets, input, notes);
    return {
      id,
      title: `${head}a vendor's line is the user's dated notes on what sets it apart; ` +
        `${profiles} says what each kind of mode and each vendor's models are good and bad at` +
        // Only OPTIONS offers names to send to; a pinned session's option is continued from SESSIONS.
        (id === 'options' ? "; choose a name from a mode's line" : '') +
        (targets.some(({ key }) => key.effortId !== 'provider_default')
          ? "; @effort is the provider's own level, weakest first, with no rank across providers" : '') +
        (entries.some(({ lines }) => lines.some(({ head }) => head.includes('@{')))
          ? '; name@{low|high} is name@low or name@high' : '') + ')',
      items: fittedOptions(entries, MAX_OPTIONS_BYTES),
    };
  };
  const sessions = prioritize(input.activeSessions.filter((session) => sessionTakesTurn(session, input)), (session) =>
    (input.taskConstraints?.pinSessionIds?.includes(session.sessionId) ? 100 : 0) + targetPinScore(input, session.target));
  const names = optionNames(input);
  const named = (targetId: string) => optionName(names, targetId);
  const latest = Math.max(...input.instructions.map(({ revision }) => revision));

  return [
    { id: 'contract', items: [{ key: 'contract', line: [...GUIDANCE, '', ...HEURISTICS, '', ...delivery(input), '', ...FORMAT].join('\n') }] },
    taskSection(input),
    {
      id: 'plan', title: 'PLAN (yours, written before the latest instruction)', quiet: true,
      items: input.plan && isPlanStale(input.plan, latest) ? [{ key: 'plan', line: input.plan.text }] : [],
    },
    optionsSection('options', 'OPTIONS (', options.filter((target) => offered.includes(target))),
    optionsSection('session-options', "SESSION OPTIONS (what the options of this task's pinned sessions can do; " +
      'a step goes to a session from SESSIONS, never to a name here; ',
    options.filter((target) => !offered.includes(target))),
    {
      id: 'instructions', title: "PLANNER INSTRUCTIONS (the user's standing guidance for planning)",
      // The model notes bound the instructions' length; the brief adds no second bound.
      items: notes.plannerInstructions.trim() ? [{ key: 'text', line: `- ${notes.plannerInstructions.trim()}` }] : [],
    },
    {
      id: 'unavailable', title: 'UNAVAILABLE NOW (out of usage)',
      items: boundedItems(input.unavailable ?? [], 32, 'unavailable options', ({ targetId, reason, until }) =>
        ({ key: targetId, line: `- ${named(targetId)}: ${reason}; ${until ? `until ${until}` : 'no known end'}` }), MAX_LINE_BYTES),
    },
    {
      id: 'usage',
      title: `USAGE (where known${reserve === undefined ? '' : `; usable is what is left above the ${reserve}% reserve`})`,
      items: usageEntries(options, input, (allowance) => allowanceText(allowance, reserve, now)),
    },
    {
      id: 'refused', title: 'REFUSED', update: 'new',
      items: boundedItems(input.refused ?? [], MAX_REFUSALS, 'refusals', (event) =>
        ({ key: event.id, line: `- ${inBriefWords(event.summary, names)}` }), MAX_LINE_BYTES, true),
    },
    {
      id: 'results', update: 'new', title: 'RESULTS',
      items: [
        ...boundedItems(prioritizeOutcomes(input.outcomeContext), MAX_OUTCOMES, 'results', (outcome) => {
          const step = stepLabel(input, outcome.assignmentId);
          const result = (files: CarriedFiles) => `- ${step}, ${named(outcome.producerTarget.targetId)}` +
            `${outcome.relevance === 'prior' ? ', for an earlier instruction' : ''}: ${resultText(input, outcome, files)}.`;
          return { key: step, line: result(follows), shown: result(carried) };
        }, MAX_LINE_BYTES),
        ...boundedItems(input.jobResults ?? [], MAX_OUTCOMES, 'job results', (event) =>
          ({ key: event.id, line: `- ${event.summary}.` }), MAX_LINE_BYTES, true),
      ],
    },
    {
      id: 'sessions',
      title: 'SESSIONS (continue one by its step' +
        `${input.preferExistingSession ? '; the user prefers continuing the one holding the context' : ''})`,
      items: boundedItems(sessions, 32, 'sessions', ({ sessionId, target }) =>
        ({ key: sessionId, line: sessionLine(input, sessionId, named(target.targetId)) }), MAX_LINE_BYTES),
    },
    {
      id: 'under-way', title: 'UNDER WAY (wait leaves these running, asked again when one ends; finish ends the task without them)',
      // A step is named by its label, as everywhere in the brief; the planner never sees the id minted for it.
      items: boundedItems(input.waitableDependencies ?? [], 32, 'steps under way', ({ kind, dependencyId }) => {
        const line = `- ${kind === 'assignment' ? stepLabel(input, dependencyId) : `job ${dependencyId}`}`;
        return { key: line, line };
      }, 256),
    },
    {
      id: 'other-files', title: 'OTHER FILES',
      items: boundedItems(otherFiles(input), 64, 'other files', ({ relativePath }) =>
        ({ key: relativePath, line: `- ${relativePath}` }), 512),
    },
    {
      id: 'turns', title: 'TURNS LEFT', lead: true, update: 'always',
      // A planner turn is charged to the task's turns as a worker turn is.
      items: [{ key: 'turns', line: `${turns ?? 'unknown'}, your own turns included` }],
    },
    {
      // Where the folder's top is named: the task's folder list, which a chat is attached; a planner that reads the
      // folder opens it there. A new revision of the list, attached again, shows the section again.
      id: 'files', title: "FILES (the user's, in the folder)",
      items: input.folderListFile === undefined ? [] : [folderFilesItem(input.folderListFile, carried)],
    },
  ];
}

/** FILES' one line: where the folder's top is named, and that any file in the folder is named by its path. */
function folderFilesItem(listFile: string, carried: CarriedFiles): Item {
  const handed = 'a step is handed any file in the folder by naming its path in its inputs';
  const list = carried.attached ? carried.files.find(({ relativePath }) => relativePath === listFile) : undefined;
  const line = !carried.attached ? `- In the folder you read; ${handed}`
    : list ? `- The folder's top is named in ${listFile} (attached); ${handed}`
      : `- The folder's top is named in ${listFile}, which did not fit this turn; ${handed}`;
  return { key: 'folder', line, ...list ? { shown: `${line}\nattached ${listFile} ${list.revisionHash}` } : {} };
}

/** The user's instructions, as every turn that carries them states them, and then the task's constraints. */
function taskSection(input: RouterInput): Section {
  const { title, lone, lines } = datedInstructionLines('TASK', input.instructions, MAX_INSTRUCTIONS_BYTES);
  const constraints = boundedItems(input.constraints ?? [], 64, 'constraints', (constraint, index) =>
    ({ key: `constraint ${index + 1}`, line: `- ${constraint}` }), 256);
  // A worker is sent its step alone, so this file is how a step is handed the user's own words.
  const file = input.instructionsFile === undefined ? [] : [{ key: 'instructions file', line: `- File ` +
    `${input.instructionsFile} holds these instructions word for word; name it in a step's inputs when the step needs ` +
    "the user's own words." }];
  return { id: 'task', title, lead: lone, items: [...lines, ...constraints, ...file] };
}

/**
 * What came back from a step: that it replied, or how it ended, and the files it wrote, each by its path, the one name a
 * step's inputs take. A planner that reads the folder is also given the reply's path; a chat is told which of them follow
 * attached to the turn, the reply under its heading.
 */
function resultText(input: RouterInput, outcome: RouterOutcomeContext, carried: CarriedFiles): string {
  const replied = returnedAnswer(outcome.status);
  // A step that left no reply says why in its outcome's own words; a reply is never stood in for by its excerpt.
  const head = replied ? 'replied'
    : `${stateWords(outcome)}; ${outcome.finding.replace(/\s+/g, ' ').trim().replace(/\.$/, '')}`;
  const reply = readyFile(input, outcome.replyArtifactId);
  const written = writtenFiles(input, outcome);
  const wrote = written.length ? `${replied ? ' and' : ';'} wrote ${listed(written.map(({ relativePath }) => relativePath))}`
    : '';
  if (!carried.attached) return `${head}${reply ? ` in ${reply.relativePath}` : ''}${wrote}`;
  const files = [...reply ? [{ file: reply, name: 'the reply' }] : [],
    ...written.map((file) => ({ file, name: file.relativePath }))];
  const attached = files.filter(({ file }) => carried.files.some(({ artifactId }) => artifactId === file.artifactId));
  const omittedReply = reply && !attached.some(({ file }) => file.artifactId === reply.artifactId)
    ? ` in ${reply.relativePath} (not supplied)` : '';
  const where = attached.length === 0 ? ''
    : attached.length < files.length
      ? `; ${listed(attached.map(({ name }) => name))} ${attached.length === 1 ? 'is' : 'are'} attached`
      : `, ${['', '', 'both ', 'all '][Math.min(attached.length, 3)]}attached`;
  return `${head}${omittedReply}${wrote}${where}`;
}

/** Each carried file's heading, by its id (RouterBrief.headings). */
function carriedHeadings(input: RouterInput, carried: CarriedFiles): Record<string, string> {
  // Each carried file's first step, in outcome order, whose reply it is or which wrote it.
  const carriedIds = new Set(carried.files.map(({ artifactId }) => artifactId));
  const stepOf = new Map<string, { step: string; reply: boolean }>();
  for (const outcome of input.outcomeContext) {
    const step = stepLabel(input, outcome.assignmentId);
    for (const artifactId of outcome.artifactIds) {
      if (!carriedIds.has(artifactId) || stepOf.has(artifactId)) continue;
      if (outcome.replyArtifactId === artifactId) stepOf.set(artifactId, { step, reply: true });
      else if (readyFile(input, artifactId)) stepOf.set(artifactId, { step, reply: false });
    }
    if (outcome.replyArtifactId !== undefined && carriedIds.has(outcome.replyArtifactId) &&
      !stepOf.has(outcome.replyArtifactId)) stepOf.set(outcome.replyArtifactId, { step, reply: true });
  }
  return Object.fromEntries(carried.files.map(({ artifactId, relativePath }) => {
    const owner = stepOf.get(artifactId);
    return [artifactId, !owner ? relativePath
      : owner.reply ? `${owner.step}'s reply: ${relativePath}` : `${relativePath}, written by ${owner.step}`];
  }));
}

/** A file of the task's artifacts that is a ready revision, by its id. */
function readyFile(input: RouterInput, artifactId: string | undefined): ArtifactRef | undefined {
  const file = artifactId === undefined ? undefined : artifactsById(input.artifacts).get(artifactId);
  return file?.readiness === 'ready' ? file : undefined;
}

// A task's artifacts by id, built once for each artifact list a brief is rendered from.
const ARTIFACTS_BY_ID = new WeakMap<readonly ArtifactRef[], Map<string, ArtifactRef>>();
function artifactsById(artifacts: readonly ArtifactRef[]): Map<string, ArtifactRef> {
  let byId = ARTIFACTS_BY_ID.get(artifacts);
  if (!byId) {
    // The first of an id, as a find over the list returns it.
    byId = new Map();
    for (const artifact of artifacts) if (!byId.has(artifact.artifactId)) byId.set(artifact.artifactId, artifact);
    ARTIFACTS_BY_ID.set(artifacts, byId);
  }
  return byId;
}

/** The ready files a step wrote beside its reply. */
function writtenFiles(input: RouterInput, outcome: RouterOutcomeContext): ArtifactRef[] {
  return outcome.artifactIds.filter((artifactId) => artifactId !== outcome.replyArtifactId)
    .flatMap((artifactId) => readyFile(input, artifactId) ?? []);
}

/** Names as a sentence lists them: `a`, `a and b`, `a, b and c`. */
function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * The ready files no other section names: neither the user's own file in the folder (one no step or other source
 * produced, and the task does not require), which FILES says is named by its path, nor a file of a result RESULTS lists,
 * nor the task's instructions file, which TASK names.
 * The artifact schema gives every ready row its revision.
 */
function otherFiles(input: RouterInput): RouterInput['artifacts'] {
  const results = new Set(prioritizeOutcomes(input.outcomeContext).slice(0, MAX_OUTCOMES)
    .flatMap(({ artifactIds, replyArtifactId }) => [...artifactIds, ...replyArtifactId ? [replyArtifactId] : []]));
  const required = new Set(input.taskConstraints?.requiredArtifactIds ?? []);
  return prioritize(input.artifacts, ({ artifactId }) => Number(required.has(artifactId))).filter((artifact) =>
    artifact.readiness === 'ready' && !results.has(artifact.artifactId) && !isProfilesPath(artifact.relativePath) &&
    artifact.relativePath !== input.instructionsFile && artifact.relativePath !== input.folderListFile &&
    !isUsersOwnFile(input, artifact));
}

/**
 * Whether `artifact` is the user's own file in the task's folder: one in its workspace that the user supplied, that no
 * step or other source produced, and that the task does not require at its recorded identity. A step is handed such a
 * file at the bytes it holds when named; any other file at its recorded revision.
 */
export function isUsersOwnFile(
  input: Pick<RouterInput, 'workspaceId' | 'taskConstraints'>, artifact: RouterInput['artifacts'][number],
): boolean {
  return artifact.workspaceId === input.workspaceId && artifact.provenance === 'user_supplied' &&
    artifact.producerAttemptId === undefined && !input.taskConstraints?.requiredArtifactIds?.includes(artifact.artifactId);
}

/** Whether a path is the folder's model profiles, which the OPTIONS title names and no other section lists. */
function isProfilesPath(relativePath: string): boolean {
  return relativePath === MODEL_PROFILES_PATH;
}

/** The label of a step the task sent, which a later step names its output by: steps lists every one. */
function stepLabel(input: RouterInput, assignmentId: string): string {
  return input.steps.find((candidate) => candidate.assignmentId === assignmentId)!.label;
}

/** How a step that did not reply ended, in plain words, with its failure class. */
function stateWords(outcome: RouterOutcomeContext): string {
  return [
    STATE_WORDS[outcome.status],
    ...outcome.failureClassification ? [`failure class ${outcome.failureClassification}`] : [],
  ].join(', ');
}

const STATE_WORDS: Record<RouterOutcomeContext['status'], string> = {
  completed: 'replied', candidate_ready: 'replied', partial: 'partly done', needs_review: 'needs review',
  blocked: 'blocked', cancelled: 'cancelled',
};

/** How many times one option is sent on one instruction without a successful reply before the harness asks the user. */
export const MAX_SENDS_WITHOUT_REPLY = 2;

const COORDINATOR_SCOPE = 'Use supplied inputs; delegate shell commands and file edits.';

const GUIDANCE = [
  'ROLE',
  'Coordinate the task: send, ask, wait or finish. Native AI sessions do all substantive work, including final synthesis.',
  COORDINATOR_SCOPE,
  'Your no-write limit is yours alone; workers use offered writes or return their deliverable in replies.',
];

const HEURISTICS = [
  'CHOOSING',
  '- Prefer one direct step for simple work. Group small related fixes in one step; split further only when worth handoff and verification cost.',
  "- Choose mode, then vendor, then model using the profiles, not brand. Scale effort to difficulty, risk and each subscription's allowance.",
  '- Run steps together only when independent and worth their usage.',
  '- For an independent plan, use a fresh session with the original request and necessary background facts; leave out your draft, preferred answer and earlier proposals.',
  '- When a result might be wrong, ask a different product to review it for concrete issues, their consequences and evidence; speculative improvements are suggestions. At most two review rounds per candidate unless the user asks for more.',
  '- Do not repeat completed work. Ask the user only for a sign-in, decision or missing fact no session can supply.',
  '',
  'WRITING A STEP',
  "A new session sees only your step and the files in its inputs, never this chat or the user's instructions. Continued sessions keep their history; parallel steps see no sibling work.",
  "Each step is typed as is into the chosen product's own chat, on the chosen model (with no model listed, the product's own choice). Write the request itself, never how to reach, open or set up the product.",
  'Make it self-contained, as short labelled lines: goal, scope, interfaces, acceptance criteria, output form, and a path only for a mode that works in the folder. Never retell an input or say where the reply goes; the harness sends both.',
  'For copy or interaction advice, give the audience, user goal and current interface, and have promises checked against actual behavior.',
];

/**
 * Repeated at the decision point so completed branches are not mistaken for a completed deliverable, with the folder the
 * deliverables go in.
 */
function delivery(input: Pick<RouterInput, 'agentFolder'>): string[] {
  const folder = !input.agentFolder || input.agentFolder === AGENT_FOLDER_ROOT ? "the folder's top" : `${input.agentFolder}/`;
  return [
    'DELIVERY',
    "Before finish, judge from the steps' replies, not your own reading, whether the requested deliverable is ready; a doubt a step can settle is a next step. If results are only parts of one deliverable, send a native worker to integrate them with all relevant inputs and the required output form (its path as save_as, or in its text for a mode that works in the folder), unless a result already meets the goal or the user asks for separate outputs. Finish once the deliverable is ready; report as limitations every doubt no step settled.",
    `Deliverables go in the task's working folder, ${folder}, as ordinary files; paths are from the workspace root. Only a mode that works in the folder writes a deliverable (named path, no save_as); other replies reach it by save_as or a finish naming them.`,
  ];
}

/** The same six-field decision contract, without asking the planner to retype native deliverables. */
const FORMAT = [
  'REPLY',
  'One JSON object, pretty-printed with each field on its own line, in one ```json code block:',
  '- kind: send, ask, wait or finish',
  "- steps (send): a nonempty array, each {to, instruction, inputs, save_as}. to: OPTIONS name or SESSIONS step. inputs (optional): file paths, earlier steps' output files, or #n to wait for an earlier step of this reply. Text-only sessions get text files. save_as (optional): only when the reply itself is the deliverable, its path in the working folder.",
  '- question (ask): what only the user can answer',
  "- answer (finish, optional): a short delivery summary and limitations, never the task's work itself. The finish delivers each session's latest reply, each partly done reply whole, and the files their steps wrote.",
  "- files (finish): the final files' paths, shown first as the result; a named step result is saved in the working folder.",
  '- plan (optional): done, under way and next, as Markdown',
  `The harness checks each decision; refusals do not run, and your next brief says why. It waits for running steps before asking again, tells you of a blocked step at once, and asks the user after ${MAX_SENDS_WITHOUT_REPLY} sends to one option on this instruction without a successful reply.`,
  'Examples:',
  '{"kind": "send", "steps": [{"to": "<option>", "instruction": "Part A"}, {"to": "<option>", "instruction": "Part B"}, {"to": "<option>", "instruction": "Integrate A and B into final report", "inputs": ["#1", "#2"], "save_as": "<path>"}]}',
  '{"kind": "ask", "question": "Audience?"}',
  '{"kind": "finish", "files": ["<path>"], "answer": "Done"}',
];

/** An option's usage in words, or undefined when it is unknown. */
function allowanceText(
  allowance: TargetDecisionContext['allowance'], reserve: number | undefined, now: string | undefined,
): string | undefined {
  if (allowance === 'unknown' || allowance.remainingPercent === null) return undefined;
  const remaining = allowance.remainingPercent;
  const usable = reserve === undefined ? '' : ` usable=${Math.max(0, remaining - reserve)}%`;
  const binding = allowance.binding
    ? ` limited by ${allowance.binding.windowId}, resets ${resetCountdown(allowance.binding.resetsAt, now)} (${allowance.binding.kind})`
    : '';
  return `remaining=${remaining}%${usable}${allowance.state === 'fresh' ? '' : ` (${allowance.state})`}${binding}`;
}

/**
 * The files a planner turn carries, first to last in the order a turn too large for all of them lets them go. Each
 * current outcome's files are carried complete, oldest outcome first, as the outcomes are listed. A planner that reads
 * the folder itself is handed each one's reply, the file its outcome names as its step's reply, and opens the rest
 * from the brief's paths. A planner that takes its files attached, as a chat does, cannot open the folder: it is handed
 * the files the user picked for the task (its required files) at their recorded identities, then every file each
 * outcome names, as the outcome names them, its reply and the other files its step wrote. Any other folder file is only
 * listed, and a step is handed it by naming it in its inputs. A file that is no longer a ready revision (superseded or
 * found missing) is left out. Whether a carried file is a ready file of the task's workspace, in the checkout recorded
 * on it, is checked where the turn's send begins, which refuses the turn if it is not.
 */
export function plannerTurnFiles(
  input: RouterInput, planner: { attached: boolean },
): ReadyFileArtifactRef[] {
  const artifactIds = new Set([
    ...(planner.attached ? input.taskConstraints?.requiredArtifactIds ?? [] : []),
    ...input.outcomeContext.flatMap(({ relevance, artifactIds, replyArtifactId }) =>
      relevance !== 'current' ? [] : planner.attached ? artifactIds : replyArtifactId === undefined ? [] : [replyArtifactId]),
  ]);
  return [...artifactIds].flatMap((artifactId) => {
    const artifact = input.artifacts.find((candidate) => candidate.artifactId === artifactId);
    // The artifact schema gives every ready row its revision and timestamp.
    return artifact?.readiness === 'ready' ? [artifact as ReadyFileArtifactRef] : [];
  });
}

/** How many of the task's provider, surface, model, and effort pins the target matches. */
function targetPinScore(input: RouterInput, target: ResolvedTarget): number {
  const pins = input.taskConstraints;
  if (!pins) return 0;
  return Number(pins.pinProviders?.includes(target.key.providerId) ?? false) +
    Number(pins.pinSurfaces?.includes(target.key.nativeModeId) ?? false) +
    Number(pins.pinModels?.includes(target.key.modelId) ?? false) +
    Number(pins.pinEfforts?.includes(target.key.effortId) ?? false);
}

function prioritizeOutcomes(values: RouterInput['outcomeContext']): RouterInput['outcomeContext'] {
  const newestFirst = [...values].reverse();
  return [...newestFirst.filter(({ relevance }) => relevance === 'current'), ...newestFirst.filter(({ relevance }) => relevance === 'prior')];
}

function prioritize<T>(values: readonly T[], score: (value: T) => number): T[] {
  return values.map((value, index) => ({ value, index, score: score(value) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ value }) => value);
}

/** Option entries within `maxBytes`: every line that names options whole, and every note cut to one shared length. */
function fittedOptions(entries: { key: string; lines: OptionLine[] }[], maxBytes: number): Item[] {
  const lines = entries.flatMap(({ lines }) => lines);
  const size = (text: string) => Buffer.byteLength(text, 'utf8') + 1;
  const named = lines.reduce((total, line) => total + size(optionLineText({ ...line, note: undefined })) +
    (line.note ? Buffer.byteLength(line.separator, 'utf8') - 1 : 0), 0);
  const cap = sharedLength(maxBytes - named, lines.flatMap(({ note }) => note ? [size(note)] : []), MIN_NOTE_BYTES);
  return entries.map(({ key, lines }) => ({
    key, line: lines.map((line) => optionLineText({ ...line, note: line.note && boundedText(line.note, cap) })).join('\n'),
  }));
}

/**
 * At most `limit` items (the last ones when `recent`), each line cut to `lineBytes`, with a marker counting the rest.
 * Keys are made unique so a repeated identity is still one item each.
 */
function boundedItems<T>(
  values: readonly T[],
  limit: number,
  label: string,
  render: (value: T, index: number) => Item,
  lineBytes: number,
  recent = false,
): Item[] {
  const start = recent ? Math.max(0, values.length - limit) : 0;
  const selected = values.slice(start, start + limit).map((value, offset) => render(value, start + offset));
  const omitted = values.length - selected.length;
  const seen = new Map<string, number>();
  return [
    ...omitted > 0 ? [{ key: 'omitted', line: `- (omitted ${omitted} ${recent ? 'earlier ' : ''}${label})` }] : [],
    ...selected.map((item) => {
      const count = (seen.get(item.key) ?? 0) + 1;
      seen.set(item.key, count);
      return { ...item, key: count === 1 ? item.key : `${item.key}#${count}`, line: boundedText(item.line, lineBytes) };
    }),
  ];
}
