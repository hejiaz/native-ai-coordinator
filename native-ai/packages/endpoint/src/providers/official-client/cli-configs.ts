import {
  isRecord, jsonObjectLines, parseStrict, type NativeFailureClassification, type NativeTurnState, type TurnRequest,
} from '@native-ai/shared';
import { AdapterOperationError, type AccountAnswer } from '../../sdk/adapter.ts';
import {
  requestCodexAccount,
  requestCodexModels,
  withCodexControlSession,
  type CodexControlExchange,
  type CodexControlSession,
  type CodexModelOffer,
} from '../../sdk/codex-app-server.ts';
import { CLAUDE_BILLING_ENV, inspectClaudeProjectConfiguration } from './claude-project-config.ts';

/** What a client command printed and exited with, and which bound, if any, ended it. */
export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
  /** The code the child exited with on its own, null where a signal ended it; `code` differs where a bound ended it. */
  exitCode?: number | null;
  /** Signal the child was killed with, if any. */
  signal?: string | null;
  /** The wall-clock bound was exceeded and the child was terminated. */
  timedOut?: boolean;
  /** The caller cancelled (AbortSignal) and the child was terminated. */
  aborted?: boolean;
}

/** Reads the next event of a turn: why it shows the turn runs outside its permission mode, or null to go on. */
export type TurnGate = (event: Record<string, unknown>) => string | null;

/** What a turn is for, its request's kind: a planner's (`router`) is asked to write nothing and is given no write. */
export type TurnKind = TurnRequest['requestKind'];

export interface CliAccountObservation {
  status: 'available' | 'unavailable' | 'unknown';
  billing: 'subscription_verified' | 'api_billed' | 'unknown';
  /** Exact provider-owned account identifier. Null means the CLI did not expose one. */
  nativeAccountId: string | null;
}

export type CliAccountProbeRunner = (
  bin: string,
  argv: string[],
  cwd: string,
  env?: Record<string, string>,
  options?: { timeoutMs?: number },
) => Promise<RunResult>;

export interface CliAccountProbe {
  control?: undefined;
  /** Provider-owned account/auth command. It must not submit a prompt or start an inference turn. */
  argv: readonly string[];
  timeoutMs: number;
  classify(result: Readonly<RunResult>): CliAccountObservation;
}

/**
 * A client that reports its signed-in account through a control session's `account/read` (Codex's app-server), not a
 * command, and what else that one session reads for the same login.
 */
export interface CliControlAccountProbe {
  control: { models: boolean; usage: boolean };
  timeoutMs: number;
  classify(response: unknown): CliAccountObservation;
}

/** A native non-inference observation requiring more than one command. It shares the bounded CLI runner. */
export interface CliNativeAccountProbe {
  control?: undefined;
  read(bin: string, cwd: string, runner: CliAccountProbeRunner, env?: Record<string, string>):
    Promise<CliAccountObservation>;
}

