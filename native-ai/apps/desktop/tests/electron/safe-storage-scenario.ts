// Electron's main process for the credential check, under Chromium's mock keychain: the app's asynchronous store
// writes a credential file and reads it back. Each step is one JSON line on stdout.
import { join } from 'node:path';

import { app, safeStorage } from 'electron';

import { record, text } from '@native-ai/shared';
import { ProtectedCredentialStore } from '../../main/security/credential-store.ts';

const report = (step: string, value: Record<string, unknown> = {}): void => {
  process.stdout.write(`${JSON.stringify({ step, ...value })}\n`);
};

app.whenReady().then(async () => {
  const path = join(process.env.NATIVE_AI_CHECK_USER_DATA!, 'credentials.bin');
  const store = new ProtectedCredentialStore(safeStorage, path, record({ bridge: text() }));
  await store.save({ bridge: 'written' });
  report('read_written', { value: await store.load() });
}).catch((error: unknown) => {
  report('failed', { error: String(error) });
}).finally(() => { process.stdout.write('', () => { app.exit(0); }); });
