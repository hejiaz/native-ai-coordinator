import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { record, text } from '@native-ai/shared';
import { ProtectedCredentialStore } from '../main/security/credential-store.ts';
import { protectedBytes, safeStorage as protectedStorage, unprotectedText } from './safe-storage-stand-in.ts';

const blocked = (): never => { throw new Error('the synchronous keychain read blocks the main thread'); };
/**
 * OS encryption as Electron's safeStorage gives it, through its asynchronous calls only: a synchronous call fails, as
 * the desktop's main thread must never wait on the keychain (Chromium's single-instance lock ends a holder that does
 * not answer).
 */
const safeStorage = {
  ...protectedStorage, isEncryptionAvailable: blocked, encryptString: blocked, decryptString: blocked,
};

test('credentials are persisted only through OS-backed encryption', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-credentials-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'credentials.bin');
  const store = new ProtectedCredentialStore(safeStorage, path, record({ bridge: text() }));
  await store.save({ bridge: 'pairing-secret' });
  assert.doesNotMatch((await readFile(path)).toString(), /pairing-secret/);
  assert.deepEqual(await store.load(), { bridge: 'pairing-secret' });
  await store.clear();
  assert.equal(await store.load(), null);
});

test('credential storage fails closed when OS-backed protection is unavailable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-credentials-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'credentials.bin');
  await new ProtectedCredentialStore(safeStorage, path, record({ bridge: text() })).save({ bridge: 'pairing-secret' });
  const unprotected = new ProtectedCredentialStore({ ...safeStorage, isAsyncEncryptionAvailable: async () => false },
    path, record({ bridge: text() }));
  await assert.rejects(unprotected.save({ bridge: 'other' }), /unavailable/);
  await assert.rejects(unprotected.load(), /unavailable/);
  assert.equal(unprotectedText(await readFile(path)), JSON.stringify({ bridge: 'pairing-secret' }));
});

/**
 * Chromium's asynchronous encryption on Linux with no secret service answering: it reports itself available, and tags
 * what it encrypts v10, under a fixed, publicly known key. A secret service's key tags it v11.
 */
const tagged = (tag: string) => ({
  ...safeStorage,
  encryptStringAsync: async (value: string) => Buffer.concat([Buffer.from(tag), protectedBytes(value)]),
  decryptStringAsync: async (bytes: Buffer) => ({ shouldReEncrypt: false, result: unprotectedText(bytes.subarray(3)) }),
});

test('on Linux, credential storage fails closed when the only key on offer is Chromium\'s fixed one', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-credentials-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'credentials.bin');
  const schema = record({ bridge: text() });
  await new ProtectedCredentialStore(tagged('v11'), path, schema, 'linux').save({ bridge: 'pairing-secret' });
  const written = await readFile(path);
  assert.equal(written.subarray(0, 3).toString(), 'v11');
  assert.deepEqual(await new ProtectedCredentialStore(tagged('v11'), path, schema, 'linux').load(),
    { bridge: 'pairing-secret' });

  const fixedKey = new ProtectedCredentialStore(tagged('v10'), path, schema, 'linux');
  await assert.rejects(fixedKey.save({ bridge: 'other' }), /OS-backed credential protection is unavailable/);
  await assert.rejects(fixedKey.load(), /OS-backed credential protection is unavailable/);
  assert.deepEqual(await readFile(path), written);

  // On macOS and Windows the same tag marks the OS's own key.
  const elsewhere = new ProtectedCredentialStore(tagged('v10'), path, schema, 'darwin');
  await elsewhere.save({ bridge: 'other' });
  assert.deepEqual(await elsewhere.load(), { bridge: 'other' });
});

test('a value the OS asks to re-encrypt is written back under its current key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-credentials-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'credentials.bin');
  await writeFile(path, protectedBytes(JSON.stringify({ bridge: 'pairing-secret' }), 'rotated'), { mode: 0o600 });
  const store = new ProtectedCredentialStore({
    ...safeStorage,
    decryptStringAsync: async (value: Buffer) => ({
      shouldReEncrypt: value.toString().startsWith('rotated:'), result: unprotectedText(value),
    }),
  }, path, record({ bridge: text() }));
  assert.deepEqual(await store.load(), { bridge: 'pairing-secret' });
  assert.match((await readFile(path)).toString(), /^protected:/);
  assert.deepEqual(await store.load(), { bridge: 'pairing-secret' });
});

test('what a store reads back is checked once, by its schema, and refused by the path that fails', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-ai-credentials-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'credentials.bin');
  await new ProtectedCredentialStore(safeStorage, path, record({ bridge: text() })).save({ bridge: '' } as never);
  await assert.rejects(new ProtectedCredentialStore(safeStorage, path, record({ bridge: text() })).load(),
    /protected credentials\.bridge/);
  await assert.rejects(new ProtectedCredentialStore(safeStorage, path, record({ key: text() })).load(),
    /protected credentials\.key is required/);
});
