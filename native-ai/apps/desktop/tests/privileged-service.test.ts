import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { command, fakeBackend, privilegedFacade, readDirectory, sha256 } from './privileged-test-support.ts';
import type {
  DesktopInternalRequest,
  DesktopInternalKind,
  DesktopInternalRequestFor,
  DesktopInternalResults,
  PrivilegedUtilityFacade,
} from '../main/coordinator/internal-contracts.ts';
import type { ReadResults } from '../shared/contracts.ts';

test('workspace selection keeps the absolute path behind a one-use main-process token', async (t) => {
  // The facade canonicalizes the picked path (macOS tmpdir is under the /var -> /private/var symlink).
  const root = await realpath(await mkdtemp(join(tmpdir(), 'native-ai-workspace-picker-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const internals: DesktopInternalRequest[] = [];
  const backend = fakeBackend(async (request) => {
    internals.push(request);
    assert.equal(request.kind, 'register_workspace');
    return { workspaceId: request.kind === 'register_workspace' ? request.workspaceId : 'workspace:unexpected', acceptedRevision: 1 };
  });
  const facade = privilegedFacade(backend, {
    chooseDirectory: async (purpose) => purpose === 'workspace' ? root : undefined,
  });

  const picked = await facade.command(command('pick_workspace', {}));
  assert.deepEqual(Object.keys(picked).sort(), ['displayName', 'selectionToken']);
  assert.doesNotMatch(JSON.stringify(picked), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const selected = await facade.command(command('select_workspace', {
    selectionToken: (picked as { selectionToken: string }).selectionToken,
  }));
  assert.equal((selected as { workspaceId: string }).workspaceId.startsWith('workspace:'), true);
  assert.equal((selected as { acceptedRevision: number }).acceptedRevision, 1);
  assert.equal(internals.length, 1);
  assert.equal(internals[0].kind, 'register_workspace');
  if (internals[0].kind === 'register_workspace') assert.equal(internals[0].absolutePath, root);

  await assert.rejects(() => facade.command(command('select_workspace', {
    selectionToken: (picked as { selectionToken: string }).selectionToken,
  })), /expired or already used/);
});

test('temporary workspace creation stays behind main authority and returns only a durable workspace id', async () => {
  const internals: DesktopInternalRequest[] = [];
  const backend = fakeBackend(async (request) => {
    internals.push(request);
    assert.equal(request.kind, 'register_workspace');
    return {
      workspaceId: request.kind === 'register_workspace' ? request.workspaceId : 'workspace:unexpected',
      acceptedRevision: 1,
    };
  });
  const facade = privilegedFacade(backend, {
    createTemporaryWorkspace: async () => '/private/app-data/temporary-workspaces/workspace-1',
  });

  const result = await facade.command(command('create_temporary_workspace', {}));

  assert.equal('workspaceId' in result && result.workspaceId.startsWith('workspace:'), true);
  assert.equal('acceptedRevision' in result && result.acceptedRevision, 1);
  assert.equal(JSON.stringify(result).includes('/private/app-data'), false);
  assert.equal(internals[0]?.kind, 'register_workspace');
  if (internals[0]?.kind === 'register_workspace') {
    assert.equal(internals[0].absolutePath, '/private/app-data/temporary-workspaces/workspace-1');
    assert.equal(internals[0].displayName, 'Temporary workspace');
  }
});

test('workspace input attachment keeps selected paths behind privileged authority', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-input-attachment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const selectedPath = join(root, 'brief.md');
  await writeFile(selectedPath, '# Brief');
  const internals: DesktopInternalRequest[] = [];
  const facade = privilegedFacade(fakeBackend(async (request) => {
    internals.push(request);
    if (request.kind !== 'attach_user_files') throw new Error(`unexpected internal request ${request.kind}`);
    return { acceptedRevision: 2, artifactIds: ['artifact:user:brief'] };
  }), {
    chooseWorkspaceFiles: async () => [selectedPath],
  });

  const result = await facade.command(command('attach_workspace_files', {
    workspaceId: 'workspace:one', taskId: 'task:one',
  }, 1));

  assert.deepEqual(result, { acceptedRevision: 2, artifactIds: ['artifact:user:brief'] });
  assert.equal(JSON.stringify(result).includes(root), false);
  assert.equal(internals[0]?.kind, 'attach_user_files');
  if (internals[0]?.kind === 'attach_user_files') {
    assert.deepEqual(internals[0].selectedPaths, [selectedPath]);
    assert.equal(internals[0].expectedRevision, 1);
  }
});

type ConnectRequest = DesktopInternalRequestFor<'connect_official_client'>;

/** A utility stand-in serving `connections` and the provider setup, connecting an official client as `connect`. */
function connectionBackend(
  connections: ReadResults['connection_status']['connections'],
  connect: (request: ConnectRequest) => DesktopInternalResults['connect_official_client'] =
    ({ providerId }) => ({ connectionId: 'connection:cli', providerId, connected: true }),
) {
  const internals: DesktopInternalRequest[] = [];
  const backend: PrivilegedUtilityFacade = {
    command: async () => { throw new Error('unexpected utility command'); },
    read: async (request) => {
      if (request.read === 'connection_status') return { revision: 1, connections, targets: [], subscriptionAccounts: [] } as never;
      if (request.read === 'provider_setup') return { revision: 4, methods: [], termsDisclosures: [] } as never;
      throw new Error(`unexpected read ${request.read}`);
    },
    internal: async <K extends DesktopInternalKind>(
      request: DesktopInternalRequestFor<K>,
    ): Promise<DesktopInternalResults[K]> => {
      internals.push(request);
      if (request.kind !== 'connect_official_client') throw new Error(`unexpected internal request ${request.kind}`);
      return connect(request as ConnectRequest) as DesktopInternalResults[K];
    },
    subscribe: () => () => {},
  };
  return { backend, internals };
}

const CLIENT_CONNECTION: ReadResults['connection_status']['connections'][number] = {
  connectionId: 'connection:cli', revision: 2, providerId: 'openai', method: 'official_client', modes: [],
  label: 'OpenAI Codex client', accountName: 'owner@example.com', status: 'connected', billing: 'subscription',
  checkedAt: null,
};

test('provider onboarding launches only through privileged authority; a browser account then waits for sign-in',
  async () => {
    const launched: Array<{ providerId: string; method: string }> = [];
    const { backend, internals } = connectionBackend([]);
    const facade = privilegedFacade(backend, {
      beginProviderOnboarding: async (providerId, method) => { launched.push({ providerId, method }); },
    });

    assert.deepEqual(await facade.command(command('begin_connection', {
      providerId: 'openai', method: 'browser',
    }, 4)), { status: 'blocked', detail: 'Sign in on the page that opened, then choose Check for new accounts.' });
    assert.deepEqual(launched, [{ providerId: 'openai', method: 'browser' }]);
    assert.deepEqual(internals, [], 'nothing is connected before the account signs in');
    await assert.rejects(() => facade.command(command('begin_connection', {
      providerId: 'openai', method: 'browser',
    }, 3)), /provider setup revision conflict/);
    assert.equal(launched.length, 1);
  });

test('an official client is chosen only by the privileged main process, and connected as the account it reports',
  async () => {
    const { backend, internals } = connectionBackend([CLIENT_CONNECTION]);
    let chosen: string | undefined = '/Applications/Codex.app/Contents/Resources/codex';
    const facade = privilegedFacade(backend, {
      beginProviderOnboarding: async () => {},
      chooseOfficialClient: async () => chosen,
    });

    assert.deepEqual(await facade.command(command('begin_connection', {
      providerId: 'openai', method: 'official_client',
    }, 4)), { acceptedRevision: 4, connectionId: 'connection:cli' });
    assert.deepEqual(internals, [{
      kind: 'connect_official_client', providerId: 'openai',
      executable: '/Applications/Codex.app/Contents/Resources/codex',
    }]);
    chosen = undefined;
    assert.deepEqual(await facade.command(command('begin_connection', {
      providerId: 'openai', method: 'official_client',
    }, 4)), { status: 'blocked', detail: 'No official client was chosen.' });
    assert.equal(internals.length, 1);
  });

test('re-choosing a connection\'s official client connects the account it reports, or says why not', async () => {
  let connected = true;
  const { backend, internals } = connectionBackend([CLIENT_CONNECTION], ({ providerId }) => connected
    ? { connectionId: 'connection:cli', providerId, connected }
    : {
      connectionId: 'connection:cli', providerId, connected,
      detail: 'This account bills an API key, not your subscription.',
    });
  const facade = privilegedFacade(backend, {
    chooseOfficialClient: async () => '/opt/homebrew/bin/codex',
  });

  assert.deepEqual(await facade.command(command('configure_official_client_connection', {
    connectionId: 'connection:cli',
  }, 2)), { acceptedRevision: 2 });
  connected = false;
  assert.deepEqual(await facade.command(command('configure_official_client_connection', {
    connectionId: 'connection:cli',
  }, 2)), {
    status: 'failed', operation: 'configure_official_client_connection', retainedRevision: 2,
    detail: 'This account bills an API key, not your subscription.',
  });
  // A stale card chooses nothing.
  await assert.rejects(() => facade.command(command('configure_official_client_connection', {
    connectionId: 'connection:cli',
  }, 1)), /revision conflict/);
  assert.equal(internals.length, 2);
});

test('workspace bridge configuration validates exact connection revision and keeps credentials privileged', async () => {
  const configured: unknown[][] = [];
  const backend: PrivilegedUtilityFacade = {
    command: async () => { throw new Error('unexpected utility command'); },
    read: async (request) => {
      assert.equal(request.read, 'connection_status');
      return {
        revision: 7,
        connections: [{
          connectionId: 'connection:one', revision: 3, providerId: 'openai', method: 'browser', modes: [],
          accountName: 'owner@example.com', status: 'not_connected', billing: 'subscription',
          detail: 'The account has not been checked yet.',
        }],
        targets: [],
      } as never;
    },
    internal: async () => { throw new Error('credentials must be applied by main authority, not renderer IPC'); },
    subscribe: () => () => {},
  };
  const facade = privilegedFacade(backend, {
    configureWorkspaceBridge: async (...args) => {
      configured.push(args);
      return { state: 'running', reachability: 'loopback_only', providerAttachment: 'unverified' };
    },
  });

  assert.deepEqual(await facade.command(command('configure_workspace_bridge', {
    workspaceId: 'workspace:one', connectionId: 'connection:one', enabled: true,
  }, 3)), {
    acceptedRevision: 3, state: 'running', reachability: 'loopback_only', providerAttachment: 'unverified',
  });
  // Whether the account can take the bridge is the utility's one check, made as the bridge is configured.
  assert.deepEqual(configured, [['workspace:one', 'connection:one', true]]);
  await assert.rejects(() => facade.command(command('configure_workspace_bridge', {
    workspaceId: 'workspace:one', connectionId: 'connection:one', enabled: false,
  }, 2)), /revision conflict/);
});

test('worktree commands map opaque renderer identities to privileged lifecycle operations', async () => {
  const internals: DesktopInternalRequest[] = [];
  const backend = fakeBackend(async (request) => {
    internals.push(request);
    if (request.kind === 'create_worktree') return {
      revision: 5,
      worktree: {
        worktreeId: request.worktreeId, workspaceId: request.workspaceId, assignmentId: request.assignmentId,
        rootPath: '/private/app-data/worktrees/opaque', baselineCommit: 'abc123', state: 'active',
        createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:00:00.000Z',
      },
    };
    if (request.kind === 'integrate_worktree') return {
      revision: 6,
      worktree: {
        worktreeId: request.worktreeId, workspaceId: request.workspaceId, assignmentId: 'assignment:one',
        rootPath: '/private/app-data/worktrees/opaque', baselineCommit: 'abc123', resultCommit: request.resultCommit,
        state: 'integrated', createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:01:00.000Z',
      },
    };
    if (request.kind === 'remove_worktree') return {
      revision: 7,
      worktree: {
        worktreeId: request.worktreeId, workspaceId: request.workspaceId, assignmentId: 'assignment:one',
        rootPath: '/private/app-data/worktrees/opaque', baselineCommit: 'abc123', resultCommit: 'def456',
        state: 'removed', createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:02:00.000Z',
      },
    };
    throw new Error(`unexpected internal request ${request.kind}`);
  });
  const facade = privilegedFacade(backend);

  const created = await facade.command(command('create_worktree', {
    workspaceId: 'workspace:one', assignmentId: 'assignment:one', baseline: 'HEAD',
  }, 4));
  assert.equal('worktreeId' in created, true);
  const worktreeId = (created as { worktreeId: string }).worktreeId;
  assert.equal(worktreeId.startsWith('worktree:'), true);
  assert.deepEqual(await facade.command(command('integrate_worktree', {
    workspaceId: 'workspace:one', worktreeId, resultCommit: 'def456',
  }, 5)), { acceptedRevision: 6 });
  assert.deepEqual(await facade.command(command('remove_worktree', {
    workspaceId: 'workspace:one', worktreeId,
  }, 6)), { acceptedRevision: 7 });
  assert.deepEqual(internals.map(({ kind }) => kind), ['create_worktree', 'integrate_worktree', 'remove_worktree']);
  assert.doesNotMatch(JSON.stringify(created), /private|worktrees\/opaque/);
});

test('a refused Remove says first that the copy\'s session is still open, and names no path', async () => {
  const facade = privilegedFacade(fakeBackend(async (request) => {
    assert.equal(request.kind, 'remove_worktree');
    throw new Error('git worktree failed: fatal: \'/private/app-data/worktrees/opaque\' is not a working tree');
  }), { chooseDirectory: async () => undefined, revealFile: async () => {}, openFile: async () => {} });

  assert.deepEqual(await facade.command(command('remove_worktree', {
    workspaceId: 'workspace:one', worktreeId: 'worktree:one',
  }, 6)), {
    status: 'blocked',
    detail: 'The working copy was not removed: its session is still open, or it changed since it was merged.',
  });
});

test('a Remove that finds its copy being merged or removed already says so', async () => {
  for (const [state, detail] of [
    ['integrating', 'The working copy is being merged.'],
    ['removing', 'The working copy is already being removed.'],
  ] as const) {
    const facade = privilegedFacade(fakeBackend(async (request) => {
      assert.equal(request.kind, 'remove_worktree');
      return {
        revision: 7,
        worktree: {
          worktreeId: 'worktree:one', workspaceId: 'workspace:one', assignmentId: 'assignment:one',
          rootPath: '/private/app-data/worktrees/opaque', baselineCommit: 'abc123', state,
          createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:02:00.000Z',
        },
      };
    }), { chooseDirectory: async () => undefined, revealFile: async () => {}, openFile: async () => {} });

    assert.deepEqual(await facade.command(command('remove_worktree', {
      workspaceId: 'workspace:one', worktreeId: 'worktree:one',
    }, 6)), { status: 'blocked', detail });
  }
});

test('privileged jobs read preserves the independent worktree snapshot', async () => {
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'list_jobs');
    return {
      revision: 3,
      jobs: [],
      templates: [],
      worktreeRevision: 7,
      worktrees: [{
        worktreeId: 'worktree:one', workspaceId: 'workspace:one', assignmentId: 'assignment:one',
        rootPath: '/private/app-data/worktrees/opaque', baselineCommit: 'abc123', resultCommit: 'def456',
        state: 'integrated', createdAt: '2026-09-19T00:00:00.000Z', updatedAt: '2026-09-19T00:01:00.000Z',
      }],
    };
  });
  const facade = privilegedFacade(backend);

  const result = await facade.read({
    requestId: 'request:jobs', read: 'jobs', params: { workspaceId: 'workspace:one' },
  });

  assert.equal(result.worktreeRevision, 7);
  assert.deepEqual(result.worktrees, [{
    worktreeId: 'worktree:one', assignmentId: 'assignment:one', baselineCommit: 'abc123',
    resultCommit: 'def456', state: 'integrated',
  }]);
  assert.doesNotMatch(JSON.stringify(result), /private|worktrees\/opaque/);
});

