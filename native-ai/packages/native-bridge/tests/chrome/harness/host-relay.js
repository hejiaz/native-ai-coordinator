// The two native hosts Chrome can start for the extension in these tests. A relay pipes the extension's native port to
// a Unix socket the test listens on, so the test plays the host. The real host is the package's own, run as the
// installed app runs it, with the installation key the test holds playing the app.
import { mkdir, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NativeMessageDecoder, encodeNativeMessage } from '../../../src/framing.ts';
import { bridgeSocketPath, extensionFolder, nativeHostConfigPath } from '../../../src/host-layout.ts';
import { createInstallationKey } from '../../../src/protocol.ts';
import { stallAfterBind } from '../../host-stall.ts';
import { releaseAfter } from './teardown.js';

const RELAY = fileURLToPath(import.meta.url);
const NATIVE_HOST = fileURLToPath(new URL('../../../src/native-host.ts', import.meta.url));

// Run by Chrome as the relay: stdin to the socket, the socket to stdout, byte for byte.
if (process.argv[1] === RELAY) {
  const socket = connect(process.argv[2]);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on('close', () => process.exit(0));
  process.stdin.on('end', () => socket.end());
}

/**
 * A host the test plays: each time Chrome starts the launcher, a connection arrives with the messages the extension
 * posts, in order, and a way to post to it.
 */
export async function relayHost(t, { base }) {
  const socketPath = join(base, 'relay.sock');
  const launcher = join(base, 'relay-launcher');
  await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${RELAY}" "${socketPath}"\n`, { mode: 0o700 });
  const connections = [];
  const server = createServer((socket) => {
    const decoder = new NativeMessageDecoder('fromChrome');
    const messages = [];
    socket.on('data', (chunk) => { messages.push(...decoder.push(chunk)); });
    socket.on('error', () => {});
    connections.push({
      messages,
      send: (message) => socket.write(encodeNativeMessage(message, 'toChrome')),
      closed: new Promise((resolve) => { socket.once('close', resolve); }),
    });
  });
  await new Promise((resolve) => { server.listen(socketPath, resolve); });
  releaseAfter(t, () => new Promise((resolve) => { server.close(resolve); }));
  return { launcher, connections };
}

/**
 * The package's native host on a data root under `base`, as the installed app at `installed` runs it (or as the
 * package entry does, with no app), and the installation key the test answers its challenges with. With
 * `stalledAfterBindMs`, the host stops that long between binding a socket and listening on it, as a host the scheduler
 * stops there under load: the socket's file exists, and nothing accepts on it yet.
 */
export async function realHost({ base, home }, installed, { stalledAfterBindMs } = {}) {
  const root = join(base, 'data');
  await mkdir(join(root, 'native-bridge'), { recursive: true, mode: 0o700 });
  const key = createInstallationKey();
  const configPath = nativeHostConfigPath(root);
  await writeFile(configPath, JSON.stringify({ schemaVersion: 3, publicKey: key.publicKey }), { mode: 0o600 });
  const wrapper = join(base, 'host.mjs');
  await writeFile(wrapper, [
    ...stalledAfterBindMs ? [stallAfterBind(stalledAfterBindMs)] : [],
    `const { runNativeMessagingHost } = await import(${JSON.stringify(NATIVE_HOST)});`,
    `await runNativeMessagingHost(${JSON.stringify(configPath)}${installed ? `, ${JSON.stringify(installed)}` : ''});`,
  ].join('\n'));
  const launcher = join(base, 'host-launcher');
  const log = join(base, 'host.log');
  await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${wrapper}" 2>>"${log}"\n`, { mode: 0o700 });
  return {
    root, key, launcher, log, socketPath: bridgeSocketPath(root, home), extensionFolder: extensionFolder(root),
  };
}
