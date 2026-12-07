// The user's model notes, in the tiers the planner reads them: one profile per kind of mode, the same at every vendor;
// one per vendor; and one per model under its vendor. Each says what its subject is good and bad at, in free text; the
// router reads them and the user edits or refreshes them. Data, never code: nothing here is scored, tagged, or ranked.
// Speed, cost, access and what is left of a plan are the harness's facts, not the notes'.

import { MODE_KINDS, type ModeKind } from './records/surface-metadata.ts';
import { anyText, bool, exactly, int, list, map, oneOf, parse, record, text, texts, timestamp, v } from './schema.ts';

/**
 * `documentChars` bounds the serialized document, so every field can be generous without the whole growing unbounded.
 * At three UTF-8 bytes per character it must still fit the desktop's 256 KiB IPC message, which saves and reads it
 * whole, beside the last refresh's sources at `sourceBytes`.
 */
export const MODEL_NOTES_LIMITS = {
  subjects: 200, fact: 600, text: 2000, instructions: 8000, names: 20, plan: 100,
  documentChars: 64 * 1024, sourceBytes: 48 * 1024,
} as const;

/** The facts a note may state, in the order they are read. */
export const NOTE_FACTS = ['strengths', 'weaknesses'] as const;
export type NoteFact = (typeof NOTE_FACTS)[number];

/** Each fact's name in words. */
export const NOTE_FACT_LABELS: Record<NoteFact, string> = { strengths: 'strengths', weaknesses: 'weaknesses' };

/** How long a refreshed note stays current; an older one is stale, and a refresh asks about it again. */
export const NOTES_STALE_DAYS = 30;

