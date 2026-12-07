// Refresh runs as an ordinary task whose worker reads vendor pages and replies, one vendor a turn, with that vendor's
// section in Markdown; this module starts that task, writes its instruction, and settles it by reading its replies.
// Applying them is the storage layer's lock-preserving merge.

import { manifestModeKind, manifestSearchesWeb } from '@native-ai/endpoint';
import {
  AGENT_FOLDER_ROOT,
  FINISHED_GOAL_STATES,
  isStale,
  MODE_KINDS,
  MODEL_NOTES_LIMITS,
  modelIdKey,
  readRefreshReply,
  subjectName,
  vendorModels,
  type EventRecord,
  type Listed,
  type ModelNotes,
  type RefreshReply,
  type RefreshSubject,
  type TaskRecord,
} from '@native-ai/shared';
import { servesAsPlanner, taskPlanningPreferencesFromPolicy } from '@native-ai/policy';
import type { CreateTaskCommand } from './runtime/contracts.ts';
import { CoordinatorProcessorBase, type CoordinatorProcessorState } from './runtime/processor-base.ts';
import { message } from './runtime/queue-payload.ts';

/** The heading the refresh lists its subjects under, one per line as subjectName writes each. */
const SUBJECTS = 'Subjects, in the order of the turns:';
/** How the subjects list a vendor whose official CLI may accept models no note names yet. */
const CLI_MODELS = ' models its CLI accepts that the notes do not name';
const PROVIDER_DEFAULT = 'provider_default';

/** One section of the refresh: the Modes, or one vendor, with the subjects it asks about. */
interface Turn { heading: string; subjects: string[] }

/**
 * The refresh task's goal, for the vendors the user has connected (those `detected` offers): each kind of mode they
 * offer, each vendor, and each model offered or noted, that is stale at `now` (no note, a note past NOTES_STALE_DAYS, or
 * a CLI model with no efforts), or every one of them when `everything`; a locked note is never asked about. Undefined
 * when nothing is to be asked.
 */
export function refreshInstruction(
  notes: ModelNotes,
  detected: readonly { providerId: string; nativeModeId: string; modelId: string }[],
  now: string,
  everything = false,
): string | undefined {
  const due = (note: { locked: boolean; updatedAt: string } | undefined) =>
    note === undefined || (!note.locked && (everything || isStale(note, now)));
  const providers = [...new Set(detected.map(({ providerId }) => providerId))].sort();
  const kinds = MODE_KINDS.filter((kind) => detected.some(({ providerId, nativeModeId }) =>
    manifestModeKind(providerId, nativeModeId) === kind));
  const turns: Turn[] = [];
  const modes = kinds.filter((kind) => due(notes.modes.find(({ modeKind }) => modeKind === kind)));
  if (modes.length) turns.push({ heading: '## Modes', subjects: modes.map((modeKind) => subjectName({ modeKind })) });
  for (const providerId of providers) {
    const models = vendorModels(notes, providerId, detected.flatMap((target) =>
      target.providerId === providerId && target.modelId !== PROVIDER_DEFAULT ? [target.modelId] : []));
    const subjects = [
      ...due(notes.vendors.find((note) => note.providerId === providerId)) ? [subjectName({ providerId })] : [],
      ...models.filter(({ note }) => due(note) ||
        (!note!.locked && note!.cliModelId !== undefined && note!.efforts === undefined))
        .map(({ modelId }) => subjectName({ providerId, modelId })),
      ...detected.some((target) => target.providerId === providerId &&
        manifestModeKind(providerId, target.nativeModeId) === 'coding_agent') ? [`${providerId}${CLI_MODELS}`] : [],
    ];
    if (subjects.some((subject) => !subject.endsWith(CLI_MODELS))) {
      turns.push({ heading: `## vendor ${providerId}`, subjects });
    }
  }
  if (turns.length === 0) return undefined;
  const plans = Object.entries(notes.plans).filter(([providerId]) => providers.includes(providerId));
  const used = providers.map((providerId) => `- ${providerId}: ${MODE_KINDS.filter((kind) => detected.some((target) =>
    target.providerId === providerId && manifestModeKind(providerId, target.nativeModeId) === kind)).join(', ')}`);
  return [
    'Refresh my notes on the AI products I use, so a planner choosing among them can tell them apart.',
    `Work through the ${turns.length === 1 ? 'section' : `${turns.length} sections`} below one at a time, in order: ` +
      'one step per section, each continuing the same session, which replies with that section alone. Each step ' +
      "reads the vendor's own current pages (model, help and plan pages) for its subjects. Hand each step this " +
      "request's own file as an input: its step replies in the shape this request sets.",
    'For each subject, say what kinds of work it handles well and what it handles poorly, so a planner picking among ' +
      'them knows when to choose it: for a kind of mode, the kind of work that mode is built for and what it cannot do; ' +
      "for a vendor, what the modes I use from it do well that other vendors' do not, and what they do poorly, never " +
      'its other products, developer APIs or open weights; for a model, the work where it is the right ' +
      "sibling and the work where another sibling is better. Leave out speed, prices, plan limits and access: the app " +
      'measures those itself. Describe practical capabilities from the pages, not benchmark names, scores or ' +
      'percentages; no marketing claims and nothing no page supports.',
    "Use the subjects' ids exactly in the headings. For a model an official CLI accepts, give one line " +
      '`CLI: <the id the CLI accepts> · efforts: <weakest>, …, <strongest>`, leaving out efforts its pages do not ' +
      'list; where its pages list none, end the line at the id.',
    '', 'The modes I use, by vendor:', ...used,
    ...plans.length ? ['', 'My plans (say what that plan allows):', ...plans.map(([providerId, plan]) =>
      `- ${providerId}: ${plan}`)] : [],
    '',
    SUBJECTS,
    ...turns.flatMap(({ heading, subjects }) => [heading, ...subjects.map((subject) => `- ${subject}`)]),
    '',
    // A chat page renders Markdown, and the app reads the page's text, which keeps a heading's and a link's words only;
    // a code block's text shows as written.
    `Each strengths or weaknesses line is one short sentence, about 30 words and at most ${MODEL_NOTES_LIMITS.fact} ` +
      'characters. ' +
      'Cite one source page as a Markdown link with the date at the end, like `([title](url), YYYY-MM-DD)`; ' +
      'the app reads the link and date separately, so do not repeat the page title or date in the sentence itself. ' +
      'Do not split one fact across lines.',
    'Reply with the section inside one ```markdown code block, so its headings and links show as written, in this ' +
      'shape, under exactly these headings:',
    '```markdown',
    '## vendor <id>',
    '- strengths: <what kind of work it handles well, and what it handles better than> ([page title](https://…), YYYY-MM-DD)',
    '- weaknesses: <what kind of work it handles poorly, and what handles it better> ([page title](https://…), YYYY-MM-DD)',
    '',
    '### model <id>',
    'CLI: <id> · efforts: low, high',
    '- strengths: …',
    '- weaknesses: …',
    '',
    '## Modes',
    `### mode <${MODE_KINDS.join(' | ')}>`,
    '- strengths: …',
    '- weaknesses: …',
    '```',
    'Do not write a file.',
  ].join('\n');
}

