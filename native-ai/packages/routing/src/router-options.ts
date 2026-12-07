// How the router chat sees its options, in two tiers. The brief names one readable name per exact target
// (provider/mode/model@effort): a line per vendor with what sets it apart, then a line per mode with its kind, the
// capabilities that bear on a choice and the names to choose. The profile file says what each kind of mode, and each
// vendor's models, are good and bad at, so the planner chooses the kind and the vendor, then the model by the file.
// The router answers with a name, and resolveOptionNames maps it back to the exact target before any guard reads it.

import {
  groupBy, MODE_KIND_LABELS, MODE_KINDS, modelIdKey, modelNoteFor, NOTE_FACTS, vendorModels, requiredOperationsForWorkerDispatch,
  sha256, type ModeKind, type ModelNotes, type ResolvedTarget, type SurfaceKey,
} from '@native-ai/shared';

import type { RouterInput, TargetDecisionContext } from './types.ts';

const PROVIDER_DEFAULT = 'provider_default';

interface Named { targetId: string; key: SurfaceKey }

/** A model the folder's accounts offer, as the profile file lists it: its key and, where declared, its kind of mode. */
export interface ProfiledTarget extends Named { modeKind?: ModeKind }

/**
 * The readable name of every target the brief can mention, by targetId. A model reached through more than one account
 * gets a short account tag, so two names never meet; the name depends only on the target and its siblings.
 */
export function optionNames(input: RouterInput): Map<string, string> {
  const targets: Named[] = [
    ...input.eligible,
    ...input.activeSessions.map(({ target }) => target),
    ...input.outcomeContext.map(({ producerTarget }) => producerTarget),
    ...(input.unavailable ?? []),
  ];
  const accounts = new Map<string, Set<string>>();
  for (const { key } of targets) {
    const model = modelName(key);
    accounts.set(model, (accounts.get(model) ?? new Set()).add(key.accountBindingId));
  }
  return new Map(targets.map(({ targetId, key }) => {
    const model = modelName(key);
    const account = (accounts.get(model)?.size ?? 0) > 1 ? `~${sha256(key.accountBindingId).slice(0, 4)}` : '';
    return [targetId, `${model}${account}${key.effortId === PROVIDER_DEFAULT ? '' : `@${key.effortId}`}`];
  }));
}

/** The name the brief shows for a target, or its exact id when the brief has no key for it. */
export function optionName(names: ReadonlyMap<string, string>, targetId: string): string {
  return names.get(targetId) ?? targetId;
}

/** What a workspace operation lets an option take, in the words its entry uses. */
const OPERATION_WORDS = { workspace_read: 'file inputs', workspace_write: 'writes files' } as const;

/**
 * Coordinator text, such as a refusal's reason, in the brief's words: each exact target the brief names by its option
 * name, and each workspace operation with what it lets an option take.
 */
