import type {
  AccountObservationRecord,
  AttemptState,
  BindingMethod,
  NativeFailureClassification,
  NativeOperation,
  NativeTurnBase,
  OperationCapability,
  Provenance,
  ReadyFileArtifactRef,
  ResolvedTarget,
  SessionIdentity,
  SubscriptionResourceObservation,
  TurnRequest,
} from '@native-ai/shared';
import {
  AGENT_FOLDER_ROOT, everyOperation, PENDING_NATIVE_LOCATOR, RefusedFileError, TASK_MEMORY_FILES,
} from '@native-ai/shared';
import {
  deliverableName, presentSource, sessionOutputFolder, isFresh, SnapshotInputLimitError, type LocatedFileArtifact, type PresentedSource,
} from '@native-ai/workspace';
export type { SubscriptionResourceObservation, TurnRequest } from '@native-ai/shared';

/** The ready file of its workspace an artifact id names, with the root of the checkout it sits in; for any other row of
 *  the workspace, only the path it was recorded at; undefined for an id no row of the workspace has. The resolver alone
 *  decides this; nothing it returns is checked for it again. */
export type ArtifactResolver = (artifactId: string) =>
  Promise<{ artifact: ReadyFileArtifactRef; sourceRoot: string } | { unresolvedPath: string } | undefined>;

/**
 * One file's currency: the ready file `artifactId` names, still at `revision` in its own checkout. Refuses, in this
 * order, an id the resolver does not resolve, a file at another revision, and a file whose bytes are no longer it,
 * each naming the file by its path, as the planner's brief does, and by the id only when no row of the workspace has it.
 */
export async function resolveReadyFileInput(
  resolver: ArtifactResolver,
  artifactId: string,
  revision: string | undefined,
): Promise<LocatedFileArtifact> {
  const source = await resolver(artifactId);
  if (!source || 'unresolvedPath' in source) {
    throw new AdapterOperationError(`input artifact is not resolvable: ${source?.unresolvedPath ?? artifactId}`);
  }
  const { artifact, sourceRoot } = source;
  if (revision !== artifact.revisionHash) {
    throw new AdapterOperationError(`input artifact revision changed before send: ${artifact.relativePath}`);
  }
  if (!(await isFresh(sourceRoot, artifact))) {
    throw new AdapterOperationError(`input artifact revision is stale or missing: ${artifact.relativePath}`);
  }
  return { ...artifact, sourceRoot };
}

/** Resolve exact request IDs at send time, each at the revision its request pinned. Adapters never accept an
 *  unrelated raw path side channel. */
export async function resolveReadyFileInputs(
  request: TurnRequest,
  resolver: ArtifactResolver | undefined,
): Promise<LocatedFileArtifact[]> {
  if (request.inputArtifactIds.length === 0) return [];
  if (!resolver) throw new AdapterOperationError('input artifacts require an authoritative artifact resolver');
  const resolved: LocatedFileArtifact[] = [];
  for (const artifactId of request.inputArtifactIds) {
    resolved.push(await resolveReadyFileInput(resolver, artifactId,
      'inputArtifactRevisions' in request ? request.inputArtifactRevisions[artifactId] : undefined));
  }
  return resolved;
}

/**
 * One provider-neutral prompt envelope for every adapter family. A worker turn is the planner's step alone, then its
 * inputs and where its result goes: a turn bound to the workspace tools, which the coordinator binds exactly when its
 * session reaches the task's folder, is pointed at its input files in its own folder by path and at the bound session's
 * output folder; any other input reaches it through presentSource: attached to a browser turn's message, and inline
 * (`inline`) for a file of another checkout an official client is handed. The user's instructions reach a worker only as the task's task.md, when a step names it,
 * and the turn then says it is context. Only an official client is told where it starts in
 * `workspaceRoot`. A planner turn's files are named by its brief alone: a planner that reads the folder opens them by
 * the paths the brief gives, and a chat's are attached to its message, listed under the headings it names them by.
 */
