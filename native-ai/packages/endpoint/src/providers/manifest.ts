import { agyConfig } from './official-client/antigravity.ts';
import type { BrowserSurfaceContract } from '@native-ai/native-bridge/surface-contract';
import { PROVIDER_CONTRACTS } from '@native-ai/native-bridge/provider-contracts';
import { claudeCodeConfig, codexConfig, type CliAgentConfig } from './official-client/cli-configs.ts';
import {
  deepFreeze, durableId, shellWord, v, type AccountGroup, type BindingMethod, type ModeKind, type SurfaceMetadata, type TermsStance, type TermsStanceLabel,
} from '@native-ai/shared';
import type { ConnectionMethodManifest } from '../connection.ts';

export type AdapterFamily = BindingMethod | 'unsupported';

export type { TermsStance, TermsStanceLabel } from '@native-ai/shared';

/** Browser metadata comes from the contract's mode; other native routes declare the same metadata here. */
export interface SurfaceManifest extends SurfaceMetadata {
  family: AdapterFamily;
  cliConfig?: (bin: string, opts: { model?: string; effort?: string }) => CliAgentConfig;
  unsupportedReason?: string;
}

export interface ProviderManifest {
  providerId: string;
  surfaces: Readonly<Record<string, SurfaceManifest>>;
  /** How the provider's own page is read and driven; each browser surface is one of its modes. */
  browserSurface?: BrowserSurfaceContract;
  /** The official client's executable name, looked for on the login-shell PATH and in the standard install folders. */
  codingBinDefault?: string;
  connectionMethods?: readonly Omit<ConnectionMethodManifest, 'providerId'>[];
}

// Per-route terms posture — honest one-time disclosure, never a gate (owned by this manifest and,
// for the browser routes, the extension's provider-terms.js); silence is disclosed as `ambiguous`, never consent.
// Routes are shared by clause so the disclosure stays one canonical statement per provider clause, not copies.
const TS_AMBIGUOUS_CODEX: TermsStance = {
  label: 'ambiguous', clauseRef: 'Codex CLI reference',
  personalUseRationale:
    "Official Codex client on the account-holder's own ChatGPT login; the Codex CLI reference documents " +
    "non-interactive results while the OpenAI Terms of Use bar programmatic extraction, so the personal-use " +
    "route is unresolved, not cleared.",
};
const TS_COMPATIBLE_CLAUDE_CODE: TermsStance = {
  label: 'compatible', clauseRef: 'Claude Code legal and compliance',
  personalUseRationale:
    "Own-subscriber OAuth in the unmodified official Claude Code binary for the account-holder's own use; " +
    "Claude Code's legal and compliance terms expressly preserve end-user sign-in with no credential " +
    "intermediation or resale.",
  documentedPermission:
    "Claude Code's legal and compliance terms preserve end-user sign-in for the official client, including " +
    "under stated hosted conditions, without credential intermediation or resale.",
};
const TS_INCOMPATIBLE_ANTIGRAVITY: TermsStance = {
  label: 'incompatible', clauseRef: 'Google Antigravity Additional Terms',
  personalUseRationale:
    "The account-holder's own Google AI plan; the Antigravity Additional Terms expressly treat third-party " +
    "software/tools accessing the service as a breach; this owner-selected route retains that disclosure.",
};
const TS_COMPATIBLE_GROK_BUILD: TermsStance = {
  label: 'compatible', clauseRef: 'Grok Build overview and headless-scripting docs',
  personalUseRationale:
    "Official Grok Build client on the account-holder's own subscription; the Grok Build overview and " +
    "headless-scripting docs document scripts, bots, JSON output, and ACP. The app has no check that a run is " +
    "billed to that subscription.",
  documentedPermission:
    "The Grok Build overview and headless-scripting docs document scripts, bots, JSON output, and ACP for the " +
    "official client; the modes-and-commands docs expose /usage. The app has no check that a run is billed to " +
    "the subscription.",
};
const TS_INCOMPATIBLE_KIMI_CODE: TermsStance = {
  label: 'incompatible', clauseRef: 'Kimi Code Community Guidelines',
  personalUseRationale:
    "Official Kimi Code client on the account-holder's own membership; the Kimi Code Community Guidelines keep " +
    "subscriptions to personal interactive use and name non-interactive automation as beyond it.",
};
const TS_INCOMPATIBLE_KIMI_COM: TermsStance = {
  label: 'incompatible', clauseRef: 'kimi.com user agreement (effective 2026-11-12)',
  personalUseRationale:
    "The account-holder's own kimi.com account; kimi.com has its own user agreement, separate from the kimi.ai " +
    "Terms of Service. It bars automated scripts, programs and tools that simulate a person's operation to use " +
    "the service automatically or in bulk.",
};

