import type { DesktopAppState } from './controller.ts';
import { workspacePermitsTarget } from '@native-ai/shared/browser';

type Connection = NonNullable<DesktopAppState['connections']>['connections'][number];
type Target = NonNullable<DesktopAppState['connections']>['targets'][number];
type TermsDisclosure = NonNullable<DesktopAppState['providerSetup']>['termsDisclosures'][number];
type TermsDisclosureLabel = TermsDisclosure['label'];

export interface TermsDisclosureGroup {
  label: TermsDisclosureLabel;
  heading: string;
  disclosures: TermsDisclosure[];
}

export const TERMS_DISCLOSURE_INTRO =
  'One-time posture disclosure. You are automating your own paid accounts for personal, noncommercial use, and you ' +
  'remain responsible for each account’s terms. This states each route’s posture once — it never gates a run.';

/** Highest-tension first: honest disclosure surfaces the hardest routes rather than burying them. */
const TERMS_DISCLOSURE_ORDER: readonly TermsDisclosureLabel[] = ['incompatible', 'ambiguous', 'compatible'];

const TERMS_DISCLOSURE_HEADINGS: Record<TermsDisclosureLabel, string> = {
  incompatible: 'Highest tension — provider terms broadly restrict automation',
  ambiguous: 'Ambiguous — provider terms are silent or carry no personal-use qualifier',
  compatible: 'Documented basis — a first-party clause permits this route',
};

/**
 * Groups the per-route terms postures for the one-time disclosure panel, ordered highest-tension first
 * and omitting any posture with no routes. Pure projection of the disclosure metadata: like the manifest
 * `termsStance` it derives from, this never affects eligibility, routing, or endpoint open.
 */
export function termsDisclosureGroups(disclosures: TermsDisclosure[]): TermsDisclosureGroup[] {
  return TERMS_DISCLOSURE_ORDER
    .map((label) => ({
      label,
      heading: TERMS_DISCLOSURE_HEADINGS[label],
      disclosures: disclosures.filter((disclosure) => disclosure.label === label),
    }))
    .filter((group) => group.disclosures.length > 0);
}

export const BROWSER_CONNECTION_INSTRUCTIONS =
  'A browser connection covers every native mode, model, and effort of the account signed in on the provider page. ' +
  'With the Native AI Coordinator extension installed, sign in to the provider in Chrome, then choose Check for new ' +
  'accounts. It connects the account, never one conversation.';

export const DETECTION_INSTRUCTIONS =
  'Native AI Coordinator connects every official client installed and signed in on this Mac, and every provider ' +
  'account signed in to Chrome with the Native AI Coordinator extension installed, then checks each on its own ' +
  'client or page. This runs at every launch; run it again after signing in somewhere new.';

export interface DetectedAccountRow {
  key: string;
  label: string;
  outcome: NonNullable<DesktopAppState['detectedAccounts']>[number]['outcome'];
  detail: string;
}

/** The last detection's outcomes, browser accounts and installed clients first and missing clients last. */
export function detectedAccountRows(state: DesktopAppState): DetectedAccountRow[] {
  const labels = new Map((state.providerSetup?.methods ?? [])
    .map(({ providerId, method, label }) => [`${providerId}:${method}`, label]));
  return (state.detectedAccounts ?? [])
    .map((result, index) => ({
      key: `${result.providerId ?? 'extension'}:${result.method}:${result.connectionId ?? index}`,
      label: result.providerId === undefined ? 'Chrome extension'
        : labels.get(`${result.providerId}:${result.method}`) ?? `${result.providerId} ${result.method}`,
      outcome: result.outcome,
      detail: result.detail,
    }))
    .sort((left, right) => Number(left.outcome === 'not_detected') - Number(right.outcome === 'not_detected'));
}

type WorkspaceBridge = NonNullable<
  NonNullable<DesktopAppState['workspaceAuthority']>['workspaceBridges']
>[number];

export interface ConnectionCardModel {
  accountTargets: Target[];
  bridgeCapable: boolean;
  participates: boolean;
  workspaceBridge: WorkspaceBridge | undefined;
}

/**
 * Pure derivations the connection card renders. `bridgeCapable` requires a target of the connection's account that
 * reaches the workspace itself; `participates` requires that account to be admitted to the selected workspace.
 */
export function connectionCardModel(state: DesktopAppState, connection: Connection, accountGroupId: string,
  nativeModeIds: readonly string[]): ConnectionCardModel {
  const accountTargets = (state.connections?.targets ?? []).filter(({ identity }) =>
    identity.accountBindingId === connection.connectionId && nativeModeIds.includes(identity.nativeModeId));
  const bridgeCapable = accountTargets.some(({ reachesWorkspace }) => reachesWorkspace);
  const participates = workspacePermitsTarget(state.workspaceParticipation?.accountParticipation ?? [],
    { accountBindingId: connection.connectionId, accountGroupId });
  const workspaceBridge = state.workspaceAuthority?.workspaceBridges?.find(({ connectionId }) =>
    connectionId === connection.connectionId);
  return { accountTargets, bridgeCapable, participates, workspaceBridge };
}
