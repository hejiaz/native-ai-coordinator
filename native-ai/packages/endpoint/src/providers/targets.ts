// The targets one account offers: what its provider package declares for each native mode, with the models the
// account's latest observation reports. This is the one place a package and an observation become catalog entries,
// and the one place a target becomes the surface and binding that serve it.
import { offeredModelIds } from '@native-ai/native-bridge/protocol-contract';
import { effortIds, type BrowserSurfaceContract } from '@native-ai/native-bridge/surface-contract';
import type { CatalogEntry, DerivedTarget } from '@native-ai/policy';
import {
  accountSurfaceId,
  bindingIdOf,
  everyOperation,
  offeredModels,
  stableId,
  type AccountBindingRecord,
  type AccountObservationRecord,
  type ModelNotes,
  type NativeOperation,
  type OperationCapability,
  type ResolvedTarget,
} from '@native-ai/shared';
import { tierOf, type DataPath } from '@native-ai/workspace';

import { defineAdapterCapabilities, type AdapterCapabilities, type EndpointUnavailable } from '../sdk/adapter.ts';
import { PROVIDER_MANIFEST, type SurfaceManifest } from './manifest.ts';
import type { CliAgentConfig } from './official-client/cli-configs.ts';

export interface TargetContext {
  /** The owner's model notes, which name the models of a client that lists none itself. */
  modelNotes: ModelNotes;
}

type OfferedModels = AccountObservationRecord['models'];

/**
 * Every target one binding offers. They are available only while its latest observation is signed in and, for an
 * official client, billed to the subscription; otherwise each carries why, from that observation. A binding not checked
 * yet offers its defaults, none of them available.
 */
export function deriveTargets(
  binding: AccountBindingRecord,
  observation: AccountObservationRecord | null,
  context: TargetContext,
): DerivedTarget[] {
  const signedIn = observation?.state === 'signed_in';
  const unavailable = unavailableReason(binding, observation);
  const observedAt = observation?.observedAt ?? binding.createdAt;
  const models = observation?.models ?? {};
  const entries = binding.method === 'browser'
    ? browserEntries(binding, models, signedIn, observedAt)
    : officialClientEntries({
      providerId: binding.providerId, accountBindingId: binding.bindingId, executablePath: binding.executable.path,
    }, models, context.modelNotes, signedIn, observedAt);
  return entries.map((entry) => {
    const surface = PROVIDER_MANIFEST[binding.providerId]?.surfaces[entry.nativeModeId];
    const reason = unavailable ?? (surface?.family === 'unsupported' ? surface.unsupportedReason : undefined);
    return reason === undefined ? { entry } : { entry, unavailable: reason };
  });
}

/** Why one binding's targets cannot be used now, from its latest observation, or undefined when they can. */
function unavailableReason(
  binding: AccountBindingRecord,
  observation: AccountObservationRecord | null,
): string | undefined {
  if (!observation) return 'it has not been checked yet';
  if (observation.state !== 'signed_in') {
    return `its latest check found it ${observation.state.replace('_', ' ')}: ${observation.reason}`;
  }
  if (binding.method === 'browser' || observation.billing === 'subscription') return undefined;
  return observation.billing === 'api' ? 'its latest check found it billed to an API key, not its subscription'
    : 'its client does not report its billing, so subscription use is unverified';
}

/** A browser account and native mode; chats are opened per session in extension-owned tabs. */
export interface ObservedBrowserBinding {
  browserProfileId: string;
  providerOrigin: string;
  accountId: string;
  nativeModeId: string;
  modelId?: string;
  effortId?: string;
}

/** The account a browser profile reported as signed in to one provider. */
export interface ObservedBrowserAccount {
  browserProfileId: string;
  providerOrigin: string;
  accountId: string;
  /** Per native mode, the model names the provider's own model menu last offered this account. */
  offeredModels?: Record<string, string[]>;
}

const PACKAGE_LIMITATION = 'App-owned selector package; exact compatibility still requires fresh live discovery.';
const SNAPSHOT_LIMITATION = 'snapshot: the turn attaches its text inputs to its message, within the snapshot bounds; the chat ' +
  'never reaches the folder.';

