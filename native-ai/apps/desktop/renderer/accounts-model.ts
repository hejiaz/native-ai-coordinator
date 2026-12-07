import type { DesktopAppState } from './controller.ts';
import { workspacePermitsTarget, type AccountGroup, type AccountParticipation } from '@native-ai/shared/browser';
import { allowanceView } from './allowance.ts';
import { ALLOWANCE_WORDS, BILLING_WORDS, relativeTime, wordFor } from './format.ts';
import { detectedAccountRows } from './provider-setup-model.ts';
import { accountNames } from './target-display.ts';

type Connection = NonNullable<DesktopAppState['connections']>['connections'][number];

/** What an account row says of the account: it needs sign-in, its state cannot be checked now, or it is connected. */
export type AccountState = 'needs_sign_in' | 'cant_check' | 'connected';

export interface AccountRow {
  key: string;
  providerId: string;
  accountGroup: AccountGroup;
  subscriptionAccountId?: string;
  members: Array<{ connection: Connection; nativeModeIds: string[] }>;
  state: AccountState;
  /** The canonical product group, which its badge shows. */
  product: string;
  /** The product group's name on every page. */
  title: string;
  /** Its address, with its plan where an allowance names one. */
  address: string;
  /** One line under the address, only when something is not as usual. */
  note?: { text: string; tone: 'attention' | 'neutral' };
  /** What its modes' provider packages say to expect of them, each naming its mode. */
  expectations: string[];
}

const ORDER: Readonly<Record<AccountState, number>> = { needs_sign_in: 0, cant_check: 1, connected: 2 };

type Detection = NonNullable<DesktopAppState['detectedAccounts']>[number];
const extensionResult = (state: Pick<DesktopAppState, 'detectedAccounts'>): Detection | undefined =>
  state.detectedAccounts?.find(({ providerId, method }) => providerId === undefined && method === 'browser');

/**
 * What the latest detection said of the Chrome extension when it could not check every browser account through it: not
 * connected yet, some pages not answering, or a failure; or that it is checking the pages now. Nothing while it
 * answered, or before any detection.
 */
export function extensionStrip(state: Pick<DesktopAppState, 'detectedAccounts'>): string | undefined {
  const result = extensionResult(state);
  return result && result.outcome !== 'connected' ? result.detail : undefined;
}

/**
 * What the strip offers while it says the extension is not connected: Open Chrome, and the folder the steps that add
 * the extension copy, each only where this desktop can do it. Nothing for any other strip, nor while the pages are
 * being checked.
 */
export function extensionActions(state: Pick<DesktopAppState, 'detectedAccounts' | 'chrome'>):
  { openChrome: boolean; extensionFolder?: string } {
  const away = extensionResult(state)?.outcome === 'deferred';
  const folder = away ? state.chrome?.extensionFolder : undefined;
  return { openChrome: away && state.chrome?.canOpen === true, ...folder ? { extensionFolder: folder } : {} };
}

/**
 * Every connected account, in order of attention: one that needs sign-in, then a browser account that cannot be
 * checked while the extension is not connected, then the connected ones, each group in the order the read lists it.
 * A row says its plan where an allowance names one, and one line more only when something is not as usual: its state
 * out of date, billing other than the subscription, or an allowance that is not fresh.
 */
export function accountRows(
  state: Pick<DesktopAppState, 'connections' | 'detectedAccounts' | 'subscriptionResources' | 'providerSetup'>,
  now = new Date().toISOString(),
): AccountRow[] {
  // While the pages are being checked, each account reads its latest observation.
  const extensionAway = extensionResult(state)?.outcome === 'deferred';
  const accounts = accountNames(state.connections);
  const grouped = new Map<string, Pick<AccountRow, 'key' | 'providerId' | 'accountGroup' | 'subscriptionAccountId' | 'members'>>();
  for (const connection of state.connections?.connections ?? []) {
    const subscription = state.connections!.subscriptionAccounts.find(({ accountBindingIds }) =>
      accountBindingIds.includes(connection.connectionId));
    for (const { nativeModeId, accountGroup } of connection.modes) {
      const key = JSON.stringify([subscription?.subscriptionAccountId ?? connection.connectionId, accountGroup.id]);
      const group = grouped.get(key) ?? { key, providerId: connection.providerId, accountGroup,
        ...(subscription ? { subscriptionAccountId: subscription.subscriptionAccountId } : {}), members: [] };
      const member = group.members.find((member) => member.connection.connectionId === connection.connectionId);
      if (member) member.nativeModeIds.push(nativeModeId);
      else group.members.push({ connection, nativeModeIds: [nativeModeId] });
      grouped.set(key, group);
    }
  }
  const rows = [...grouped.values()].map((group): AccountRow => {
    const targetIds = new Set(accountGroupTargets(state, group).map(({ surfaceId }) => surfaceId));
    const pools = (state.subscriptionResources?.items ?? []).filter(({ surfaceIds }) =>
      surfaceIds.some((surfaceId) => targetIds.has(surfaceId)));
    const plan = pools.find(({ planLabel }) => planLabel)?.planLabel;
    const states = group.members.map(({ connection }): AccountState => connection.status === 'not_connected'
      ? 'needs_sign_in' : connection.method === 'browser' && extensionAway ? 'cant_check' : 'connected');
    const shown = states.sort((a, b) => ORDER[a] - ORDER[b])[0]!;
    const uncheckedConnection = group.members.find(({ connection }) => connection.method === 'browser')?.connection;
    const allowance = pools.map((pool) => allowanceView(pool, now, accounts)).find(({ state: word }) => word);
    const unchecked = !pools.length && (state.subscriptionResources?.accountChecks ?? [])
      .some(({ accountBindingId, accountGroup }) => accountGroup.id === group.accountGroup.id &&
        group.members.some(({ connection }) => connection.connectionId === accountBindingId));
    const otherBilling = group.members.find(({ connection }) => connection.billing !== 'subscription')?.connection.billing;
    const note: AccountRow['note'] = shown === 'cant_check' ? { tone: 'attention', text: ['Out of date',
      uncheckedConnection?.checkedAt ? `checked ${relativeTime(uncheckedConnection.checkedAt, now)}` : undefined]
      .filter(Boolean).join(' · ') }
      : otherBilling
        ? { tone: 'attention', text: wordFor(BILLING_WORDS, otherBilling) ?? 'Not on your subscription' }
        : allowance?.state ? { tone: 'neutral', text: allowance.state === ALLOWANCE_WORDS.stale
          ? `${allowance.state} · ${allowance.checked}` : allowance.state }
          : unchecked ? { tone: 'neutral', text: ALLOWANCE_WORDS.unknown! } : undefined;
    const product = group.accountGroup.label;
    const expectations = [...new Set(accountGroupTargets(state, group).flatMap(({ identity, expectation }) =>
      expectation ? [`${identity.displayName}: ${expectation}`] : []))];
    return {
      ...group, state: shown, product, title: product,
      address: [...new Set(group.members.map(({ connection }) => connection.accountName)), plan].filter(Boolean).join(' · '),
      ...(note ? { note } : {}), expectations,
    };
  });
  return rows.sort((left, right) => ORDER[left.state] - ORDER[right.state]);
}