export interface CliAgentConfig {
  providerName: string;
  nativeModeId: string;
  bin: string;
  versionArgs: string[];
  accountProbe: CliAccountProbe | CliControlAccountProbe | CliNativeAccountProbe;
  /**
   * `kind` chooses what the turn is given to write with, by the config's own means: a planner's turn plans and does not
   * do the task, so it is given nothing to write with; any other turn may edit. `workspaceRoot` is given only to a turn
   * that starts in a folder below it: the client reaches the root as well, so what a turn reads and writes there stays
   * in reach. `options` are the turn's own further options, placed before the prompt.
   */
  makeCreateArgv(prompt: string, kind: TurnKind, workspaceRoot?: string, options?: readonly string[]): string[];
  makeResumeArgv(
    sessionId: string, prompt: string, kind: TurnKind, workspaceRoot?: string, options?: readonly string[],
  ): string[];
  /** How the client holds a reply to a JSON Schema: the option, and whether it takes a file's path or the schema. */
  replySchema?: { flag: string; via: 'file' | 'argument' };
  /** Arguments that reopen the session interactively in the user's own terminal (shown, never run). They name a
   * permission mode only when given the config-owned mode the session's turns actually ran with. */
  interactiveResumeArgv?(sessionId: string, permissionMode?: string): string[];
  parseSessionId(eventsJsonl: string): string | null;
  /** The model the client's own events name as the one that ran the turn; absent for a client whose events name none. */
  parseModel?: (eventsJsonl: string) => string | null;
  /** The usage the client's own events last reported for its account; absent for a client whose events report none. */
  parseUsage?: (eventsJsonl: string) => TurnUsage | null;
  parseTerminal(eventsJsonl: string, exitCode: number): NativeTurnState;
  parseReply?: (eventsJsonl: string) => string | null;
  /** The provider's own reason for a failed turn, when its output states one. */
  parseFailure?: (eventsJsonl: string) => string | null;
  /** The actions the client refused under its permission mode, named, when its output reports any. */
  parsePermissionDenials?: (output: string) => string | null;
  /** A fresh reader of one turn's events, in order, naming the first that shows the turn runs outside the config's
   * permission mode; the adapter stops the client there. */
  watchTurn?: () => TurnGate;
  authGate?: RegExp;
  env?: Record<string, string>;
  versionTimeoutMs?: number;
  forbiddenInheritedBillingEnv?: string[];
  modelSelection?: boolean;
  effortSelection?: boolean;
  resumeSelection?: boolean;
  projectConfigurationGuard?: (workspaceDir: string) => Promise<void>;
  /** The native permission mode every turn runs in, once the installed client lists it under `flag` in its own help
   * output (a non-inference command); a client that does not list it refuses the turn unsent. */
  permissionModes?: { helpArgs: readonly string[]; flag: string; required: string };
}

/** How long a client's version or help may take to answer. */
export const DEFAULT_VERSION_TIMEOUT_MS = 30 * 1000;

/** Whether a client's help output lists `mode` among the values of `flag`. */
export function helpListsMode(helpText: string, flag: string, mode: string): boolean {
  const at = helpText.indexOf(flag);
  if (at === -1) return false;
  const section = helpText.slice(at + flag.length).split(/\n\s*-/, 1)[0]!;
  return new RegExp(`(^|[^\\w-])${mode}([^\\w-]|$)`).test(section);
}

/**
 * What the account answers when its client's own help does not show the config's required permission mode, and how a
 * turn refused by it is classified; nothing when the help lists the mode, or the config requires none. A help that
 * lists no such mode is a capability the client lacks. One that could not be read leaves the account unreachable, as an
 * account read that could not be read does. A check records the answer. A turn's preflight refuses a client that lacks
 * the mode with it, and refuses unsent, answering nothing about the account, a help it could not read.
 */
export async function cliPermissionModeRefusal(
  config: Pick<CliAgentConfig, 'bin' | 'env' | 'permissionModes' | 'versionTimeoutMs'>,
  cwd: string,
  runner: CliAccountProbeRunner,
): Promise<{ answer: AccountAnswer & { reason: string }; classification: NativeFailureClassification } | undefined> {
  const modes = config.permissionModes;
  if (!modes) return undefined;
  const help = await runner(config.bin, [...modes.helpArgs], cwd, config.env, {
    timeoutMs: config.versionTimeoutMs ?? DEFAULT_VERSION_TIMEOUT_MS,
  }).catch(() => undefined);
  const unreachable = (reason: string) => ({ state: 'unreachable', reason, billing: 'unknown' } as const);
  if (help?.code !== 0) {
    const reason = `The official client's help could not be read, so it is not known to offer ${modes.required} mode.`;
    return { answer: unreachable(reason), classification: 'integration_failure' };
  }
  if (helpListsMode(help.stdout, modes.flag, modes.required)) return undefined;
  const reason = `The official client does not offer ${modes.required} mode; update it.`;
  return { answer: unreachable(reason), classification: 'capability_changed' };
}

/**
 * What the account answers when its client is neither asked nor run: an inherited variable that could select API
 * billing, named. A check records it, and a turn's preflight refuses the account with it.
 */