test('disconnect removes the connection before main forgets its bridge secrets, and says so', async () => {
  const order: string[] = [];
  let forget = async () => { order.push('forget'); return 1; };
  const backend: PrivilegedUtilityFacade = {
    command: async (request) => {
      assert.equal(request.command, 'disconnect_connection');
      order.push('remove');
      return { acceptedRevision: 3 } as never;
    },
    // The utility checks the connection and its revision once, where the binding lives.
    read: async () => { throw new Error('main checks no connection of its own before a disconnect'); },
    internal: async () => { throw new Error('a disconnect changes no connection state in main'); },
    subscribe: () => () => {},
  };
  const facade = privilegedFacade(backend, {
    forgetConnectionBridges: () => forget(),
  });

  assert.deepEqual(await facade.command(command('disconnect_connection', { connectionId: 'connection:one' }, 3)),
    { acceptedRevision: 3, cleanupStatus: 'removed' });
  assert.deepEqual(order, ['remove', 'forget']);
  forget = async () => 0;
  assert.equal((await facade.command(command('disconnect_connection', { connectionId: 'connection:one' }, 3)))
    .cleanupStatus, 'not_required');
  forget = async () => { throw new Error('/private/user/bridge cleanup failed'); };
  assert.deepEqual(await facade.command(command('disconnect_connection', { connectionId: 'connection:one' }, 3)), {
    acceptedRevision: 3, cleanupStatus: 'required',
    detail: 'The connection was removed, but its local workspace bridge secrets could not be forgotten.',
  });
});

