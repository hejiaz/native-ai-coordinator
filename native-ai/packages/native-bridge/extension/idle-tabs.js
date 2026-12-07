import { TAB_LIFECYCLE } from './owned-tabs.js';
import { isAt, originOf } from './protocol.js';
import { contractAt } from './provider-contracts.js';

// A session tab nothing has driven for this long is discarded: its page is unloaded and its memory freed. The next
// operation on its conversation opens it again in a new tab and reads its turn there (see acquireConversationTab in
// dispatcher.js).
export const IDLE_DISCARD_MS = 5 * 60_000;
export const IDLE_CHECK_ALARM = 'native-ai.idle-tabs';

const usedKey = (tabId) => `native-ai.tabUsedAt.${tabId}`;

/**
 * When each owned tab was last used, from the moment an operation took it until it ended (see take in dispatcher.js),
 * kept in browser-session storage so it outlives a service-worker restart. Each tab's use is an entry of its own, so
 * operations that take their tabs together never overwrite each other's. A tab with no record (say, one kept over an
 * extension update) counts as idle.
 */
export function createTabUsage(storageArea, now = Date.now) {
  return {
    async note(tabId) {
      await storageArea.set({ [usedKey(tabId)]: now() });
    },
    async idleFor(tabId) {
      return now() - ((await storageArea.get(usedKey(tabId)))?.[usedKey(tabId)] ?? 0);
    },
    /**
     * Drops each entry of a tab no longer owned (`tabIds`, the idle pass's ownership snapshot) once it is older than
     * the idle limit. A tab an operation opens or adopts is noted just before it is owned, outside the lifecycle
     * exclusion, so a snapshot between the two does not hold it yet; its note is fresh, and stays. An operation that
     * ends after its tab was closed notes it late; that note goes once it is as old.
     */
    async retain(tabIds) {
      const kept = new Set(tabIds.map(usedKey));
      const obsolete = Object.entries(await storageArea.get(null))
        .filter(([key, usedAt]) => key.startsWith('native-ai.tabUsedAt.') && !kept.has(key) &&
          !(now() - usedAt < IDLE_DISCARD_MS))
        .map(([key]) => key);
      if (obsolete.length > 0) await storageArea.remove(obsolete);
    },
  };
}

/**
 * Frees every idle tab that the browser is not keeping loaded for a session (see keepAlive) and that is not the one
 * the account-holder is looking at. A session's tab is discarded, keeping its conversation. A spare shows a provider's
 * new-chat page and holds nothing, and a discarded spare is never taken by a create, so it is closed instead, unless a
 * session claimed it meanwhile; the next create opens a fresh tab.
 */
export async function discardIdleTabs(chromeApi, ownedTabs, usage) {
  const tabIds = await ownedTabs.exclusive(TAB_LIFECYCLE, async () => {
    const current = await ownedTabs.tabIds();
    await usage.retain(current);
    return current;
  });
  for (const tabId of tabIds) await ownedTabs.exclusive(TAB_LIFECYCLE, async () => {
    if (await usage.idleFor(tabId) < IDLE_DISCARD_MS) return;
    const tab = await chromeApi.tabs.get(tabId).catch(() => undefined);
    if (!tab || tab.active || tab.autoDiscardable === false) return;
    const newChatUrl = contractAt(originOf(tab.url))?.newChatUrl;
    const spare = await ownedTabs.claimOf(tabId) === undefined && newChatUrl !== undefined && isAt(tab, newChatUrl);
    if (spare) {
      // A close Chrome refuses (as it does while a tab is dragged) is this tab's failure, as a failed read or discard
      // is: the spare stays owned for the next pass, and this pass goes on to the other tabs.
      await ownedTabs.retireSpare(tabId, () => chromeApi.tabs.remove(tabId).catch(() => false));
    } else if (!tab.discarded) {
      // The browser gives the discarded tab a new id; ownership follows it, or the tab would be lost and reopened.
      const replaced = await chromeApi.tabs.discard(tabId).catch(() => undefined);
      if (Number.isSafeInteger(replaced?.id) && replaced.id !== tabId) await ownedTabs.replace(tabId, replaced.id);
    }
  });
}
