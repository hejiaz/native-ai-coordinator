import { manifestQuotaPoolId } from '../manifest.ts';
// Real coding-CLI endpoint adapter.
// One NativeAdapter over a headless coding CLI, parametrized by binary/argv so Codex and Claude Code share ONE shape
// (headless process, no UI).
//
// Integrity: the native CLI performs its own reads and writes the output file itself (provenance
// native_write). The adapter never authors the worker's answer: an expired sign-in fails the turn with the account's
// signed-out answer, and a refused tier or permission with its classification, never as a pass. No token or
// credential file is read.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handedInline, startAttemptWindow } from '@native-ai/workspace';
import {
  AGENT_FOLDER_ROOT,
  agentDirectory,
  atomicWritePrivate,
  isTurnTerminal,
  jsonObjectLines,
  minimalChildEnvironment,
  PENDING_NATIVE_LOCATOR,
  parse,
  parseStrict,
  readOwnerOnlyFile,
  record,
  sha256,
  superviseChild,
  type ChildOptions,
  v,
} from '@native-ai/shared';
import {
  AdapterOperationError,
  NativeAccountUnusableError,
  NativeTurnInputRefusedError,
  NativeTurnNotSentError,
  formatTurnRequest,
  isConcreteLocator,
  presentTurnSource,
  resolveReadyFileInputs,
  turnStartedAtMs,
} from '../../sdk/adapter.ts';
import type { CodexControlExchange } from '../../sdk/codex-app-server.ts';
import { parseCodexRateLimitsResponse } from '../../sdk/subscription-resources.ts';
import type {
  AdapterCapabilities,
  ArtifactResolver,
  AttemptSnapshot,
  CancellationResult,
  CollectResult,
  NativeAdapter,
  OptionalOperationResult,
  RecordedTurn,
  SubmissionHandle,
  SubscriptionResourceObservation,
  TurnRequest,
} from '../../sdk/adapter.ts';
import type {
  AttemptState, NativeFailureClassification, NativeTurnState, ResolvedTarget, SessionIdentity,
} from '@native-ai/shared';
import { cliAdapterCapabilities } from '../targets.ts';
import {
  DEFAULT_VERSION_TIMEOUT_MS,
  cliAccountAnswer,
  cliBillingRefusal,
  cliPermissionModeRefusal,
  readCliAccount,
  withControlAccount,
  type CliAccountObservation,
  type CliAccountProbeRunner,
  type CliAgentConfig,
  type RunResult,
  type TurnUsage,
} from './cli-configs.ts';
export {
  claudeCodeConfig,
  codexConfig,
  observeCliAccount,
  probeCliAccount,
  type CliAgentConfig,
  type RunResult,
} from './cli-configs.ts';

/** A turn's child process: its cancel control while it runs, then what it exited with. */
interface CliRun {
  abort: AbortController;
  /** Permission mode passed on this turn's command line; absent when the client takes none. */
  permissionMode?: string;
  /** Why the client's own events showed the turn running outside its permission mode, which stopped the client. */
  refusal?: string;
  /**
   * How the child's turn ended, why when it did not end on its own terms, its reply, and the session and model it
   * reported.
   */
  exit?: {
    delivery: AttemptState['delivery'];
    turn: NativeTurnState;
    detail?: string;
    reply?: string;
    sessionId?: string;
    model?: string;
    /** The account's usage the client's own events last reported. */
    usage?: TurnUsage;
    classification?: NativeFailureClassification;
  };
}

/**
 * Each turn's child process this app process started, by attempt. It outlives the adapter that started it, so an
 * adapter rebuilt after a sleep or a network change reads and stops the same child; a restarted app has none.
 */
const processRuns = new Map<string, CliRun>();

/**
 * A completed turn's reply, kept on disk until collect reads it. An official client's reply exists only in its
 * process's output, which a restart loses, where a provider page keeps a browser turn's reply; the turn record keeps
 * everything else about the turn, so this holds only the reply.
 */
const KeptReply = record({ reply: v.string() });

