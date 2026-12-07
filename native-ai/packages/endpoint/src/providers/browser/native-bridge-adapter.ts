import { join } from 'node:path';

import type { BridgeOperation, BridgeOperationPayload, BridgeSession } from '@native-ai/native-bridge';
import {
  BridgeExtensionReloadError, BridgeExtensionReloadingError, BridgeHostUnreachableError, MAX_SEND_TURN_BYTES,
} from '@native-ai/native-bridge';
import type { ResolvedTarget, SessionIdentity, TurnRequest } from '@native-ai/shared';
import { checkBridgeFailure, type BridgeResults } from '@native-ai/native-bridge/bridge-results';
import {
  MAX_TEXT_LENGTH, MAX_TEXT_START_LENGTH, SEND_DEADLINE_MS, validateTurnAttachments,
} from '@native-ai/native-bridge/protocol-contract';
import { atomicWrite, PENDING_NATIVE_LOCATOR } from '@native-ai/shared';
import {
  attachedFilesFolder,
  resolvePublishPath,
  startAttemptWindow,
  tierOf,
  type LocatedFileArtifact,
  type PresentedSource,
  type Tier,
} from '@native-ai/workspace';
import {
  AdapterOperationError,
  NativeSessionLostError,
  NativeTurnInputRefusedError,
  defineAdapterCapabilities,
  formatTurnRequest,
  isConcreteLocator,
  presentTurnSource,
  resolveReadyFileInputs,
  type AdapterCapabilities,
  type AttemptSnapshot,
  type CancellationResult,
  type CollectResult,
  type EndpointUnavailable,
  type NativeAdapter,
  type OptionalOperationResult,
  type RecordedTurn,
  type SubmissionHandle,
  turnStartedAtMs as startedAt,
} from '../../sdk/adapter.ts';
import type {
  NativeBridgeEndpointComposition,
  NativeBridgeOperationClient,
  NativeBridgeResolutionContext,
  NativeBridgeSurfaceConfig,
} from './native-bridge-contracts.ts';
import {
  bridgeResult,
  expectBridgeOk as expectOk,
  requiredBridgeId as requiredId,
  sessionClaimFor,
} from './native-bridge-values.ts';

export type {
  NativeBridgeEndpointComposition,
  NativeBridgeOperationClient,
  NativeBridgeResolutionContext,
  NativeBridgeSurfaceConfig,
} from './native-bridge-contracts.ts';
export {
  browserAccountObservation, identifyBrowserAccounts, observeBrowserAccount, type BrowserIdentifyOutcome,
} from './native-bridge-accounts.ts';

/**
 * NativeAdapter backed by the paired MV3 extension/native-messaging host rather than direct CDP. Each adapter is
 * one session, named to the extension by a session claim derived from the coordinator session id, so a restarted
 * coordinator reaches the same tab. A create gets its own background tab on the provider's new-chat page and stays
 * pending until the provider mints a conversation after the first submitted turn; that conversation is then fixed.
 * The extension resolves the claim to its tab, so no tab id crosses this boundary. The adapter keeps neither the
 * session's conversation nor its turn: each call names the locator the coordinator's session record holds, and each
 * reading of a turn carries what the turn record holds.
 */
export class NativeBridgeAdapter implements NativeAdapter {
  readonly target: ResolvedTarget;
  readonly transportId: string;
  readonly capacityPoolId: string;
  /** A page proves a turn unsent only once it has had the send deadline to show it. */
  readonly reloadAfterMs = SEND_DEADLINE_MS;
  private readonly config: NativeBridgeSurfaceConfig;
  private readonly client: NativeBridgeOperationClient;
  private readonly context: NativeBridgeResolutionContext;
  /** Absent for an adapter resolved outside any coordinator session, which can only discover. */
  private readonly sessionClaim: string | undefined;

  constructor(
    config: NativeBridgeSurfaceConfig,
    client: NativeBridgeOperationClient,
    context: NativeBridgeResolutionContext,
  ) {
    this.config = config;
    this.client = client;
    this.context = context;
    this.target = config.target;
    this.capacityPoolId = config.capacityPoolId;
    this.transportId = `native-messaging:${config.grant.browserProfileId}:${config.target.surfaceId}`;
    this.sessionClaim = context.sessionId === undefined ? undefined : sessionClaimFor(context.sessionId);
  }