export function cliBillingRefusal(
  config: Pick<CliAgentConfig, 'env' | 'forbiddenInheritedBillingEnv'>,
  environment: NodeJS.ProcessEnv = process.env,
): (AccountAnswer & { reason: string }) | undefined {
  const variable = (config.forbiddenInheritedBillingEnv ?? []).find((name) =>
    (config.env?.[name] ?? environment[name])?.trim());
  if (!variable) return undefined;
  const reason = `inherited ${variable} could select API billing; subscription-only dispatch is blocked`;
  return { state: 'unreachable', reason, billing: 'unknown' };
}

/**
 * The client's account as a connection reads it; a client whose environment could select API billing is not asked,
 * and the connection is refused by the variable's name.
 */
export async function probeCliAccount(
  config: CliAgentConfig,
  cwd: string,
  runner: CliAccountProbeRunner,
  environment: NodeJS.ProcessEnv = process.env,
  exchange?: CodexControlExchange,
): Promise<CliAccountObservation> {
  const refusal = cliBillingRefusal(config, environment);
  if (refusal) throw new AdapterOperationError(refusal.reason);
  return readCliAccount(config, cwd, runner, exchange);
}

/**
 * A check of the account `accountId`, answering as a turn's preflight would refuse it: what the client's own account
 * read answers for it, then for an account a turn could use, what its help shows of the required permission mode; and
 * for a client whose control session lists its models, the models that session offers once it found the account
 * signed in.
 */
export async function observeCliAccount(
  config: CliAgentConfig,
  accountId: string,
  cwd: string,
  runner: CliAccountProbeRunner,
  environment: NodeJS.ProcessEnv = process.env,
  exchange?: CodexControlExchange,
): Promise<{ answer: AccountAnswer; models?: CodexModelOffer[] }> {
  const refusal = cliBillingRefusal(config, environment);
  if (refusal) return { answer: refusal };
  const read = await readAccountAndModels(config, accountId, cwd, runner, exchange);
  if (read.answer.state !== 'signed_in' || read.answer.billing !== 'subscription') return read;
  const modeRefusal = await cliPermissionModeRefusal(config, cwd, runner);
  return modeRefusal ? { answer: modeRefusal.answer } : read;
}

async function readAccountAndModels(
  config: CliAgentConfig,
  accountId: string,
  cwd: string,
  runner: CliAccountProbeRunner,
  exchange?: CodexControlExchange,
): Promise<{ answer: AccountAnswer; models?: CodexModelOffer[] }> {
  if (!config.accountProbe.control?.models) {
    return { answer: cliAccountAnswer(await readCliAccount(config, cwd, runner, exchange), accountId) };
  }
  return withControlAccount(config, cwd, exchange, async (account, session) => {
    const answer = cliAccountAnswer(account, accountId);
    if (answer.state !== 'signed_in') return { answer };
    return { answer, models: await requestCodexModels(session).catch(() => undefined) };
  }).catch(() => ({ answer: cliAccountAnswer(unknownAccount(), accountId) }));
}

/** Run the provider-owned, non-inference account command (or the control session's account read) under its bounds. */
export async function readCliAccount(
  config: CliAgentConfig,
  cwd: string,
  runner: CliAccountProbeRunner,
  exchange?: CodexControlExchange,
): Promise<CliAccountObservation> {
  const probe = config.accountProbe;
  if (probe.control) return withControlAccount(config, cwd, exchange, async (account) => account).catch(unknownAccount);
  try {
    if ('read' in probe) return acceptedAccount(await probe.read(config.bin, cwd, runner, config.env));
    return acceptedAccount(probe.classify(await runner(config.bin, [...probe.argv], cwd, config.env, {
      timeoutMs: probe.timeoutMs,
    })));
  } catch {
    return unknownAccount();
  }
}

/**
 * Opens one control session of a client that reads its account through one, reads the account on it, then runs `use`
 * on the same session: the app-server loads the login once, so whatever `use` reads belongs to that account.
 */
