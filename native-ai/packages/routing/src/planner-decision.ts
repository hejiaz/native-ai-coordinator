// The planner's decision: send work, ask the user, or finish, in six fields. It is the one decision contract: the
// harness acts on it as the planner made it and records it so. For each sent step the harness resolves the action it
// stands for, filling every id and pinned revision itself and offering only choices that are valid now, so a choice it
// can resolve is never refused for bookkeeping.

import {
  digest, exactly, isNativeSessionUsable, jsonObjects, map, parse,
  record, SchemaError, text, v, variant, type NativeOperation, type ResolvedTarget,
} from '@native-ai/shared';
import { optionName, optionNames } from './router-options.ts';
import type { RouterInput } from './types.ts';

const words = () => v.pipe(text(), v.trim());
const plan = () => v.optional(words());

const Step = record({
  to: words(),
  instruction: words(),
  inputs: v.optional(v.array(words(), 'must be a list (a JSON array)')),
  /** The path, from the workspace root, in the task's working folder that the step's reply is saved as, only for a step whose reply itself is the deliverable. */
  save_as: v.optional(words()),
});
export type PlannerStep = v.InferOutput<typeof Step>;

const PlannerDecisionSchema = variant('kind', [
  record({
    kind: v.literal('send'),
    steps: v.pipe(v.array(Step, 'must be a list (a JSON array)'),
      v.check((steps) => steps.length > 0, 'must contain at least one step')),
    plan: plan(),
  }),
  record({ kind: v.literal('ask'), question: words(), plan: plan() }),
  record({ kind: v.literal('wait'), plan: plan() }),
  record({
    kind: v.literal('finish'), answer: v.optional(words()),
    /** The task's final files, by path from the workspace root: its result, which the user sees first. */
    files: v.optional(v.array(words(), 'must be a list (a JSON array)')),
    plan: plan(),
  }),
]);
export type PlannerDecision = v.InferOutput<typeof PlannerDecisionSchema>;

/** A planner reply, or a step of one, the harness cannot read or resolve; its message says what to send instead. */
export class PlannerDecisionError extends SchemaError {}

const id = () => v.pipe(text(), v.trim());
const ids = () => v.array(id(), 'must be a list (a JSON array)');
/** What a step is given, its inputs pinned at the revisions the brief showed, and the file its reply is saved as. */
const work = {
  artifactIds: ids(),
  artifactRevisions: map(id(), digest(), 'must be an object keyed by id'),
  saveAs: v.optional(id()),
};
const ExecutableAction = variant('kind', [
  record({
    actionId: id(), kind: exactly('create_assignment'), targetId: id(),
    objective: id(), ...work,
  }),
  record({
    actionId: id(), kind: exactly('continue_session'), sessionId: id(),
    instruction: id(), ...work,
  }),
]);
/** The action a sent step resolved to: its exact target or session, and its inputs at pinned revisions. */
export type ExecutableAction = v.InferOutput<typeof ExecutableAction>;

/** Whether `value` is an executable action exactly as written, without rewriting it the way parsing does. */
export const isExecutableAction = (value: unknown): value is ExecutableAction => v.is(ExecutableAction, value);

export function parseExecutableAction(value: unknown): ExecutableAction {
  return parse(ExecutableAction, value, 'action', PlannerDecisionError);
}

/** Whether `value` is a planner decision as the harness records it. */
export const isPlannerDecision = (value: unknown): value is PlannerDecision => v.is(PlannerDecisionSchema, value);

const DECISION_FIELDS = ['kind', 'steps', 'question', 'answer', 'files', 'plan'] as const;
const STEP_FIELDS = ['to', 'instruction', 'inputs', 'save_as'] as const;

/** `value`'s own `fields` that hold something: a field outside the contract, or an empty one, is no decision's part. */
function known(value: unknown, fields: readonly string[]): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key, field]) => fields.includes(key) &&
    field !== null && field !== '' && !(Array.isArray(field) && field.length === 0 && key !== 'steps')));
}