test('update install rechecks the current coordinator gate after an optimistic renderer snapshot', async () => {
  let state: { state: 'deferred'; version: string; reason: string } | { state: 'ready'; version: string } = {
    state: 'deferred', version: '2.0.0', reason: 'active native turns or local jobs',
  };
  let applyCalls = 0;
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'update_status');
    return state;
  });
  const facade = privilegedFacade(backend, {
    applyUpdate: async () => {
      applyCalls += 1;
      return state.state === 'ready'
        ? { state: 'installing', version: state.version }
        : state;
    },
  });

  const deferred = await facade.read({ requestId: 'request:update:read', read: 'update_status', params: {} });
  assert.equal(deferred.state, 'deferred');
  assert.deepEqual(await facade.command(command('apply_update', {}, deferred.revision)), state);
  assert.equal(applyCalls, 1);

  state = { state: 'ready', version: '2.0.0' };
  const ready = await facade.read({ requestId: 'request:update:ready', read: 'update_status', params: {} });
  assert.deepEqual(await facade.command(command('apply_update', {}, ready.revision)), {
    state: 'installing', version: '2.0.0',
  });
  assert.equal(applyCalls, 2);
  await assert.rejects(() => facade.command(command('apply_update', {}, deferred.revision)), /revision conflict/);
});

