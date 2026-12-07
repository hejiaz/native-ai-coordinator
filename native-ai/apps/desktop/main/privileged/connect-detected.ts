import {
  BRIDGE_EXTENSION_RELOAD, BRIDGE_HOST_UNREACHABLE, BRIDGE_SOCKET_PATH_TOO_LONG,
} from '@native-ai/native-bridge';

import type {
  CommandResults,
  DesktopEventEnvelope,
  DetectedAccountConnection,
  ReadResults,
} from '../../shared/contracts.ts';
import type { DesktopInternalResults, PrivilegedUtilityFacade } from '../coordinator/internal-contracts.ts';
import type { DesktopAuthorityAdapter } from './contracts.ts';

type ConnectedAccount = DesktopInternalResults['connect_official_client'];
type BrowserAnswers = DesktopInternalResults['connect_browser_accounts'];
/** What the browser pages answered, or, with no answer at all, why not. */
type BrowserHalf = BrowserAnswers | DetectedAccountConnection;
/** What one detection found: the official clients the launch or the owner's Check looked for, and the browser half. */
interface Found { clients: DetectedAccountConnection[]; browser?: BrowserHalf }

/** Runs `run` once, `delayMs` from now; the function it returns cancels that. */
type Timer = (run: () => void, delayMs: number) => () => void;

/** How long main waits before it reads again the browser pages a detection could not read. */
const RETRY_MS = 60_000;
/**
 * How long main waits before it tries again while no profile's host serves: the bridge host listens and main connects,
 * so nothing tells main an extension was just added, and a try that finds no host is a failed socket connect.
 */
const HOST_RETRY_MS = 5_000;
/** How long a retry after no host served runs before the browser half says the pages are being checked. */
const CHECKING_AFTER_MS = 1_000;

/** The browser half while a pass reads the provider pages, until the pass's own result replaces it. */
const CHECKING: DetectedAccountConnection = {
  method: 'browser', outcome: 'checking', detail: 'Checking the provider pages in Chrome, one at a time.',
};

/**
 * Main's account detection, the one owner of what the latest detection found and of when detection runs. A whole pass
 * connects every official client installed on this Mac and every account the extension's identify reads signed in at
 * a provider origin, without a picker or an import file, and checks every connected account; main runs one at launch
 * and on the owner's Check. Each answer comes from the account's own client or page, so a pass only adds what is new
 * and refreshes the rest. While no browser profile's host serves, the browser half is deferred, and main tries every
 * page again within seconds, waking the renderer only when what it shows changes; a browser half that left some pages unread is partial, naming each, and main reads only
 * those again each minute. An extension Chrome loads from another folder, or a home folder path too long for the
 * bridge's sockets, cannot fix itself: it needs the account-holder, and is shown what to do. Passes run one at a time;
 * while one reads the browser pages, the browser half says they are being checked (a retry after no host served, once
 * it outlasts a second), until the pass's own result.
 */
export interface AccountDetection {
  /**
   * What the latest detection found, or that its pages are being checked now, with a revision that rises with each
   * change; nothing before the first pass begins.
   */
  latest(): ReadResults['detected_accounts'];
  /**
   * A whole pass, after the pass running now. With `request`, the owner's Check, refused once the provider setup has
   * changed since the owner saw it.
   */
  run(request?: { requestId: string; expectedRevision: number }): Promise<CommandResults['connect_detected_accounts']>;
  /** Calls `listener` as a pass begins to read the browser pages, and as each pass ends. */
  subscribe(listener: (event: DesktopEventEnvelope<'detection_changed'>) => void): () => void;
}