export async function withControlAccount<T>(
  config: CliAgentConfig,
  cwd: string,
  exchange: CodexControlExchange | undefined,
  use: (account: CliAccountObservation, session: CodexControlSession) => Promise<T>,
): Promise<T> {
  const probe = config.accountProbe;
  if (!probe.control) throw new AdapterOperationError(`${config.providerName} reads its account by command`);
  return withCodexControlSession(
    { bin: config.bin, cwd, environment: config.env, timeoutMs: probe.timeoutMs, exchange },
    async (session) => {
      let account: CliAccountObservation;
      try {
        account = acceptedAccount(probe.classify(await requestCodexAccount(session)));
      } catch {
        account = unknownAccount();
      }
      return use(account, session);
    },
  );
}

function acceptedAccount(observed: CliAccountObservation): CliAccountObservation {
  if (observed.status === 'unavailable' && observed.billing === 'unknown') {
    return { ...observed, nativeAccountId: null };
  }
  if (observed.status !== 'available' ||
      !['subscription_verified', 'api_billed'].includes(observed.billing)) return unknownAccount();
  const nativeAccountId = validAccountId(observed.nativeAccountId) ? observed.nativeAccountId.trim() : null;
  return { ...observed, nativeAccountId };
}

/** The sign-in failures Codex and Claude Code print when their login no longer authenticates. */
const SIGN_IN_GATE = /OAuth session expired|Failed to authenticate|not logged in|Invalid API key|credit balance/i;

export function codexConfig(bin: string, opts: { model?: string; effort?: string } = {}):
  CliAgentConfig & { accountProbe: CliControlAccountProbe } {
  const cost = [
    ...(opts.effort ? ['-c', `model_reasoning_effort="${opts.effort}"`] : []),
    ...(opts.model ? ['-c', `model="${opts.model}"`] : []),
  ];
  const provider = ['-c', 'model_provider="openai"'];
  // A planner's turn runs in the read-only sandbox; any other may write in the workspace.
  const sandbox = (kind: TurnKind) => kind === 'router' ? 'read-only' : 'workspace-write';
  // Started below the root, its workspace-write sandbox covers the root too, where the tasks' folders are; a read-only
  // turn reads the root without it.
  const root = (kind: TurnKind, workspaceRoot?: string) => workspaceRoot && sandbox(kind) === 'workspace-write'
    ? ['-c', `sandbox_workspace_write.writable_roots=[${JSON.stringify(workspaceRoot)}]`] : [];
  return {
    providerName: 'openai',
    nativeModeId: 'coding_agent',
    bin,
    versionArgs: ['--version'],
    accountProbe: {
      control: { models: true, usage: true }, timeoutMs: 10_000, classify: classifyCodexAccount,
    },
    // The user's own config loads as in an interactive run; the provider pin keeps billing on the ChatGPT login.
    // `--` ends option parsing, so a prompt that starts with '-' (or names a subcommand) stays the prompt.
    makeCreateArgv: (prompt, kind, workspaceRoot, options = []) => ['exec', '--json', '--skip-git-repo-check',
      ...provider, ...cost, '-s', sandbox(kind), ...root(kind, workspaceRoot), ...options, '--', prompt],
    makeResumeArgv: (sid, prompt, kind, workspaceRoot, options = []) => ['exec', 'resume', sid, '--json',
      '--skip-git-repo-check', ...provider, ...cost, '-c', `sandbox_mode=${sandbox(kind)}`, ...root(kind, workspaceRoot),
      ...options, '--', prompt],
    // `codex exec --help` and `codex exec resume --help` list --output-schema <FILE>.
    replySchema: { flag: '--output-schema', via: 'file' },
    interactiveResumeArgv: (sid) => ['resume', sid],
    parseSessionId: (jsonl) => firstJsonlField(jsonl, 'thread_id'),
    parseTerminal: codexTerminal,
    parseReply: codexReply,
    parseFailure: codexFailure,
    authGate: SIGN_IN_GATE,
    forbiddenInheritedBillingEnv: ['OPENAI_API_KEY', 'AZURE_OPENAI_API_KEY'],
    modelSelection: true,
    effortSelection: true,
    resumeSelection: true,
  };
}