export function inBriefWords(text: string, names: ReadonlyMap<string, string>): string {
  const ids = [...names.keys()].sort((left, right) => right.length - left.length)
    .map((targetId) => targetId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const named = ids.length ? text.replace(new RegExp(ids.join('|'), 'g'), (targetId) => names.get(targetId)!) : text;
  return named.replace(/\bworkspace_(read|write)\b/g, (operation) =>
    `${operation} (${OPERATION_WORDS[operation as keyof typeof OPERATION_WORDS]})`);
}

/**
 * A line of an option entry: `head` names options, and on a mode's line what the mode can do, and is never cut; `note`,
 * the user's facts, may be shortened to fit the brief. The line reads `head`, `separator` and `note`, or `head` alone
 * when there is no note.
 */
export interface OptionLine { head: string; separator: ': ' | ' | '; note?: string }

export const optionLineText = ({ head, separator, note }: OptionLine): string => note ? `${head}${separator}${note}` : head;

const modeOf = ({ key }: { key: SurfaceKey }) => modelName({ ...key, modelId: PROVIDER_DEFAULT });

/**
 * One option entry per vendor: the vendor's line with what sets it apart from the other vendors, then a line per mode,
 * never cut, with its kind, what it can do and every exact name to choose in it, each account's together, weakest
 * effort first when the notes rank them. No model's facts: those are the profile file's (modelProfiles).
 */
export function optionEntries(
  options: readonly ResolvedTarget[],
  input: RouterInput,
  notes: ModelNotes,
): { key: string; lines: OptionLine[] }[] {
  const names = optionNames(input);
  return [...groupBy(options, ({ key }) => key.providerId)].map(([providerId, targets]) => {
    const vendor = noteLine(notes.vendors.find((note) => note.providerId === providerId));
    const modes = [...groupBy(targets, modeOf)].map(([, inMode]) => {
      const { nativeModeId } = inMode[0]!.key;
      const kind = input.targetContextById?.[inMode[0]!.targetId]?.modeKind;
      // The mode's own option, its default model, comes first.
      const choose = [...groupBy(inMode, ({ key }) => modelName(key))]
        .sort(([, [left]], [, [right]]) => Number(right!.key.modelId === PROVIDER_DEFAULT) -
          Number(left!.key.modelId === PROVIDER_DEFAULT))
        .map(([, offered]) => chooseNames(offered, input, notes, names)).join(', ');
      // The kind is said where the mode's own id does not already say it, as Cowork is a chat.
      return { head: `  mode ${nativeModeId}${kind && kind !== nativeModeId ? ` (${MODE_KIND_LABELS[kind]})` : ''}, ` +
        `${capabilityLine(inMode, input)}: ${choose}`, separator: ' | ' as const };
    });
    return {
      key: providerId,
      lines: [{ head: `- ${providerId}`, separator: ': ' as const, ...vendor ? { note: vendor } : {} }, ...modes],
    };
  });
}

/** A model's exact names to choose in one mode, each account's together, weakest effort first when the notes rank them. */
function chooseNames(
  offered: readonly ResolvedTarget[],
  input: RouterInput,
  notes: ModelNotes,
  names: ReadonlyMap<string, string>,
): string {
  const { key } = offered[0]!;
  const efforts = modelNoteFor(notes, key.providerId, key.modelId)?.efforts ?? [];
  const accounts = [...new Set(offered.map(({ key }) => key.accountBindingId))];
  const sorted = [...offered].sort((left, right) =>
    accounts.indexOf(left.key.accountBindingId) - accounts.indexOf(right.key.accountBindingId) ||
    effortRank(efforts, left.key.effortId) - effortRank(efforts, right.key.effortId));
  // An account's efforts of the model are written once, `name@{low|high}`; the reply schema keeps each exact name.
  const choose = accounts.flatMap((account) => {
    const own = sorted.filter(({ key }) => key.accountBindingId === account);
    const efforted = own.filter(({ key }) => key.effortId !== PROVIDER_DEFAULT);
    if (efforted.length < 2) return own.map(({ targetId }) => optionName(names, targetId));
    const [first] = efforted;
    const base = optionName(names, first!.targetId).slice(0, -(first!.key.effortId.length + 1));
    return [...own.filter(({ key }) => key.effortId === PROVIDER_DEFAULT).map(({ targetId }) => optionName(names, targetId)),
      `${base}@{${efforted.map(({ key }) => key.effortId).join('|')}}`];
  }).join(', ');
  const preferred = offered.some(({ targetId }) =>
    input.planningPreferences?.preferredTargetIds.includes(targetId));
  const ranked = new Set(offered.map(({ key }) => key.effortId)).size > 1
    ? (efforts.length ? '' : ' (effort order unknown)') : '';
  return `${choose}${preferred ? ' (preferred by the user)' : ''}${ranked}`;
}

type Noted = { strengths?: string; weaknesses?: string; updatedAt: string; origin: string };

/**
 * The profile file a planner reads its model from: what each kind of mode the options offer is good and bad at, then a
 * section per vendor the brief can name, with the kinds it offers, its own facts and a section per model it offers or
 * the notes know, each with its CLI id and efforts where the notes have them. It depends only on the notes and the
 * models the folder's accounts offer (`targets`, each with its kind of mode), never on one task's options, so it reads
 * the same for every task in the folder until either changes. The folder holds it at `MODEL_PROFILES_PATH`.
 */
export function modelProfiles(targets: readonly ProfiledTarget[], notes: ModelNotes): string {
  const kindOf = (target: ProfiledTarget) => target.modeKind;
  const kinds = MODE_KINDS.filter((kind) => targets.some((target) => kindOf(target) === kind));
  const lines = [
    '# Model profiles',
    '',
    "Native AI Coordinator writes this file from the user's model notes; an edit here is overwritten. Choose the kind " +
      'of mode first, then a vendor in OPTIONS that offers it, then that vendor\'s model here. A fact left out is ' +
      'unknown, not a weakness.',
    '',
    '## Modes',
    ...kinds.flatMap((kind) => ['', `### ${MODE_KIND_LABELS[kind]}`,
      ...factLines(notes.modes.find(({ modeKind }) => modeKind === kind))]),
  ];
  for (const [providerId, offered] of [...groupBy(targets, ({ key }) => key.providerId)].sort(([a], [b]) =>
    a.localeCompare(b))) {
    const offers = MODE_KINDS.filter((kind) => offered.some((target) => kindOf(target) === kind));
    lines.push('', `## ${providerId}`, '',
      ...offers.length ? [`Offers: ${offers.map((kind) => MODE_KIND_LABELS[kind]).join(', ')}.`] : [],
      ...factLines(notes.vendors.find((note) => note.providerId === providerId)));
    const ids = offered.flatMap(({ key }) => key.modelId === PROVIDER_DEFAULT ? [] : [key.modelId]);
    const models = vendorModels(notes, providerId, ids);
    // Targets that all run the vendor's default model say nothing of the models its accounts offer.
    if (ids.length === 0 && models.length) lines.push('Which models its accounts offer is not read; these are the noted ones.');
    for (const { modelId, offered: names, note } of models) {
      const also = [...names, ...note?.aliases ?? []].filter((name) => modelIdKey(name) !== modelIdKey(modelId));
      lines.push('', `### ${modelId}${also.length ? ` (also ${[...new Set(also)].sort().join(', ')})` : ''}`,
        ...names.length || ids.length === 0 ? [] : ['No connected account offers it now.'],
        ...note?.cliModelId ? [`- CLI: ${note.cliModelId}${note.efforts ? ` · efforts: ${note.efforts.join(', ')}` : ''}`]
          : note?.efforts ? [`- efforts: ${note.efforts.join(', ')}`] : [],
        ...factLines(note));
    }
  }
  return `${lines.join('\n')}\n`;
}

/** A note's facts as the profile file lists them, then its date; a subject with none says so. */
function factLines(note: Noted | undefined): string[] {
  const facts = NOTE_FACTS.flatMap((key) => note?.[key] ? [`- ${key}: ${note[key]!.replace(/\s+/g, ' ').trim()}`] : []);
  if (!note || facts.length === 0) return ['- no notes yet'];
  return [...facts, `- as of ${note.updatedAt.slice(0, 10)}${note.origin === 'user' ? ', written by the user' : ''}`];
}

/**
 * The usage of each option whose usage is known, as `allowanceText` words it; an unknown one is not listed. One
 * account's options in one mode that all read the same are one line, by the mode's name: its window limits them alike.
 */
export function usageEntries(
  options: readonly ResolvedTarget[],
  input: RouterInput,
  allowanceText: (allowance: TargetDecisionContext['allowance']) => string | undefined,
): { key: string; line: string }[] {
  const names = optionNames(input);
  const textOf = ({ targetId }: ResolvedTarget) => allowanceText(input.targetContextById?.[targetId]?.allowance ?? 'unknown');
  const accounts = groupBy(options, modeOf);
  return [...groupBy(options, (option) => `${modeOf(option)} ${option.key.accountBindingId}`)].flatMap(([, pool]) => {
    const texts = new Set(pool.map(textOf));
    const [text] = texts;
    if (pool.length > 1 && texts.size === 1 && text !== undefined) {
      const mode = modeOf(pool[0]!);
      const several = new Set(accounts.get(mode)!.map(({ key }) => key.accountBindingId)).size > 1;
      const account = several ? `~${sha256(pool[0]!.key.accountBindingId).slice(0, 4)}` : '';
      return [{ key: `usage ${mode}${account}`, line: `- ${mode}${account}, every option: ${text}` }];
    }
    return pool.flatMap((option) => {
      const known = textOf(option);
      return known === undefined ? []
        : [{ key: `usage ${option.targetId}`, line: `- ${optionName(names, option.targetId)}: ${known}` }];
    });
  });
}

function modelName(key: SurfaceKey): string {
  return [key.providerId, key.nativeModeId, ...key.modelId === PROVIDER_DEFAULT ? [] : [key.modelId]].join('/');
}

function effortRank(efforts: readonly string[], effortId: string): number {
  const rank = efforts.indexOf(effortId);
  return rank === -1 ? efforts.length : rank;
}

/** A vendor's facts on one line, then their date; empty when it states none. */
function noteLine(note: Noted | undefined): string {
  const facts = NOTE_FACTS.flatMap((key) => note?.[key] ? [`${key}: ${note[key]!.replace(/\s+/g, ' ').trim()}`] : []);
  if (!note || facts.length === 0) return '';
  return `${facts.join(' | ')} (${note.updatedAt.slice(0, 10)}${note.origin === 'user' ? ', yours' : ''})`;
}

/** Whether a new assignment on every one of `targets` may take file inputs, by the rule the guard holds a dispatch to. */
function takesFileInputs(input: RouterInput, targets: readonly { targetId: string }[]): boolean {
  return targets.every(({ targetId }) => {
    const operations = input.operationSupportByTarget?.[targetId] ?? [];
    return requiredOperationsForWorkerDispatch(input.taskConstraints?.requiredOps, 'files')
      .every((operation) => operations.includes(operation));
  });
}

/**
 * What every option of a mode entry can do. Each option's reach of the folder is its context's `reachesWorkspace`:
 * options that all reach it work in the folder, reading and writing files there, and options none of which reach it
 * get only the text a step supplies, its inputs inline; options that take no file inputs, by the rule the guard holds a
 * dispatch to, say so. Then the export the app saves of their reports, and their integration's maturity.
 */
function capabilityLine(targets: readonly ResolvedTarget[], input: RouterInput): string {
  const maturity = input.targetContextById?.[targets[0]!.targetId]?.maturity;
  const reaches = targets.map(({ targetId }) => input.targetContextById?.[targetId]?.reachesWorkspace === true);
  const exportsPdf = targets.every(({ targetId }) => input.targetContextById?.[targetId]?.nativeExport === 'pdf');
  const shape = reaches.every(Boolean) ? 'works in the folder' : !takesFileInputs(input, targets) ? 'takes no file inputs'
    : reaches.some(Boolean) ? 'takes file inputs' : 'supplied text only';
  // The dispatcher presses the product's Export once the report is collected, so the worker exports nothing itself.
  return [shape, ...exportsPdf ? ['the app saves its PDF export'] : [], ...maturity ? [`maturity ${maturity}`] : []]
    .join('; ');
}