/** A vendor's, model's or effort's id, as long as the provider names it. */
const id = () => text();
const names = ({ nonEmpty = false } = {}) => texts({ unique: true, maxItems: MODEL_NOTES_LIMITS.names, nonEmpty });
const url = () => v.pipe(text(2000), v.regex(/^https?:\/\/\S+$/, 'must be an http(s) URL'));
/** A fact's text, which never holds a URL: the page a reply cites stays with the refresh's record. */
const factText = () => v.pipe(text(MODEL_NOTES_LIMITS.fact),
  v.check((value) => !/https?:\/\//i.test(value), 'must not hold a URL'));

const facts = { strengths: v.optional(factText()), weaknesses: v.optional(factText()) };
const state = {
  updatedAt: timestamp(),
  /** A locked note is never changed by a refresh. */
  locked: bool(),
  origin: oneOf(['seed', 'user', 'refresh']),
};

/** One kind of mode, the same at every vendor that offers it. */
export const ModeNote = record({ modeKind: oneOf(MODE_KINDS), ...facts, ...state });
export type ModeNote = v.InferOutput<typeof ModeNote>;

/** A vendor as a whole: what sets it apart from the other vendors, which its models and modes need not repeat. */
export const VendorNote = record({ providerId: id(), ...facts, ...state });
export type VendorNote = v.InferOutput<typeof VendorNote>;

const modelFields = {
  providerId: id(),
  modelId: id(),
  /** Other names for the same model, such as its name in a CLI; a respelling of its id is no other name. */
  aliases: v.optional(names()),
  /** The name an official CLI accepts for this model; absent means the CLI cannot select it. */
  cliModelId: v.optional(id()),
  /** Reasoning efforts the model accepts, weakest first; absent when unknown, never empty. */
  efforts: v.optional(names({ nonEmpty: true })),
};

/** A CLI id is one of the model's names. */
const cliIdCheck = <T extends { modelId: string; aliases?: string[]; cliModelId?: string }>() =>
  v.rawCheck<T>(({ dataset, addIssue }) => {
    if (!dataset.typed) return;
    const model = dataset.value;
    if (model.cliModelId !== undefined && !namesOf(model).includes(modelIdKey(model.cliModelId))) {
      addIssue({
        message: 'must name this model or one of its aliases',
        path: [{ type: 'object', origin: 'value', input: model, key: 'cliModelId', value: model.cliModelId }],
      });
    }
  });

/** One model, under its vendor: what sets it apart from its siblings, in every mode that offers it. */
export const ModelNote = v.pipe(record({ ...modelFields, ...facts, ...state }), cliIdCheck());
export type ModelNote = v.InferOutput<typeof ModelNote>;

type ModelNames = Pick<ModelNote, 'providerId' | 'modelId' | 'aliases'>;

/** One note per subject: a kind, a vendor, or a model by every name it answers to within its vendor. */
function unique<T>(label: string, keys: (item: T) => string[], name: (item: T) => string) {
  return v.rawCheck<T[]>(({ dataset, addIssue }) => {
    if (!dataset.typed) return;
    const seen = new Set<string>();
    dataset.value.forEach((item, index) => {
      if (keys(item).some((key) => seen.has(key))) {
        addIssue({
          message: `repeats ${label} ${name(item)}`,
          path: [{ type: 'array', origin: 'value', input: dataset.value, key: index, value: item }],
        });
        return;
      }
      for (const key of keys(item)) seen.add(key);
    });
  });
}

const modeList = <T extends v.GenericSchema<unknown, { modeKind: string }>>(item: T) => v.pipe(
  list(item, { maxItems: MODE_KINDS.length }),
  unique<v.InferOutput<T>>('mode', ({ modeKind }) => [modeKind], ({ modeKind }) => modeKind));
const vendorList = <T extends v.GenericSchema<unknown, { providerId: string }>>(item: T) => v.pipe(
  list(item, { maxItems: MODEL_NOTES_LIMITS.subjects }),
  unique<v.InferOutput<T>>('vendor', ({ providerId }) => [providerId], ({ providerId }) => providerId));
const modelList = <T extends v.GenericSchema<unknown, ModelNames>>(item: T) => v.pipe(
  list(item, { maxItems: MODEL_NOTES_LIMITS.subjects }),
  unique<v.InferOutput<T>>('model', (model) => namesOf(model).map((name) => `${model.providerId}\0${name}`),
    ({ providerId, modelId }) => `${providerId} ${modelId}`));

export const ModelNotes = v.pipe(
  record({
    version: exactly(3),
    /** Free-text guidance for the router, shown in every full brief. */
    plannerInstructions: anyText(MODEL_NOTES_LIMITS.instructions),
    /** The plan the user holds with each provider, by provider id; a refresh asks what that plan allows. */
    plans: map(id(), text(MODEL_NOTES_LIMITS.plan)),
    modes: modeList(ModeNote),
    vendors: vendorList(VendorNote),
    models: modelList(ModelNote),
  }),
  v.check((notes) => JSON.stringify(notes).length <= MODEL_NOTES_LIMITS.documentChars,
    `must serialize to at most ${MODEL_NOTES_LIMITS.documentChars} characters`),
);
export type ModelNotes = v.InferOutput<typeof ModelNotes>;

/**
 * A model's id in the one form every spelling of it shares: Codex's "gpt-6.1-sol", a menu's "GPT-6.1 Sol" and a note's
 * "gpt-6-1-sol" are one model. The browser extension reads menu names into the same form (`offeredModelId`).
 */
export function modelIdKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Every name a model note answers to, each in its one form. */
function namesOf(model: Pick<ModelNote, 'modelId' | 'aliases'>): string[] {
  return [...new Set([model.modelId, ...model.aliases ?? []].map(modelIdKey))];
}

/** The note on a vendor's model, found by any name it answers to in any spelling. */
export function modelNoteFor(notes: Pick<ModelNotes, 'models'>, providerId: string, modelId: string): ModelNote | undefined {
  const key = modelIdKey(modelId);
  return notes.models.find((model) => model.providerId === providerId && namesOf(model).includes(key));
}

/** One model of a vendor, as the planner and Settings show it. */
export interface VendorModel {
  /** Its note's id, or the offered id it is named by. */
  modelId: string;
  /** The offered ids that name it, as the accounts spell them; none for a noted model no account offers now. */
  offered: string[];
  note?: ModelNote;
}

/**
 * A vendor's models, one per model however many ids name it: each offered id, by the note it answers to, and a short
 * name, such as the "Pro" a mode requires, by the one other offered model whose name ends with it ("3.1 Pro"), as the
 * model menu reads it, else by the one noted model whose id or alias ends with it (a short name more than one model
 * ends with names itself); then each noted model none offers.
 */
export function vendorModels(
  notes: Pick<ModelNotes, 'models'>, providerId: string, offeredIds: readonly string[],
): VendorModel[] {
  // Each offered id under the one id it names: its note's, else its own spelling.
  const canonical = (modelId: string) => modelNoteFor(notes, providerId, modelId)?.modelId ?? modelId;
  const ids = [...new Map(offeredIds.map((modelId) => [modelIdKey(canonical(modelId)), canonical(modelId)])).values()];
  const models = new Map<string, VendorModel>();
  for (const modelId of offeredIds) {
    const key = modelIdKey(modelId);
    // A short name stands for the one offered model whose id, or a spelling it is offered under, ends with it.
    const longer = ids.filter((id) => modelIdKey(id) !== key && [id, ...offeredIds.filter((other) => canonical(other) === id)]
      .some((name) => modelIdKey(name).endsWith(`-${key}`)));
    // With none offered, the one noted model whose id or alias ends with it.
    const noted = longer.length ? [] : modelNoteFor(notes, providerId, modelId) ? [] : notes.models
      .filter((note) => note.providerId === providerId &&
        [note.modelId, ...note.aliases ?? []].some((name) => modelIdKey(name).endsWith(`-${key}`)))
      .map(({ modelId: id }) => id);
    const named = longer.length === 1 ? longer[0]! : noted.length === 1 ? noted[0]! : modelId;
    const note = modelNoteFor(notes, providerId, named) ?? modelNoteFor(notes, providerId, modelId);
    const id = note?.modelId ?? named;
    const model = models.get(modelIdKey(id)) ?? { modelId: id, offered: [], ...note ? { note } : {} };
    if (!model.offered.includes(modelId)) model.offered.push(modelId);
    models.set(modelIdKey(id), model);
  }
  for (const note of notes.models) {
    if (note.providerId === providerId && !models.has(modelIdKey(note.modelId))) {
      models.set(modelIdKey(note.modelId), { modelId: note.modelId, offered: [], note });
    }
  }
  return [...models.values()].sort((left, right) => left.modelId.localeCompare(right.modelId));
}

/** Whether a note is past `NOTES_STALE_DAYS` at `now`. */
export function isStale(note: { updatedAt: string }, now: string): boolean {
  return Date.parse(now) - Date.parse(note.updatedAt) > NOTES_STALE_DAYS * 24 * 60 * 60 * 1000;
}

/** What a refresh asks about: a kind of mode, a vendor, or a vendor's model. */
export type RefreshSubject = { modeKind: ModeKind } | { providerId: string; modelId?: string };

/** A subject as a refresh brief lists it, and as a refused section names it. */
export function subjectName(subject: RefreshSubject): string {
  if ('modeKind' in subject) return `mode ${subject.modeKind}`;
  return subject.modelId === undefined ? `vendor ${subject.providerId}` : `${subject.providerId} model ${subject.modelId}`;
}

/** The labels of a list of subject areas, which say nothing that tells one model from another. */
const SUBJECT_AREA = '(?:coding|writing|reasoning|math|data analysis|web research|image understanding|long context|' +
  'planning|large refactors|conversation)';
const SUBJECT_AREAS_ONLY = new RegExp(`^\\s*${SUBJECT_AREA}(?:\\s*,\\s*(?:and\\s+)?${SUBJECT_AREA}|\\s+and\\s+` +
  `${SUBJECT_AREA})*\\s*\\.?\\s*$`, 'i');

/** The page a refresh cited for one fact: kept with that refresh's record, never in the notes. */
const RefreshSource = record({
  modeKind: v.optional(oneOf(MODE_KINDS)), providerId: v.optional(id()), modelId: v.optional(id()),
  fact: oneOf(NOTE_FACTS), url: url(),
});
export type RefreshSource = v.InferOutput<typeof RefreshSource>;

export const RefreshSources = v.pipe(
  list(RefreshSource),
  v.check((sources) => new TextEncoder().encode(JSON.stringify(sources)).byteLength <= MODEL_NOTES_LIMITS.sourceBytes,
    `must serialize to at most ${MODEL_NOTES_LIMITS.sourceBytes} bytes`),
);

type Facts = Partial<Record<NoteFact, string>>;

/** What one refresh reply says: each subject's facts, a model's CLI id and efforts, and the page each fact cites. */
export const RefreshReply = record({
  modes: modeList(record({ modeKind: oneOf(MODE_KINDS), ...facts })),
  vendors: vendorList(record({ providerId: id(), ...facts })),
  models: modelList(v.pipe(record({ ...modelFields, ...facts }), cliIdCheck())),
  sources: RefreshSources,
});
export type RefreshReply = v.InferOutput<typeof RefreshReply>;

/** Whether the brief a reply answers asked about a subject. */
export type Listed = (subject: RefreshSubject) => boolean;

/**
 * Reads one refresh reply, written as Markdown under fixed headings: `## Modes` with a `### mode <kind>` each, and
 * `## vendor <id>` with its own facts and a `### model <id>` each. A fact is a line `- strengths: …` or
 * `- weaknesses: …`, its text running on to the next bullet or heading; the pages it cites, plain or as Markdown links,
 * become its sources and leave its text. A model's section may hold one line `CLI: <id> · efforts: a, b, c`.
 * Prose, a code block's fence lines, other headings and other bullets are passed over. Each section that keeps the rules is read, given the brief
 * it answers (`listed`) naming its subject, and each other one is `refused`, saying why.
 */
export function readRefreshReply(markdown: string, listed?: Listed): { reply: RefreshReply; refused: string[] } {
  const reply: RefreshReply = { modes: [], vendors: [], models: [], sources: [] };
  const refused: string[] = [];
  for (const section of sections(markdown)) {
    const name = subjectName(section.subject);
    const problem = sectionProblem(section, listed) ?? repeated(reply, section);
    if (problem) {
      refused.push(`${name}: ${problem}`);
      continue;
    }
    const { subject, facts: stated, cli, efforts, cited } = section;
    if ('modeKind' in subject) reply.modes.push({ modeKind: subject.modeKind, ...stated });
    else if (subject.modelId === undefined) reply.vendors.push({ providerId: subject.providerId, ...stated });
    else {
      reply.models.push({
        providerId: subject.providerId, modelId: subject.modelId, ...stated,
        ...cli !== undefined && modelIdKey(cli) !== modelIdKey(subject.modelId)
          ? { aliases: [cli], cliModelId: cli } : cli !== undefined ? { cliModelId: cli } : {},
        ...efforts?.length ? { efforts } : {},
      });
    }
    reply.sources.push(...cited.map(({ fact, url: page }) => ({ ...subject, fact, url: page })));
  }
  return { reply: parse(RefreshReply, reply, 'refresh reply'), refused };
}

interface Section {
  subject: RefreshSubject;
  facts: Facts;
  cli?: string;
  efforts?: string[];
  cited: { fact: NoteFact; url: string }[];
}

/** Each subject's section of a reply, in order, its facts gathered and its pages taken out of them. */
function sections(markdown: string): Section[] {
  const found: Section[] = [];
  let vendor: string | undefined;
  let inModes = false;
  let current: Section | undefined;
  let fact: NoteFact | undefined;
  const add = (key: NoteFact, line: string) => {
    if (!current) return;
    const urls = [...line.matchAll(/https?:\/\/[^\s)\]>]+/g)].map(([page]) => page.replace(/[.,;]+$/, ''));
    current.cited.push(...urls.map((page) => ({ fact: key, url: page })));
    const words = line.replace(/\[([^\]]*)\]\((https?:\/\/[^)]*)\)/g, (_, label: string) =>
      /^https?:\/\//.test(label) ? '' : label).replace(/<?https?:\/\/[^\s)\]>]+>?/g, '')
      .replace(/\([^)]*\d{4}-\d{2}-\d{2}[^)]*\)/g, '')
      .replace(/\(\s*[,;]?\s*\)/g, '').replace(/\(\s*[,;]?\s+/g, '(').replace(/\s+/g, ' ').trim();
    if (words) current.facts[key] = [current.facts[key], words].filter(Boolean).join(' ');
  };
  for (const raw of markdown.split('\n')) {
    const line = raw.trim().replace(/^>\s?/, '');
    const heading = /^(#{2,3})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      fact = undefined;
      const [, level, title] = heading;
      const words = title!.replace(/[*`]/g, '').trim();
      if (level === '##') {
        current = undefined;
        inModes = /^modes?$/i.test(words);
        const named = /^vendor\s+(\S+)$/i.exec(words);
        vendor = named?.[1];
        if (vendor) found.push(current = { subject: { providerId: vendor }, facts: {}, cited: [] });
        continue;
      }
      const mode = /^mode\s+(\S+)$/i.exec(words);
      const model = /^model\s+(.+)$/i.exec(words);
      current = undefined;
      if (mode && inModes) found.push(current = { subject: { modeKind: mode[1] as ModeKind }, facts: {}, cited: [] });
      else if (model && vendor) {
        found.push(current = { subject: { providerId: vendor, modelId: model[1]!.trim() }, facts: {}, cited: [] });
      }
      continue;
    }
    if (!current) continue;
    // A code block's fence, which a reply in plain text keeps, ends a fact.
    if (line.startsWith('```')) {
      fact = undefined;
      continue;
    }
    const cli = /^[-*]?\s*CLI:\s*`?([^`·\s]+)`?\s*(?:·\s*efforts:\s*(.+))?$/i.exec(line);
    if (cli) {
      current.cli = cli[1];
      const efforts = cli[2]?.split(',').map((effort) => effort.replace(/[`.]/g, '').trim()).filter(Boolean);
      if (efforts?.length) current.efforts = [...new Set(efforts)];
      fact = undefined;
      continue;
    }
    const bullet = /^[-*]\s+\**(strengths|weaknesses)\**\s*:\**\s*(.*)$/i.exec(line);
    if (bullet) {
      fact = bullet[1]!.toLowerCase() as NoteFact;
      add(fact, bullet[2]!);
    } else if (/^[-*]\s/.test(line) || line === '') {
      fact = undefined;
    } else if (fact) {
      add(fact, line);
    }
  }
  // A vendor heading that only groups its models' sections says nothing of the vendor.
  return found.filter(({ subject, facts }, index) => 'modeKind' in subject || subject.modelId !== undefined ||
    NOTE_FACTS.some((key) => facts[key] !== undefined) ||
    !found.slice(index + 1).some(({ subject: later }) => 'providerId' in later && later.providerId === subject.providerId));
}