/** The account's usage as a client printed it with a turn: whether it may run more, and each window's share used. */
export interface TurnUsage {
  ordinaryUsageAllowed: boolean | null;
  windows: Array<{ windowId: string; usedPercent: number; resetsAt: string | null; durationMinutes: number | null }>;
}

export function claudeCodeConfig(bin: string, opts: { model?: string; effort?: string } = {}):
  CliAgentConfig & { accountProbe: CliAccountProbe } {
  // Every native settings source loads, as when the account holder runs `claude`. The permission mode is config-owned:
  // the classifier-guarded auto mode for every turn and every model, never a bypass. A client that does not offer auto
  // mode refuses the turn unsent. The client prints every event as it happens: the mode is judged at its init event and
  // at any later event naming one, and a turn the client runs in another mode, or does not report running in auto, is
  // stopped there, before it acts further, and fails as a permission refusal; one whose actions it refused fails as one
  // by its result event, printed last.
  const modes = { helpArgs: ['--help'], flag: '--permission-mode', required: 'auto' } as const;
  // A worker's rule allows edits in the tasks' folders, where it hands back its files. Every other action, a write
  // anywhere else included, is auto mode's to allow or refuse. Started below the workspace root, the client is given
  // the root as well, and the rule names the tasks' folders there by absolute path: in a rule, `//` begins an absolute
  // path and `./` one from where the client starts. A planner's turn is the same ordinary session, with the user's own
  // tools and MCP servers; its brief asks it to write nothing, and it is given no rule, which would pre-approve the
  // edits it is asked not to make. It is denied the built-in tools that write files, which the client then does not
  // offer it: auto mode approves an edit inside the working directory without its classifier, so a write there would
  // otherwise pass unseen.
  const turnArgs = (kind: TurnKind, workspaceRoot?: string) => {
    const tasks = `${workspaceRoot ? `/${workspaceRoot}` : '.'}/.native-ai/tasks/**`;
    return [
      ...opts.model ? ['--model', opts.model] : [], ...opts.effort ? ['--effort', opts.effort] : [],
      modes.flag, modes.required,
      ...workspaceRoot ? ['--add-dir', workspaceRoot] : [],
      ...kind === 'router'
        ? ['--disallowedTools', 'Write,Edit,NotebookEdit,EnterWorktree']
        : ['--allowedTools', `Edit(${tasks})`],
      '--output-format', 'stream-json', '--verbose',
    ];
  };
  return {
    providerName: 'anthropic',
    nativeModeId: 'coding_agent',
    bin,
    versionArgs: ['--version'],
    accountProbe: {
      argv: ['auth', 'status', '--json'], timeoutMs: 10_000,
      classify: (result: Readonly<RunResult>) => classifyJsonAccount(result, 'loggedIn', 'authMethod', 'claude.ai'),
    },
    makeCreateArgv: (prompt, kind, workspaceRoot, options = []) =>
      ['-p', ...turnArgs(kind, workspaceRoot), ...options, '--', prompt],
    makeResumeArgv: (sid, prompt, kind, workspaceRoot, options = []) =>
      ['-p', '--resume', sid, ...turnArgs(kind, workspaceRoot), ...options, '--', prompt],
    // `claude --help` lists --json-schema <schema> for print mode; the result event carries the reply as
    // structured_output, as its documentation describes (not observed from the real client).
    replySchema: { flag: '--json-schema', via: 'argument' },
    interactiveResumeArgv: (sid, mode) => ['--resume', sid, ...mode === modes.required ? [modes.flag, mode] : []],
    permissionModes: modes,
    parseSessionId: (out) => exactField(claudeResult(out), 'session_id'),
    parseModel: claudeModel,
    parseUsage: claudeUsage,
    parseTerminal: claudeTerminal,
    parseReply: (out) => {
      const result = claudeResult(out);
      if (isRecord(result?.structured_output)) return JSON.stringify(result.structured_output);
      const reply = result?.result;
      return typeof reply === 'string' ? reply : null;
    },
    parseFailure: (out) => {
      const result = claudeResult(out);
      if (result?.is_error !== true) return null;
      // A run that failed inside the client, as one it refused to start, lists its errors in place of a reply.
      const errors = Array.isArray(result.errors) ? result.errors.map(textField).filter((error) => error !== null) : [];
      return textField(result.result) ?? (errors.length > 0 ? errors.join('; ') : null);
    },
    parsePermissionDenials: claudeDenials,
    watchTurn: () => claudeModeGate(modes.required),
    authGate: SIGN_IN_GATE,
    forbiddenInheritedBillingEnv: [...CLAUDE_BILLING_ENV],
    modelSelection: true,
    effortSelection: true,
    resumeSelection: true,
    projectConfigurationGuard: async (workspaceDir) => {
      const result = await inspectClaudeProjectConfiguration(workspaceDir);
      if (result.status === 'blocked') {
        throw new Error(`Claude Code project configuration blocked: ${result.reason} at ${result.path}`);
      }
    },
  };
}