/** Why an official client with no account and billing check is not offered (the Accounts view shows it). */
const NO_BILLING_CHECK = 'The app has no check of which account a run uses, or that it is billed to the subscription ' +
  'rather than an API key.';

/** A provider's browser surface contract, as the extension reads its page. */
function contractOf(providerId: string): BrowserSurfaceContract {
  return PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId)!.contract;
}

/** Where the owner signs in to a provider: its page's own origin. */
const signInUrl = (providerId: string) => `${contractOf(providerId).providerOrigin}/`;

/** The endpoint is a projection of each browser mode's metadata, never a second mode list. */
function browserSurfaces(providerId: string): Record<string, SurfaceManifest> {
  return Object.fromEntries(Object.entries(contractOf(providerId).modes)
    .map(([mode, { metadata }]) => [mode, { family: 'browser', ...metadata }]));
}

/**
 * The sole static provider/surface declaration. Discovery and account availability are runtime overlays. It ships in
 * the build, so tests check it; nothing checks it again at run time.
 */
export const PROVIDER_MANIFEST: Readonly<Record<string, ProviderManifest>> = deepFreeze({
  openai: {
    providerId: 'openai', browserSurface: contractOf('openai'),
    codingBinDefault: 'codex',
    connectionMethods: [
      { method: 'browser', label: 'ChatGPT browser', signInUrl: signInUrl('openai') },
      { method: 'official_client', label: 'OpenAI Codex client', signInUrl: signInUrl('openai') },
    ],
    surfaces: {
      ...browserSurfaces('openai'),
      coding_agent: {
        kind: 'coding_agent', family: 'official_client', planner: true, capacityPoolId: 'openai-coding', quotaPoolId: contractOf('openai').modes.work.metadata.quotaPoolId, accountGroup: contractOf('openai').modes.work.metadata.accountGroup, label: 'openai/Codex',
        displayName: 'Codex',
        termsStance: TS_AMBIGUOUS_CODEX, dataPath: 'folder', cliConfig: codexConfig,
      },
    },
  },
  anthropic: {
    providerId: 'anthropic', browserSurface: contractOf('anthropic'),
    codingBinDefault: 'claude',
    connectionMethods: [
      { method: 'browser', label: 'Claude browser', signInUrl: signInUrl('anthropic') },
      { method: 'official_client', label: 'Claude Code client', signInUrl: signInUrl('anthropic') },
    ],
    surfaces: {
      ...browserSurfaces('anthropic'),
      coding_agent: {
        kind: 'coding_agent', family: 'official_client', planner: true, capacityPoolId: 'anthropic-coding', quotaPoolId: 'anthropic-coding', accountGroup: contractOf('anthropic').modes.cowork.metadata.accountGroup, label: 'anthropic/ClaudeCode',
        displayName: 'Claude Code', termsStance: TS_COMPATIBLE_CLAUDE_CODE, dataPath: 'folder',
        cliConfig: claudeCodeConfig,
      },
    },
  },
  google: {
    providerId: 'google', browserSurface: contractOf('google'), codingBinDefault: 'agy',
    connectionMethods: [
      { method: 'browser', label: 'Gemini browser', signInUrl: signInUrl('google') },
      { method: 'official_client', label: 'Antigravity CLI', signInUrl: signInUrl('google') },
    ],
    surfaces: {
      ...browserSurfaces('google'),
      spark: { kind: 'work', family: 'unsupported', capacityPoolId: 'google-spark', quotaPoolId: 'google-spark', accountGroup: contractOf('google').modes.chat.metadata.accountGroup, label: 'google/GeminiSpark', displayName: 'Gemini Spark', termsStance: contractOf('google').modes.chat.metadata.termsStance, unsupportedReason: 'The app cannot identify a Spark thread exactly, tell when it has finished, cancel it or reopen it.' },
      coding_agent: {
        kind: 'coding_agent', family: 'official_client', capacityPoolId: 'google-coding', quotaPoolId: 'google-coding', accountGroup: contractOf('google').modes.chat.metadata.accountGroup, label: 'google/Antigravity',
        displayName: 'Antigravity', planner: true, termsStance: TS_INCOMPATIBLE_ANTIGRAVITY, dataPath: 'folder', cliConfig: agyConfig,
      },
    },
  },
  xai: { providerId: 'xai', browserSurface: contractOf('xai'),
    connectionMethods: [{ method: 'browser', label: 'Grok browser', signInUrl: signInUrl('xai') }],
    surfaces: {
      ...browserSurfaces('xai'),
    build: { kind: 'coding_agent', family: 'unsupported', capacityPoolId: 'xai-build', quotaPoolId: 'xai-build', accountGroup: contractOf('xai').modes.chat.metadata.accountGroup, label: 'xai/GrokBuild', displayName: 'Grok Build', termsStance: TS_COMPATIBLE_GROK_BUILD, unsupportedReason: NO_BILLING_CHECK },
  } },
  moonshot: { providerId: 'moonshot', browserSurface: contractOf('moonshot'),
    connectionMethods: [{ method: 'browser', label: 'Kimi browser', signInUrl: signInUrl('moonshot') }],
    surfaces: {
      ...browserSurfaces('moonshot'),
    coding_agent: { kind: 'coding_agent', family: 'unsupported', capacityPoolId: 'moonshot-code', quotaPoolId: 'moonshot-code', accountGroup: contractOf('moonshot').modes.chat.metadata.accountGroup, label: 'moonshot/KimiCode', displayName: 'Kimi Code', termsStance: TS_INCOMPATIBLE_KIMI_CODE, unsupportedReason: NO_BILLING_CHECK },
    work: { kind: 'work', family: 'unsupported', capacityPoolId: 'moonshot-work', quotaPoolId: 'moonshot-work', accountGroup: contractOf('moonshot').modes.chat.metadata.accountGroup, label: 'moonshot/KimiWork', displayName: 'Kimi Work', termsStance: contractOf('moonshot').modes.chat.metadata.termsStance, unsupportedReason: 'The app cannot recover a Kimi Work task after an interruption, and does not define what it would automate there.' },
  } },
  zhipu: { providerId: 'zhipu', browserSurface: contractOf('zhipu'),
    connectionMethods: [{ method: 'browser', label: 'GLM browser', signInUrl: signInUrl('zhipu') }],
    surfaces: browserSurfaces('zhipu') },
  deepseek: { providerId: 'deepseek', browserSurface: contractOf('deepseek'),
    connectionMethods: [{ method: 'browser', label: 'DeepSeek browser', signInUrl: signInUrl('deepseek') }],
    surfaces: browserSurfaces('deepseek') },
  moonshot_com: { providerId: 'moonshot_com', surfaces: {
    chat: { kind: 'chat', family: 'unsupported', capacityPoolId: 'moonshot-com-chat', quotaPoolId: 'moonshot-com-chat', accountGroup: { id: 'moonshot_com', label: 'Kimi (kimi.com)' }, label: 'moonshot/KimiComCandidate', displayName: 'Kimi (kimi.com)', termsStance: TS_INCOMPATIBLE_KIMI_COM, unsupportedReason: 'www.kimi.com is a separate site with its own sign-in and user agreement; the Kimi browser route covers only www.kimi.ai.' },
  } },
});