  capabilities(): AdapterCapabilities {
    return defineAdapterCapabilities(this.config.operations);
  }

  async identify(locator?: string): Promise<SessionIdentity> {
    // With no session named, discovery reads a spare new-chat page instead of a session's tab.
    const { value: page } = await this.invoke('discover', {}, 'discover',
      locator === undefined ? NO_SESSION : this.sessionAt(locator));
    return {
      observed: {
        accountAlias: page.accountId,
        nativeModeId: page.observedNativeModeId,
        modelId: page.observedModelId,
        effortId: page.observedEffortId,
      },
      nativeLocator: page.conversationLocator,
      evidence: 'control_observed',
    };
  }

  async create(): Promise<{ locator: string }> {
    // A create only opens the provider's new-chat page, which mints the conversation on the first submit, so a failed
    // open made nothing, whatever kind of failure it was; an account's answer already says so and is thrown as it came.
    try {
      await this.openSession('create', PENDING_NATIVE_LOCATOR);
    } catch (error) {
      if (error instanceof AdapterOperationError && error.madeNothing) throw error;
      throw new AdapterOperationError(error instanceof Error ? error.message : String(error), {
        madeNothing: true, classification: error instanceof AdapterOperationError ? error.classification : undefined,
        cause: error,
      });
    }
    return { locator: PENDING_NATIVE_LOCATOR };
  }

  async attach(locator: string): Promise<void> {
    if (!isConcreteLocator(locator)) {
      throw new AdapterOperationError('native bridge attach requires an exact conversation');
    }
    await this.openSession('attach', locator);
  }

  /**
   * Opens the session at `locator`. A create chooses the settings of the grant's key, which every request carries; an
   * attach opens its bound chat, where, as each turn's prepare, it sets again only what the account keeps across chats.
   */
  private async openSession(mode: 'create' | 'attach', locator: string): Promise<void> {
    await this.invoke('open_session', { mode }, mode, locator);
  }

  async preflight(locator: string, request: TurnRequest): Promise<{ nativeAttemptAnchor: string }> {
    await this.turn(request);
    const prepare = () => this.invoke('prepare_turn', { attemptId: request.attemptId }, 'prepare turn', locator);
    try {
      return { nativeAttemptAnchor: (await prepare()).value.nativeAttemptAnchor };
    } catch (error) {
      // A pending chat whose tab is gone, as after a browser restart, sent nothing yet, so its new chat opens again.
      if (locator !== PENDING_NATIVE_LOCATOR || !(error instanceof NativeSessionLostError)) throw error;
      await this.openSession('create', locator);
      return { nativeAttemptAnchor: (await prepare()).value.nativeAttemptAnchor };
    }
  }

  async submit(locator: string, turn: RecordedTurn): Promise<SubmissionHandle> {
    const nativeAttemptAnchor = requiredId(turn.nativeAttemptAnchor, 'nativeAttemptAnchor');
    const { presented, attachments } = await this.turn(turn.request);
    // Each file is written with the bytes its request pinned before the send names it, inside the working folder (a
    // link there included).
    for (const { name, text } of presented.attachments) {
      await atomicWrite(await resolvePublishPath(this.context.workspaceRoot, attachedFile(turn.request, name),
        'attached file'), text);
    }
    const attemptStartedAtMs = startAttemptWindow();
    const { value: { seen }, conversationLocator } = await this.invoke('send_turn', {
      attemptId: turn.attemptId, text: presented.text, nativeAttemptAnchor,
      ...(attachments.length ? { attachments } : {}),
    }, 'submit', locator);
    return {
      attemptId: turn.attemptId,
      // A page that showed the turn's own message took it; otherwise an observation reads whether it did.
      state: { delivery: seen ? 'acknowledged' : 'unknown', turn: 'running', artifact: 'pending' },
      ...(conversationLocator ? { boundLocator: conversationLocator } : {}),
      attemptStartedAtMs,
    };
  }