/** The result event Claude Code ends its stream of events with. */
function claudeResult(output: string): Record<string, unknown> | undefined {
  return jsonObjects(output).findLast((event) => event.type === 'result');
}

/** Claude Code's windows by the name its rate-limit events give them, with their length. */
const CLAUDE_WINDOWS: Record<string, number> = { five_hour: 300, seven_day: 10_080 };

/**
 * The usage Claude Code's last rate-limit event reports: each window's share used and when it resets. A status of
 * allowed, with or without a warning, lets the account run more and rejected does not (only allowed has been seen); a
 * window whose share or reset is malformed is left out.
 */
function claudeUsage(output: string): TurnUsage | null {
  const info = jsonObjects(output).filter((event) => event.type === 'rate_limit_event' && isRecord(event.rate_limit_info))
    .map((event) => event.rate_limit_info as Record<string, unknown>).at(-1);
  if (!info || !isRecord(info.unifiedWindows)) return null;
  const windows = Object.entries(info.unifiedWindows).flatMap(([windowId, window]) => {
    if (!isRecord(window) || typeof window.utilization !== 'number' || !(window.utilization >= 0) ||
        window.utilization > 1) return [];
    const reset = window.resetsAt;
    return [{
      windowId, usedPercent: Math.round(window.utilization * 10_000) / 100,
      resetsAt: Number.isSafeInteger(reset) && (reset as number) > 0 ? new Date((reset as number) * 1000).toISOString()
        : null,
      durationMinutes: CLAUDE_WINDOWS[windowId] ?? null,
    }];
  });
  if (windows.length === 0) return null;
  const allowed = info.status === 'allowed' || info.status === 'allowed_warning' ? true
    : info.status === 'rejected' ? false : null;
  return { ordinaryUsageAllowed: allowed, windows };
}

/**
 * The model Claude Code's own messages name as the one that answered, the last where several do: the session's own
 * assistant events (`parent_tool_use_id` null), not a subagent's. A message the client writes itself, as for an API
 * error, names its marker `<synthetic>`, no model. Its init event repeats the name it was asked for
 * (claude-haiku-4-5 where its messages name claude-haiku-4-5-20251001), so it is not read.
 */
function claudeModel(output: string): string | null {
  return jsonObjects(output)
    .map((event) => event.type === 'assistant' && event.parent_tool_use_id === null && isRecord(event.message)
      ? textField(event.message.model) : null)
    .findLast((model) => model !== null && model !== '<synthetic>') ?? null;
}

/** A result event in which Claude Code reports its own failure. */
function claudeFailed(result: Record<string, unknown>): boolean {
  return result.is_error === true || result.subtype === 'error';
}