export function formatTurnRequest(
  request: TurnRequest, inputs: readonly ReadyFileArtifactRef[], family: 'browser',
): string;
export function formatTurnRequest(
  request: TurnRequest, inputs: readonly ReadyFileArtifactRef[], family: 'official_client', workspaceRoot: string,
  inline?: readonly ReadyFileArtifactRef[],
): string;
export function formatTurnRequest(
  request: TurnRequest,
  inputs: readonly ReadyFileArtifactRef[],
  family: BindingMethod,
  workspaceRoot?: string,
  inline: readonly ReadyFileArtifactRef[] = [],
): string {
  const sections = [request.objective];
  if (family === 'official_client' && request.agentFolder !== AGENT_FOLDER_ROOT) {
    sections.push(`You start in ${request.agentFolder}/. Every path in this turn is relative to the workspace root, ` +
      `${workspaceRoot}.`);
  }
  if (request.version === 1 && request.requestKind === 'session_input') {
    sections.push(request.sessionInputMode === 'ask'
      ? `This is a side question about the existing task context. Answer the question directly. ` +
        `Do not change task files, publish artifacts, or claim task completion.`
      : `This is an explicit continuation for this exact native session. Carry it out as the next turn. ` +
        `Do not claim that it changed the coordinator's task instruction or completion state.`);
  }
  if (request.version === 1 && request.requestKind === 'worker') {
    // The step alone is the worker's job: the user's goal, addressed to the whole team, reaches it only as the task's
    // instructions file a step names, which is then said to be context (owner, 2026-11-28).
    sections[0] = `Your assigned worker step:\n${request.objective}`;
    const boundSessionId = request.workspaceToolSessionId;
    const paths = inputs.map(({ relativePath }) => relativePath);
    const instructionsFile = `${request.taskFolder}/${TASK_MEMORY_FILES.instructions}`;
    const context = [...inputs, ...inline].some(({ relativePath }) => relativePath === instructionsFile)
      ? [`${instructionsFile} is the user's request for the whole task, given for context; the step above is your job.`]
      : [];
    // The coordinator saves the reply as the step's result whatever the surface, as the file the step's save_as names
    // where it may (owner, 2026-12-01); only a session reaching the folder reads its inputs and writes there.
    const savedAs = request.saveAs === undefined ? undefined : deliverableName(request.agentFolder, request.saveAs);
    const output = boundSessionId === undefined ? '' : sessionOutputFolder(request.taskFolder, boundSessionId);
    sections.push(boundSessionId === undefined
      ? [...context, "Your reply is saved as this step's result, so answer with the deliverable itself."].join(' ')
      : [
          ...paths.length ? [`Your input${paths.length > 1 ? 's' : ''}: ${paths.join(', ')}.`] : [],
          ...context,
          savedAs === undefined
            // What the step names goes first and where it names it: a bare path read after the output rule was read
            // as a file produced and written to the output folder.
            ? 'A deliverable the step names, such as a file at a path it gives or a project in your working folder, ' +
              'goes where the step names it, as its one copy; name its path in your reply. Put any other files you ' +
              `produce in ${output}/; they and your reply are this step's result and are handed on. ` +
              // The planner decides the next step from these lines, not from the step's files (owner, 2026-12-09).
              'End your reply with at most three short lines: files written, criteria not met, open issues.'
            : `Your reply is saved as ${savedAs} in your working folder, so answer with the deliverable itself and do ` +
              `not write that file yourself. Put other files you produce in ${output}/; they and your reply are this ` +
              "step's result and are handed on.",
        ].join(' '));
  }
  if (request.constraints?.length) sections.push(request.constraints.join('\n'));
  if (request.workspaceToolSessionId) {
    // The bridge is one per workspace and provider connection, shared by every session of that account, and a call
    // names its turn only by these selectors: with two turns of one account under way, nothing else tells them apart.
    sections.push(
      `Workspace tool binding: every workspace or job tool call for this turn must include the nonsecret selectors ` +
      `attemptId ${JSON.stringify(request.attemptId)} and sessionId ` +
      `${JSON.stringify(request.workspaceToolSessionId)}. The authenticated bridge, not these selectors, authorizes access.`,
    );
  }
  return sections.join('\n\n');
}