/** Why a section is not read, if it is not: a subject the brief did not list, a fact past its bound, or none at all. */
function sectionProblem(section: Section, listed?: Listed): string | undefined {
  const { subject } = section;
  if ('modeKind' in subject && !(MODE_KINDS as readonly string[]).includes(subject.modeKind)) {
    return `names no kind of mode; the kinds are ${MODE_KINDS.join(', ')}`;
  }
  if (listed && !listed(subject)) return 'the brief did not list this subject';
  for (const key of NOTE_FACTS) {
    const said = section.facts[key];
    if (said === undefined) continue;
    if (said.length > MODEL_NOTES_LIMITS.fact) return `its ${key} run past ${MODEL_NOTES_LIMITS.fact} characters`;
    if (SUBJECT_AREAS_ONLY.test(said)) {
      return `its ${key} list subject areas; say what it does better or worse than its siblings or a peer`;
    }
    if (!section.cited.some(({ fact }) => fact === key)) return `its ${key} cite no page`;
  }
  if ((section.efforts?.length ?? 0) > MODEL_NOTES_LIMITS.names) return `it lists more than ${MODEL_NOTES_LIMITS.names} efforts`;
  const model = 'modelId' in subject && subject.modelId !== undefined;
  if (!NOTE_FACTS.some((key) => section.facts[key]) && !(model && (section.cli || section.efforts))) {
    return 'it states no strengths or weaknesses';
  }
  return undefined;
}