export interface ManifestCandidate {
  providerId: string;
  nativeModeId: string;
  label: string;
  reason: string;
}

export function manifestUnsupportedCandidates(
  manifest: Readonly<Record<string, ProviderManifest>> = PROVIDER_MANIFEST,
): ManifestCandidate[] {
  return Object.values(manifest).flatMap((provider) => Object.entries(provider.surfaces).flatMap(
    ([nativeModeId, surface]) => surface.family === 'unsupported' ? [{
      providerId: provider.providerId,
      nativeModeId,
      label: surface.label,
      reason: surface.unsupportedReason!,
    }] : [],
  )).sort((left, right) => left.providerId.localeCompare(right.providerId) ||
    left.nativeModeId.localeCompare(right.nativeModeId));
}

export interface TermsDisclosure {
  providerId: string;
  nativeModeId: string;
  label: TermsStanceLabel;
  clauseRef: string;
  personalUseRationale: string;
  documentedPermission?: string;
}

/** The per-surface terms posture as one-time honest disclosure for the operator UI and repository docs.
 * This is a read projection only: like {@link TermsStance} itself, it has no effect on eligibility, routing,
 * or endpoint open. It exists so the disclosure is stated once, from the single canonical manifest. */
export function manifestTermsDisclosures(
  manifest: Readonly<Record<string, ProviderManifest>> = PROVIDER_MANIFEST,
): TermsDisclosure[] {
  return Object.values(manifest).flatMap((provider) => Object.entries(provider.surfaces).map(
    ([nativeModeId, surface]) => ({
      providerId: provider.providerId,
      nativeModeId,
      label: surface.termsStance.label,
      clauseRef: surface.termsStance.clauseRef,
      personalUseRationale: surface.termsStance.personalUseRationale,
      ...(surface.termsStance.documentedPermission
        ? { documentedPermission: surface.termsStance.documentedPermission }
        : {}),
    }),
  )).sort((left, right) => left.providerId.localeCompare(right.providerId) ||
    left.nativeModeId.localeCompare(right.nativeModeId));
}

/** The provider-owned capacity pool a native mode draws from, when the manifest declares the mode. */
export function manifestCapacityPoolId(providerId: string, nativeModeId: string): string | undefined {
  return PROVIDER_MANIFEST[providerId]?.surfaces[nativeModeId]?.capacityPoolId;
}