/**
 * What an adapter reads of a turn from the coordinator's turn record, the one owner of the turn's state: its request,
 * its state, where its send began on the native surface and when, and the reply the native surface named for it.
 */
export type RecordedTurn = Pick<
  NativeTurnBase,
  'attemptId' | 'request' | 'state' | 'sendStartedAt' | 'nativeAttemptAnchor' | 'attemptStartedAtMs' | 'nativeTurnId'
>;

/** When a turn's send began: its recorded window, or before one was recorded, its durable send marker. */
export function turnStartedAtMs({ attemptStartedAtMs, sendStartedAt }: RecordedTurn): number {
  return attemptStartedAtMs ?? Date.parse(sendStartedAt ?? '');
}

/** Whether `locator` names an exact native session, rather than none or a created chat awaiting its first turn. */
export function isConcreteLocator(locator: string): boolean {
  return locator !== '' && locator !== PENDING_NATIVE_LOCATOR;
}

export interface SubmissionHandle {
  attemptId: string;
  state: AttemptState;
  /** The native session the surface reported running the turn, when it reported one. */
  boundLocator?: string;
  /** The native surface's own id for the turn's reply, which a later collect of the turn names. */
  nativeTurnId?: string;
  /** Native permission mode this turn was launched with, when the adapter chose one on the command line. */
  permissionMode?: string;
  attemptStartedAtMs: number;
}

export interface AttemptSnapshot extends SubmissionHandle {
  /** The model the native client's own output names as the one that ran the turn, when it names one. */
  observedModel?: string;
  detail?: string;
  /** What kind of failure a failed turn was, when its surface says. */
  classification?: NativeFailureClassification;
}

export interface CollectResult {
  provenance: Provenance;
  /** Exact assistant reply attributable to this attempt. Control envelopes must use this field, never file bytes. */
  reply?: string;
  /** An absolute path to a file the product exported for this reply outside the workspace, which the browser
   * downloaded: ChatGPT's Deep research report as a PDF, which the app moves beside the reply, or a document a ChatGPT
   * reply wrote, which the app saves in the reply's place where it is of the reply's type. */
  exportedFile?: string;
  /** Provider-owned usage/capacity metadata already emitted with this completed turn; never queried as a turn. */
  subscriptionResource?: SubscriptionResourceObservation;
  /** Why an answer is unavailable. */
  reason?: string;
  /** The native response offers to continue the reply: the reply is the product's own, and may be cut off. */
  incomplete?: true;
}

/** Read-only native evidence captured before the durable send marker is committed. */
export interface PreparedTurnEvidence {
  nativeAttemptAnchor?: string;
}

export interface AdapterCapabilities {
  operations: Readonly<Record<NativeOperation, OperationCapability>>;
}

/** Force every adapter to describe every operation. Unspecified operations stay explicitly unknown. */
export function defineAdapterCapabilities(
  known: Partial<Record<NativeOperation, OperationCapability>>,
): AdapterCapabilities {
  const operations = everyOperation((operation) =>
    Object.freeze(known[operation] ?? { support: 'unknown', evidence: 'policy_assessment' }));
  return { operations: Object.freeze(operations) };
}

export interface CancellationResult {
  status: 'requested' | 'acknowledged' | 'unsupported' | 'not_found' | 'already_terminal' | 'failed';
  detail: string;
}

/** Optional operations return an explicit unsupported/unknown result; absence means the adapter has not
 * implemented that lifecycle surface and must also fail closed. */
export type OptionalOperationResult<T> =
  | { status: 'supported'; value: T }
  | { status: 'unsupported' | 'unknown' | 'failed'; detail: string };