test('apply_update is typed unsupported without reading the backend when no updater exists', async () => {
  let updateStatusReads = 0;
  const backend = fakeBackend(async (request) => {
    updateStatusReads += 1;
    assert.equal(request.kind, 'update_status');
    return { state: 'idle' };
  });
  const facade = privilegedFacade(backend, {
    // no applyUpdate: this build cannot install packaged updates
  });

  assert.deepEqual(await facade.command(command('apply_update', {}, 0)), {
    status: 'unsupported',
    operation: 'apply_update',
    detail: 'Packaged application updates are unavailable in this build.',
  });
  assert.equal(updateStatusReads, 0);
});

test('update_status reads disabled without asking the coordinator when no updater exists', async () => {
  const backend = fakeBackend(async () => { throw new Error('an inert updater must not read the coordinator'); });
  const facade = privilegedFacade(backend);

  assert.deepEqual(
    await facade.read({ requestId: 'request:update:disabled', read: 'update_status', params: {} }),
    { state: 'disabled', runningVersion: '0.1.0', revision: 0 },
  );
});

test('update_status names the version running, as the app reports it, with an updater and without', async () => {
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'update_status');
    return { state: 'ready', version: '0.2.0' };
  });
  const authority = { chooseDirectory: async () => undefined, revealFile: async () => {}, openFile: async () => {},
    appVersion: '0.1.0' };
  const inert = privilegedFacade(backend, authority);
  assert.deepEqual(await inert.read({ requestId: 'request:update:inert', read: 'update_status', params: {} }),
    { state: 'disabled', runningVersion: '0.1.0', revision: 0 });
  const updating = privilegedFacade(backend, { ...authority,
    applyUpdate: async () => ({ state: 'installing' as const, version: '0.2.0' }) });
  const ready = await updating.read({ requestId: 'request:update:ready', read: 'update_status', params: {} });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.version, '0.2.0', 'the update\'s version');
  assert.equal(ready.runningVersion, '0.1.0', 'beside the one running');
});

