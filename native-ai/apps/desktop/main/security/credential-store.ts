import { promises as fs } from 'node:fs';
import { atomicWritePrivate, parse, parseStrict, readOwnerOnlyFile, v } from '@native-ai/shared';

/**
 * Electron's safeStorage, through its asynchronous calls only: the synchronous ones wait on the keychain on the main
 * thread, which may prompt for as long as the user takes, and a desktop that does not answer meanwhile is ended by
 * Chromium's single-instance lock.
 */
export interface SafeStorageAdapter {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ shouldReEncrypt: boolean; result: string }>;
}

/**
 * The tag Chromium gives what it encrypts, on Linux, under its fallback's fixed, publicly known key. With no secret
 * service answering, its asynchronous encryptor still reports itself available and encrypts under that key, whichever
 * backend it selected; a secret service's key is tagged v11. On macOS and Windows the same tag marks the OS's own key.
 */
const LINUX_FIXED_KEY_TAG = 'v10';

/** One value kept in an owner-only file under OS-backed encryption; `schema` is the one check of what it reads back. */
export class ProtectedCredentialStore<const S extends v.GenericSchema> {
  private readonly safeStorage: SafeStorageAdapter;
  private readonly path: string;
  private readonly schema: S;
  private readonly platform: NodeJS.Platform;

  constructor(safeStorage: SafeStorageAdapter, path: string, schema: S, platform: NodeJS.Platform = process.platform) {
    this.safeStorage = safeStorage;
    this.path = path;
    this.schema = schema;
    this.platform = platform;
  }

  async save(value: v.InferOutput<S>): Promise<void> {
    await this.protection();
    await this.write(JSON.stringify(value));
  }

  async load(): Promise<v.InferOutput<S> | null> {
    let bytes: Buffer;
    try { bytes = await readOwnerOnlyFile(this.path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    await this.protection();
    const { shouldReEncrypt, result } = await this.safeStorage.decryptStringAsync(bytes);
    const value = parse(this.schema, parseStrict(result), 'protected credentials');
    if (shouldReEncrypt) await this.write(result);
    return value;
  }

  async clear(): Promise<void> { await fs.rm(this.path, { force: true }); }

  private async protection(): Promise<void> {
    if (!await this.safeStorage.isAsyncEncryptionAvailable() || await this.fixedKey()) {
      throw new Error('OS-backed credential protection is unavailable');
    }
  }

  /**
   * Whether the only key on offer is Chromium's fixed one, which protects nothing, read from the tag on a throwaway
   * encryption (Chromium encrypts an empty string to no bytes, so the probe has text).
   */
  private async fixedKey(): Promise<boolean> {
    return this.platform === 'linux' &&
      (await this.safeStorage.encryptStringAsync('probe')).subarray(0, 3).toString('latin1') === LINUX_FIXED_KEY_TAG;
  }

  private async write(json: string): Promise<void> {
    await atomicWritePrivate(this.path, await this.safeStorage.encryptStringAsync(json));
  }
}