/** Whether a section names a subject the reply already gave, a model by its heading or its CLI id. */
function repeated(reply: RefreshReply, { subject, cli }: Section): string | undefined {
  const names = 'modeKind' in subject || subject.modelId === undefined ? []
    : [subject.modelId, ...cli === undefined ? [] : [cli]].map(modelIdKey);
  const again = 'modeKind' in subject ? reply.modes.some(({ modeKind }) => modeKind === subject.modeKind)
    : subject.modelId === undefined ? reply.vendors.some(({ providerId }) => providerId === subject.providerId)
      : reply.models.some((model) => model.providerId === subject.providerId &&
        namesOf(model).some((name) => names.includes(name)));
  return again ? 'it repeats a subject this reply already gave' : undefined;
}

/** The latest Refresh: the ordinary task that runs it, and whether its replies were applied. */
export const ModelNotesRefresh = record({
  taskId: text(),
  startedAt: timestamp(),
  state: oneOf(['running', 'applied', 'failed']),
  /** Why a failed refresh changed nothing, or why an applied one left out each section it did. */
  detail: v.optional(anyText(MODEL_NOTES_LIMITS.text)),
  /** The notes revision an applied refresh saved. */
  appliedRevision: v.optional(int(0)),
  /** The page an applied refresh's replies cited for each fact. */
  sources: v.optional(RefreshSources),
  finishedAt: v.optional(timestamp()),
});
export type ModelNotesRefresh = v.InferOutput<typeof ModelNotesRefresh>;

