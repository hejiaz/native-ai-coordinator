import type { CoordinatorDatabase, CoordinatorService } from '@native-ai/coordinator';
import { manifestAccountName, PROVIDER_MANIFEST } from '@native-ai/endpoint/manifest';
import { browserAccountObservation } from '@native-ai/endpoint/native-bridge';
import type { DerivedTarget } from '@native-ai/policy';
import {
  bindingIdOf,
  canonicalJson,
  sentence,
  type AccountBindingRecord,
  type AccountObservationRecord,
} from '@native-ai/shared';
import type { CommandResults, ReadResults } from '../../shared/contracts.ts';
import type { ProductionProviders } from '../providers/endpoint-runtime.ts';
import type { DesktopInternalResults } from './internal-contracts.ts';
import { snapshotRevision } from './projections.ts';
import { connectionLabel } from './seat-identity.ts';

/** A connection: an account the owner connected and the latest answer its owner gave about it. */
interface Connection {
  binding: AccountBindingRecord;
  observation: AccountObservationRecord | null;
}

type ConnectionSummary = ReadResults['connection_status']['connections'][number];
type ConnectedAccount = DesktopInternalResults['connect_official_client'];

async function readConnections(database: CoordinatorDatabase): Promise<Connection[]> {
  return Promise.all((await database.listAccountBindings()).map(async (binding) =>
    ({ binding, observation: await database.readAccountObservation(binding.bindingId) })));
}

/**
 * Each connection as the connection card shows it: connected exactly when `targets`, the targets planning reads, offer
 * its account available, and otherwise with the reason they carry.
 */
export async function connectionSummaries(
  database: CoordinatorDatabase,
  targets: readonly DerivedTarget[],
): Promise<ConnectionSummary[]> {
  return (await readConnections(database)).map((connection) => {
    const { binding, observation } = connection;
    const provider = PROVIDER_MANIFEST[binding.providerId];
    const reason = notConnectedReason(binding, targets);
    const accountName = manifestAccountName(binding.providerId, binding.method, binding.accountId);
    return {
      connectionId: binding.bindingId,
      revision: snapshotRevision(connection),
      providerId: binding.providerId,
      method: binding.method,
      label: connectionLabel(binding.providerId, binding.method),
      modes: Object.entries(provider?.surfaces ?? {})
        .filter(([nativeModeId, surface]) => binding.method === 'browser'
          ? Object.hasOwn(provider?.browserSurface?.modes ?? {}, nativeModeId)
          : surface.family === binding.method)
        .map(([nativeModeId, { accountGroup }]) => ({ nativeModeId, accountGroup })),
      ...(accountName ? { accountName } : {}),
      status: reason ? 'not_connected' : 'connected',
      billing: binding.method === 'browser' ? 'subscription' : observation?.billing ?? 'unknown',
      ...(reason ? { detail: reason } : {}),
      checkedAt: observation?.observedAt ?? null,
    };
  });
}

/**
 * Asks the owner of one connection's account whether it is signed in now, and keeps the answer as its latest
 * observation.
 */
export async function checkConnection(
  connectionId: string,
  expectedRevision: number,
  service: CoordinatorService,
  database: CoordinatorDatabase,
): Promise<CommandResults['check_connection']> {
  const connection = (await readConnections(database)).find(({ binding }) => binding.bindingId === connectionId);
  if (!connection) {
    return { status: 'unsupported', operation: 'check_connection', detail: 'The provider connection is unavailable.' };
  }
  assertRevision(connection, expectedRevision);
  const [observation] = await service.checkAccounts([connectionId]);
  const checked = { binding: connection.binding, observation: observation! };
  const reason = notConnectedReason(checked.binding, await database.readTargets());
  return reason
    ? { status: 'failed', operation: 'check_connection', detail: reason, retainedRevision: snapshotRevision(checked) }
    : { acceptedRevision: snapshotRevision(checked) };
}

/** Removes a connection: its account's workspace authority is revoked, its sessions are asked to stop, and it goes. */
export async function disconnectConnection(
  connectionId: string,
  expectedRevision: number,
  database: CoordinatorDatabase,
): Promise<{ acceptedRevision: number }> {
  const connection = (await readConnections(database)).find(({ binding }) => binding.bindingId === connectionId);
  if (!connection) throw new Error(`unknown provider connection: ${connectionId}`);
  assertRevision(connection, expectedRevision);
  await database.revokeAccountWorkspaceAuthorityAndRequestCancellations(connectionId, new Date().toISOString());
  await database.removeAccountBinding(connectionId);
  return { acceptedRevision: expectedRevision };
}

/**
 * Saves the account an official client reports, as the client at `executable`, then checks it. A client already saved
 * as exactly this keeps its binding, and with it its latest observation until the check replaces it.
 */
