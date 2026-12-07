import assert from 'node:assert/strict';
import test from 'node:test';

import { PENDING_NATIVE_LOCATOR } from '@native-ai/shared';
import type { AnyReadEnvelope, ReadResults } from '../shared/contracts.ts';
import { validateCommandEnvelope } from '../shared/schema.ts';
import type { PrivilegedUtilityFacade } from '../main/coordinator/internal-contracts.ts';
import { command, privilegedFacade } from './privileged-test-support.ts';

const NO_WORK = {
  assignments: [], attempts: [], artifacts: [],
  binding: {
    method: 'official_client', providerId: 'anthropic', accountId: 'owner@example.com', bindingId: 'account',
    createdAt: '2026-09-22T00:00:00.000Z', executable: { path: '/opt/bin/claude', sha256: 'a'.repeat(64) },
  },
} as const;

function sessionBackend(session: Partial<ReadResults['session']['session']>): PrivilegedUtilityFacade {
  return {
    command: async () => { throw new Error('unexpected delegated command'); },
    internal: async () => { throw new Error('unexpected internal request'); },
    subscribe: () => () => {},
    read: async (request: AnyReadEnvelope) => {
      assert.equal(request.read, 'session');
      assert.deepEqual(request.params, { sessionId: 'session:1' });
      return {
        revision: 9,
        session: { sessionId: 'session:1', revision: 4, identity: { providerId: 'anthropic' }, ...session },
      } as never;
    },
  };
}

function facadeFor(session: Partial<ReadResults['session']['session']>) {
  const opened: string[] = [];
  const facade = privilegedFacade(sessionBackend(session), {
    openExternalUrl: async (url) => { opened.push(url); },
  });
  return { facade, opened };
}

test('open_native_url opens the stored conversation URL on the provider host', async () => {
  const { facade, opened } = facadeFor({ nativeUrl: 'https://claude.ai/chat/abc' });
  assert.deepEqual(await facade.command(command('open_native_url', { sessionId: 'session:1' }, 4)), { acceptedRevision: 4 });
  assert.deepEqual(opened, ['https://claude.ai/chat/abc']);
});

test('open_native_url refuses a stored URL on a foreign host or without https', async () => {
  for (const nativeUrl of [
    'https://evil.example/claude.ai', 'http://claude.ai/chat/abc', 'https://chatgpt.com/c/1',
    'https://evilclaude.ai/chat/abc', 'https://x.claude.ai/chat/abc', 'https://claude.ai:8443/chat/abc',
  ]) {
    const { facade, opened } = facadeFor({ nativeUrl });
    const result = await facade.command(command('open_native_url', { sessionId: 'session:1' }, 4));
    assert.equal((result as { status?: string }).status, 'unsupported', nativeUrl);
    assert.deepEqual(opened, [], nativeUrl);
  }
});

test('open_native_url reports a session without a stored URL and rejects a stale revision', async () => {
  const missing = facadeFor({});
  assert.equal((await missing.facade.command(command('open_native_url', { sessionId: 'session:1' }, 4)) as {
    status?: string;
  }).status, 'unsupported');
  const stale = facadeFor({ nativeUrl: 'https://claude.ai/chat/abc' });
  await assert.rejects(() => stale.facade.command(command('open_native_url', { sessionId: 'session:1' }, 3)),
    /revision conflict/);
  assert.deepEqual([...missing.opened, ...stale.opened], []);
});

test('open_native_url accepts no renderer-supplied URL', () => {
  const envelope = { requestId: 'r', command: 'open_native_url', expectedRevision: 4, payload: { sessionId: 'session:1' } };
  assert.doesNotThrow(() => validateCommandEnvelope(envelope));
  assert.throws(() => validateCommandEnvelope({
    ...envelope, payload: { sessionId: 'session:1', url: 'https://evil.example/' },
  }), /url/);
});

test('an official-client session summary carries a copyable resume command; a browser session carries none', async () => {
  const { sessionSummary } = await import('../main/coordinator/task-summary-projections.ts');
  const record = (nativeModeId: string, nativeLocator: string | null) => ({
    sessionId: 'session:1', controlRevision: 1, purpose: 'worker' as const,
    requested: {
      targetId: `anthropic/${nativeModeId}/provider_default#provider_default`, surfaceId: `anthropic/${nativeModeId}`,
      key: {
        providerId: 'anthropic', accountBindingId: 'account', nativeModeId,
        modelId: 'provider_default', effortId: 'provider_default',
      },
    },
    nativeLocator, observedModel: null, observedEffort: null,
    evidence: 'control_observed' as const, workspaceBindingIds: [],
    state: 'ready' as const, controllerInstanceId: 'controller',
    updatedAt: '2026-09-22T00:00:00.000Z',
  });
  const resume = (session: ReturnType<typeof record>) => sessionSummary(session, NO_WORK).resumeCommand;
  assert.equal(resume(record('coding_agent', 'a1b2-c3')), '/opt/bin/claude --resume a1b2-c3');
  assert.equal(resume(record('coding_agent', null)), undefined);
  assert.equal(resume(record('coding_agent', PENDING_NATIVE_LOCATOR)), undefined);
  assert.equal(resume(record('conversation', 'https://claude.ai/chat/a')), undefined);
});