/** The decision a planner reply carries: its first JSON object, read for the six fields alone. */
export function parsePlannerDecision(reply: string): PlannerDecision {
  const [value] = jsonObjects(reply);
  if (value === undefined) throw new PlannerDecisionError('planner reply holds no valid JSON object');
  // A decision wrapped in one key, such as {"decision": {...}} or {"send": {...}}, is the decision it wraps.
  const wrapped = Object.values(value);
  const unwrapped = !('kind' in value) && wrapped.length === 1 && wrapped[0] !== null && typeof wrapped[0] === 'object' &&
    'kind' in wrapped[0] ? wrapped[0] : value;
  const decision = known(unwrapped, DECISION_FIELDS) as Record<string, unknown>;
  if (Array.isArray(decision.steps)) decision.steps = decision.steps.map((step) => known(step, STEP_FIELDS));
  if (decision.kind !== 'send') delete decision.steps;
  // Every finish is accepted (owner, 2026-10-26): what a files field holds that is no path is dropped, not refused.
  const files = Array.isArray(decision.files)
    ? decision.files.filter((path): path is string => typeof path === 'string' && path.trim() !== '') : [];
  if (decision.kind === 'finish' && files.length > 0) decision.files = files;
  else delete decision.files;
  return parse(PlannerDecisionSchema, decision, 'planner decision', PlannerDecisionError);
}

/** Where a step goes: a new chat on an option, or the next turn in a session. */
type Destination = { targetId: string } | { sessionId: string; target: ResolvedTarget };

/** A sent decision as the harness acts on it: an action id for each step, and the actions of the steps it sends now. */
export interface ResolvedSend {
  actionIds: string[];
  actions: ExecutableAction[];
}

/**
 * The actions a send stands for. A step goes where the name the brief gives an option or a session sends it (menu); a
 * session that cannot take another turn becomes a new chat on its option. Its inputs are pinned at the revisions the
 * brief showed. A step that takes another step's output from the same decision waits for it: it gets its id now and is
 * checked against the menu and its other inputs as every step is, and gets its action once that output is ready (see
 * `resolveStep`). A choice the menu does not offer is refused with what the menu holds. Its steps are numbered after
 * every step id the task's earlier decisions were given, sent or not.
 */
export function resolveSend(
  decision: Extract<PlannerDecision, { kind: 'send' }>, input: RouterInput, issued: readonly string[],
): ResolvedSend {
  const first = 1 + Math.max(0, ...issued.map((id) => Number(/^step-(\d+)$/.exec(id)?.[1] ?? 0)));
  const actionIds = decision.steps.map((_, index) => `step-${first + index}`);
  const actions: ExecutableAction[] = [];
  decision.steps.forEach((step, index) => {
    const positions = earlierSteps(step);
    const outside = positions.find((position) => position < 1 || position > index);
    if (outside !== undefined) {
      throw new PlannerDecisionError(`step ${index + 1} takes #${outside}, which is not an earlier step of this decision`);
    }
    const action = resolveStep(step, actionIds[index]!, input, new Map(positions.map((position) => [position, []])));
    if (positions.length === 0) actions.push(action);
  });
  return { actionIds, actions };
}

/** The earlier steps of its own decision a step takes the output of, by position. */
export function earlierSteps(step: PlannerStep): number[] {
  return (step.inputs ?? []).flatMap((reference) => {
    const match = /^#(\d+)$/.exec(reference);
    return match ? [Number(match[1])] : [];
  });
}

/**
 * One step as an executable action, once every input it takes is ready: `#n` references resolve through `outputs`,
 * the files each earlier step of the same decision produced.
 */