function browserEntries(
  binding: Extract<AccountBindingRecord, { method: 'browser' }>,
  models: OfferedModels,
  signedIn: boolean,
  observedAt: string,
): CatalogEntry[] {
  const provider = PROVIDER_MANIFEST[binding.providerId];
  const contract = provider?.browserSurface;
  if (!contract) return [];
  const account = {
    browserProfileId: binding.browserProfileId, providerOrigin: contract.providerOrigin, accountId: binding.accountId,
    offeredModels: Object.fromEntries(Object.keys(models).map((nativeModeId) =>
      [nativeModeId, offeredModels(models, nativeModeId).map(({ model }) => model)])),
  };
  return browserAccountBindings(binding.providerId, account).map((surface) => ({
    surfaceId: browserSurfaceId(binding.providerId, surface),
    providerId: binding.providerId,
    accountBindingId: binding.bindingId,
    nativeModeId: surface.nativeModeId,
    modelId: surface.modelId ?? 'provider_default',
    effortIds: [surface.effortId ?? 'provider_default'],
    operations: trustedCapabilities(contract, surface.nativeModeId,
      provider.surfaces[surface.nativeModeId]!.dataPath),
    liveWorkspace: liveWorkspace(provider.surfaces[surface.nativeModeId]!),
    ...(contract.modes[surface.nativeModeId]?.report?.export ? { nativeExport: 'pdf' as const } : {}),
    ...(provider.surfaces[surface.nativeModeId]!.planner ? { planner: true as const } : {}),
    source: 'maintainer_experiment',
    confidence: signedIn ? 'high' : 'unknown',
    timestamp: observedAt,
  }));
}

/**
 * Every browser surface one signed-in account can use: each browser mode at the provider's default settings and at
 * every model its model menu last offered in that mode, by every declared effort. A mode whose menu was never read
 * offers its default settings only. Settings are selected and verified when a session opens.
 */
export function browserAccountBindings(providerId: string, observed: ObservedBrowserAccount): ObservedBrowserBinding[] {
  const provider = PROVIDER_MANIFEST[providerId];
  const contract = provider?.browserSurface;
  if (!contract) return [];
  const { browserProfileId, providerOrigin, accountId } = observed;
  const account = { browserProfileId, providerOrigin, accountId };
  const efforts = ['provider_default', ...effortIds(contract)];
  return Object.keys(contract.modes).flatMap((nativeModeId) => {
    const offeredModelNames = contract.selection.model ? observed.offeredModels?.[nativeModeId] ?? [] : [];
    const models = ['provider_default', ...offeredModelIds(offeredModelNames).keys()];
    return models.flatMap((modelId) => efforts.map((effortId) => ({
      ...account, nativeModeId,
      ...(modelId !== 'provider_default' ? { modelId } : {}),
      ...(effortId !== 'provider_default' ? { effortId } : {}),
    })));
  });
}

/** A mode's provider-default surface keeps its original identity; each pinned model and effort is its own surface. */
export function browserSurfaceId(providerId: string, binding: ObservedBrowserBinding): string {
  const pinned = binding.modelId !== undefined || binding.effortId !== undefined
    ? [binding.modelId ?? 'provider_default', binding.effortId ?? 'provider_default']
    : [];
  const { browserProfileId, accountId } = binding;
  return accountSurfaceId(bindingIdOf({ method: 'browser', providerId, browserProfileId, accountId }),
    stableId('browser-target', [binding.nativeModeId, ...pinned]));
}

/** Whether a surface's native session reaches the workspace itself: its data path is on the live tier. */
function liveWorkspace({ dataPath }: SurfaceManifest): boolean {
  return dataPath !== undefined && tierOf(dataPath) === 'live';
}