export function createAccountDetection(
  backend: PrivilegedUtilityFacade,
  authority: Pick<DesktopAuthorityAdapter, 'detectOfficialClient'>,
  timer: Timer = (run, delayMs) => {
    const id = setTimeout(run, delayMs);
    id.unref?.();
    return () => clearTimeout(id);
  },
): AccountDetection {
  let found: Found = { clients: [] };
  let revision = 0;
  let passes: Promise<unknown> = Promise.resolve();
  let cancelRetry = (): void => {};
  const listeners = new Set<(event: DesktopEventEnvelope<'detection_changed'>) => void>();
  const changed = () => {
    revision += 1;
    for (const listener of listeners) listener({ event: 'detection_changed', cursor: revision, payload: {} });
  };
  const checking = () => {
    found = { ...found, browser: CHECKING };
    changed();
  };
  const pass = (work: () => Promise<Found>): Promise<Found> => {
    const ran = passes.then(async () => {
      const next = await work();
      // What the renderer shows now: the last result, or that the pages are being checked.
      const unchanged = JSON.stringify(results(next)) === JSON.stringify(results(found));
      found = next;
      cancelRetry();
      const delay = retryDelay(found.browser);
      cancelRetry = delay === undefined ? () => {} : timer(() => { void pass(readAgain).catch(() => {}); }, delay);
      if (!unchanged) changed();
      return found;
    });
    passes = ran.catch(() => {});
    return ran;
  };
  // The browser pages the latest detection could not read: every page while no profile's host served, else only those.
  const readAgain = async (): Promise<Found> => {
    const previous = found.browser;
    if (!previous || !('accounts' in previous)) {
      // No host served: most tries find none again at once, and say nothing; one that reads pages says so.
      const announced = timer(checking, CHECKING_AFTER_MS);
      try {
        return { ...found, browser: await browserHalf(backend) };
      } finally {
        announced();
      }
    }
    checking();
    const providerIds = [...new Set(previous.unreachable.map(({ providerId }) => providerId))];
    const next = await browserHalf(backend, providerIds);
    if (!('accounts' in next)) return { ...found, browser: next };
    return { ...found, browser: {
      accounts: [...previous.accounts.filter(({ providerId }) => !providerIds.includes(providerId)), ...next.accounts],
      unreachable: next.unreachable,
    } };
  };
  return {
    latest: () => ({ revision, results: results(found) }),
    run: async (request) => ({ results: results(await pass(async () => {
      const setup = await readProviderSetup(backend, request ?? { requestId: 'detection:launch' });
      return wholePass(setup, backend, authority, checking);
    })) }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/**
 * When main reads browser pages again: within seconds while no profile's host serves, each minute while some page has
 * not answered, and otherwise not.
 */
function retryDelay(browser: BrowserHalf | undefined): number | undefined {
  if (browser === undefined) return undefined;
  if ('accounts' in browser) return browser.unreachable.length > 0 ? RETRY_MS : undefined;
  return browser.outcome === 'deferred' ? HOST_RETRY_MS : undefined;
}

/** The official clients and, where the setup has a browser method, the browser pages, saying `checking` first. */
async function wholePass(
  setup: ReadResults['provider_setup'],
  backend: PrivilegedUtilityFacade,
  authority: Pick<DesktopAuthorityAdapter, 'detectOfficialClient'>,
  checking: () => void,
): Promise<Found> {
  const readsPages = setup.methods.some(({ method }) => method === 'browser');
  if (readsPages) checking();
  const clients: DetectedAccountConnection[] = [];
  for (const { providerId, method } of setup.methods) {
    if (method !== 'official_client') continue;
    try {
      const executable = await authority.detectOfficialClient(providerId);
      clients.push(executable === undefined
        ? { providerId, method, outcome: 'not_detected', detail: 'No installed official client was found.' }
        : detected(method, await backend.internal({ kind: 'connect_official_client', providerId, executable })));
    } catch (error) {
      clients.push({ providerId, method, outcome: 'failed', detail: failure(error) });
    }
  }
  return readsPages ? { clients, browser: await browserHalf(backend) } : { clients };
}

/** Every provider's browser pages, or `providerIds`' alone, read and connected by the utility. */
async function browserHalf(backend: PrivilegedUtilityFacade, providerIds?: string[]): Promise<BrowserHalf> {
  try {
    return await backend.internal({ kind: 'connect_browser_accounts', ...providerIds ? { providerIds } : {} });
  } catch (error) {
    const detail = failure(error);
    const outcome = detail === BRIDGE_HOST_UNREACHABLE ? 'deferred'
      : detail === BRIDGE_EXTENSION_RELOAD || detail === BRIDGE_SOCKET_PATH_TOO_LONG ? 'needs_attention' : 'failed';
    return { method: 'browser', outcome, detail };
  }
}

/** A detection as the renderer reads it: each client, each browser account, and the pages that did not answer. */
function results({ clients, browser }: Found): DetectedAccountConnection[] {
  if (!browser) return clients;
  if (!('accounts' in browser)) return [...clients, browser];
  const unread = [...new Set(browser.unreachable.map(({ providerOrigin, reason }) => `${providerOrigin}: ${reason}`))];
  return [...clients, ...browser.accounts.map((account) => detected('browser', account)),
    ...unread.length ? [{ method: 'browser' as const, outcome: 'partial' as const,
      detail: `Some provider pages did not answer: ${unread.join('; ')}` }] : []];
}

const failure = (error: unknown) => error instanceof Error ? error.message : 'Connecting the detected account failed.';

/** The provider setup now; with an expected revision, refused once the setup has changed since. */
export async function readProviderSetup(
  backend: PrivilegedUtilityFacade,
  { requestId, expectedRevision }: { requestId: string; expectedRevision?: number },
): Promise<ReadResults['provider_setup']> {
  const setup = await backend.read({
    requestId: `${requestId}:provider-setup`, read: 'provider_setup', params: {},
  }) as ReadResults['provider_setup'];
  if (expectedRevision !== undefined && setup.revision !== expectedRevision) {
    throw new Error(`provider setup revision conflict: expected ${expectedRevision}, current ${setup.revision}`);
  }
  return setup;
}

function detected(
  method: DetectedAccountConnection['method'],
  { connectionId, providerId, connected, detail }: ConnectedAccount,
): DetectedAccountConnection {
  return {
    providerId, method, connectionId,
    outcome: connected ? 'connected' : 'needs_attention', detail: detail ?? 'Connected and verified.',
  };
}