export interface CliAccountAuthority {
  expectedNativeAccountId: string;
  runner: CliAccountProbeRunner;
  /** Opens the Codex control session for `account/read` and usage reads; absent, a bounded app-server runs. */
  exchange?: CodexControlExchange;
  environment?: NodeJS.ProcessEnv;
  /** The executable the binding names now, once it passed its check; asked before each launch. */
  executable?: () => Promise<string>;
}

/** Exit codes reported for runs the CLI did not finish on its own (so parseTerminal sees a failure). */
export const EXIT_TIMEOUT = 124; // conventional timeout(1) code
export const EXIT_CANCELLED = 130; // conventional SIGINT-style cancellation code

/**
 * Runs a client command with stdin closed (Codex waits on an open one) under its bounds: an optional wall-clock
 * timeout and a cancellation signal. What the client prints is its own, so none of it is capped. A run that hits a
 * bound is terminated with its whole process group and reported with a non-zero exit code, never as a clean turn,
 * beside the code the child then exited with on its own. `onStdout` reads the output as it arrives; the result still
 * holds all of it.
 */
export async function runCli(
  bin: string,
  argv: string[],
  cwd: string,
  env?: Record<string, string>,
  opts: Pick<ChildOptions, 'timeoutMs' | 'signal' | 'killGraceMs'> & {
    onStdout?(text: string): void;
  } = {},
): Promise<RunResult> {
  if (opts.signal?.aborted) {
    return { stdout: '', stderr: 'cancelled before start', code: EXIT_CANCELLED, aborted: true, signal: null };
  }
  const kept = { stdout: '', stderr: '' };
  const run = await superviseChild(bin, argv, {
    cwd, env: minimalChildEnvironment(process.env, env), timeoutMs: opts.timeoutMs, signal: opts.signal,
    killGraceMs: opts.killGraceMs,
    onText: (stream, text) => {
      kept[stream] += text;
      if (stream === 'stdout') opts.onStdout?.(text);
    },
  }).done;
  const { timedOut, aborted, signal, code } = run;
  const forced = timedOut ? EXIT_TIMEOUT : aborted ? EXIT_CANCELLED : null;
  return { ...kept, timedOut, aborted, signal, code: forced ?? code ?? (signal ? 1 : 0), exitCode: code };
}

export class CliAgentAdapter implements NativeAdapter {
  readonly target: ResolvedTarget;
  readonly transportId = 'official_client';
  readonly capacityPoolId: string;
  readonly resourceObservationImpact = 'out_of_band' as const;
  private readonly cfg: CliAgentConfig;
  private readonly workspaceDir: string;
  private readonly recoveryStateDir: string;
  private readonly runner: typeof runCli;
  private readonly resolveArtifact: ArtifactResolver | undefined;
  private readonly accountAuthority: CliAccountAuthority | undefined;
  private readonly runs: Map<string, CliRun>;
  /**
   * The executable whose help listed the config's required permission mode, read once per executable. A refusal is not
   * kept: the next turn reads the help again, as a check does, so a client found offering the mode again is run in it.
   */
  private modeListedBy?: string;

  constructor(
    cfg: CliAgentConfig,
    target: ResolvedTarget,
    capacityPoolId: string,
    workspaceDir: string,
    recoveryStateDir: string,
    runner: typeof runCli = runCli,
    resolveArtifact?: ArtifactResolver,
    accountAuthority?: CliAccountAuthority,
    /** The children this adapter reads: this process's own, or none for a test standing in for a restarted app. */
    runs: Map<string, CliRun> = processRuns,
  ) {
    this.cfg = cfg;
    this.target = target;
    this.capacityPoolId = capacityPoolId;
    this.workspaceDir = workspaceDir;
    this.recoveryStateDir = recoveryStateDir;
    this.runner = runner;
    this.resolveArtifact = resolveArtifact;
    this.accountAuthority = accountAuthority;
    this.runs = runs;
  }

  capabilities(): AdapterCapabilities {
    return cliAdapterCapabilities(this.cfg);
  }