/** What a refresh brief asks about: each subject it lists, and any model of a vendor whose CLI models it lists. */
function listedIn(brief: string): Listed {
  const lines = brief.split('\n');
  const start = lines.indexOf(SUBJECTS) + 1;
  const listed = lines.slice(start, lines.indexOf('', start)).filter((line) => line.startsWith('- '))
    .map((line) => line.slice('- '.length));
  // A model is one id in any spelling, so a model subject is compared by its id in key form.
  const key = (subject: RefreshSubject) => 'modeKind' in subject || subject.modelId === undefined ? subjectName(subject)
    : subjectName({ providerId: subject.providerId, modelId: modelIdKey(subject.modelId) });
  const names = new Set(listed.map((line) => line.replace(/^(\S+ model )(.+)$/,
    (_, head: string, model: string) => `${head}${modelIdKey(model)}`)));
  const cli = new Set(listed.filter((line) => line.endsWith(CLI_MODELS)).map((line) => line.slice(0, -CLI_MODELS.length)));
  return (subject) => names.has(key(subject)) ||
    (!('modeKind' in subject) && subject.modelId !== undefined && cli.has(subject.providerId));
}

/**
 * Reads a refresh task's replies: each chat reply, in order, as readRefreshReply reads it, so a refresh split across
 * turns applies every turn's section, a later one replacing what an earlier one said of the same subject. Each section
 * that keeps the rules is read, given the `brief` the replies answer naming its subject, and each other one is
 * `refused`, saying why. Throws when no reply gives a section that keeps the rules.
 */
export function refreshRepliesFromEvents(
  events: readonly EventRecord[],
  brief?: string,
): { replies: RefreshReply[]; refused: string[] } {
  const texts = events.filter(({ type }) => type === 'native_reply')
    .map(({ payload }) => (payload as { reply?: unknown }).reply)
    .filter((reply): reply is string => typeof reply === 'string');
  if (texts.length === 0) throw new Error('the refresh task finished without a chat reply');
  const listed = brief === undefined ? undefined : listedIn(brief);
  const read = texts.map((text) => readRefreshReply(text, listed));
  const replies = read.map(({ reply }) => reply)
    .filter(({ modes, vendors, models }) => modes.length + vendors.length + models.length > 0);
  const refused = read.flatMap(({ refused: left }) => left);
  if (replies.length === 0) throw new Error(refused.join('; ') || 'the refresh replies hold no section');
  return { replies, refused };
}

