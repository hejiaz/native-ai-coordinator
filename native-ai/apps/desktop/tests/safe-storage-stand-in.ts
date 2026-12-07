// OS encryption standing in for Electron's safeStorage in offline tests, through the asynchronous calls the credential
// store uses: a reversible marker, so a test can tell a protected file from plain text.
import type { SafeStorageAdapter } from '../main/security/credential-store.ts';

/** `value` as the stand-in protects it, under the key `key`. */
export const protectedBytes = (value: string, key = 'protected'): Buffer =>
  Buffer.from(`${key}:${Buffer.from(value).toString('base64')}`);
/** What the stand-in protected in `bytes`, under any key. */
export const unprotectedText = (bytes: Buffer): string =>
  Buffer.from(bytes.toString().replace(/^[a-z]+:/, ''), 'base64').toString();

export const safeStorage: SafeStorageAdapter = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (value) => protectedBytes(value),
  decryptStringAsync: async (bytes) => ({ shouldReEncrypt: false, result: unprotectedText(bytes) }),
};
/** safeStorage where the OS offers no encryption. */
export const unprotected: SafeStorageAdapter = { ...safeStorage, isAsyncEncryptionAvailable: async () => false };