  async observe(locator: string, turn: RecordedTurn, options: { reload?: boolean } = {}): Promise<AttemptSnapshot> {
    const session = this.sessionAt(locator);
    let result: Awaited<ReturnType<NativeBridgeOperationClient['invoke']>>;
    try {
      // A turn its record holds acknowledged was taken by its page, which a later page never proves unsent.
      result = await this.call('observe', { ...reading(turn), ...(options.reload ? { reload: true } : {}),
        ...(turn.state.delivery === 'acknowledged' ? { acknowledged: true } : {}) }, session);
    } catch (error) {
      return {
        attemptId: turn.attemptId,
        state: { ...turn.state, turn: 'unknown' },
        detail: `observe failed: ${(error as Error).message}`,
        attemptStartedAtMs: startedAt(turn),
      };
    }
    if (result.status !== 'ok') {
      try { expectOk(result, 'observe', this.config.grant.providerOrigin); } catch (thrown: unknown) {
        const error = thrown as AdapterOperationError;
        if (error.constructor === AdapterOperationError && !error.classification && !error.madeNothing) {
          // A reading whose page showed the turn's own message before it failed proves the turn delivered.
          const shown = checkBridgeFailure(result)?.sent === true;
          return {
            attemptId: turn.attemptId,
            state: { ...turn.state, ...(shown ? { delivery: 'acknowledged' as const } : {}), turn: 'unknown' },
            detail: error.message,
            attemptStartedAtMs: startedAt(turn),
          };
        }
        throw thrown;
      }
    }
    const ok = result as Extract<typeof result, { status: 'ok' }>;
    const value = bridgeResult('observe', ok.value, 'observe result');
    const conversationLocator = ok.session?.conversationLocator;
    // Only a page that showed the turn as sent acknowledges it: its own message, or the turn taken (`seen`, a keyed
    // unit or a reply after its anchor); a turn still sending, or one the page cannot name, keeps its record's delivery.
    const shown = value.state === 'running' || value.state === 'completed' || value.seen === true;
    // A still-running turn's settle diagnostic, or what the page showed when it named no state; display text, never state.
    const detail = value.state === 'completed' ? undefined : value.detail;
    return {
      attemptId: turn.attemptId,
      state: {
        ...turn.state,
        delivery: shown ? 'acknowledged' : turn.state.delivery,
        turn: value.state === 'completed' ? 'completed' : value.state === 'unknown' ? 'unknown' : 'running',
      },
      ...(detail ? { detail } : {}),
      ...(value.responseId ? { nativeTurnId: value.responseId } : {}),
      ...(conversationLocator ? { boundLocator: conversationLocator } : {}),
      attemptStartedAtMs: startedAt(turn),
    };
  }

  async collect(locator: string, turn: RecordedTurn): Promise<CollectResult> {
    // The reply an observation named for the turn is the one the page must still show.
    const { value: { text: reply, exportedFile, incomplete } } = await this.invoke('collect', {
      ...reading(turn), ...(turn.nativeTurnId ? { responseId: turn.nativeTurnId } : {}),
    }, 'collect', locator);
    return { provenance: 'native_export_to_local', reply, ...(exportedFile ? { exportedFile } : {}),
      ...(incomplete ? { incomplete } : {}) };
  }

  /**
   * The text a turn sends and the files attached to it: its request with its ready file inputs, presented as this
   * surface takes its sources. Inputs past the snapshot bounds, a file it refuses to read, or a text or files larger
   * than the bridge carries are refused here, before anything reaches the page.
   */
  private async turn(request: TurnRequest): Promise<{ presented: PresentedSource; attachments: SentAttachment[] }> {
    const inputs = await resolveReadyFileInputs(request, this.context.resolveArtifact);
    if (inputs.length > 0 && this.config.operations.workspace_read.support !== 'supported') {
      throw new AdapterOperationError('bridge surface is not authorized for workspace input');
    }
    const { dataPath } = this.config;
    const received = dataPath ? await this.context.receivedInputRevisions?.() : undefined;
    const turn = await browserTurn(request, inputs, {
      tier: dataPath && tierOf(dataPath), workspaceRoot: this.context.workspaceRoot, ...(received ? { received } : {}),
    });
    const attachments = sentAttachments(turn, request, this.context.workspaceRoot);
    const refused = browserTurnRefusal(turn.text, attachments);
    if (refused !== undefined) throw new NativeTurnInputRefusedError(refused);
    return { presented: turn, attachments };
  }