export function resolveStep(
  step: PlannerStep,
  actionId: string,
  input: RouterInput,
  outputs: ReadonlyMap<number, readonly string[]> = new Map(),
): ExecutableAction {
  const destination = destinationOf(step.to, input);
  const targetId = 'targetId' in destination ? destination.targetId : destination.target.targetId;
  const textOnly = input.targetContextById?.[targetId]?.reachesWorkspace !== true;
  const artifactIds = [...new Set((step.inputs ?? []).flatMap((reference) =>
    inputArtifactIds(reference, input, outputs, textOnly)))];
  // Only a ready file has a revision to hand in, which the artifact schema makes it carry; whether it is still those
  // bytes is the send start's to check (resolveReadyFileInputs). Every input is one of the task's artifacts: a step's
  // files are among them (buildPlanningInput), and a reference resolves only to one of them. A refusal names the file by
  // its path, as the brief does.
  const artifactRevisions = Object.fromEntries(artifactIds.map((artifactId) => {
    const artifact = input.artifacts.find((candidate) => candidate.artifactId === artifactId)!;
    if (artifact.readiness !== 'ready') {
      throw new PlannerDecisionError(
        `input ${artifact.relativePath} is not a ready file to hand in (${artifact.readiness})`);
    }
    return [artifactId, artifact.revisionHash!];
  }));
  const work = { artifactIds, artifactRevisions, ...step.save_as === undefined ? {} : { saveAs: step.save_as } };
  return 'sessionId' in destination
    ? {
        actionId, kind: 'continue_session', sessionId: destination.sessionId,
        instruction: step.instruction, ...work,
      }
    : { actionId, kind: 'create_assignment', targetId, objective: step.instruction, ...work };
}

/**
 * The name the brief gives a session, which a step's `to` continues it by: the latest of the task's steps that ran in
 * it, with the earlier ones, oldest first. A session that ran none of the task's steps (one pinned or offered from
 * outside the task) keeps its id.
 */
export function sessionName(steps: RouterInput['steps'], sessionId: string): { name: string; earlier: string[] } {
  const ran = steps.filter((step) => step.sessionId === sessionId).map(({ label }) => label);
  return { name: ran.at(-1) ?? sessionId, earlier: ran.slice(0, -1) };
}

/** Where `to` sends a step, by the menu the brief showed (menu). */
function destinationOf(to: string, input: RouterInput): Destination {
  const name = to.trim();
  const choices = menu(input);
  const destination = choices.get(name);
  if (destination) return destination;
  throw new PlannerDecisionError(`"${name}" is not an option or session the brief offers; ` +
    `send to one of: ${[...choices.keys()].join(', ') || 'none'}`);
}

/**
 * The options a step may open a new chat on. A task pinned to exact sessions only continues those, so under its pin
 * there are none.
 */
export function newChatOptions(input: RouterInput): readonly ResolvedTarget[] {
  return input.taskConstraints?.pinSessionIds ? [] : input.eligible;
}

/**
 * Where a step sent to `session` goes: the session itself when it can take a turn, otherwise a new chat on its option
 * when one may be opened; undefined when neither.
 */
export function sessionDestination(
  session: RouterInput['activeSessions'][number],
  input: RouterInput,
): Destination | undefined {
  if (sessionTakesTurn(session, input)) return { sessionId: session.sessionId, target: session.target };
  const option = newChatOptions(input).find(({ targetId }) => targetId === session.target.targetId);
  return option && { targetId: option.targetId };
}

/**
 * Each name a step's `to` may give, with where it sends the step: every option a new chat may open on, by its option
 * name, and every session by each name the brief gives it (sessionName: each step that ran in it, latest first, or its
 * id when it ran none), wherever sessionDestination sends it. The reply schema's choices, the refusal's list and
 * destinationOf all read it. A name two options share names neither.
 */
function menu(input: RouterInput): Map<string, Destination> {
  const choices = new Map<string, Destination>();
  const names = optionNames(input);
  const shared = new Set<string>();
  for (const { targetId } of newChatOptions(input)) {
    const name = optionName(names, targetId);
    if (choices.has(name)) shared.add(name);
    choices.set(name, { targetId });
  }
  for (const name of shared) choices.delete(name);
  for (const session of input.activeSessions) {
    const destination = sessionDestination(session, input);
    const { name, earlier } = sessionName(input.steps, session.sessionId);
    if (destination) for (const label of [name, ...earlier]) if (!choices.has(label)) choices.set(label, destination);
  }
  return choices;
}