  async observeResources(): Promise<OptionalOperationResult<SubscriptionResourceObservation>> {
    if (!this.cfg.accountProbe.control?.usage) {
      return { status: 'unsupported', detail: 'this official client exposes no verified non-inference resource control' };
    }
    if (!this.accountAuthority?.expectedNativeAccountId) {
      return { status: 'unknown', detail: 'the exact provider-owned account identity is unavailable' };
    }
    const { expectedNativeAccountId, exchange } = this.accountAuthority;
    try {
      this.assertSubscriptionEnvironment();
      // The usage is read on the session whose account read found the bound account usable.
      const config = { ...this.cfg, bin: await this.bin() };
      return await withControlAccount(config, this.workspaceDir, exchange, async (account, session) => {
        assertUsableAccount(account, expectedNativeAccountId);
        const observedAt = new Date().toISOString();
        const raw = await session.request('account/rateLimits/read', null);
        return {
          status: 'supported' as const,
          value: parseCodexRateLimitsResponse(raw, {
            target: this.target,
            quotaPoolId: manifestQuotaPoolId(this.target.key.providerId, this.target.key.nativeModeId),
            observedAt,
            expiresAt: new Date(Date.parse(observedAt) + 5 * 60 * 1_000).toISOString(),
          }),
        };
      });
    } catch {
      return { status: 'failed', detail: 'official client resource observation failed' };
    }
  }

  /**
   * The client's version and the session `locator` names. Its account is read at each turn's preflight, which is
   * where the account a turn runs under is decided, and the model a turn ran is what that turn's own output names.
   */
  async identify(locator?: string): Promise<SessionIdentity> {
    const version = await this.version();
    return {
      observed: {
        accountAlias: null,
        nativeModeId: this.cfg.nativeModeId,
        // Nothing here shows a model or an effort. The launch flag is only what a turn asks for, and an alias such as
        // haiku names no exact model.
        modelId: null,
        effortId: null,
      },
      nativeLocator: locator !== undefined && isConcreteLocator(locator) ? locator : null,
      ...(version ? { nativeVersion: version } : {}),
      evidence: 'control_observed',
    };
  }

  /**
   * The first line the client's version command printed when it exited cleanly. An executable that fails its check, a
   * command that cannot start, exits with an error or prints nothing leaves the version unknown: the error is not one.
   */
  private async version(): Promise<string | undefined> {
    try {
      // Bounded: a hanging binary must not block endpoint identification indefinitely.
      const r = await this.runner(await this.bin(), this.cfg.versionArgs, this.workspaceDir, this.cfg.env, {
        timeoutMs: this.cfg.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS,
      });
      return r.code === 0 ? (r.stdout + r.stderr).trim().split('\n')[0] || undefined : undefined;
    } catch {
      return undefined;
    }
  }

  async create(): Promise<{ locator: string }> {
    // A fresh thread id is minted by the CLI on the first `exec`. Bind provisionally.
    return { locator: PENDING_NATIVE_LOCATOR };
  }

  async attach(locator: string): Promise<void> {
    if (this.cfg.resumeSelection === false) {
      throw new AdapterOperationError('cli-agent: this native client cannot attach or resume an existing session');
    }
    if (!isConcreteLocator(locator)) throw new Error('cli-agent: attach requires a concrete session id');
  }

  /**
   * Everything a turn's launch depends on, checked once before its send: billing, the folder it starts in and the
   * project configuration there, the executable and the account.
   */
  async preflight(locator: string, request: TurnRequest): Promise<void> {
    this.assertSubscriptionEnvironment();
    await this.cfg.projectConfigurationGuard?.(await this.startDirectory(request)).catch(refusedLaunch);
    const bin = await this.launchExecutable();
    await this.assertExactSubscriptionAccount(bin);
    await this.turnArgv(bin, locator, request);
  }

