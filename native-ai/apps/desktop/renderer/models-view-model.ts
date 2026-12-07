import {
  MODE_KIND_LABELS, MODE_KINDS, modelIdKey, modelNoteFor, NOTE_FACT_LABELS, NOTE_FACTS, subjectName, vendorModels,
  type ModelNotes, type ModelNotesRefresh, type NoteFact, type RefreshSubject, type VendorModel,
} from '@native-ai/shared/browser';

import type { ReadResults } from '../shared/contracts.ts';
import { relativeTime } from './format.ts';
import { productNames, settingLabel } from './target-display.ts';

type Target = ReadResults['connection_status']['targets'][number];

/** A note as Settings shows it: what it says and how it was written; absent on a subject with no note yet. */
export interface NoteState {
  strengths?: string;
  weaknesses?: string;
  updatedAt: string;
  locked: boolean;
  origin: 'seed' | 'user' | 'refresh';
}

/** One subject's row: a kind of mode, a vendor, or a model, which every edit addresses. */
export interface NoteRow {
  subject: RefreshSubject;
  title: string;
  /** Where the subject is offered: a model's products, the one place it is shown however many offer it. */
  caption?: string;
  note?: NoteState;
  /** Who wrote it and when, with its lock. */
  badge?: string;
}

/** A vendor folded on its own: its own note, the models its accounts offer, and the noted ones none offers now. */
export interface VendorNotes {
  providerId: string;
  /** Its products as the connected accounts name them; empty for a vendor no account connects. */
  products: string;
  vendor: NoteRow;
  /** Whether the app reads which models its accounts offer; false for a connected vendor with no model picker. */
  offeredKnown: boolean;
  /** The models its accounts offer, or, where the app does not read that, every noted one. */
  models: NoteRow[];
  notOffered: NoteRow[];
}

/** The text the user writes for some of a note's facts; a blank text leaves that fact unknown. */
export type NotesText = Partial<Record<NoteFact, string>>;

const ORIGIN_LABELS: Record<NoteState['origin'], string> = {
  seed: 'Shipped notes', user: 'Your notes', refresh: 'Refreshed',
};
const PROVIDER_DEFAULT = 'provider_default';

/**
 * The notes in the tiers the planner reads them: one row per kind of mode, the same at every vendor; then each vendor,
 * connected ones first, with its own row, a row per model its accounts offer (one per model however many products
 * offer it, as the planner matches a model by its note), and the models the notes know that no account offers now.
 */
export function notesView(
  notes: ModelNotes, now: string, targets: readonly Target[],
): { modes: NoteRow[]; vendors: VendorNotes[] } {
  const row = (subject: RefreshSubject, title: string, note: NoteState | undefined, caption?: string): NoteRow => ({
    subject, title, ...caption ? { caption } : {}, ...note ? { note, badge: badge(note, now) } : {},
  });
  const modes = MODE_KINDS.map((modeKind) =>
    row({ modeKind }, MODE_KIND_LABELS[modeKind], notes.modes.find((note) => note.modeKind === modeKind)));
  const identities = targets.map(({ identity }) => identity);
  const connected = [...new Set(identities.map(({ providerId }) => providerId))];
  const providers = [...new Set([...connected, ...notes.vendors.map(({ providerId }) => providerId),
    ...notes.models.map(({ providerId }) => providerId)])]
    .sort((left, right) => Number(connected.includes(right)) - Number(connected.includes(left)) || left.localeCompare(right));
  const vendors = providers.map((providerId) => {
    const offered = identities.filter((identity) => identity.providerId === providerId &&
      identity.modelId !== PROVIDER_DEFAULT);
    const models = vendorModels(notes, providerId, offered.map(({ modelId }) => modelId));
    // A connected vendor whose targets all run its default model has no model list the app reads.
    const offeredKnown = offered.length > 0 || !connected.includes(providerId);
    const modelRow = ({ modelId, offered: names, note }: VendorModel) => {
      const also = [...names, ...note?.aliases ?? []].filter((name) => modelIdKey(name) !== modelIdKey(modelId));
      const products = [...new Set(offered.filter((identity) => names.includes(identity.modelId))
        .map(({ displayName }) => displayName))];
      return row({ providerId, modelId }, `${settingLabel(modelId)}${also.length ? ` (also ${[...new Set(also)]
        .join(', ')})` : ''}`, note, products.length ? `In ${products.join(', ')}` : undefined);
    };
    return {
      providerId,
      products: productNames(identities.filter((identity) => identity.providerId === providerId)),
      vendor: row({ providerId }, 'All of its models and modes', notes.vendors.find((note) => note.providerId === providerId)),
      offeredKnown,
      models: models.filter(({ offered: names }) => !offeredKnown || names.length > 0).map(modelRow),
      notOffered: offeredKnown ? models.filter(({ offered: names }) => names.length === 0).map(modelRow) : [],
    };
  });
  return { modes, vendors };
}

function badge(note: NoteState, now: string): string {
  return `${ORIGIN_LABELS[note.origin]} · updated ${relativeTime(note.updatedAt, now)}${note.locked ? ' · locked' : ''}`;
}