test('apply_update converts an idle authority result into a typed unsupported result', async () => {
  let applyCalls = 0;
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'update_status');
    return { state: 'idle' };
  });
  const facade = privilegedFacade(backend, {
    applyUpdate: async () => {
      applyCalls += 1;
      return { state: 'idle' };
    },
  });

  const status = await facade.read({ requestId: 'request:update:idle', read: 'update_status', params: {} });
  assert.equal(status.state, 'idle');
  assert.deepEqual(await facade.command(command('apply_update', {}, status.revision)), {
    status: 'unsupported',
    operation: 'apply_update',
    detail: 'No downloaded update is ready to install.',
  });
  assert.equal(applyCalls, 1);
});

test('export preview is renderer-safe and execution revalidates a pinned plan', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-export-source-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-export-destination-'));
  t.after(() => Promise.all([
    rm(root, { recursive: true, force: true }),
    rm(destination, { recursive: true, force: true }),
  ]));
  await mkdir(join(root, 'outputs'));
  const source = join(root, 'outputs', 'result.md');
  await writeFile(source, '# result\n');
  let currentRevision = 7;
  const entry = { artifactId: 'artifact:1', relativePath: 'outputs/result.md', revisionHash: sha256('# result\n') };
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'export_plan');
    return {
      workspaceId: 'workspace:1',
      revision: currentRevision,
      files: [{ ...entry, workspaceId: 'workspace:1', workspaceRoot: root, absolutePath: source }],
      manifest: {
        schemaVersion: 1, workspaceId: 'workspace:1', taskIds: ['task:1'], sessionIds: [], artifacts: [entry],
      },
      excludedSensitiveEntries: ['credentials', 'diagnostic content'],
    };
  });
  const facade = privilegedFacade(backend, {
    chooseDirectory: async (purpose) => purpose === 'export_destination' ? destination : undefined,
  });

  const preview = await facade.read({
    requestId: 'request:preview', read: 'export_preview', params: { workspaceId: 'workspace:1' },
  });
  assert.deepEqual(preview.entries, [entry]);
  assert.equal(preview.ordinaryFileCount, 1);
  assert.doesNotMatch(JSON.stringify(preview), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const picked = await facade.command(command('pick_export_destination', {}));
  currentRevision = 8;
  const stale = await facade.command(command('execute_export', {
    previewId: preview.previewId,
    destinationToken: (picked as { destinationToken: string }).destinationToken,
  }, preview.revision));
  assert.deepEqual(stale, { status: 'stale', detail: 'export preview changed; review it again before exporting' });
  assert.deepEqual(await readDirectory(destination), []);

  const freshPreview = await facade.read({
    requestId: 'request:preview:2', read: 'export_preview', params: { workspaceId: 'workspace:1' },
  });
  const freshDestination = await facade.command(command('pick_export_destination', {}));
  const result = await facade.command(command('execute_export', {
    previewId: freshPreview.previewId,
    destinationToken: (freshDestination as { destinationToken: string }).destinationToken,
  }, freshPreview.revision));
  assert.equal(result.status, 'completed');
  assert.equal((await readFile(join(destination, result.exportDirectoryName, 'files', 'outputs', 'result.md'), 'utf8')), '# result\n');
  const manifest = JSON.parse(await readFile(join(destination, result.exportDirectoryName, 'manifest.json'), 'utf8'));
  assert.equal(manifest.workspaceId, 'workspace:1');
  assert.equal(JSON.stringify(manifest).includes(root), false);
});

