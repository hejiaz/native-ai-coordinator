import { manifestAccountGroup } from '@native-ai/endpoint';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import { deriveTargets } from '@native-ai/endpoint/targets';
import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { bindingIdOf, everyOperation, type AccountBindingRecord } from '@native-ai/shared';

import { assertWorkspaceBridgeToolAuthority } from '../main/coordinator/workspace-bridge-authority.ts';

const NOW = new Date('2026-09-19T00:00:00.000Z');
const UNAVAILABLE = 'workspace bridge operation is unavailable for this exact provider account';

test('workspace bridge calls fail closed after participation, availability, or operation changes', async () => {
  let participating = true;
  let available = true;
  const operations = everyOperation((operation) => ({
    support: ['workspace_read', 'workspace_write'].includes(operation) ? 'supported' : 'unknown',
    evidence: 'policy_assessment',
  }));
  const database = {
    readWorkspace: async () => ({
      workspaceId: 'workspace:one', rootPath: '/workspace', additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: (participating ? ['account:one'] : []).map(accountBindingId => ({ accountBindingId, accountGroupId: 'account' })),
    }),
    readTargets: async () => [{
      ...!available && { unavailable: 'its latest check found it signed out: the page asks to log in' },
      entry: {
        surfaceId: 'surface:one', providerId: 'provider', accountBindingId: 'account:one',
        nativeModeId: 'work', modelId: 'model', effortIds: ['high'], operations, liveWorkspace: true,
        source: 'policy_assessment', timestamp: NOW.toISOString(),
      },
    }],
  } as unknown as CoordinatorDatabase;

  await assert.doesNotReject(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_read',
  ));
  participating = false;
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_read',
  ), /taking part in the workspace/);
  participating = true;
  available = false;
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_read',
  ), /not connected to its subscription/);
});

type SupportLevel = 'supported' | 'unsupported' | 'unknown';

interface DatabaseOptions {
  readSupport?: SupportLevel;
  writeSupport?: SupportLevel;
  /** Whether the target's session reaches the folder itself, on the live tier, rather than taking its files inline. */
  live?: boolean;
  available?: boolean;
  entryAccountBindingId?: string;
}

function makeDatabase(options: DatabaseOptions = {}): CoordinatorDatabase {
  const {
    readSupport = 'supported',
    writeSupport = 'supported',
    live = true,
    available = true,
    entryAccountBindingId = 'account:one',
  } = options;
  const operations = everyOperation((operation) => {
    let support: SupportLevel = 'unknown';
    if (operation === 'workspace_read') support = readSupport;
    else if (operation === 'workspace_write') support = writeSupport;
    return { support, evidence: 'policy_assessment' };
  });
  return {
    readWorkspace: async () => ({
      workspaceId: 'workspace:one', rootPath: '/workspace', additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'account' }],
    }),
    readTargets: async () => [{
      ...!available && { unavailable: 'its latest check found it signed out: the page asks to log in' },
      entry: {
        surfaceId: 'surface:one', providerId: 'provider', accountBindingId: entryAccountBindingId,
        nativeModeId: 'work', modelId: 'model', effortIds: ['high'], operations, ...live && { liveWorkspace: true },
        source: 'policy_assessment', timestamp: NOW.toISOString(),
      },
    }],
  } as unknown as CoordinatorDatabase;
}

// The operation guard must deny once participation and account guards both pass but no available target proves the
// required operation for the exact provider account.
test('workspace bridge denies when the required operation is not supported', async () => {
  const database = makeDatabase({ readSupport: 'unknown' });
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_read',
  ), /operation is unavailable for this exact provider account/);
});

// A chat supports workspace read and write for the files a step hands it inline, on the snapshot tier; it never reaches
// the folder, so the bridge's tools, which do, are not its to take.
test('workspace bridge denies a target that supports the workspace operations only on the snapshot tier', async () => {
  const database = makeDatabase({ live: false });
  for (const tool of [undefined, 'workspace_read', 'workspace_write']) {
    await assert.rejects(() => assertWorkspaceBridgeToolAuthority(database, 'workspace:one', 'account:one', tool),
      /operation is unavailable for this exact provider account/, tool);
  }
});

test('workspace bridge denies while the account\'s target is not available', async () => {
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    makeDatabase({ available: false }), 'workspace:one', 'account:one', 'workspace_read',
  ), /not connected to its subscription/);
});