/** The parts of the model notes an unsaved draft changes, in words. */
export function notesChanges(saved: ModelNotes | undefined, draft: ModelNotes | undefined): string[] {
  if (!draft) return [];
  const changed = (key: 'modes' | 'vendors' | 'models') => JSON.stringify(draft[key]) !== JSON.stringify(saved?.[key]);
  return [
    ...draft.plannerInstructions !== saved?.plannerInstructions ? ['planner instructions'] : [],
    ...JSON.stringify(draft.plans) !== JSON.stringify(saved?.plans) ? ['your plans'] : [],
    ...changed('modes') ? ['the notes on modes'] : [],
    ...changed('vendors') || changed('models') ? ['the notes on vendors and models'] : [],
  ];
}

/**
 * Text the user writes becomes their locked note, dated now, so a refresh never overwrites it; they can unlock it
 * again. A subject with no note yet gets one. A fact whose text they clear is unknown.
 */
export function editNote(notes: ModelNotes, subject: RefreshSubject, text: NotesText, now: string): ModelNotes {
  return changeNote(notes, subject, (note) => {
    const edited = { ...note, origin: 'user' as const, locked: true, updatedAt: now };
    for (const key of NOTE_FACTS) {
      const value = text[key];
      if (value === undefined) continue;
      if (value.trim()) edited[key] = value;
      else delete edited[key];
    }
    return edited;
  }, now);
}

export function setNoteLocked(notes: ModelNotes, subject: RefreshSubject, locked: boolean): ModelNotes {
  return changeNote(notes, subject, (note) => ({ ...note, locked }), new Date(0).toISOString());
}

export function removeNote(notes: ModelNotes, subject: RefreshSubject): ModelNotes {
  if ('modeKind' in subject) return { ...notes, modes: notes.modes.filter(({ modeKind }) => modeKind !== subject.modeKind) };
  if (subject.modelId === undefined) {
    return { ...notes, vendors: notes.vendors.filter(({ providerId }) => providerId !== subject.providerId) };
  }
  const note = modelNoteFor(notes, subject.providerId, subject.modelId);
  return { ...notes, models: notes.models.filter((model) => model !== note) };
}

/** The plan the user holds with a provider, by its name; a blank name leaves it unknown. */
export function setProviderPlan(notes: ModelNotes, providerId: string, plan: string): ModelNotes {
  const { [providerId]: _previous, ...plans } = notes.plans;
  return { ...notes, plans: plan.trim() ? { ...plans, [providerId]: plan } : plans };
}

/** Changes a subject's note, or the new note `change` makes of an empty one dated `now` when it has none. */
function changeNote(
  notes: ModelNotes, subject: RefreshSubject, change: <T extends NoteState>(note: T) => T, now: string,
): ModelNotes {
  const empty = { updatedAt: now, locked: false, origin: 'user' as const };
  if ('modeKind' in subject) {
    const index = notes.modes.findIndex(({ modeKind }) => modeKind === subject.modeKind);
    return { ...notes, modes: index === -1 ? [...notes.modes, change({ modeKind: subject.modeKind, ...empty })]
      : notes.modes.map((note, position) => position === index ? change(note) : note) };
  }
  if (subject.modelId === undefined) {
    const index = notes.vendors.findIndex(({ providerId }) => providerId === subject.providerId);
    return { ...notes, vendors: index === -1 ? [...notes.vendors, change({ providerId: subject.providerId, ...empty })]
      : notes.vendors.map((note, position) => position === index ? change(note) : note) };
  }
  const found = modelNoteFor(notes, subject.providerId, subject.modelId);
  return { ...notes, models: found === undefined
    ? [...notes.models, change({ providerId: subject.providerId, modelId: subject.modelId, ...empty })]
    : notes.models.map((note) => note === found ? change(note) : note) };
}

/** One line about the latest refresh, or nothing when none has run. Undo reverts it only while it is the last change. */
export function refreshStatus(refresh: ModelNotesRefresh | null | undefined, revision: number | undefined): string | undefined {
  if (!refresh) return undefined;
  if (refresh.state === 'running') return 'Refresh running as a task. If that task is paused or waiting, stop it to start another refresh.';
  if (refresh.state === 'applied') {
    const applied = refresh.appliedRevision === revision
      ? `The last refresh was applied as revision ${refresh.appliedRevision}. Undo reverts it.`
      : `The last refresh was applied as revision ${refresh.appliedRevision}; the notes have changed since.`;
    const leftOut = refresh.detail?.replace(/\.$/, '');
    return leftOut ? `${applied} It left out what broke the refresh rules: ${leftOut}.` : applied;
  }
  return `The last refresh changed nothing: ${(refresh.detail ?? 'its task did not finish').replace(/\.$/, '')}.`;
}

/** The page the last applied refresh cited for each fact, by the subject as its row names it, and the fact. */
export function refreshSourceLines(
  refresh: ModelNotesRefresh | null | undefined,
  targets: readonly Target[],
): string[] {
  return (refresh?.sources ?? []).map(({ modeKind, providerId, modelId, fact, url }) => {
    const vendor = providerId === undefined ? '' : productNames(targets.map(({ identity }) => identity)
      .filter((identity) => identity.providerId === providerId)) || providerId;
    const subject = modeKind !== undefined ? `${MODE_KIND_LABELS[modeKind]} mode`
      : modelId !== undefined ? `${vendor} ${modelId}` : vendor;
    return `${subject}, ${NOTE_FACT_LABELS[fact]}: ${url}`;
  });
}

/** A subject's key, for a list of rows. */
export function noteRowKey({ subject }: NoteRow): string {
  return subjectName(subject);
}