/**
 * Applies a refresh reply: an unlocked note it names takes the reply's facts whole, so a fact the reply leaves out
 * goes; a model's CLI id and efforts are the reply's where it gives them and its own otherwise, and it answers to every
 * name either knows the model by. A new subject is added, and locked or unmentioned notes are kept exactly. A section
 * that gives only a CLI id or efforts keeps the model's facts.
 */
export function mergeRefreshReply(
  current: ModelNotes, reply: RefreshReply, now: string, leftOut: string[] = [],
): ModelNotes {
  return mergeSettled(current, settledReply(current, reply, leftOut), now);
}

/**
 * A refresh's replies applied in order to `current`, as one revision: the merged notes, and the page each applied fact
 * cites (refreshSources), so a section left out, said why in `leftOut`, saves no page.
 */
export function applyRefreshReplies(
  current: ModelNotes, replies: readonly RefreshReply[], now: string, leftOut: string[] = [],
): { notes: ModelNotes; sources: RefreshSource[] } {
  let notes = current;
  const applied: RefreshReply[] = [];
  for (const reply of replies) {
    const settled = settledReply(notes, reply, leftOut);
    applied.push(settled);
    notes = mergeSettled(notes, settled, now);
  }
  return { notes, sources: refreshSources(applied) };
}