export async function connectOfficialClient(
  providerId: string,
  executable: string,
  providers: ProductionProviders,
  service: CoordinatorService,
  database: CoordinatorDatabase,
): Promise<ConnectedAccount> {
  const reported = await providers.connectOfficialClient(providerId, executable);
  const saved = (await database.listAccountBindings()).find(({ bindingId }) => bindingId === reported.bindingId);
  const binding = { ...reported, createdAt: saved?.createdAt ?? reported.createdAt };
  if (!saved || canonicalJson(saved) !== canonicalJson(binding)) await database.saveAccountBinding(binding);
  await service.checkAccounts([binding.bindingId]);
  return (await summarized(database, [binding]))[0]!;
}

/**
 * Saves every account the extension's identify reads signed in at a provider origin (of `providerIds` alone, when
 * given) that is not saved yet, and keeps each saved browser account's answer from that same read as its latest
 * observation; the accounts of other providers are left as they are. An account whose profile is not serving now is
 * checked by its owner. Each origin that did not answer is returned with why, so the caller can run again. With the
 * extension not connected nothing is saved or checked, and the caller says so.
 */
export async function connectBrowserAccounts(
  providers: ProductionProviders,
  service: CoordinatorService,
  database: CoordinatorDatabase,
  providerIds?: readonly string[],
): Promise<DesktopInternalResults['connect_browser_accounts']> {
  const known = await database.listAccountBindings();
  const identified = await providers.identifyBrowserAccounts(
    [...new Set(known.flatMap((binding) => binding.method === 'browser' ? [binding.browserProfileId] : []))],
    providerIds);
  const saved = new Set(known.map(({ bindingId }) => bindingId));
  const observedAt = new Date().toISOString();
  for (const outcome of identified) {
    if (outcome.state !== 'signed_in') continue;
    const { providerId, browserProfileId, accountId } = outcome;
    const identity = { method: 'browser', providerId, browserProfileId, accountId } as const;
    const bindingId = bindingIdOf(identity);
    if (!saved.has(bindingId)) await database.saveAccountBinding({ ...identity, bindingId, createdAt: observedAt });
  }
  const observed: AccountBindingRecord[] = [];
  const unanswered: AccountBindingRecord[] = [];
  for (const binding of await database.listAccountBindings()) {
    if (binding.method !== 'browser' || (providerIds && !providerIds.includes(binding.providerId))) continue;
    const outcome = identified.find(({ providerId, browserProfileId }) =>
      providerId === binding.providerId && browserProfileId === binding.browserProfileId);
    if (!outcome) { unanswered.push(binding); continue; }
    await database.saveAccountObservation(browserAccountObservation(binding, outcome, observedAt));
    observed.push(binding);
  }
  await service.checkAccounts(unanswered.map(({ bindingId }) => bindingId));
  return {
    accounts: await summarized(database, [...observed, ...unanswered]),
    unreachable: identified.flatMap((outcome) => outcome.state === 'unreachable'
      ? [{ providerId: outcome.providerId, providerOrigin: outcome.providerOrigin, reason: outcome.reason,
        ...outcome.browserProfileId ? { browserProfileId: outcome.browserProfileId } : {} }]
      : []),
  };
}

/** Each connected account as connecting it reports it: usable now or not, with why not. */
async function summarized(
  database: CoordinatorDatabase,
  bindings: readonly AccountBindingRecord[],
): Promise<ConnectedAccount[]> {
  const targets = await database.readTargets();
  return bindings.map((binding) => {
    const detail = notConnectedReason(binding, targets);
    return {
      connectionId: binding.bindingId, providerId: binding.providerId, connected: !detail,
      ...(detail ? { detail } : {}),
    };
  });
}

/**
 * Why a connection's account cannot be used now, or undefined when it can: when `targets`, the targets planning reads,
 * offer it available. The reason is the one its targets carry.
 */
function notConnectedReason(binding: AccountBindingRecord, targets: readonly DerivedTarget[]): string | undefined {
  const own = targets.filter(({ entry }) => entry.accountBindingId === binding.bindingId);
  if (own.some(({ unavailable }) => unavailable === undefined)) return undefined;
  return unusableDetail(own[0]?.unavailable ?? 'no target offered now uses it');
}

/** Why an account cannot be used now, as a target carries it, shown as one sentence. */
export function unusableDetail(unavailable: string): string {
  return sentence(`This account cannot be used now: ${unavailable}`);
}

function assertRevision(connection: Connection, expectedRevision: number): void {
  const current = snapshotRevision(connection);
  if (current !== expectedRevision) {
    throw new Error(`provider connection revision conflict: expected ${expectedRevision}, current ${current}`);
  }
}