  async cancel(_locator: string, _attemptId: string): Promise<CancellationResult> {
    // The extension presses no provider page's stop control; the coordinator decides what an uncancelled turn means.
    return { status: 'unsupported',
      detail: 'this app does not stop a reply on a browser page, so the provider may still finish it there' };
  }

  async reopen(locator: string): Promise<OptionalOperationResult<void>> {
    if (!isConcreteLocator(locator)) {
      return { status: 'unknown', detail: 'a pending browser chat has no conversation to reopen' };
    }
    // The extension finds the conversation's tab or opens a new one, and this session's claim adopts it.
    const result = await this.call('reopen', {}, this.sessionAt(locator));
    if (result.status !== 'ok') return result;
    return { status: 'supported', value: undefined };
  }

  /**
   * Closes this session's tab, found by the conversation its record names, or before that by its claim, even on a
   * freshly resolved adapter. The conversation stays in the provider's history and can be reattached.
   */
  async release(): Promise<void> {
    if (this.sessionClaim === undefined) return;
    await this.invoke('close_session', {}, 'close', this.context.nativeLocator);
  }

  /** The session's tab stops being kept loaded: the coordinator no longer holds the session. The page is not touched. */
  async releaseHold(): Promise<void> {
    if (this.sessionClaim === undefined) return;
    await this.invoke('release_hold', {}, 'release hold', this.context.nativeLocator);
  }

  /** This session as the extension finds its tab: by its claim, and by its conversation once one is recorded. */
  private sessionAt(locator: string | undefined): BridgeSession {
    return {
      ...(this.sessionClaim === undefined ? {} : { sessionClaim: this.sessionClaim }),
      ...(locator !== undefined && isConcreteLocator(locator) ? { conversationLocator: locator } : {}),
    };
  }

  /**
   * One operation on the session at `locator`, or on `session` as given: its value, and the conversation the
   * extension saw its tab show, which on a pending chat is the one its first turn minted.
   */
  private async invoke<const O extends BridgeOperation>(
    operation: O,
    payload: BridgeOperationPayload,
    label: string,
    at: string | BridgeSession | undefined,
  ): Promise<{ value: BridgeResults[O]; conversationLocator?: string }> {
    const session = typeof at === 'object' ? at : this.sessionAt(at);
    const result = expectOk(await this.call(operation, payload, session), label, this.config.grant.providerOrigin);
    return {
      value: bridgeResult(operation, result.value, `${label} result`),
      conversationLocator: result.session?.conversationLocator,
    };
  }

  /**
   * The bridge's answer to one operation. A request that never reached the browser, because no host serves its
   * profile or the host refused it while the extension runs another build, made nothing; any other error is thrown as
   * it is.
   */
  private async call(operation: BridgeOperation, payload: BridgeOperationPayload, session: BridgeSession) {
    try {
      return await this.client.invoke(operation, payload, session);
    } catch (error) {
      if (error instanceof BridgeHostUnreachableError || error instanceof BridgeExtensionReloadingError ||
          error instanceof BridgeExtensionReloadError) {
        throw new AdapterOperationError(`the request never reached the browser: ${error.message}`,
          { madeNothing: true, cause: error });
      }
      throw error;
    }
  }
}

/** What a reading of a turn carries to the page, from the turn record. */
function reading(turn: RecordedTurn) {
  return {
    attemptId: turn.attemptId,
    nativeAttemptAnchor: requiredId(turn.nativeAttemptAnchor, 'nativeAttemptAnchor'),
    // The request precedes any inlined input files, keeping its immutable objective visible in a collapsed message.
    textStart: turn.request.objective.slice(0, MAX_TEXT_START_LENGTH),
    startedAtMs: startedAt(turn),
  };
}

/** Session-less discovery names no claim, so the extension reads a spare new-chat page. */
const NO_SESSION: BridgeSession = Object.freeze({});

/**
 * The text a browser turn sends and the files attached to it: `request` with its ready file `inputs`, presented as a
 * surface on `tier` takes its sources, without sending again any exact revision in `received`; a planner turn names
 * them by its brief's headings. The browser adapter sends it, and a planner's choice of the reports its turn carries measures it. Inputs
 * past the snapshot bounds, or a file it refuses to read, are refused as the turn's own input
 * (NativeTurnInputRefusedError).
 */