export interface NativeAdapter {
  readonly target: ResolvedTarget;
  /** Stable control-transport identity checked against the prepared attempt before send. */
  readonly transportId: string;
  /** Opaque allowance/capacity pool. It is provider data, not a fixed enum in the coordinator. */
  readonly capacityPoolId: string;
  /** Declared before observation so the coordinator can avoid disturbing an active control surface. */
  readonly resourceObservationImpact?: 'out_of_band' | 'requires_idle_control_surface';

  capabilities(): AdapterCapabilities;
  /** What the native surface shows of the session at `locator`, or of no session when `locator` is absent. */
  identify(locator?: string): Promise<SessionIdentity>;
  create(): Promise<{ locator: string }>;
  attach(locator: string): Promise<void>;
  /** Deterministic local validation/canonicalization performed before the durable send marker. */
  preflight?(locator: string, request: TurnRequest): Promise<PreparedTurnEvidence | void>;
  /**
   * Returns after the native send has been initiated, never after the entire native turn completes. Each reading of a
   * turn takes it from its record, so an adapter resolved after a restart reads it the same way and keeps no turn.
   */
  submit(locator: string, turn: RecordedTurn): Promise<SubmissionHandle>;
  /**
   * What the surface shows of the turn now. With `reload`, asked only of a surface that declares reloadAfterMs, a
   * session's conversation is loaded again first and the provider's own transcript read, which may prove the turn
   * unsent (NativeTurnNotSentError).
   */
  observe(locator: string, turn: RecordedTurn, options?: { reload?: boolean }): Promise<AttemptSnapshot>;
  /**
   * Whether the surface can load a session's conversation again, and how long after its send began a read with
   * `reload` can prove a turn unsent: before then the product may still be taking it. A surface that declares none
   * cannot load a conversation again, and is never asked to.
   */
  readonly reloadAfterMs?: number;
  collect(locator: string, turn: RecordedTurn): Promise<CollectResult>;
  cancel(locator: string, attemptId: string): Promise<CancellationResult>;
  /** Read-only account/capacity observation. It must not submit a prompt or occupy a model turn. */
  observeResources?(): Promise<OptionalOperationResult<SubscriptionResourceObservation>>;
  reopen?(locator: string): Promise<OptionalOperationResult<void>>;
}

export type EndpointUnavailableStatus = 'unsupported' | 'unknown' | 'failed';

export interface EndpointUnavailable {
  status: EndpointUnavailableStatus;
  operation: NativeOperation | 'open';
  detail: string;
}

/** What an adapter failure proves of the native surface. */
export interface AdapterFailure {
  /** The operation provably changed nothing there: it pressed and wrote nothing, or made no session. */
  madeNothing?: boolean;
  /** What kind of failure it was, when its surface says. */
  classification?: NativeFailureClassification;
  /** The failure this one was decoded from. */
  cause?: unknown;
}

/** Unexpected adapter failures still use an error; expected lack of support is returned as EndpointUnavailable. */
export class AdapterOperationError extends Error {
  readonly madeNothing: boolean;
  readonly classification: NativeFailureClassification | undefined;

  constructor(message: string, { madeNothing = false, classification, cause }: AdapterFailure = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.madeNothing = madeNothing;
    this.classification = classification;
  }
}

/** What `check` returns, or its failure as an adapter error naming what is wrong. */
export function adapterChecked<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    throw new AdapterOperationError((error as Error).message);
  }
}

/** A sent turn whose session lost its page before the conversation was recorded: nothing can observe it again. */
export class NativeSessionLostError extends AdapterOperationError {}

/**
 * An operation that found its native session busy, so it sent nothing: its page was generating a reply it was not
 * asked for, or its deadline passed while it waited for its turn to show a page, other operations' pages being shown
 * until then (see SESSION_BUSY). It may run again later.
 */
export class NativeSessionBusyError extends AdapterOperationError {
  constructor(message: string) {
    super(message, { madeNothing: true });
  }
}