/** The exact catalog targets of a product entry, retaining each native binding and mode. */
export function accountGroupTargets(state: Pick<DesktopAppState, 'connections'>,
  row: Pick<AccountRow, 'members'>) {
  return (state.connections?.targets ?? []).filter(({ identity }) => row.members.some(({ connection, nativeModeIds }) =>
    connection.connectionId === identity.accountBindingId && nativeModeIds.includes(identity.nativeModeId)));
}

/** Workspace authority remains exact even when multiple native connections share one product entry. */
export function accountGroupParticipation(row: Pick<AccountRow, 'members' | 'accountGroup'>): AccountParticipation[] {
  return row.members.map(({ connection }) => ({ accountBindingId: connection.connectionId,
    accountGroupId: row.accountGroup.id }));
}

export function accountGroupParticipationState(state: Pick<DesktopAppState, 'workspaceParticipation'>,
  row: Pick<AccountRow, 'members' | 'accountGroup'>): 'all' | 'some' | 'none' {
  const selected = state.workspaceParticipation?.accountParticipation ?? [];
  const admitted = accountGroupParticipation(row).map((member) => workspacePermitsTarget(selected, member));
  return admitted.every(Boolean) ? 'all' : admitted.some(Boolean) ? 'some' : 'none';
}

/**
 * How many account rows are on: approved for the folder and allowed at least one model. An account the team may not
 * use is off, however it is connected.
 */
export function accountsOn(state: Pick<DesktopAppState, 'connections' | 'workspaceParticipation'>,
  rows: readonly Pick<AccountRow, 'members' | 'accountGroup'>[]): { on: number; total: number } {
  const on = rows.filter((row) => accountGroupParticipationState(state, row) === 'all'
    && accountGroupTargets(state, row).some(({ policyStatus }) => policyStatus === 'enabled')).length;
  return { on, total: rows.length };
}

/** Every account row's members, as turning them all on approves them. */
export function allParticipation(rows: readonly Pick<AccountRow, 'members' | 'accountGroup'>[]): AccountParticipation[] {
  return rows.flatMap(accountGroupParticipation);
}

/** An account as every page names it, by its product and how it is reached: 'Codex app', 'Claude · Chrome'. */
export function connectionTitle(state: Pick<DesktopAppState, 'connections' | 'providerSetup'>,
  connection: Connection): string {
  return accountTitle(labelProduct(connection.label, providerProducts(state, connection.providerId)),
    connection.method);
}

const accountTitle = (product: string, method: Connection['method']) =>
  method === 'browser' ? `${product} · Chrome` : `${product} app`;

/** Every product a provider offers that the app knows of: its accounts' targets and its terms disclosures. */
export function providerProducts(
  state: Pick<DesktopAppState, 'connections' | 'providerSetup'>, providerId: string,
): string[] {
  return [...new Set([
    ...(state.connections?.targets ?? []).filter(({ identity }) => identity.providerId === providerId)
      .map(({ identity }) => identity.displayName),
    ...(state.providerSetup?.termsDisclosures ?? []).filter((disclosure) => disclosure.providerId === providerId)
      .map(({ displayName }) => displayName),
  ])];
}

/**
 * The product a connection or sign-in label names, which its badge shows: the longest of the provider's products the
 * label holds ('OpenAI Codex client' is Codex), else the label's first word, its maker's product ('Claude browser').
 */
export function labelProduct(label: string, products: readonly string[]): string {
  return [...products].sort((left, right) => right.length - left.length).find((name) => label.includes(name))
    ?? label.split(' ')[0] ?? label;
}

/** The official clients the latest detection looked for and did not find on this Mac. */
export function notInstalledClients(state: DesktopAppState): Array<{ label: string; detail: string }> {
  return detectedAccountRows(state).filter(({ outcome }) => outcome === 'not_detected')
    .map(({ label, detail }) => ({ label, detail }));
}