export function trustedCapabilities(
  contract: BrowserSurfaceContract,
  nativeModeId: string,
  dataPath: DataPath | undefined,
): Record<NativeOperation, OperationCapability> {
  // Every contract names a composer, a send control, and how its reply settles: one turn is send, see it sent, wait
  // for the reply to settle, and read it. Create opens an extension-owned tab on the new-chat page; attach finds or
  // reopens the exact conversation URL, since a Chrome tab id does not survive a browser restart. Reopening a closed
  // session takes that same find-or-open path for its recorded conversation URL. A mode whose chat takes one turn
  // claims no next turn. No page offers cancel or usage, so neither is claimed.
  const supported = new Set<NativeOperation>([
    'connect', 'create', 'attach', 'reopen_closed_session', 'submit', 'observe', 'collect',
  ]);
  if (!contract.modes[nativeModeId]?.oneTurn) supported.add('activate_idle_turn');
  if (contract.selection.model) supported.add('select_model_effort');
  // A surface with a data path takes a step's input files. On the snapshot tier the adapter inlines them and the chat
  // never reaches the folder, so it writes no file there; its reply is saved as the step's file like every step's.
  const snapshot = dataPath !== undefined && tierOf(dataPath) === 'snapshot';
  const workspace: NativeOperation[] = !dataPath ? [] : snapshot ? ['workspace_read'] : ['workspace_read', 'workspace_write'];
  return everyOperation((operation) => ({
    support: supported.has(operation) || workspace.includes(operation) ? 'supported' : 'unknown',
    evidence: 'maintainer_experiment',
    testedVersion: contract.id,
    limitations: snapshot && workspace.includes(operation) ? SNAPSHOT_LIMITATION : PACKAGE_LIMITATION,
  }));
}

type BindingOf<M> = Extract<AccountBindingRecord, { method: M }>;

/** A target's surface as its provider package declares it, served through the saved binding the target names. */
export type TargetSurface =
  | {
    family: 'browser'; binding: BindingOf<'browser'>; surface: SurfaceManifest; contract: BrowserSurfaceContract;
    dataPath?: DataPath;
  }
  | {
    family: 'official_client'; binding: BindingOf<'official_client'>; surface: SurfaceManifest; config: CliAgentConfig;
  };

/**
 * The one check that a target may be served, for every adapter family: its provider package serves its mode, and the
 * saved binding it names belongs to its provider and uses that mode's method. An official client's config runs the
 * target's model and effort through the binding's executable; a provider default leaves the client its own.
 */
export function resolveTargetSurface(
  target: ResolvedTarget,
  bindings: readonly AccountBindingRecord[],
): TargetSurface | EndpointUnavailable {
  const { providerId, nativeModeId, accountBindingId, modelId, effortId } = target.key;
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  const surface = provider && Object.hasOwn(provider.surfaces, nativeModeId) ? provider.surfaces[nativeModeId] : null;
  const unavailable = (status: EndpointUnavailable['status'], detail: string) =>
    ({ status, operation: 'open', detail }) as const;
  if (!provider || !surface) {
    return unavailable('unsupported', `no provider package serves ${providerId}/${nativeModeId}`);
  }
  if (surface.family === 'unsupported') return unavailable('unsupported', surface.unsupportedReason!);
  const binding = bindings.find((candidate) => candidate.bindingId === accountBindingId);
  if (!binding) return unavailable('unknown', 'no saved account binding is the one this target names');
  if (binding.providerId !== providerId || binding.method !== surface.family) {
    return unavailable('failed', 'the account binding does not match the target');
  }
  if (binding.method === 'official_client') {
    const config = surface.cliConfig!(binding.executable.path, {
      model: modelId === 'provider_default' ? undefined : modelId,
      effort: effortId === 'provider_default' ? undefined : effortId,
    });
    return { family: 'official_client', binding, surface, config };
  }
  const { dataPath } = surface;
  return { family: 'browser', binding, surface, contract: provider.browserSurface!, ...(dataPath ? { dataPath } : {}) };
}

/** Each mode a provider package serves through its official client, with its surface. */
export function officialClientSurfaces(providerId: string): Array<[string, SurfaceManifest]> {
  const provider = Object.hasOwn(PROVIDER_MANIFEST, providerId) ? PROVIDER_MANIFEST[providerId] : undefined;
  return Object.entries(provider?.surfaces ?? {}).filter(([, { family }]) => family === 'official_client');
}

