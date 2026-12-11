import { boundedText, sharedLength } from './bounded-text.ts';

/** One of the user's instructions to a task: its revision, which numbers it, its words and, where known, when. */
export interface OwnerInstruction {
  revision: number;
  text: string;
  createdAt?: string;
}

/**
 * The files the coordinator writes in a task's folder: the instructions, the planner's plan, and the folder list a
 * planner that does not read the folder is attached.
 */
export const TASK_MEMORY_FILES = { instructions: 'task.md', plan: 'plan.md', folderList: 'folder-files.md' } as const;

/** The model profiles every planner turn carries: one file per working folder, in its app folder, shared by its tasks. */
export const MODEL_PROFILES_PATH = '.native-ai/model-profiles.md';

/** How the instructions read together, said wherever they are listed. */
const OWNER_INSTRUCTIONS_RULE =
  'oldest first; instruction 1 is the goal, and the latest wins where they conflict';

/**
 * The instructions as a turn that carries them states them, under `heading`, each with the day it was given: a lone one
 * inline, several listed oldest first under the rule of how they read together.
 */
export function datedInstructions(heading: string, instructions: readonly Required<OwnerInstruction>[]): string {
  const { title, lone, lines } = datedInstructionLines(heading, instructions);
  return lone ? `${title}: ${lines[0]!.line}` : [`${title}:`, ...lines.map(({ line }) => line)].join('\n');
}

/**
 * datedInstructions' parts, within `maxBytes` as formatOwnerInstructions bounds them, for a reader that lays them out
 * itself: the heading's `title`, whether it is `lone` (its one line follows the title on the same line), and the
 * `lines`, keyed by revision for a reader that shows only what changed.
 */
export function datedInstructionLines(heading: string, instructions: readonly OwnerInstruction[], maxBytes = Infinity):
  { title: string; lone: boolean; lines: Array<{ key: string; line: string }> } {
  const dated = instructions.map(({ createdAt, ...instruction }) =>
    ({ ...instruction, ...createdAt ? { createdAt: createdAt.slice(0, 10) } : {} }));
  if (dated.length === 1) {
    const { revision, text, createdAt } = dated[0]!;
    return { title: `${heading}${createdAt ? ` (${createdAt})` : ''}`, lone: true,
      lines: [{ key: `instruction ${revision}`, line: boundedText(text, maxBytes) }] };
  }
  return { title: `${heading}, ${OWNER_INSTRUCTIONS_RULE}`, lone: false,
    lines: formatOwnerInstructions(dated, maxBytes).map(({ key, line }) => ({ key, line: `- ${line}` })) };
}

/** The shortest an instruction between the first and the latest is cut to, so it still says what it is about. */
const MIN_INSTRUCTION_BYTES = 96;

/**
 * The instructions as datedInstructionLines lists several: one line each, oldest first, keyed by revision for a reader
 * that shows only what changed. Within `maxBytes`, a lone instruction takes all of it; otherwise the first (the goal)
 * and the latest keep up to a quarter of it each and the ones between share the rest at one length; when even the
 * shortest length does not fit them all, the oldest of them give way to one line saying which.
 */
function formatOwnerInstructions(
  instructions: readonly OwnerInstruction[],
  maxBytes = Infinity,
): Array<{ key: string; line: string }> {
  const lines = [...instructions].sort((left, right) => left.revision - right.revision).map(
    ({ revision, text, createdAt }) => ({
      key: `instruction ${revision}`, revision,
      line: `Instruction ${revision}${createdAt ? ` (${createdAt})` : ''}: ${text}`,
    }),
  );
  const cutTo = (cap: number) => ({ key, line }: { key: string; line: string }) => ({ key, line: boundedText(line, cap) });
  if (lines.length < 2 || maxBytes === Infinity) return lines.map(cutTo(maxBytes));
  const quarter = cutTo(Math.floor(maxBytes / 4));
  const size = (line: string) => Buffer.byteLength(line, 'utf8') + 1;
  const first = quarter(lines[0]!);
  const latest = quarter(lines.at(-1)!);
  let budget = maxBytes - size(first.line) - size(latest.line);
  let between = lines.slice(1, -1);
  const omitted: Array<{ key: string; line: string }> = [];
  if (between.length * (MIN_INSTRUCTION_BYTES + 1) > budget) {
    const omittedLine = (to: number) => `(instructions 2 to ${to} omitted to fit)`;
    const latestRevision = lines.at(-1)!.revision;
    budget -= size(omittedLine(latestRevision));
    between = between.slice(between.length - Math.max(0, Math.floor(budget / (MIN_INSTRUCTION_BYTES + 1))));
    omitted.push({ key: 'omitted', line: omittedLine((between[0]?.revision ?? latestRevision) - 1) });
  }
  const cap = sharedLength(budget, between.map(({ line }) => size(line)), MIN_INSTRUCTION_BYTES + 1);
  return [first, ...omitted, ...between.map(({ key, line }) => ({ key, line: boundedText(line, cap - 1) })), latest];
}
