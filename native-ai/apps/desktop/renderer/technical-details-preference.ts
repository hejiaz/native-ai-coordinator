/** The one place the owner's Show technical details setting lives: this device's renderer storage. */
const KEY = 'native-ai.show-technical-details';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

/**
 * This device's local storage, where the page has one: a localStorage global with storage methods. A runtime can define
 * a localStorage global without them (some Node versions do), so the global alone is not taken for storage.
 */
export function pageStorage(): Storage | undefined {
  return typeof globalThis.localStorage?.getItem === 'function' ? globalThis.localStorage : undefined;
}

export function readShowTechnicalDetails(storage: Storage | undefined): boolean {
  return storage?.getItem(KEY) === 'true';
}

export function writeShowTechnicalDetails(storage: Storage | undefined, show: boolean): void {
  storage?.setItem(KEY, String(show));
}