/** How mature the package's official-client integration is; its browser integration declares none. */
const OFFICIAL_CLIENT_MATURITY = 'experimental';

/**
 * Each official-client mode's entries for one account: the native default plus every model that client can select. A
 * client that lists its own models (Codex) is the only source for them, so a model its login refuses is never offered;
 * other clients offer the models the user's notes name for them.
 */
export function officialClientEntries(
  account: { providerId: string; accountBindingId: string; executablePath: string },
  models: OfferedModels,
  modelNotes: ModelNotes,
  signedIn: boolean,
  observedAt: string,
): CatalogEntry[] {
  return officialClientSurfaces(account.providerId).flatMap(([nativeModeId, surface]) => {
    const config = surface.cliConfig!(account.executablePath, {});
    const capabilities = cliAdapterCapabilities(config);
    const listsModels = config.accountProbe.control?.models === true;
    // The native default plus each selectable model; efforts only where the client enforces them.
    const selectable = !config.modelSelection ? []
      : listsModels
        ? offeredModels(models, nativeModeId).map(({ model, efforts }) => ({ modelId: model, ladder: efforts ?? [] }))
        : cliModels(modelNotes, account.providerId);
    return [{ modelId: 'provider_default', ladder: [] as string[] }, ...selectable].map(({ modelId, ladder }) => ({
      surfaceId: accountSurfaceId(account.accountBindingId, `${account.providerId}/${nativeModeId}/${modelId}`),
      providerId: account.providerId,
      accountBindingId: account.accountBindingId,
      nativeModeId,
      modelId,
      effortIds: ['provider_default', ...(config.effortSelection ? ladder : [])],
      operations: capabilities.operations,
      liveWorkspace: liveWorkspace(surface),
      ...(surface.planner ? { planner: true as const } : {}),
      maturity: OFFICIAL_CLIENT_MATURITY,
      source: modelId === 'provider_default' ? 'policy_assessment'
        : listsModels ? 'maintainer_experiment' : 'product_doc',
      confidence: signedIn ? 'medium' : 'unknown',
      timestamp: observedAt,
    }));
  });
}

/**
 * The models whose notes name a CLI model id for this provider, each at its efforts; the first note wins.
 */
function cliModels(notes: ModelNotes, providerId: string): Array<{ modelId: string; ladder: string[] }> {
  const models = new Map<string, string[]>();
  for (const model of notes.models) {
    if (model.providerId !== providerId || !model.cliModelId || models.has(model.cliModelId)) continue;
    models.set(model.cliModelId, model.efforts ?? []);
  }
  return [...models].map(([modelId, ladder]) => ({ modelId, ladder }));
}

export function cliAdapterCapabilities(config: CliAgentConfig): AdapterCapabilities {
  const supported = { support: 'supported', evidence: 'maintainer_experiment' } as const;
  const unknown = { support: 'unknown', evidence: 'maintainer_experiment' } as const;
  const unsupported = { support: 'unsupported', evidence: 'maintainer_experiment' } as const;
  const modelOnly = 'model selection only; explicit effort is unsupported';
  const settings = config.modelSelection || config.effortSelection
    ? { ...supported, limitations: config.effortSelection ? undefined : modelOnly }
    : unsupported;
  const resume = config.resumeSelection !== false ? supported : unsupported;
  return defineAdapterCapabilities({
    connect: supported, create: supported, attach: resume, submit: supported, observe: supported,
    collect: supported, select_model_effort: settings, workspace_read: supported, workspace_write: supported,
    activate_idle_turn: resume, reopen_closed_session: unsupported, cancel: supported,
    native_data_access: unknown, usage_telemetry: unknown,
    subscription_resources: config.accountProbe.control?.usage
      ? { ...unknown, limitations: 'implemented from local protocol schema; live account behavior is unverified' }
      : unsupported,
  });
}