test("an export takes the app folder's name off a task's files, so they are not hidden in the copy", async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-export-app-folder-'));
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-export-app-folder-destination-'));
  t.after(() => Promise.all([root, destination].map((path) => rm(path, { recursive: true, force: true }))));
  const relativePath = '.native-ai/tasks/2026-10-17-aaaaaaaa/notes.md';
  await mkdir(join(root, '.native-ai/tasks/2026-10-17-aaaaaaaa'), { recursive: true });
  await writeFile(join(root, relativePath), 'notes');
  const entry = { artifactId: 'artifact:1', relativePath, revisionHash: sha256('notes') };
  const facade = privilegedFacade(fakeBackend(async () => ({
    workspaceId: 'workspace:1', revision: 1,
    files: [{ ...entry, workspaceId: 'workspace:1', workspaceRoot: root, absolutePath: join(root, relativePath) }],
    manifest: { schemaVersion: 1, workspaceId: 'workspace:1', taskIds: [], sessionIds: [], artifacts: [entry] },
    excludedSensitiveEntries: [],
  })), {
    chooseDirectory: async () => destination, revealFile: async () => {}, openFile: async () => {},
  });
  const preview = await facade.read({
    requestId: 'request:preview', read: 'export_preview', params: { workspaceId: 'workspace:1' },
  });
  const picked = await facade.command(command('pick_export_destination', {})) as { destinationToken: string };
  const result = await facade.command(command('execute_export', {
    previewId: preview.previewId, destinationToken: picked.destinationToken,
  }, preview.revision));
  assert.equal(result.status, 'completed');
  const exported = join(destination, result.status === 'completed' ? result.exportDirectoryName : '', 'files');
  assert.equal(await readFile(join(exported, 'tasks', '2026-10-17-aaaaaaaa', 'notes.md'), 'utf8'), 'notes');
  assert.deepEqual(await readDirectory(exported), ['tasks']);
});