/** The reply as it applies to `current`: a model section whose names belong to two notes is left out, with its pages. */
function settledReply(current: ModelNotes, reply: RefreshReply, leftOut: string[]): RefreshReply {
  const dropped: RefreshReply['models'] = [];
  const models = reply.models.filter((said) => {
    const named = current.models.filter((model) => model.providerId === said.providerId &&
      namesOf(said).some((name) => namesOf(model).includes(name)));
    if (named.length < 2) return true;
    leftOut.push(`${subjectName(said)}: its names belong to two notes, ${named.map(({ modelId }) => modelId)
      .sort().join(' and ')}`);
    dropped.push(said);
    return false;
  });
  const sources = reply.sources.filter((source) => source.modelId === undefined || !dropped.some((said) =>
    said.providerId === source.providerId && modelIdKey(said.modelId) === modelIdKey(source.modelId!)));
  return { ...reply, models, sources };
}

function mergeSettled(current: ModelNotes, reply: RefreshReply, now: string): ModelNotes {
  const fresh = { updatedAt: now, locked: false, origin: 'refresh' as const };
  const stated = (said: Facts) => NOTE_FACTS.some((key) => said[key] !== undefined);
  const update = <T extends Facts & { locked: boolean }>(note: T, said: Facts): T =>
    note.locked ? note : { ...stated(said) ? withoutFacts(note) : note, ...factsOf(said), updatedAt: now, origin: 'refresh' };
  const modes = [...current.modes];
  for (const said of reply.modes) {
    const index = modes.findIndex(({ modeKind }) => modeKind === said.modeKind);
    if (index === -1) modes.push({ ...said, ...fresh });
    else modes[index] = update(modes[index]!, said);
  }
  const vendors = [...current.vendors];
  for (const said of reply.vendors) {
    const index = vendors.findIndex(({ providerId }) => providerId === said.providerId);
    if (index === -1) vendors.push({ ...said, ...fresh });
    else vendors[index] = update(vendors[index]!, said);
  }
  const models = [...current.models];
  for (const said of reply.models) {
    const index = models.findIndex((model) => model.providerId === said.providerId &&
      namesOf(said).some((name) => namesOf(model).includes(name)));
    if (index === -1) {
      models.push({ ...said, ...fresh });
      continue;
    }
    const model = models[index]!;
    if (model.locked) continue;
    // The note keeps its own id; a reply that knows the model by another name adds that name as an alias.
    const aliases = otherNames(model.modelId, [...model.aliases ?? [], said.modelId, ...said.aliases ?? []]);
    const { modelId: _modelId, aliases: _aliases, providerId: _providerId, strengths: _s, weaknesses: _w, ...machine } = said;
    const { aliases: _old, ...kept } = update(model, said);
    models[index] = { ...kept, ...machine, ...aliases.length ? { aliases } : {} };
  }
  return { ...current, modes, vendors, models };
}