/** The service's own task lifecycle, so a refresh takes the ordinary route, approvals, and recovery. */
export interface RefreshTaskLifecycle {
  createTask(command: CreateTaskCommand): Promise<TaskRecord>;
  stopTask(taskId: string): Promise<void>;
}

/** Starts refreshes one at a time and settles each once its task finishes. */
export class ModelNotesRefreshes extends CoordinatorProcessorBase {
  private readonly tasks: RefreshTaskLifecycle;
  private starting = false;

  constructor(runtime: CoordinatorProcessorState, tasks: RefreshTaskLifecycle) {
    super(runtime);
    this.tasks = tasks;
  }

  /**
   * Starts a refresh of the stale notes, or of `everything`, in the chat the user set for it, pinned to exactly that
   * chat, which also plans it; with none set, one whose mode does not search the web, or nothing to ask, starts nothing.
   */
  async start(workspaceId: string, everything = false): Promise<{ taskId: string }> {
    // The running row is only written once the task exists, so a refresh that is still starting holds this flag.
    if (this.starting) throw new Error('a model notes refresh is already running');
    this.database.assertNoRunningModelNotesRefresh();
    this.starting = true;
    try {
      const [{ notes }, targets, policy] = await Promise.all([
        this.database.readModelNotes(), this.database.readTargets(), this.database.readPolicy(),
      ]);
      const chat = policy?.policy.model_notes.refresh_target;
      if (!chat) throw new Error('Choose the chat that refreshes the model notes in Settings › Planner.');
      if (!manifestSearchesWeb(chat.providerId, chat.nativeModeId)) {
        throw new Error('The chat set to refresh the model notes does not search the web. Choose one that does in ' +
          'Settings › Planner.');
      }
      // The chat plans its own refresh, so one its provider package does not mark as able to plan is refused here.
      const offered = targets.filter(({ entry }) => entry.providerId === chat.providerId &&
        entry.accountBindingId === chat.accountBindingId && entry.nativeModeId === chat.nativeModeId);
      if (offered.length > 0 && !offered.some(({ entry }) => servesAsPlanner(entry))) {
        throw new Error('The chat set to refresh the model notes cannot plan its refresh. Choose one that can in ' +
          'Settings › Planner.');
      }
      const goal = refreshInstruction(notes, targets.map(({ entry }) => entry), this.clock.now(), everything);
      if (goal === undefined) {
        throw new Error('Every note is current. Choose Refresh everything to ask about them all again.');
      }
      const task = await this.tasks.createTask({
        workspaceId,
        goal,
        agentFolder: AGENT_FOLDER_ROOT,
        constraints: {
          pinProviders: [chat.providerId], pinSurfaces: [chat.nativeModeId], pinModels: [chat.modelId],
          pinEfforts: [chat.effortId],
        },
        // The chat the user set to refresh the notes also plans the refresh, so it never waits for a planner.
        planningPreferences: { ...taskPlanningPreferencesFromPolicy(policy.policy), planner: chat },
      });
      try {
        await this.database.beginModelNotesRefresh(task.taskId, task.createdAt);
      } catch (error) {
        await this.tasks.stopTask(task.taskId);
        throw error;
      }
      this.emit({ type: 'model_notes_changed' });
      return { taskId: task.taskId };
    } finally {
      this.starting = false;
    }
  }

  /**
   * Applies a finished refresh's reply, with what it left out, or records why it changed nothing. A paused refresh task
   * keeps running.
   */
  async settle(): Promise<void> {
    const refresh = await this.database.readModelNotesRefresh();
    if (refresh?.state !== 'running') return;
    const task = await this.database.readTask(refresh.taskId);
    if (task && !FINISHED_GOAL_STATES.has(task.state)) return;
    const at = this.clock.now();
    if (task?.state !== 'completed') {
      await this.database.failModelNotesRefresh(refresh.taskId, 'the refresh task stopped before it finished', at);
    } else {
      try {
        const { replies, refused } = refreshRepliesFromEvents(await this.database.listEvents(task.taskId), task.goal);
        await this.database.applyModelNotesRefresh(task.taskId, replies, at, refused);
      } catch (error) {
        await this.database.failModelNotesRefresh(refresh.taskId, message(error), at);
      }
    }
    this.emit({ type: 'model_notes_changed' });
  }
}