export async function browserTurn(
  request: TurnRequest,
  inputs: readonly LocatedFileArtifact[],
  surface: { tier: Tier | undefined; workspaceRoot: string; received?: ReadonlySet<string> },
): Promise<PresentedSource> {
  const body = formatTurnRequest(request, inputs, 'browser');
  if (!surface.tier) return { text: body, attachments: [] };
  return presentTurnSource({
    tier: surface.tier,
    workspaceDir: surface.workspaceRoot,
    body,
    artifacts: inputs,
    ...(surface.received ? { received: surface.received } : {}),
    // A planner turn's files are named by the headings its brief gives them.
    ...(request.requestKind === 'router' ? { headings: request.inputHeadings } : {}),
  });
}

/** Whether one browser turn carries `turn`, presented for `request` in the working folder `workspaceRoot`. */
export function fitsBrowserTurn(turn: PresentedSource, request: TurnRequest, workspaceRoot: string): boolean {
  return browserTurnRefusal(turn.text, sentAttachments(turn, request, workspaceRoot)) === undefined;
}

/** A file a send attaches: the name the page shows it by and the absolute path the app writes it to. */
type SentAttachment = { name: string; path: string };

/** Where `request`'s attached file `name` is written, relative to the working folder: its attempt's folder. */
function attachedFile(request: TurnRequest, name: string): string {
  return `${attachedFilesFolder(request.taskFolder, request.attemptId)}/${name}`;
}

/** The files a send attaches, each by its name and the absolute path it is written to. */
function sentAttachments(turn: PresentedSource, request: TurnRequest, workspaceRoot: string): SentAttachment[] {
  return turn.attachments.map(({ name }) => ({ name, path: join(workspaceRoot, attachedFile(request, name)) }));
}

/**
 * Why one browser turn cannot carry its `text` and `attachments`, if it cannot: the bridge carries at most
 * MAX_TEXT_LENGTH characters of text, attached files its contract takes, and the text with those files' names and
 * paths in one native message of at most MAX_SEND_TURN_BYTES. The files' bytes are not in the message: Chrome reads
 * them from disk, and the snapshot bounds limit them.
 */
function browserTurnRefusal(text: string, attachments: SentAttachment[]): string | undefined {
  if (text.length > MAX_TEXT_LENGTH) {
    return `the turn's text is ${text.length} characters, more than the ${MAX_TEXT_LENGTH} characters one ` +
      'browser turn carries; narrow or split its input files';
  }
  if (attachments.length > 0) {
    try {
      validateTurnAttachments(attachments);
    } catch (error) {
      return `the turn's attached files are refused by the browser bridge: ${(error as Error).message}`;
    }
  }
  const bytes = Buffer.byteLength(JSON.stringify({ text, attachments }), 'utf8');
  if (bytes > MAX_SEND_TURN_BYTES) {
    return `the turn's text and attached files' names and paths are ${bytes} bytes, more than the ${MAX_SEND_TURN_BYTES} bytes one ` +
      'browser turn carries; narrow or split its input files';
  }
  return undefined;
}

/**
 * Resolves each exact target to an adapter for the surface `surfaceFor` builds for that target, reached through
 * `clientFor`, or to why no surface serves it. A target no surface serves holds nothing to release.
 */
export function createNativeBridgeEndpointComposition(
  surfaceFor: (target: ResolvedTarget) => Promise<NativeBridgeSurfaceConfig | EndpointUnavailable>,
  clientFor: (surface: NativeBridgeSurfaceConfig) => NativeBridgeOperationClient,
): NativeBridgeEndpointComposition {
  const adapter = async (target: ResolvedTarget, context: NativeBridgeResolutionContext) => {
    const surface = await surfaceFor(target);
    return 'status' in surface ? surface : new NativeBridgeAdapter(surface, clientFor(surface), context);
  };
  const served = async (target: ResolvedTarget, context: NativeBridgeResolutionContext) => {
    const resolved = await adapter(target, context);
    return 'status' in resolved ? undefined : resolved;
  };
  return {
    endpointResolver: {
      resolve: adapter,
      releaseSession: async (target, context) => { await (await served(target, context))?.release(); },
      releaseHold: async (target, context) => { await (await served(target, context))?.releaseHold(); },
    },
  };
}