  /**
   * Launches the turn its preflight checked. The folder it starts in and the executable are asked for again because
   * this is another launch than the preflight's account read, and either can change in between; one refused here
   * launched nothing.
   */
  async submit(locator: string, turn: RecordedTurn): Promise<SubmissionHandle> {
    const cwd = await this.startDirectory(turn.request);
    const bin = await this.launchExecutable();
    const schema = await this.replySchemaOptions(turn.request);
    const { argv, permissionMode } = await this.turnArgv(bin, locator, turn.request, schema.options)
      .catch(async (error: unknown) => { await schema.dispose(); throw error; });
    const run: CliRun = { abort: new AbortController(), ...(permissionMode ? { permissionMode } : {}) };
    const attemptStartedAtMs = startAttemptWindow();
    this.runs.set(turn.attemptId, run);
    void this.completeSubmit(bin, cwd, turn, run, argv, schema.dispose).catch((error) => {
      run.exit = { delivery: 'failed', turn: 'failed', detail: error instanceof Error ? error.message : String(error) };
    });
    return {
      attemptId: turn.attemptId,
      state: { delivery: 'submitted', turn: 'running', artifact: 'pending' },
      attemptStartedAtMs,
      ...(permissionMode ? { permissionMode } : {}),
    };
  }

  /** The command line of a turn: a fresh thread for a pending session, else a resume of the session `locator` names. */
  private async turnArgv(
    bin: string, locator: string, request: TurnRequest, options: readonly string[] = [],
  ): Promise<{ argv: string[]; permissionMode?: string }> {
    const inputArtifacts = await resolveReadyFileInputs(request, this.resolveArtifact);
    // A file the client's own folder holds is named by its path; one from another checkout is handed inline only.
    const inFolder = inputArtifacts.filter((input) => !handedInline('live', this.workspaceDir, input));
    const inline = inputArtifacts.filter((input) => handedInline('live', this.workspaceDir, input));
    const prompt = await presentTurnSource({ tier: 'live', workspaceDir: this.workspaceDir, artifacts: inputArtifacts,
      body: formatTurnRequest(request, inFolder, 'official_client', this.workspaceDir, inline) })
      .then(({ text }) => text, refusedLaunch);
    const fresh = !isConcreteLocator(locator);
    if (!fresh && this.cfg.resumeSelection === false) {
      throw new AdapterOperationError('cli-agent: this native client cannot submit to an existing session');
    }
    if (this.modeListedBy !== bin) {
      await this.assertPermissionMode(bin);
      this.modeListedBy = bin;
    }
    const mode = this.cfg.permissionModes?.required;
    // The turn's kind chooses what it is given to write with: a planner's, nothing.
    const kind = request.requestKind;
    // A client started below the workspace root is given the root as well, where its inputs and outputs are.
    const root = request.agentFolder === AGENT_FOLDER_ROOT ? undefined : this.workspaceDir;
    const argv = fresh
      ? this.cfg.makeCreateArgv(prompt, kind, root, options)
      : this.cfg.makeResumeArgv(locator, prompt, kind, root, options);
    return { argv, ...(mode ? { permissionMode: mode } : {}) };
  }

  /**
   * The options that hold a planner's reply to the schema its request carries, by the client's own means, and the
   * removal of the file they name, once the turn has ended. A client with no such means, or a turn with no schema, is
   * given none.
   */
  private async replySchemaOptions(
    request: TurnRequest,
  ): Promise<{ options: string[]; dispose: () => Promise<void> }> {
    const schema = request.requestKind === 'router' ? request.replySchema : undefined;
    const means = this.cfg.replySchema;
    if (!schema || !means) return { options: [], dispose: async () => {} };
    if (means.via === 'argument') return { options: [means.flag, JSON.stringify(schema)], dispose: async () => {} };
    const dir = await mkdtemp(join(tmpdir(), 'native-ai-reply-schema-'));
    const file = join(dir, 'schema.json');
    await writeFile(file, JSON.stringify(schema), { mode: 0o600 });
    return { options: [means.flag, file], dispose: () => rm(dir, { recursive: true, force: true }) };
  }

  /** A client whose environment could select API billing finds its account unusable, as the account's check does. */
  private assertSubscriptionEnvironment(): void {
    const refusal = cliBillingRefusal(this.cfg, this.accountAuthority?.environment);
    if (refusal) throw new NativeAccountUnusableError(refusal, 'integration_failure');
  }