/**
 * Judges a Claude Code turn's mode by the `system` events that report it: the init event, which the client prints
 * before any other event except its startup events (a SessionStart or Setup hook's, a plugin install's, all `system`
 * events), names the mode the turn starts in, and a later one naming a mode (a status event) the mode it runs in from
 * then on. Any mode but `required` is refused there, as is an init event without a readable one. Any other event before
 * the init event shows a turn that did not report its mode, except a result reporting the client's own failure.
 */
function claudeModeGate(required: string): TurnGate {
  let started = false;
  const unreported = `it did not report running in ${required} mode`;
  return (event) => {
    if (event.type === 'system') {
      const init = event.subtype === 'init';
      started ||= init;
      if (!init && event.permissionMode === undefined) return null;
      const mode = textField(event.permissionMode);
      return mode === required ? null : mode ? `it ran in ${mode} mode, not ${required}` : unreported;
    }
    if (started) return null;
    return event.type === 'result' && claudeFailed(event) ? null : unreported;
  };
}

/** Each action Claude Code's result event lists as refused under its permission mode, as tool and target. */
function claudeDenials(output: string): string | null {
  const denials = claudeResult(output)?.permission_denials;
  const denied = (Array.isArray(denials) ? denials : []).map((denial) => {
    const tool = isRecord(denial) ? textField(denial.tool_name) ?? 'an action' : 'an action';
    const input = isRecord(denial) && isRecord(denial.tool_input) ? denial.tool_input : {};
    const target = textField(input.file_path) ?? textField(input.command);
    return target ? `${tool} ${target}` : tool;
  });
  return denied.length > 0 ? denied.join(', ').slice(0, 500) : null;
}

function textField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function codexTerminal(jsonl: string, exitCode: number): NativeTurnState {
  if (exitCode !== 0) return 'failed';
  const events = jsonObjects(jsonl);
  if (events.some((event) => event.type === 'turn.failed' || event.type === 'error')) return 'failed';
  return events.some((event) => event.type === 'turn.completed') ? 'completed' : 'unknown';
}

function claudeTerminal(output: string, exitCode: number): NativeTurnState {
  if (exitCode !== 0) return 'failed';
  const result = claudeResult(output);
  if (result && claudeFailed(result)) return 'failed';
  return result?.subtype === 'success' && result.is_error === false && result.terminal_reason === 'completed'
    ? 'completed'
    : 'unknown';
}

function exactField(value: Record<string, unknown> | undefined, field: string): string | null {
  const found = value?.[field];
  return typeof found === 'string' && found.length > 0 ? found : null;
}

/** Each event of a client's finished newline-delimited output, read as its turn reads them as they arrive. */
function jsonObjects(jsonl: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  const lines = jsonObjectLines((event) => { events.push(event); });
  lines.write(jsonl);
  lines.end();
  return events;
}

/** An `account/read` result: a ChatGPT login is identified by its email, the same identity kind Claude reports. */
function classifyCodexAccount(response: unknown): CliAccountObservation {
  if (!isRecord(response) || typeof response.requiresOpenaiAuth !== 'boolean' || !('account' in response)) {
    return unknownAccount();
  }
  const { account } = response;
  if (account === null) return unavailableAccount();
  if (!isRecord(account)) return unknownAccount();
  if (account.type === 'apiKey') return availableAccount('api_billed', null);
  if (account.type === 'chatgpt' && validAccountId(account.email)) {
    return availableAccount('subscription_verified', account.email.trim());
  }
  return unknownAccount();
}

/**
 * Claude Code reports auth status as one JSON object with a boolean login flag and a method string. Signed out, it
 * prints the object and exits 1, so a whole read says signed out whatever its exit; signed in only exits 0.
 */