/** The allowance pool is separate from concurrency. An undeclared mode shares no allowance with another mode. */
export function manifestQuotaPoolId(providerId: string, nativeModeId: string): string {
  return PROVIDER_MANIFEST[providerId]?.surfaces[nativeModeId]?.quotaPoolId ?? `${providerId}/${nativeModeId}`;
}

const DEFAULT_ACCOUNT_GROUP: AccountGroup = Object.freeze({ id: 'account', label: 'Account' });

/** Account grouping grants no capability: undeclared modes keep the one ordinary account entry. */
export function manifestAccountGroup(providerId: string, nativeModeId: string): AccountGroup {
  return PROVIDER_MANIFEST[providerId]?.surfaces[nativeModeId]?.accountGroup ?? DEFAULT_ACCOUNT_GROUP;
}

/** The product name for a provider surface, when the manifest declares it. */
export function manifestSurfaceDisplayName(providerId: string, nativeModeId: string): string | undefined {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  return provider && Object.hasOwn(provider.surfaces, nativeModeId) ? provider.surfaces[nativeModeId].displayName : undefined;
}

/** How a provider's mode is reached, when the manifest declares the mode. */
export function manifestSurfaceFamily(providerId: string, nativeModeId: string): AdapterFamily | undefined {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  return provider && Object.hasOwn(provider.surfaces, nativeModeId)
    ? provider.surfaces[nativeModeId].family : undefined;
}

/**
 * An account's name: `accountId`, as an account reached through `family` reads it, or undefined where the provider's
 * browser contract declares that id opaque (read from an avatar image's address), so no view names the account by it.
 */
export function manifestAccountName(
  providerId: string, family: AdapterFamily | undefined, accountId: string,
): string | undefined {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  return family === 'browser' && provider?.browserSurface?.identity.account.opaque ? undefined : accountId;
}

/** The kind of a provider's mode, when the manifest declares the mode. */
export function manifestModeKind(providerId: string, nativeModeId: string): ModeKind | undefined {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  return provider && Object.hasOwn(provider.surfaces, nativeModeId) ? provider.surfaces[nativeModeId].kind : undefined;
}

/** Whether the manifest says a provider's mode searches the web; a mode it does not declare does not. */
export function manifestSearchesWeb(providerId: string, nativeModeId: string): boolean {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  return provider !== undefined && Object.hasOwn(provider.surfaces, nativeModeId) &&
    provider.surfaces[nativeModeId].searchesWeb === true;
}

/** What the manifest says to expect of a provider's mode, when it says anything. */
export function manifestExpectation(providerId: string, nativeModeId: string): string | undefined {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  return provider && Object.hasOwn(provider.surfaces, nativeModeId) ? provider.surfaces[nativeModeId].expectation
    : undefined;
}

/** A stored conversation URL, accepted only as plain https on the provider's own browser host. */
export function manifestNativeUrl(providerId: string, storedUrl: string): URL | undefined {
  const origin = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId].browserSurface?.providerOrigin : undefined;
  if (!origin || !URL.canParse(storedUrl)) return undefined;
  const url = new URL(storedUrl);
  return url.origin === origin && !url.username && !url.password ? url : undefined;
}

const RESUMABLE_SESSION_ID = durableId(Infinity);

/** The command that reopens an official-client session in the user's terminal, run by `executable`, the client the
 * session's account was connected with. Ids are allowlisted, so only the paths may need quoting. `permissionMode` is
 * the mode the session's turns ran with, when recorded; the config names only its own modes. `directory` is the folder
 * below the workspace root the session started in, which the command enters first. */
export function manifestResumeCommand(
  providerId: string, nativeModeId: string, sessionId: string, executable: string, permissionMode?: string,
  directory?: string,
): string | undefined {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  const surface = provider && Object.hasOwn(provider.surfaces, nativeModeId) ? provider.surfaces[nativeModeId] : undefined;
  if (!surface?.cliConfig || !v.is(RESUMABLE_SESSION_ID, sessionId)) return undefined;
  const argv = surface.cliConfig(executable, {}).interactiveResumeArgv?.(sessionId, permissionMode);
  if (!argv) return undefined;
  const command = [shellWord(executable), ...argv].join(' ');
  return directory ? `cd ${shellWord(directory)} && ${command}` : command;
}

export function providerConnectionManifests(
  manifest: Readonly<Record<string, ProviderManifest>> = PROVIDER_MANIFEST,
): ConnectionMethodManifest[] {
  return Object.values(manifest).flatMap((provider) => (provider.connectionMethods ?? []).map((method) => ({
    providerId: provider.providerId,
    ...method,
  }))).sort((left, right) =>
    left.providerId.localeCompare(right.providerId) || left.method.localeCompare(right.method));
}