  /**
   * The directory a turn's client starts in: its task's agent folder in this adapter's checkout. A folder no longer
   * there, or one the checkout lacks, launches nothing.
   */
  private startDirectory(request: TurnRequest): Promise<string> {
    return agentDirectory(this.workspaceDir, request.agentFolder).catch(refusedLaunch);
  }

  /** The executable each launch runs: the one the binding names now, or without a binding, the config's own. */
  private bin(): Promise<string> {
    return this.accountAuthority?.executable?.() ?? Promise.resolve(this.cfg.bin);
  }

  /** The executable a turn launches; one that fails its check launches nothing. */
  private launchExecutable(): Promise<string> {
    return this.bin().catch(refusedLaunch);
  }

  /**
   * That the installed client lists the config's required permission mode; a turn is never run under another. A client
   * whose help does not show it cannot serve its binding's account, with the answer a check records for it, so the
   * client is not offered again until a check finds it offering the mode. A help that could not be read answers
   * nothing about the account: the turn is refused unsent.
   */
  private async assertPermissionMode(bin: string): Promise<void> {
    const refusal = await cliPermissionModeRefusal({ ...this.cfg, bin }, this.workspaceDir, this.runner);
    if (refusal?.classification === 'integration_failure') {
      throw new NativeTurnNotSentError(refusal.answer.reason, 'integration_failure');
    }
    if (refusal) throw new NativeAccountUnusableError(refusal.answer, refusal.classification);
  }

  private async assertExactSubscriptionAccount(bin: string): Promise<void> {
    if (!this.accountAuthority?.expectedNativeAccountId) {
      throw new AdapterOperationError('cli-agent: no provider-owned account identity is bound');
    }
    const { runner, exchange, expectedNativeAccountId } = this.accountAuthority;
    assertUsableAccount(
      await readCliAccount({ ...this.cfg, bin }, this.workspaceDir, runner, exchange), expectedNativeAccountId,
    );
  }

