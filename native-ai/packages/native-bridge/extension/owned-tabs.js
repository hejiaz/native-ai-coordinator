import { originOf } from './protocol.js';
import { contractAt } from './provider-contracts.js';

// Tab identity is resolved and taken, or retired/replaced by the idle check, under this one exclusion.
export const TAB_LIFECYCLE = Symbol('tab lifecycle');

export const OWNED_KEY = 'native-ai.openedTabs';
const CLAIMS_KEY = 'native-ai.pendingChats';
export const RUN_KEY = 'native-ai.extensionRun';
const MAX_OWNED_TABS = 256;

/**
 * The tabs this extension opened. Only these are ever driven, so a paired app can never steer a tab the
 * account-holder opened. A session's tab is found by the conversation it shows. Only a pending new chat, whose
 * conversation the provider has not minted yet, is found by its session's claim, kept in browser-session storage. A
 * tab no claim holds is a spare a create may take when it shows the provider's new-chat page. A tab record holds
 * nothing but its id.
 *
 * The owned ids live in extension-local storage so they survive an extension reload; `restore` decides once per
 * service-worker start which stored ids still name the same tabs. Every change is written through.
 */
export function createOwnedTabStore(localArea, sessionArea, restore = async (tabIds) => tabIds) {
  const locks = new Map();
  const STORE = Symbol('owned tabs');
  // A borrowed spare serves one operation; the borrow is never stored, so a restart finds the tab a spare again.
  const borrowed = new Set();
  let state;
  let loading;
  const exclusive = (key, operation) => {
    const next = (locks.get(key) ?? Promise.resolve()).then(operation, operation);
    const settled = next.catch(() => {});
    locks.set(key, settled);
    void settled.then(() => { if (locks.get(key) === settled) locks.delete(key); });
    return next;
  };
  const load = async () => {
    loading ??= (async () => {
      const stored = (await localArea.get(OWNED_KEY))?.[OWNED_KEY];
      const tabIds = await restore(Array.isArray(stored) ? stored.filter(Number.isSafeInteger) : []);
      const claims = (await sessionArea.get(CLAIMS_KEY))?.[CLAIMS_KEY];
      const restored = {
        tabIds,
        claims: Object.fromEntries(Object.entries(claims && typeof claims === 'object' ? claims : {})
          .filter(([, tabId]) => tabIds.includes(tabId))),
      };
      if (JSON.stringify(restored.tabIds) !== JSON.stringify(stored)) await localArea.set({ [OWNED_KEY]: tabIds });
      state = restored;
    })().catch((error) => {
      loading = undefined;
      throw error;
    });
    await loading;
    return state;
  };
  /** Changes apply to a copy that becomes the record only once it is stored. */
  const update = (change) => exclusive(STORE, async () => {
    const current = await load();
    const next = { tabIds: [...current.tabIds], claims: { ...current.claims } };
    const result = await change(next);
    const changed = (key) => JSON.stringify(next[key]) !== JSON.stringify(current[key]);
    if (changed('tabIds')) await localArea.set({ [OWNED_KEY]: next.tabIds });
    if (changed('claims')) await sessionArea.set({ [CLAIMS_KEY]: next.claims });
    state = next;
    return result;
  });
  const read = () => exclusive(STORE, load);
  const claimOf = (claims, tabId) => Object.keys(claims).find((claim) => claims[claim] === tabId);
  const unclaimed = ({ tabIds, claims }) => tabIds.filter((tabId) => claimOf(claims, tabId) === undefined &&
    !borrowed.has(tabId));
  const first = async (candidates, pick) => {
    const accepted = await Promise.all(candidates.map((tabId) => pick(tabId)));
    return candidates[accepted.findIndex(Boolean)];
  };

  return Object.freeze({
    async owns(tabId) {
      return (await read()).tabIds.includes(tabId);
    },
    /** Every tab this extension owns, in the order it opened them. */
    async tabIds() {
      return [...(await read()).tabIds];
    },
    /** The tab a pending new chat's claim holds. */
    async claimedTab(claim) {
      return (await read()).claims[claim];
    },
    /** The pending new chat's claim a tab is held for, if it is held for one. */
    async claimOf(tabId) {
      return claimOf((await read()).claims, tabId);
    },
    /**
     * Record a tab this extension just opened: held for a pending chat's `claim`, or `borrowed` for one operation, or
     * neither.
     */
    record(tabId, { claim, borrowed: borrow = false } = {}) {
      return update(({ tabIds, claims }) => {
        if (!tabIds.includes(tabId)) {
          if (tabIds.length >= MAX_OWNED_TABS) throw new Error('owned tab limit reached');
          tabIds.push(tabId);
        }
        if (claim !== undefined) claims[claim] = tabId;
        if (borrow) borrowed.add(tabId);
      });
    },
    /** Atomically hold for `claim` the first spare `pick(tabId)` accepts, so no tab serves two pending chats. */
    claimSpare(claim, pick) {
      return update(async (next) => {
        const tabId = await first(unclaimed(next), pick);
        if (tabId !== undefined) next.claims[claim] = tabId;
        return tabId;
      });
    },
    /** A pending chat's claim is done: its tab becomes a spare, or the tab of the conversation it minted. */
    releaseClaim(claim) {
      if (state && !locks.has(STORE) && !Object.hasOwn(state.claims, claim)) return Promise.resolve(false);
      return update(({ claims }) => delete claims[claim]);
    },
    /** Borrow for one operation the first spare `pick(tabId)` accepts; nothing is stored. */
    borrowSpare(pick) {
      return exclusive(STORE, async () => {
        const tabId = await first(unclaimed(await load()), pick);
        if (tabId !== undefined) borrowed.add(tabId);
        return tabId;
      });
    },
    /**
     * Return a borrowed tab, unless `isSpare(tabId)` accepts another spare: then stop owning it, so borrowers that
     * overlapped leave one spare, not one each. Reports `'retired'` (the caller closes it) or `'kept'`.
     */
    returnSpare(tabId, isSpare) {
      return update(async (next) => {
        borrowed.delete(tabId);
        const others = unclaimed(next).filter((other) => other !== tabId);
        if (!next.tabIds.includes(tabId) || await first(others, isSpare) === undefined) return 'kept';
        next.tabIds.splice(next.tabIds.indexOf(tabId), 1);
        return 'retired';
      });
    },
    /** Stop owning a tab, and drop the claim it was held for. Reports whether it was owned. */
    forget(tabId) {
      // Once loaded and idle, a tab never owned needs no turn in the queue; a queued record() may add it.
      if (state && !locks.has(STORE) && !state.tabIds.includes(tabId)) return Promise.resolve(false);
      return update(({ tabIds, claims }) => {
        const claim = claimOf(claims, tabId);
        if (claim !== undefined) delete claims[claim];
        borrowed.delete(tabId);
        if (!tabIds.includes(tabId)) return false;
        tabIds.splice(tabIds.indexOf(tabId), 1);
        return true;
      });
    },
    /** Close a spare under its ownership lock, then retire it; a declined or refused close leaves it owned. */
    retireSpare(tabId, close) {
      return update(async ({ tabIds, claims }) => {
        if (!tabIds.includes(tabId) || claimOf(claims, tabId) !== undefined || borrowed.has(tabId)) return false;
        if (await close() === false) return false;
        tabIds.splice(tabIds.indexOf(tabId), 1);
        return true;
      });
    },
    /**
     * The browser replaced a tab under a new id (it does so when it discards one), so what owned or held it now names
     * the new id. Reports whether an owned tab moved.
     */
    replace(removedId, addedId) {
      if (state && !locks.has(STORE) && !state.tabIds.includes(removedId)) return Promise.resolve(false);
      return update(({ tabIds, claims }) => {
        if (!tabIds.includes(removedId) || tabIds.includes(addedId)) return false;
        tabIds[tabIds.indexOf(removedId)] = addedId;
        const claim = claimOf(claims, removedId);
        if (claim !== undefined) claims[claim] = addedId;
        return true;
      });
    },
    /** Run `operation` alone among operations with the same key, e.g. one find-or-open per conversation. */
    exclusive,
  });
}