function factsOf(said: Facts): Facts {
  return Object.fromEntries(NOTE_FACTS.flatMap((key) => said[key] === undefined ? [] : [[key, said[key]]]));
}

function withoutFacts<T extends Facts>(note: T): T {
  const kept = { ...note };
  for (const key of NOTE_FACTS) delete kept[key];
  return kept;
}

/**
 * The page each applied fact cites, by its subject and fact. A later reply that states a subject's facts replaces them
 * whole (mergeRefreshReply), so each subject cites the pages of the last reply that states any of its facts.
 */
export function refreshSources(replies: readonly RefreshReply[]): RefreshSource[] {
  const bySubject = new Map<string, RefreshSource[]>();
  for (const { sources } of replies) {
    const grouped = new Map<string, RefreshSource[]>();
    for (const source of sources) {
      const key = subjectName(source.modeKind !== undefined ? { modeKind: source.modeKind }
        : { providerId: source.providerId!, ...source.modelId !== undefined ? { modelId: modelIdKey(source.modelId) } : {} });
      grouped.set(key, [...grouped.get(key) ?? [], source]);
    }
    for (const [key, cited] of grouped) bySubject.set(key, cited);
  }
  return [...bySubject.values()].flat();
}

/** The names other than the model's own id, one per model id: a respelling of a name already kept is no new name. */
function otherNames(modelId: string, names: readonly (string | undefined)[]): string[] {
  const seen = new Set([modelIdKey(modelId)]);
  return names.filter((name): name is string => {
    if (name === undefined || seen.has(modelIdKey(name))) return false;
    seen.add(modelIdKey(name));
    return true;
  });
}