/**
 * The JSON Schema of a decision, for a client that holds its reply to one: a step goes only to a choice on the menu.
 * Every field is required and none other allowed, as a strict structured output requires; one the decision leaves out
 * is null, which the parse reads as absent.
 */
export function plannerReplySchema(input: RouterInput): Record<string, unknown> {
  const choices = [...menu(input).keys()];
  const string = { type: 'string' };
  const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
  const object = (properties: Record<string, object>) =>
    ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
  const step = object({
    to: choices.length > 0 ? { type: 'string', enum: choices } : string,
    instruction: string,
    inputs: nullable({ type: 'array', items: string }),
    save_as: nullable(string),
  } satisfies Record<typeof STEP_FIELDS[number], object>);
  return object({
    kind: { type: 'string', enum: ['send', 'ask', 'wait', 'finish'] },
    steps: nullable({ type: 'array', items: step }),
    question: nullable(string),
    answer: nullable(string),
    files: nullable({ type: 'array', items: string }),
    plan: nullable(string),
  } satisfies Record<typeof DECISION_FIELDS[number], object>);
}

/** Whether a session can take its next turn: it is open, and its option can reattach and start an idle turn. */
export function sessionTakesTurn(session: RouterInput['activeSessions'][number], input: RouterInput): boolean {
  return isNativeSessionUsable(session.state) &&
    optionContinuesSessions(input.operationSupportByTarget?.[session.target.targetId]) &&
    !input.taskConstraints?.excludeSessionIds?.includes(session.sessionId);
}

/** Whether a session on an option with `operations` can take its next turn: it reattaches and starts an idle turn. */
export function optionContinuesSessions(operations: readonly NativeOperation[] | undefined): boolean {
  return Boolean(operations?.includes('attach') && operations.includes('activate_idle_turn'));
}

/**
 * The artifacts an input reference names, by the names the brief shows: an earlier step's output, or a file by path. A
 * path names the revision now at it, the one the artifact store has not superseded. A step's output sent to a session
 * that reads supplied text only (`textOnly`) is the step's files such a turn carries alone, so a report a product also
 * exported as a PDF goes as its text; a file named by its path is given as named, and its send says if it cannot take it.
 */
function inputArtifactIds(
  reference: string,
  input: RouterInput,
  outputs: ReadonlyMap<number, readonly string[]>,
  textOnly: boolean,
): readonly string[] {
  const position = /^#(\d+)$/.exec(reference)?.[1];
  const step = position === undefined ? input.steps.find(({ label }) => label === reference) : undefined;
  if (position !== undefined || step) {
    const produced = position !== undefined ? outputs.get(Number(position)) : step!.artifactIds;
    if (!produced) throw new PlannerDecisionError(`${reference} has produced no output yet`);
    // A deferred step's `#n` resolves to no files when its decision is made (resolveSend); a step names its files.
    if (step && produced.length === 0) throw new PlannerDecisionError(`${reference} produced no file to hand in`);
    if (!textOnly) return produced;
    const readable = produced.filter((artifactId) => !input.notInlineArtifactIds?.includes(artifactId));
    if (produced.length > 0 && readable.length === 0) {
      throw new PlannerDecisionError(`${reference} produced no file a session reading supplied text only can take; ` +
        'send it to an option that reads the workspace folder');
    }
    return readable;
  }
  const artifact = input.artifacts.find((candidate) =>
    candidate.relativePath === reference && candidate.readiness !== 'superseded');
  if (artifact) return [artifact.artifactId];
  throw new PlannerDecisionError(`input "${reference}" is no file in the folder or the brief and no step; name a file path ` +
    'in the folder or the brief, a step such as step-1 for its output files, or #n for step n of this decision');
}