/**
 * Stored tab ids are valid only within one browser session. A service-worker restart keeps them. An extension update
 * keeps the tabs still on a provider's page, and reloads each for a fresh content script, but a discarded one, which
 * has no content script and whose next operation replaces it (see the dispatcher's acquisition). Any other start (a
 * browser start, or one the extension cannot attribute, such as a disable and re-enable that left pages open with
 * orphaned content scripts) keeps none, so a stale id naming the account-holder's own tab is never trusted, and
 * re-injects the content script into open provider pages. `boot` is filled by the runtime onStartup and onInstalled
 * listeners; a load that runs before they fire treats the start as unattributed. The run is marked only after the
 * reloads, so a worker that dies mid-restore leaves the next start to do the same.
 */
export function ownedTabRestorer(chromeApi, boot) {
  return async (tabIds) => {
    if ((await chromeApi.storage.session.get(RUN_KEY))?.[RUN_KEY] === true) return tabIds;
    const updated = boot.updated && !boot.startup;
    const kept = new Set();
    if (updated) {
      await Promise.allSettled(tabIds.map(async (tabId) => {
        const { url, discarded } = await chromeApi.tabs.get(tabId);
        if (!contractAt(originOf(url))) return;
        if (!discarded) await chromeApi.tabs.reload(tabId);
        kept.add(tabId);
      }));
    }
    await chromeApi.storage.session.set({ [RUN_KEY]: true });
    if (!updated) void injectContentScripts(chromeApi).catch(() => {});
    // Kept in the order they were recorded.
    return tabIds.filter((tabId) => kept.has(tabId));
  };
}

/** A page that cannot be scripted (discarded, or not loaded yet) runs the content script when it loads. */
async function injectContentScripts(chromeApi) {
  const [{ matches, js }] = chromeApi.runtime.getManifest().content_scripts;
  const tabs = await chromeApi.tabs.query({ url: matches });
  await Promise.allSettled(tabs.map((tab) =>
    chromeApi.scripting.executeScript({ target: { tabId: tab.id }, files: js })));
}
