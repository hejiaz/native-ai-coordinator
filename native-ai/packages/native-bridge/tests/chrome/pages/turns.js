// Turns on the fixture provider pages, driven as the app drives them: through the package's native host, with the
// installation key, one bridge operation at a time, each turn read by what the app's turn record holds of it.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { SocketBridgeClient, browserProfileSockets, invokeBrowserProfile } from '../../../src/broker.ts';
import { PROVIDER_CONTRACTS } from '../../../extension/provider-contracts.js';
import { extensionCopy, scratch, sleep, until } from '../harness/chrome.js';
import { AVATAR_ID, GLM_PHOTO, GROK_USER, OWNER, OWNER_EMAIL } from './providers.js';

const ACCOUNTS = {
  openai: OWNER, anthropic: OWNER, google: OWNER_EMAIL, xai: GROK_USER, moonshot: OWNER, zhipu: GLM_PHOTO,
  deepseek: AVATAR_ID,
};

/** A copy of the shipped extension with `file`'s `from` replaced by `to`: one guarded rule removed. */
export async function mutant(t, file, from, to) {
  return extensionCopy(join((await scratch(t)).base, 'mutant'), async (folder) => {
    const path = join(folder, file);
    const source = await readFile(path, 'utf8');
    assert.ok(source.includes(from), `${file} still holds the rule the mutant removes`);
    await writeFile(path, source.replace(from, to));
  });
}

/** The provider whose contract's origin serves `host` (a host header, port included). */
export function providerAt(host) {
  return PROVIDER_CONTRACTS.find(({ contract }) => host.startsWith(new URL(contract.providerOrigin).host))?.providerId;
}

/**
 * A client of the bridge on one surface of a provider's fixture account: its mode, model and effort, with the model
 * names its account's latest check read (`offered`).
 */
export function surfaceClient(bridge, providerId, { nativeModeId, modelId = 'provider_default', offered = [] }) {
  const { contract } = PROVIDER_CONTRACTS.find((entry) => entry.providerId === providerId);
  return new SocketBridgeClient({
    socketPath: bridge.host.socketPath,
    installationKey: bridge.host.key.privateKey,
    grant: {
      surfaceKey: {
        providerId, accountBindingId: `account-binding-${providerId}`, nativeModeId, modelId,
        effortId: 'provider_default',
      },
      providerOrigin: contract.providerOrigin, browserProfileId: bridge.profileId, accountId: ACCOUNTS[providerId],
    },
    offeredModelNames: async () => offered,
  });
}

/** The answer of an identify at `providerOrigin`: the account its page shows there, and its models by mode. */
export async function identifyAt(bridge, providerOrigin) {
  const [socket] = await browserProfileSockets(bridge.host.socketPath);
  return invokeBrowserProfile(socket, bridge.host.key.privateKey, {
    requestId: `bridge:${randomUUID()}`, operation: 'identify', binding: { providerOrigin }, payload: {},
  });
}

/** The answer of `operation`, which must be ok; otherwise the test fails with the answer. */
export async function ok(client, operation, payload, session) {
  const result = await client.invoke(operation, payload, session);
  if (result.status !== 'ok') throw new Error(`${operation}: ${JSON.stringify(result)}`);
  return result;
}

/** Opens a new chat for a fresh session in the client's surface; answers the session it opened. */
export async function openChat(client) {
  const session = { sessionClaim: `session:${randomUUID()}` };
  await ok(client, 'open_session', { mode: 'create' }, session);
  return session;
}

/**
 * Prepares and sends one turn of `text` in `session`; answers the turn as the app records it, and the send's answer
 * (which may name the conversation the page minted).
 */
export async function sendTurn(client, session, text, attachments) {
  const attemptId = `attempt-${randomUUID()}`;
  const prepared = await ok(client, 'prepare_turn', { attemptId }, session);
  const { nativeAttemptAnchor } = prepared.value;
  const startedAtMs = Date.now();
  const sent = await ok(client, 'send_turn',
    { attemptId, text, nativeAttemptAnchor, ...(attachments ? { attachments } : {}) }, session);
  return { turn: { attemptId, nativeAttemptAnchor, textStart: text, startedAtMs }, sent };
}

/** Observes `turn` until it reads as `state`, within `timeoutMs`; answers that observation. */
export async function untilTurn(client, session, turn, state, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const observed = await ok(client, 'observe', turn, session);
    if (observed.value.state === state) return observed;
    if (Date.now() > deadline) throw new Error(`turn still reads ${JSON.stringify(observed.value)}`);
    await sleep(500);
  }
}

/** Waits for `turn` to complete, then collects its reply's text. */
export async function collectReply(client, session, turn, timeoutMs) {
  const done = await untilTurn(client, session, turn, 'completed', timeoutMs);
  const collected = await ok(client, 'collect', { ...turn, responseId: done.value.responseId }, session);
  return collected.value.text;
}

/**
 * What the fixture page at `origin` received, read once its tab is closed (a refused create closes the tab it took):
 * the page keeps its log in its origin's storage (see provider-page.js), read here from a page at `origin`/log, which
 * the test serves as a page that keeps no log of its own.
 */
export async function closedPageLog(bridge, origin) {
  const reader = await bridge.browser.openPage(`${origin}/log`);
  // Read again until the reader's own document has loaded: before that its storage is denied.
  const read = '(() => { try { return JSON.parse(localStorage.getItem(\'fixtureLog\')); } catch { return null; } })()';
  return until(() => bridge.browser.inTarget(reader, read), 10_000, `the closed page's log at ${origin}`);
}

/** What the one fixture page at `origin` received (see provider-page.js). */
export async function pageLog(bridge, origin) {
  const pages = (await bridge.browser.targets()).filter((target) => target.type === 'page' &&
    URL.canParse(target.url) && new URL(target.url).origin === origin);
  if (pages.length !== 1) throw new Error(`${pages.length} pages at ${origin}`);
  return bridge.browser.inTarget(pages[0].targetId, 'window.fixtureLog');
}