/** What an account's owner answered about it: whether it is signed in, why not, and how an official client bills it. */
export type AccountAnswer = Omit<AccountObservationRecord, 'bindingId' | 'observedAt' | 'models'>;

/**
 * An operation that found its account not usable and did nothing: the page showed another account, or the official
 * client's own read found it signed out, on another account, or billed off the subscription. Its answer is the
 * account's latest observation.
 */
export class NativeAccountUnusableError extends AdapterOperationError {
  readonly answer: AccountAnswer;

  /** `classification` is `account_changed` when the surface showed another account; by default no account signed in. */
  constructor(answer: AccountAnswer, classification: NativeFailureClassification = 'authentication') {
    super(answer.reason ?? (answer.billing === 'api'
      ? 'The account is billed through the API, not its subscription.'
      : 'The account is not billed to its subscription.'), { madeNothing: true, classification });
    this.answer = answer;
  }
}

/**
 * A turn that provably never reached the native product: its submit pressed nothing on the page, or a check before its
 * launch refused it, saying what kind of failure that was.
 */
export class NativeTurnNotSentError extends AdapterOperationError {
  constructor(message: string, classification?: NativeFailureClassification) {
    super(message, { madeNothing: true, classification });
  }
}

/**
 * A setup its page named as gone or covered before anything was sent (see FAILURE_STAGES in the bridge's protocol
 * contract): a pinned model its menu no longer offers, or a sign-in, authorization or payment dialog drawn over the
 * page. It made nothing, and trying again cannot change that, so it is no fault of the harness: its step is blocked,
 * its message naming the stage its planner reads, and its task routes again. A model no longer offered carries the
 * models its menu offered instead (`offeredModels`), by each mode, as an identify would answer that menu, which become
 * those modes' models in its account's latest observation; the pinned model is never swapped for one of them.
 */
export class NativeSetupBlockedError extends AdapterOperationError {
  readonly offeredModels?: AccountObservationRecord['models'];

  constructor(message: string, offeredModels?: AccountObservationRecord['models']) {
    super(message, { madeNothing: true, classification: 'capability_changed' });
    this.offeredModels = offeredModels;
  }
}

/**
 * A turn whose own input its surface refuses before anything reaches the page: inputs past the snapshot bounds, a file
 * it does not read, or a text longer than one turn carries. It made nothing, and trying again cannot change that: its
 * planner narrows or splits the input.
 */
export class NativeTurnInputRefusedError extends AdapterOperationError {
  constructor(message: string, cause?: unknown) {
    super(message, { madeNothing: true, cause });
  }
}

/**
 * The text a turn sends, and the files attached to it, with its files presented as its surface takes them
 * (presentSource), for every adapter. Inputs
 * past the snapshot bounds, or a file it refuses to read, are refused as the turn's own input
 * (NativeTurnInputRefusedError).
 */
export async function presentTurnSource(options: Parameters<typeof presentSource>[0]): Promise<PresentedSource> {
  try {
    return await presentSource(options);
  } catch (error) {
    if (!(error instanceof SnapshotInputLimitError || error instanceof RefusedFileError)) throw error;
    throw new NativeTurnInputRefusedError(error.message, error);
  }
}

/**
 * A collect whose native page does not read the turn as completed, by the reading an observation makes. Nothing was
 * collected; the turn is observed again, never resent.
 */
export class NativeTurnNotCompletedError extends AdapterOperationError {}

/**
 * A sent turn whose native page shows its reply ended without an answer: it will not complete, so it fails; it is
 * never resent.
 */
export class NativeTurnFailedError extends AdapterOperationError {}

/**
 * A sent turn whose native page shows its reply ended on the account's usage limit (a provider's usage-limit notice):
 * it failed on its page as NativeTurnFailedError says, and the account's pool has no usage left for now.
 */
export class NativeUsageLimitError extends NativeTurnFailedError {}