  private async completeSubmit(
    bin: string, cwd: string, turn: RecordedTurn, run: CliRun, argv: string[], ended: () => Promise<void>,
  ): Promise<void> {
    // The config's reader of this turn's events reads each as the client prints it, and the client is stopped at the
    // first that shows the turn runs outside its permission mode, before it acts on it. Once the run is stopped nothing
    // more is read, so an owner's cancel keeps its own reason.
    const gate = this.cfg.watchTurn?.();
    const events = gate && jsonObjectLines((event) => {
      if (run.abort.signal.aborted) return;
      const refusal = gate(event);
      if (!refusal) return;
      run.refusal = refusal;
      run.abort.abort();
    });
    // No wall-clock or output bound: only cancel and the owner's policy end a turn.
    const r = await this.runner(bin, argv, cwd, this.cfg.env, {
      signal: run.abort.signal,
      ...events ? { onStdout: (text: string) => events.write(text) } : {},
    }).finally(ended);
    events?.end();
    const combined = r.stdout + '\n' + r.stderr;
    // The session id the CLI reports on every turn: on a correct resume it equals the requested one, and a divergence
    // reaches the coordinator's same-session check as the session the CLI really ran.
    const sessionId = this.cfg.parseSessionId(r.stdout) ?? undefined;
    // The model the client's own output names as the one that ran, whatever the turn asked for.
    const model = this.cfg.parseModel?.(r.stdout) ?? undefined;
    const usage = this.cfg.parseUsage?.(r.stdout) ?? undefined;
    const exited = { ...sessionId ? { sessionId } : {}, ...model ? { model } : {}, ...usage ? { usage } : {} };

    // A run we terminated is terminal and FAILED — never reported as a completed native turn, even if the
    // partial output happens to contain a success-looking event. One its own events stopped fails by their refusal.
    if (!run.refusal && r.aborted) {
      run.exit = {
        ...exited, delivery: 'acknowledged', turn: 'failed',
        detail: 'turn was cancelled by the controller and the CLI process was terminated',
      };
      return;
    }

    // A turn run outside its permission mode, or whose actions the client refused under it, leaves its work undone,
    // whatever it then reported.
    const denied = run.refusal ?? this.cfg.parsePermissionDenials?.(r.stdout);
    if (denied) {
      run.exit = {
        ...exited, delivery: 'acknowledged', turn: 'failed', classification: 'capability_changed',
        detail: `the client refused this turn's actions under its permission mode: ${denied}`,
      };
      return;
    }
    // The sign-in gate applies only to a turn the CLI did not complete, so a completed reply that merely mentions its
    // phrase keeps its native outcome and receipt.
    const terminal = this.cfg.parseTerminal(r.stdout, r.code);
    const failure = terminal === 'completed' ? null : this.cfg.parseFailure?.(r.stdout)?.slice(0, 500);
    if (terminal !== 'completed' && this.cfg.authGate?.test(combined)) {
      run.exit = {
        ...exited, delivery: 'failed', turn: 'failed', classification: 'authentication',
        detail: 'The official client could not authenticate; sign in to it again.',
      };
      return;
    }

    const reply = terminal === 'completed' ? this.cfg.parseReply?.(r.stdout) ?? undefined : undefined;
    const keepFailure = reply !== undefined ? await this.keepReply(turn.attemptId, reply) : undefined;
    const detail = keepFailure ?? (terminal === 'failed' && failure ? `native turn failed: ${failure}` : undefined);
    run.exit = {
      ...exited, delivery: 'acknowledged', turn: terminal, ...(reply !== undefined ? { reply } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  /** Keeps a completed turn's reply for a collect after a restart (see KeptReply), or says why it could not. */
  private async keepReply(attemptId: string, reply: string): Promise<string | undefined> {
    const kept: v.InferOutput<typeof KeptReply> = { reply };
    try {
      await atomicWritePrivate(
        join(this.recoveryStateDir, attemptReceiptFilename(attemptId)), `${JSON.stringify(kept)}\n`,
      );
      return undefined;
    } catch (error) {
      // Recovery state is useful but not native lifecycle evidence. A local write failure must not rewrite
      // the provider-owned terminal observation.
      return `recovery receipt write failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  async observe(_locator: string, turn: RecordedTurn): Promise<AttemptSnapshot> {
    const run = this.runs.get(turn.attemptId);
    const snapshot = { attemptId: turn.attemptId, attemptStartedAtMs: turnStartedAtMs(turn) };
    if (!run) {
      // A turn this process did not start (the app restarted) has no child to read. Its record keeps a
      // terminal state; a running one is unknown, since a file on disk is no producer-completion signal and may be a
      // partial write.
      return { ...snapshot, state: recordedState(turn) };
    }
    const { exit } = run;
    return {
      ...snapshot,
      state: {
        ...turn.state,
        delivery: exit?.delivery ?? 'submitted',
        turn: exit?.turn ?? 'running',
      },
      ...(exit?.sessionId ? { boundLocator: exit.sessionId } : {}),
      ...(exit?.model ? { observedModel: exit.model } : {}),
      ...(exit?.detail ? { detail: exit.detail } : {}),
      ...(exit?.classification ? { classification: exit.classification } : {}),
      ...(run.permissionMode ? { permissionMode: run.permissionMode } : {}),
    };
  }

  async collect(_locator: string, turn: RecordedTurn): Promise<CollectResult> {
    const run = this.runs.get(turn.attemptId);
    const exit = run?.exit;
    const state = run ? exit?.turn ?? 'running' : recordedState(turn).turn;
    // A turn we terminated never produces an attributable artifact: whatever is on disk was not a completed
    // native write for this attempt.
    if (state === 'failed' && exit?.detail) return { provenance: 'unknown', reason: exit.detail };
    if (state !== 'completed') {
      return { provenance: 'unknown', reason: `native turn is not complete (${state})` };
    }
    // The files the turn wrote are the coordinator's to read; the client hands back its reply.
    if (exit) {
      const usage = exit.usage ? { subscriptionResource: this.usageObservation(exit.usage) } : {};
      return exit.reply !== undefined
        ? { provenance: 'native_export_to_local', reply: exit.reply, ...usage }
        : { provenance: 'unknown', reason: 'native CLI has no attributable exact reply parser', ...usage };
    }
    try {
      const { reply } = parse(KeptReply, parseStrict(await readOwnerOnlyFile(
        join(this.recoveryStateDir, attemptReceiptFilename(turn.attemptId)), 'utf8',
      )), 'recovery receipt');
      return { provenance: 'native_export_to_local', reply };
    } catch (error) {
      return {
        provenance: 'unknown',
        reason: `reply recovery receipt is unavailable after restart: ${
          error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** The usage a turn's own events reported, as this account's observation, fresh for five minutes as Codex's is. */
  private usageObservation(usage: TurnUsage): SubscriptionResourceObservation {
    const observedAt = new Date().toISOString();
    return {
      providerId: this.target.key.providerId,
      accountBindingId: this.target.key.accountBindingId,
      quotaPoolId: manifestQuotaPoolId(this.target.key.providerId, this.target.key.nativeModeId),
      state: 'fresh', ordinaryUsageAllowed: usage.ordinaryUsageAllowed, planLabel: null, windows: usage.windows,
      source: 'completion_metadata', confidence: 'reported', interactionImpact: 'out_of_band',
      observedAt, expiresAt: new Date(Date.parse(observedAt) + 5 * 60 * 1_000).toISOString(),
    };
  }

  /**
   * Stop: really stop the turn. The CLI runs as our own child process, so cancellation is a genuine
   * termination (SIGTERM, then SIGKILL) rather than a documented inability. The immediate result is only a
   * request; subsequent observation supplies the terminal evidence.
   */
  async cancel(_locator: string, attemptId: string): Promise<CancellationResult> {
    const run = attemptId ? this.runs.get(attemptId) : undefined;
    if (!run) {
      return { status: 'not_found', detail: `no such attempt "${attemptId}" on this endpoint; nothing was cancelled` };
    }
    if (run.exit) {
      return {
        status: 'already_terminal',
        detail: `attempt "${attemptId}" is already terminal (${run.exit.turn}); nothing to cancel`,
      };
    }
    run.abort.abort();
    return { status: 'requested', detail: 'cancellation requested: the in-flight CLI turn is being terminated (SIGTERM, then SIGKILL)' };
  }
}

/**
 * A turn's launch refused by a local check before its client ran (the folder it starts in, its executable, its project
 * configuration, or a file it is handed inline): the turn was not sent. A planner or worker turn's task pauses naming
 * the fault, and Resume sends it again; an Ask fails, with the reason, to the owner who asked it. Its own input refused
 * (presentTurnSource) stays so, for its planner.
 */
function refusedLaunch(error: unknown): never {
  if (error instanceof NativeTurnInputRefusedError) throw error;
  throw new NativeTurnNotSentError(error instanceof Error ? error.message : String(error), 'integration_failure');
}

/** A recorded terminal state as recorded; any other is unknown, since a process-local child cannot be revived. */
function recordedState({ state }: RecordedTurn): AttemptState {
  return isTurnTerminal(state) ? { ...state } : { ...state, delivery: 'unknown', turn: 'unknown' };
}

/** Attempt ids are opaque input, so they never become path components in the diagnostics directory. */
export function attemptReceiptFilename(attemptId: string): string {
  return `attempt-${sha256(attemptId).slice(0, 24)}-receipt.json`;
}

/**
 * The client's own read finds the bound account signed in and billed to its subscription, or answers why not: another
 * account signed in, none signed in, the bound one billed off its subscription, or a sign-in that names no account. A
 * read that answered nothing (it timed out, failed, or printed nothing it reads) answers nothing about the account:
 * the turn is refused unsent.
 */
export function assertUsableAccount(account: CliAccountObservation, accountId: string): void {
  const answer = cliAccountAnswer(account, accountId);
  if (account.status === 'unknown') throw new NativeTurnNotSentError(answer.reason!, 'integration_failure');
  if (answer.state === 'unreachable') throw new NativeAccountUnusableError(answer, 'integration_failure');
  if (answer.state === 'signed_out') {
    throw new NativeAccountUnusableError(answer, account.nativeAccountId ? 'account_changed' : 'authentication');
  }
  if (answer.billing !== 'subscription') throw new NativeAccountUnusableError(answer, 'capability_changed');
}
