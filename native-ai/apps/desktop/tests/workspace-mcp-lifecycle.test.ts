import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase } from '@native-ai/coordinator';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { resolveWorkspaceBridgeConfig } from '../main/coordinator/workspace-bridge-operations.ts';
import { fakeDevelopmentPolicy, fakeDevelopmentTargets } from '../main/development/fake-provider.ts';
import type { ReadResults } from '../shared/contracts.ts';

const TOKEN = 't'.repeat(32);
const PATH_SECRET = 'p'.repeat(32);
const AT = '2026-09-19T00:00:00.000Z';

test('desktop owns an exact redacted workspace bridge lifecycle and restores it without renderer secrets', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-product-mcp-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-product-mcp-workspace-'));
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.savePolicy(fakeDevelopmentPolicy(), 0, AT);
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-development-account', accountGroupId: 'account' }],
  }, AT);
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  const configured = await runtime.internal({
    kind: 'configure_workspace_bridge', workspaceId: 'workspace:one', connectionId: 'fake-development-account',
    enabled: true, bearerToken: TOKEN, pathSecret: PATH_SECRET,
  });
  assert.deepEqual(configured, {
    workspaceId: 'workspace:one', connectionId: 'fake-development-account', state: 'running',
    reachability: 'loopback_only', providerAttachment: 'unverified',
  });
  const authority = await runtime.facade.read({
    requestId: 'request:authority', read: 'workspace_authority', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_authority'];
  assert.deepEqual(authority.workspaceBridges, [configured]);
  assert.doesNotMatch(JSON.stringify(authority), new RegExp(`${TOKEN}|${PATH_SECRET}`));

  const participation = await runtime.facade.read({
    requestId: 'request:participation', read: 'workspace_participation', params: { workspaceId: 'workspace:one' },
  });
  await runtime.facade.command({
    requestId: 'request:revoke', command: 'set_workspace_participation', expectedRevision: participation.revision,
    payload: { workspaceId: 'workspace:one', accountParticipation: [] },
  });
  const revokedAuthority = await runtime.facade.read({
    requestId: 'request:revoked-authority', read: 'workspace_authority', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_authority'];
  assert.deepEqual(revokedAuthority.workspaceBridges, []);
  await runtime.close();

  const reopened = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => reopened.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }),
    rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await assert.rejects(() => reopened.internal({
    kind: 'restore_workspace_bridges',
    configs: [{
      workspaceId: 'workspace:one', connectionId: 'fake-development-account',
      bearerToken: TOKEN, pathSecret: PATH_SECRET,
    }],
  }), /taking part in the workspace/);
});

test('startup restores workspace bridges before the coordinator runtime becomes available', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-product-mcp-startup-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-product-mcp-startup-workspace-'));
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.savePolicy(fakeDevelopmentPolicy(), 0, AT);
  await database.putWorkspace({
    workspaceId: 'workspace:startup', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Startup',
    accountParticipation: [{ accountBindingId: 'fake-development-account', accountGroupId: 'account' }],
  }, AT);
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
    fakeProviderEnabled: true,
    initialWorkspaceBridges: [{
      workspaceId: 'workspace:startup', connectionId: 'fake-development-account',
      bearerToken: TOKEN, pathSecret: PATH_SECRET,
    }],
  });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const authority = await runtime.facade.read({
    requestId: 'request:startup-authority', read: 'workspace_authority',
    params: { workspaceId: 'workspace:startup' },
  }) as ReadResults['workspace_authority'];
  assert.equal(authority.workspaceBridges?.[0]?.state, 'running');
});

test('resolveWorkspaceBridgeConfig fails closed when either bridge credential is absent', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-product-mcp-creds-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-product-mcp-creds-workspace-'));
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const database = await CoordinatorDatabase.open({ userDataDir, targets: () => fakeDevelopmentTargets() });
  t.after(() => database.close());
  await database.savePolicy(fakeDevelopmentPolicy(), 0, AT);
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: workspaceRoot, additionalRootPaths: [], displayName: 'Workspace',
    accountParticipation: [{ accountBindingId: 'fake-development-account', accountGroupId: 'account' }],
  }, AT);

  const base = { workspaceId: 'workspace:one', connectionId: 'fake-development-account' } as const;

  // Positive control: with an authorized workspace+connection AND both credentials, the config
  // resolves and carries the exact secrets through to the bridge. This proves that the rejections
  // below are caused solely by the missing-credential guard, not by an authority failure.
  assert.deepEqual(await resolveWorkspaceBridgeConfig(database, {
    ...base, bearerToken: TOKEN, pathSecret: PATH_SECRET,
  }), {
    workspaceId: 'workspace:one', workspaceRoot, connectionId: 'fake-development-account',
    bearerToken: TOKEN, pathSecret: PATH_SECRET,
  });

  // Fail-closed backstop: an authorized workspace+connection must still be rejected when the
  // desktop cannot supply BOTH bridge credentials. Assert each operand of the guard so a
  // regression that drops either secret (or disables the guard entirely) cannot resolve a config.
  await assert.rejects(
    () => resolveWorkspaceBridgeConfig(database, { ...base, pathSecret: PATH_SECRET }),
    /workspace bridge credentials are unavailable/,
  );
  await assert.rejects(
    () => resolveWorkspaceBridgeConfig(database, { ...base, bearerToken: TOKEN }),
    /workspace bridge credentials are unavailable/,
  );
  await assert.rejects(
    () => resolveWorkspaceBridgeConfig(database, { ...base }),
    /workspace bridge credentials are unavailable/,
  );
});
