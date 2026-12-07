// Electron's main process for the credential check on Linux with no secret service: the app's store is offered only
// Chromium's fixed-key encryption, and refuses to save under it or to read what it protected. Each step is one JSON
// line on stdout.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { app, safeStorage } from 'electron';

import { atomicWritePrivate, record, text } from '@native-ai/shared';
import { ProtectedCredentialStore } from '../../main/security/credential-store.ts';

const report = (step: string, value: Record<string, unknown> = {}): void => {
  process.stdout.write(`${JSON.stringify({ step, ...value })}\n`);
};
const refusal = (operation: Promise<unknown>): Promise<string | null> =>
  operation.then(() => null, (error: unknown) => (error as Error).message);

app.whenReady().then(async () => {
  const path = join(process.env.NATIVE_AI_CHECK_USER_DATA!, 'credentials.bin');
  const store = new ProtectedCredentialStore(safeStorage, path, record({ bridge: text() }));
  report('backend', { backend: safeStorage.getSelectedStorageBackend() });
  report('save', { refused: await refusal(store.save({ bridge: 'written-by-the-store' })), written: existsSync(path) });
  await atomicWritePrivate(path, await safeStorage.encryptStringAsync(JSON.stringify({ bridge: 'fixed-key' })));
  report('load', { refused: await refusal(store.load()) });
}).catch((error: unknown) => {
  report('failed', { error: String(error) });
}).finally(() => { process.stdout.write('', () => { app.exit(0); }); });
