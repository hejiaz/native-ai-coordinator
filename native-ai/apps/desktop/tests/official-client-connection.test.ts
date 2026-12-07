import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { bindingIdOf, type AccountBindingRecord, type AccountObservationRecord } from '@native-ai/shared';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import type { ReadResults } from '../shared/contracts.ts';
import { testProviders } from './canonical-fixtures.ts';

const IDENTITY = { method: 'official_client', providerId: 'openai', accountId: 'owner@example.com' } as const;
const BINDING_ID = bindingIdOf(IDENTITY);
const OBSERVED_AT = '2026-10-13T00:05:00.000Z';

type Answer = Pick<AccountObservationRecord, 'state' | 'billing' | 'reason'>;

/** A runtime whose official client reports the account `reports` names, and answers checks with `answer`. */
async function clientRuntime(
  t: TestContext, answer: () => Answer, reports: () => string | null = () => IDENTITY.accountId,
) {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-official-client-connection-'));
  let created = 0;
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    providers: testProviders({
      connectOfficialClient: async (providerId, executable) => {
        const accountId = reports();
        if (!accountId) {
          throw new Error('The official client reports no signed-in account; sign in to it, then connect it again.');
        }
        const identity = { method: 'official_client', providerId, accountId } as const;
        return {
          ...identity, bindingId: bindingIdOf(identity), createdAt: `2026-10-13T00:0${created++}:00.000Z`,
          executable: { path: executable, sha256: 'a'.repeat(64) },
        };
      },
      accountObserver: {
        observe: async (binding) =>
          ({ bindingId: binding.bindingId, observedAt: OBSERVED_AT, models: {}, ...answer() }),
      },
    }),
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await runtime.close();
  };
  // The runtime closes before its folder goes, so nothing it started writes into it then.
  t.after(close);
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const connect = (executable = '/usr/local/bin/codex') =>
    runtime.internal({ kind: 'connect_official_client', providerId: 'openai', executable });
  const connections = async () => (await runtime.facade.read({
    requestId: `request:connections:${created}`, read: 'connection_status', params: {},
  }) as ReadResults['connection_status']).connections;
  /** What the database holds, once the runtime that owns it has closed. */
  const saved = async (): Promise<AccountBindingRecord[]> => {
    await close();
    const database = await CoordinatorDatabase.open({ userDataDir });
    try { return await database.listAccountBindings(); } finally { database.close(); }
  };
  return { runtime, connect, connections, saved };
}

const SUBSCRIPTION: Answer = { state: 'signed_in', billing: 'subscription' };

test('an official client reporting no signed-in account is refused, and nothing is saved', async (t) => {
  const client = await clientRuntime(t, () => SUBSCRIPTION, () => null);
  await assert.rejects(client.connect(), /reports no signed-in account/);
  assert.deepEqual(await client.connections(), []);
});

test('the account a client reports becomes the connection, id derived from provider and account, then checked',
  async (t) => {
    const client = await clientRuntime(t, () => SUBSCRIPTION);
    assert.deepEqual(await client.connect(), { connectionId: BINDING_ID, providerId: 'openai', connected: true });
    const [connection] = await client.connections();
    assert.deepEqual(connection && {
      connectionId: connection.connectionId, method: connection.method, accountName: connection.accountName,
      status: connection.status, billing: connection.billing, detail: connection.detail,
    }, {
      connectionId: BINDING_ID, method: 'official_client', accountName: 'owner@example.com', status: 'connected',
      billing: 'subscription', detail: undefined,
    });
  });

test('an official client account is connected only while billed to its subscription, saying which billing it shows',
  async (t) => {
    let answer: Answer = { state: 'signed_in', billing: 'api' };
    const client = await clientRuntime(t, () => answer);
    assert.deepEqual(await client.connect(), {
      connectionId: BINDING_ID, providerId: 'openai', connected: false,
      detail: 'This account cannot be used now: its latest check found it billed to an API key, not its subscription.',
    });
    answer = { state: 'signed_in', billing: 'unknown' };
    assert.equal((await client.connect()).detail, 'This account cannot be used now: its client does not report its ' +
      'billing, so subscription use is unverified.');
    answer = {
      state: 'signed_out', billing: 'unknown', reason: 'The official client is signed in to another account.',
    };
    const signedOut = 'This account cannot be used now: its latest check found it signed out: The official client ' +
      'is signed in to another account.';
    assert.equal((await client.connect()).detail, signedOut);
    const [connection] = await client.connections();
    assert.deepEqual([connection?.status, connection?.billing, connection?.detail],
      ['not_connected', 'unknown', signedOut]);
  });

test('connecting the same account again keeps its binding; another executable for it replaces only the executable',
  async (t) => {
    const client = await clientRuntime(t, () => SUBSCRIPTION);
    await client.connect();
    const [first] = await client.connections();
    await client.connect();
    assert.deepEqual(await client.connections(), [first], 'the same client account is saved once, as it was');

    await client.connect('/opt/homebrew/bin/codex');
    const [moved] = await client.connections();
    assert.equal(moved?.connectionId, BINDING_ID);
    assert.notEqual(moved?.revision, first?.revision, 'the binding names its new executable');
    const [binding] = await client.saved();
    assert.equal(binding?.createdAt, '2026-10-13T00:00:00.000Z', 'it keeps the time it was first connected');
    assert.equal(binding?.method === 'official_client' && binding.executable.path, '/opt/homebrew/bin/codex');
  });
