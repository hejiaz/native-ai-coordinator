const STORAGE_KEY = 'nativeAiBrowserProfileId';
const PROFILE_ID = /^browser-profile:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Chrome storage.local is isolated per browser profile, making this an observable bridge identity. */
export async function getOrCreateBrowserProfileId(storage, randomUuid = () => crypto.randomUUID()) {
  const stored = (await storage.get(STORAGE_KEY))?.[STORAGE_KEY];
  if (typeof stored === 'string' && PROFILE_ID.test(stored)) return stored;
  const created = `browser-profile:${randomUuid()}`;
  if (!PROFILE_ID.test(created)) throw new Error('generated browser profile identity is invalid');
  await storage.set({ [STORAGE_KEY]: created });
  return created;
}