function classifyJsonAccount(
  result: Readonly<RunResult>,
  loggedInField: string,
  methodField: string,
  subscriptionMethod: string,
): CliAccountObservation {
  if (result.timedOut || result.aborted) return unknownAccount();
  const value = parseObject(result.stdout);
  if (value?.[loggedInField] === false) return unavailableAccount();
  if (result.code !== 0) return unknownAccount();
  const method = value?.[methodField];
  if (value?.[loggedInField] !== true || typeof method !== 'string') return unknownAccount();
  const nativeAccountId = exactTopLevelAccountId(value, ['accountId', 'email']);
  if (method === subscriptionMethod) return availableAccount('subscription_verified', nativeAccountId);
  if (method === 'api_key') return availableAccount('api_billed', nativeAccountId);
  return unknownAccount();
}

function parseObject(output: string): Record<string, unknown> | undefined {
  try {
    const value = parseStrict(output.trim());
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const BILLING = { subscription_verified: 'subscription', api_billed: 'api', unknown: 'unknown' } as const;

/**
 * What a client's own account read answers for the account `accountId`: signed in, with how it bills, signed in to
 * another account or to none, or unable to say which.
 */
export function cliAccountAnswer(account: CliAccountObservation, accountId: string): AccountAnswer {
  if (account.nativeAccountId === accountId) return { state: 'signed_in', billing: BILLING[account.billing] };
  const signedOut = (reason: string) => ({ state: 'signed_out', reason, billing: 'unknown' } as const);
  if (account.nativeAccountId) return signedOut('The official client is signed in to another account.');
  if (account.status === 'unavailable') return signedOut('The official client reports no signed-in account.');
  return { state: 'unreachable', reason: 'The official client did not report its account.', billing: 'unknown' };
}

function availableAccount(
  billing: 'subscription_verified' | 'api_billed',
  nativeAccountId: string | null,
): CliAccountObservation {
  return { status: 'available', billing, nativeAccountId };
}

function unknownAccount(): CliAccountObservation {
  return { status: 'unknown', billing: 'unknown', nativeAccountId: null };
}

function unavailableAccount(): CliAccountObservation {
  return { status: 'unavailable', billing: 'unknown', nativeAccountId: null };
}

function exactTopLevelAccountId(
  value: Record<string, unknown>,
  fields: readonly string[],
): string | null {
  const candidates = fields
    .map((field) => value[field])
    .filter(validAccountId)
    .map((candidate) => candidate.trim());
  return candidates.length > 0 && candidates.every((candidate) => candidate === candidates[0])
    ? candidates[0]!
    : null;
}

function validAccountId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

/** The first non-empty string `field` holds at any depth of an event of the output. */
function firstJsonlField(jsonl: string, field: string): string | null {
  for (const event of jsonObjects(jsonl)) {
    const found = deepFind(event, field);
    if (typeof found === 'string' && found) return found;
  }
  return null;
}

function codexReply(jsonl: string): string | null {
  let reply: string | null = null;
  for (const event of jsonObjects(jsonl)) {
    const item = event.item;
    if (event.type === 'item.completed' && item && typeof item === 'object' && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      if (record.type === 'agent_message' && typeof record.text === 'string') reply = record.text;
    }
  }
  return reply;
}

/** The last error Codex reported, unwrapped from the provider response it often carries as a JSON string. */
function codexFailure(jsonl: string): string | null {
  let failure: string | null = null;
  for (const event of jsonObjects(jsonl)) {
    const error = event.type === 'turn.failed' ? event.error : event.type === 'error' ? event : undefined;
    const message = error && typeof error === 'object' ? (error as Record<string, unknown>).message : undefined;
    if (typeof message === 'string' && message.trim()) failure = message.trim();
  }
  if (!failure) return null;
  try {
    const inner = (parseStrict(failure) as { error?: { message?: unknown } }).error?.message;
    if (typeof inner === 'string' && inner.trim()) return inner.trim();
  } catch { /* not a wrapped provider response */ }
  return failure;
}

function deepFind(obj: unknown, key: string): unknown {
  if (obj && typeof obj === 'object') {
    if (!Array.isArray(obj) && key in (obj as Record<string, unknown>)) return (obj as Record<string, unknown>)[key];
    for (const value of Object.values(obj as Record<string, unknown>)) {
      const found = deepFind(value, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