test('workspace bridge takes the operation only from a target of the account that is available now', async () => {
  const lacking = makeDatabase({ readSupport: 'unknown' });
  const signedOut = makeDatabase({ available: false });
  const database = {
    ...lacking,
    readTargets: async () => [...await lacking.readTargets(), ...await signedOut.readTargets()],
  } as unknown as CoordinatorDatabase;
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_read',
  ), /operation is unavailable for this exact provider account/);
});

test('workspace bridge denies when no offered target belongs to the exact provider account', async () => {
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    makeDatabase({ entryAccountBindingId: 'account:other' }), 'workspace:one', 'account:one', 'workspace_read',
  ), /taking part in the workspace/);
});

// Read tools require only workspace_read; write tools require only workspace_write; an undefined tool requires BOTH.
// A target that supports read but not write distinguishes all three branches.
test('workspace bridge read tools require only workspace_read support', async () => {
  const database = makeDatabase({ readSupport: 'supported', writeSupport: 'unknown' });
  await assert.doesNotReject(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_search',
  ));
});

test('workspace bridge write tools require workspace_write support', async () => {
  const database = makeDatabase({ readSupport: 'supported', writeSupport: 'unknown' });
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_write',
  ), /operation is unavailable for this exact provider account/);
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', 'workspace_publish',
  ), /operation is unavailable for this exact provider account/);
});

test('workspace bridge undefined tool requires both read and write support', async () => {
  const database = makeDatabase({ readSupport: 'supported', writeSupport: 'unknown' });
  await assert.rejects(() => assertWorkspaceBridgeToolAuthority(
    database, 'workspace:one', 'account:one', undefined,
  ), /operation is unavailable for this exact provider account/);
});

// A browser chat takes a step's input files inline and its reply lands as the step's output: it never reaches the
// folder, so no browser account may take the bridge's tools, which read and write the folder itself. An official client
// works in the folder and may.
test('workspace bridge refuses every browser account and serves an official client that works in the folder',
  async () => {
    const at = NOW.toISOString();
    const bindings: AccountBindingRecord[] = [
      ...['openai', 'anthropic', 'google', 'xai', 'moonshot', 'zhipu', 'deepseek'].map((providerId) => {
        const identity = { method: 'browser', providerId, browserProfileId: 'profile-1', accountId: 'a@b.c' } as const;
        return { ...identity, bindingId: bindingIdOf(identity), createdAt: at };
      }),
      ...['openai', 'anthropic'].map((providerId) => {
        const identity = { method: 'official_client', providerId, accountId: 'a@b.c' } as const;
        return {
          ...identity, bindingId: bindingIdOf(identity), createdAt: at,
          executable: { path: `/usr/local/bin/${providerId}-cli`, sha256: 'a'.repeat(64) },
        };
      }),
    ];
    const outcomes = async (binding: AccountBindingRecord) => {
      const offered = deriveTargets(binding, {
        bindingId: binding.bindingId, observedAt: at, state: 'signed_in', models: {},
        ...binding.method === 'official_client' ? { billing: 'subscription' } : {},
      }, { modelNotes: SEED_MODEL_NOTES });
      const database = {
        readWorkspace: async () => ({
          workspaceId: 'workspace:one', rootPath: '/workspace', additionalRootPaths: [], displayName: 'Workspace',
          accountParticipation: [...new Set(offered.map(({ entry }) =>
            manifestAccountGroup(entry.providerId, entry.nativeModeId).id))]
            .map(accountGroupId => ({ accountBindingId: binding.bindingId, accountGroupId })),
        }),
        readTargets: async () => offered,
      } as unknown as CoordinatorDatabase;
      const shown: string[] = [];
      for (const tool of [undefined, 'workspace_read', 'workspace_write']) {
        shown.push(await assertWorkspaceBridgeToolAuthority(database, 'workspace:one', binding.bindingId, tool)
          .then(() => 'served', ({ message }: Error) => message === UNAVAILABLE ? 'refused' : message));
      }
      return `${binding.providerId} ${binding.method}: ${shown.join('; ')}`;
    };
    assert.deepEqual(await Promise.all(bindings.map(outcomes)), [
      ...['openai', 'anthropic', 'google', 'xai', 'moonshot', 'zhipu', 'deepseek']
        .map((providerId) => `${providerId} browser: refused; refused; refused`),
      'openai official_client: served; served; served',
      'anthropic official_client: served; served; served',
    ]);
  });
