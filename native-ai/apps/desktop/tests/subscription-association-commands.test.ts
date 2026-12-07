import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CoordinatorDatabase } from '@native-ai/coordinator';
import { bindingIdOf } from '@native-ai/shared';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { validateUtilityRequest, validateUtilityResponse } from '../main/ipc/utility-protocol.ts';

test('desktop subscription association commands round-trip exact identities without enabling access', async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-subscription-command-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const seed = await CoordinatorDatabase.open({ userDataDir });
  const browser = { method: 'browser' as const, providerId: 'openai', accountId: 'Native display label',
    browserProfileId: 'profile:fixture' };
  const client = { method: 'official_client' as const, providerId: 'openai', accountId: 'owner@example.test' };
  const ids = [bindingIdOf(browser), bindingIdOf(client)].sort();
  const createdAt = '2026-10-29T00:00:00.000Z';
  await seed.saveAccountBinding({ ...browser, bindingId: bindingIdOf(browser), createdAt });
  await seed.saveAccountBinding({ ...client, bindingId: bindingIdOf(client), createdAt,
    executable: { path: '/fixture/codex', sha256: 'a'.repeat(64) } });
  seed.close();
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  let sequence = 0;
  const read = async () => {
    const result = await runtime.facade.read({ requestId: `association-read:${sequence++}`, read: 'connection_status', params: {} });
    validateUtilityResponse({ id: 1, ok: true, value: result }, { kind: 'read', operation: 'connection_status' });
    return result;
  };
  const command = async (name: string, expectedRevision: number, payload: object) => {
    const request = { requestId: `association-command:${sequence++}`, command: name, expectedRevision, payload };
    validateUtilityRequest({ id: 1, kind: 'command', value: request });
    const result = await runtime.facade.command(request as never);
    validateUtilityResponse({ id: 1, ok: true, value: result }, { kind: 'command', operation: name });
    return result;
  };
  const before = await read();
  const policyBefore = await runtime.facade.read({ requestId: `association-read:${sequence++}`, read: 'policy', params: {} });
  const identities = before.connections.map(c => [c.connectionId, c.accountName]);
  const linked = await command('link_subscription_accounts', before.revision, { accountBindingIds: ids });
  const after = await read();
  assert.deepEqual(linked, { acceptedRevision: after.revision });
  assert.notEqual(after.revision, before.revision, 'the canonical connection snapshot includes the association');
  assert.deepEqual(after.connections.map(c => [c.connectionId, c.accountName]), identities);
  assert.deepEqual(await runtime.facade.read({ requestId: `association-read:${sequence++}`, read: 'policy', params: {} }), policyBefore,
    'linking subscriptions never changes policy permissions');
  assert.equal(after.subscriptionAccounts.length, 1);
  assert.deepEqual(after.subscriptionAccounts[0]!.accountBindingIds, ids);
  const associationId = after.subscriptionAccounts[0]!.subscriptionAccountId;
  await assert.rejects(() => command('unlink_subscription_account', before.revision,
    { subscriptionAccountId: associationId }), /revision|stale/i);
  await command('unlink_subscription_account', after.revision, { subscriptionAccountId: associationId });
  assert.deepEqual((await read()).subscriptionAccounts, []);
  assert.deepEqual((await read()).connections.map(c => [c.connectionId, c.accountName]), identities);
  const bootstrap = await runtime.facade.read({ requestId: `association-read:${sequence++}`, read: 'bootstrap', params: {} });
  assert.deepEqual(bootstrap.workspaces, [], 'association alone creates no workspace or participation');
});