test('support export is opt-in, preview-pinned, and includes only user-selected redacted diagnostics', async (t) => {
  const destination = await mkdtemp(join(tmpdir(), 'native-ai-support-destination-'));
  t.after(() => rm(destination, { recursive: true, force: true }));
  let revision = 7;
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'diagnostics_snapshot');
    return {
      revision,
      entries: [
        { level: 'info', event: 'startup', at: '2026-09-19T00:00:00.000Z', fields: { safe: true } },
        { level: 'error', event: 'dispatch_failed', at: '2026-09-19T00:01:00.000Z', fields: { path: '[REDACTED]' } },
      ],
    };
  });
  const facade = privilegedFacade(backend, {
    chooseDirectory: async (purpose) => purpose === 'export_destination' ? destination : undefined,
    revealFile: async () => {}, openFile: async () => {},
  });
  const stalePreview = await facade.read({
    requestId: 'request:support-preview-stale', read: 'diagnostics_preview', params: {},
  });
  const staleDestination = await facade.command(command('pick_export_destination', {}));
  revision = 8;
  assert.deepEqual(await facade.command(command('execute_support_export', {
    previewId: stalePreview.previewId,
    destinationToken: staleDestination.destinationToken,
    includedEntryIds: stalePreview.entries.map(({ entryId }) => entryId),
  }, stalePreview.revision)), {
    status: 'stale', detail: 'diagnostics changed; review them again before exporting',
  });

  const preview = await facade.read({ requestId: 'request:support-preview', read: 'diagnostics_preview', params: {} });
  assert.equal(preview.writeStatus, 'healthy');
  assert.equal('writeError' in preview, false);
  const picked = await facade.command(command('pick_export_destination', {}));
  const result = await facade.command(command('execute_support_export', {
    previewId: preview.previewId,
    destinationToken: picked.destinationToken,
    includedEntryIds: [preview.entries[1]!.entryId],
  }, preview.revision));
  assert.equal(result.status, 'completed');
  if (result.status !== 'completed') return;
  const exported = await readFile(join(destination, result.exportDirectoryName, 'diagnostics.jsonl'), 'utf8');
  assert.doesNotMatch(exported, /startup/);
  assert.match(exported, /dispatch_failed/);
  assert.match(exported, /\[REDACTED\]/);
  const manifest = JSON.parse(await readFile(join(destination, result.exportDirectoryName, 'manifest.json'), 'utf8'));
  assert.equal(manifest.kind, 'redacted_support_export');
  assert.equal(manifest.diagnosticEntryCount, 1);
});

test('diagnostics preview surfaces a failed write status and propagates the write error', async () => {
  const backend = fakeBackend(async (request) => {
    assert.equal(request.kind, 'diagnostics_snapshot');
    return {
      revision: 4,
      writeError: 'diagnostics log is read-only',
      entries: [{ level: 'info', event: 'startup', at: '2026-09-19T00:00:00.000Z', fields: { safe: true } }],
    };
  });
  const facade = privilegedFacade(backend);

  const preview = await facade.read({
    requestId: 'request:diagnostics-failed', read: 'diagnostics_preview', params: {},
  });
  assert.equal(preview.writeStatus, 'failed');
  assert.equal(preview.writeError, 'diagnostics log is read-only');
});
