// Which account is signed in at a provider's origin, asked of the extension each time: its identify reads the
// provider's own page in the browser profile a socket serves. Nothing here stores an answer; the caller keeps it as
// an observation.
import { randomUUID } from 'node:crypto';

import {
  BridgeExtensionReloadingError,
  BridgeHostUnreachableError,
  browserProfileSocketPath,
  browserProfileSockets,
  invokeBrowserProfile,
} from '@native-ai/native-bridge';
import type { AccountBindingRecord, AccountObservationRecord } from '@native-ai/shared';

import { PROVIDER_MANIFEST } from '../manifest.ts';
import { bridgeResult, observedModels, signedOutAt } from './native-bridge-values.ts';

/**
 * What one identify read at a provider's origin: an account signed in, with the models its model menu offered in the
 * mode the page showed (or why that menu was not read); no account, where the page showed it is signed out, and why;
 * or no answer, and why, which a page the identify could not read is too. A profile names itself only in an answer.
 */
type IdentifyOutcome =
  | { state: 'signed_in'; browserProfileId: string; accountId: string; models: AccountObservationRecord['models'] }
  | { state: 'signed_out'; browserProfileId: string; reason: string }
  | { state: 'unreachable'; browserProfileId?: string; reason: string };

/** What one browser profile's identify read at one provider's origin. */
export type BrowserIdentifyOutcome = { providerId: string; providerOrigin: string } & IdentifyOutcome;

type BrowserBinding = Extract<AccountBindingRecord, { method: 'browser' }>;

/**
 * The latest answer for one browser account from an identify at its provider's origin in its profile: signed in when
 * the page shows exactly its account, signed out (saying which) when it shows another account or that it is signed
 * out, and unreachable, with why, when the identify got no answer or could not read the page.
 */
export function browserAccountObservation(
  binding: BrowserBinding,
  outcome: Pick<BrowserIdentifyOutcome, 'providerOrigin'> & IdentifyOutcome,
  observedAt: string,
): AccountObservationRecord {
  const base = { bindingId: binding.bindingId, observedAt };
  if (outcome.state === 'unreachable') return { ...base, state: 'unreachable', reason: outcome.reason, models: {} };
  if (outcome.state === 'signed_in' && outcome.accountId === binding.accountId) {
    return { ...base, state: 'signed_in', models: outcome.models };
  }
  return { ...base, ...signedOutAt(outcome.providerOrigin,
    outcome.state === 'signed_in' ? 'another' : { none: outcome.reason }), models: {} };
}

/** The latest answer for one browser account, from its profile's identify at its provider's origin. */
export async function observeBrowserAccount(
  binding: BrowserBinding,
  socketPath: string,
  installationKey: string,
  observedAt: string,
): Promise<AccountObservationRecord> {
  const providerOrigin = PROVIDER_MANIFEST[binding.providerId]?.browserSurface?.providerOrigin;
  if (!providerOrigin) throw new Error(`provider ${binding.providerId} has no browser surface`);
  const profileSocket = browserProfileSocketPath(socketPath, binding.browserProfileId);
  const outcome = await identify(socketPath, profileSocket, installationKey, providerOrigin)
    .catch((error: Error) => ({ state: 'unreachable' as const, reason: error.message }));
  return browserAccountObservation(binding, { providerOrigin, ...outcome }, observedAt);
}

/**
 * One outcome per browser profile a native host serves for `socketPath` now and per provider origin with a browser
 * surface (of `providerIds` alone, when given), each origin apart, so one that never answers leaves the others read. A
 * profile's origins are asked one at a time: its extension shows one page at a time, and an identify's time runs from
 * when it is asked. A profile whose extension is reloading into the installed build is not serving yet; one that stops
 * serving after it answered leaves the rest of its origins unread. With no profile serving, the extension is not
 * connected. A profile none of whose origins answered is named only when it is one of `knownProfileIds`.
 */
export async function identifyBrowserAccounts(
  socketPath: string,
  installationKey: string,
  knownProfileIds: readonly string[] = [],
  providerIds?: readonly string[],
): Promise<BrowserIdentifyOutcome[]> {
  const providers = Object.values(PROVIDER_MANIFEST).flatMap(({ providerId, browserSurface }) =>
    browserSurface && (!providerIds || providerIds.includes(providerId))
      ? [{ providerId, providerOrigin: browserSurface.providerOrigin }] : []);
  const profiles = await Promise.all((await browserProfileSockets(socketPath)).map(async (profile) => {
    const outcomes: BrowserIdentifyOutcome[] = [];
    for (const provider of providers) {
      // Not serving before any answer, the profile is not serving; after one, the rest of its origins are unread.
      const outcome = await identify(socketPath, profile, installationKey, provider.providerOrigin).catch(
        (error: Error) => outcomes.length ? { state: 'unreachable' as const, reason: error.message } : undefined);
      if (!outcome) return undefined;
      outcomes.push({ ...provider, ...outcome });
    }
    // An origin that gave no answer belongs to the profile its siblings' answers named, or else to the known profile
    // whose socket this is.
    const named = outcomes.find((outcome) => outcome.browserProfileId !== undefined)?.browserProfileId ??
      knownProfileIds.find((browserProfileId) => browserProfileSocketPath(socketPath, browserProfileId) === profile);
    return outcomes.map((outcome) => named ? { ...outcome, browserProfileId: named } : outcome);
  }));
  const serving = profiles.filter((outcomes) => outcomes !== undefined);
  if (serving.length === 0) throw new BridgeHostUnreachableError();
  return serving.flat();
}

/**
 * One identify on the profile socket `profileSocket`, whose answer must name the profile that socket serves. It
 * throws only when the profile is not serving now; any other failure is the origin's unreachable outcome.
 */
async function identify(
  socketPath: string,
  profileSocket: string,
  installationKey: string,
  providerOrigin: string,
): Promise<IdentifyOutcome> {
  try {
    const result = await invokeBrowserProfile(profileSocket, installationKey, {
      requestId: `bridge:${randomUUID()}`, operation: 'identify', binding: { providerOrigin }, payload: {},
    });
    if (result.status !== 'ok') return { state: 'unreachable', reason: result.detail };
    const answer = bridgeResult('identify', result.value, 'identify result');
    const { browserProfileId } = answer;
    if (browserProfileSocketPath(socketPath, browserProfileId) !== profileSocket) {
      return { state: 'unreachable', reason: 'identify answered for another browser profile' };
    }
    if (answer.accountId === null) return { state: 'signed_out', browserProfileId, reason: answer.reason };
    return { state: 'signed_in', browserProfileId, accountId: answer.accountId, models: observedModels(answer.models) };
  } catch (error) {
    if (notServing(error)) throw error;
    return { state: 'unreachable', reason: (error as Error).message };
  }
}

/** A profile with no host serving it now, or whose extension is reloading, may serve on a later pass. */
function notServing(error: unknown): boolean {
  return error instanceof BridgeHostUnreachableError || error instanceof BridgeExtensionReloadingError;
}
