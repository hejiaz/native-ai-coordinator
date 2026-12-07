import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CoordinatorDatabase, LocalDiagnostics } from '@native-ai/coordinator';
import {
  bindingIdOf, catalogTargetId, parse, type AccountBindingRecord, type AccountObservationRecord,
} from '@native-ai/shared';
import { createDefaultPolicy } from '@native-ai/policy';
import { createDesktopCoordinatorRuntime, stateChangeOfEvent } from '../main/coordinator/service.ts';
import { refreshPlanForEvent } from '../renderer/controller/event-refresh-model.ts';
import { READ_RESULTS, type AnyDesktopEventEnvelope, type ReadResults } from '../shared/contracts.ts';
import { validateCommandEnvelope } from '../shared/schema.ts';
import { taskAuthority, testProviders } from './canonical-fixtures.ts';
import { createBlockingTemplate } from './job-test-support.ts';

test('desktop utility facade opens the real coordinator database and serves bootstrap reads', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-runtime-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  assert.deepEqual(await runtime.facade.read({
    requestId: 'request-1', read: 'bootstrap', params: {},
  }), { revision: 0, workspaces: [], tasks: [], sessions: [] });
  assert.deepEqual(await runtime.facade.read({
    requestId: 'request-2', read: 'policy', params: {},
  }), { revision: 1, policyJson: JSON.stringify(createDefaultPolicy(), null, 2) });

  const diagnostics = await runtime.internal({ kind: 'diagnostics_snapshot' });
  assert.equal('entries' in diagnostics, true);
  if ('entries' in diagnostics) {
    assert.equal(diagnostics.writeError, undefined);
    assert.deepEqual(diagnostics.entries.map(({ event }) => event), ['runtime_started']);
    assert.equal(JSON.stringify(diagnostics).includes(userDataDir), false);
  }
});

test('utility-side failures recorded through the shared diagnostics log reach the diagnostics snapshot', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-shared-diagnostics-'));
  const diagnostics = new LocalDiagnostics({ directory: join(userDataDir, 'diagnostics') });
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { diagnostics });
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  await diagnostics.append({
    level: 'warn', event: 'utility_failure', at: new Date().toISOString(),
    fields: { detail: 'closed unexpectedly' },
  });

  const snapshot = await runtime.internal({ kind: 'diagnostics_snapshot' });
  assert.ok('entries' in snapshot);
  assert.deepEqual(snapshot.entries.map(({ event }) => event), ['runtime_started', 'utility_failure']);
});

test('policy preview uses strict JSON and rejects duplicate keys before validation or persistence', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-policy-json-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  await assert.rejects(() => runtime.facade.read({
    requestId: 'request:policy-duplicate', read: 'policy_preview',
    params: { policyJson: '{"schema_version":1,"schema_version":1}' },
  }), /duplicate object key/);
  const retained = await runtime.facade.read({ requestId: 'request:policy', read: 'policy', params: {} });
  assert.equal(retained.revision, 1);
  assert.doesNotThrow(() => JSON.parse(retained.policyJson));
});

test('a policy saves by its JSON and the revision it was read at, however long after its preview; a stale one is refused',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-policy-save-'));
    let now = 1_000;
    const runtime = await createDesktopCoordinatorRuntime(userDataDir, {
      fakeProviderEnabled: true,
      tokenClock: () => now,
    });
    t.after(() => runtime.close());
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const policy = await runtime.facade.read({
      requestId: 'request:policy-save:policy', read: 'policy', params: {},
    }) as ReadResults['policy'];
    const preview = await runtime.facade.read({
      requestId: 'request:policy-save:preview', read: 'policy_preview',
      params: { policyJson: policy.policyJson },
    }) as ReadResults['policy_preview'];
    assert.equal('previewToken' in preview, false, 'a preview is information, not a pass to save');
    // The owner left the draft for an hour before saving it (2026-12-02).
    now += 60 * 60 * 1_000;
    const saved = await runtime.facade.command({
      requestId: 'request:policy-save:save', command: 'save_policy', expectedRevision: preview.revision,
      payload: { policyJson: policy.policyJson, cancelAffectedActiveTurns: false },
    });
    assert.ok('acceptedRevision' in saved);
    await assert.rejects(() => runtime.facade.command({
      requestId: 'request:policy-save:stale', command: 'save_policy', expectedRevision: preview.revision,
      payload: { policyJson: policy.policyJson, cancelAffectedActiveTurns: false },
    }), /revision/);
  });

test('a workspace is registered at the real directory its path names; a relative path or a file is refused',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-register-'));
    const parent = await mkdtemp(join(tmpdir(), 'native-ai-desktop-register-workspace-'));
    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    let running = true;
    t.after(() => running ? runtime.close() : undefined);
    t.after(() => Promise.all([
      rm(userDataDir, { recursive: true, force: true }), rm(parent, { recursive: true, force: true }),
    ]));
    await mkdir(join(parent, 'real'));
    await symlink(join(parent, 'real'), join(parent, 'link'));
    await writeFile(join(parent, 'file'), 'not a folder');
    const register = (absolutePath: string, expectedRevision = 0) => runtime.internal({
      kind: 'register_workspace', workspaceId: 'workspace:one', absolutePath, displayName: 'Workspace',
      expectedRevision,
    });
    await assert.rejects(register('relative/folder'), { message: 'workspace path must be absolute' });
    await assert.rejects(register(join(parent, 'file')), { message: 'workspace path is not a directory' });
    await register(join(parent, 'link'));
    running = false;
    await runtime.close();
    const database = await CoordinatorDatabase.open({ userDataDir });
    t.after(() => database.close());
    assert.equal((await database.readWorkspace('workspace:one'))?.rootPath, await realpath(join(parent, 'real')));
  });

test('a folder that holds the app\'s own data is refused when chosen, saying why, and nothing is registered',
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'native-ai-desktop-register-home-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const userDataDir = join(home, '.config', 'app');
    await mkdir(userDataDir, { recursive: true });
    await mkdir(join(home, 'project'));
    await mkdir(join(home, 'elsewhere'));
    await symlink(home, join(home, 'elsewhere', 'home-link'));
    const runtime = await createDesktopCoordinatorRuntime(userDataDir);
    t.after(() => runtime.close());
    const register = (absolutePath: string, expectedRevision = 0) => runtime.internal({
      kind: 'register_workspace', workspaceId: 'workspace:one', absolutePath, displayName: 'Workspace',
      expectedRevision,
    });
    const refused = { message: 'This folder contains Native AI\'s own data; choose a narrower folder.' };

    for (const folder of [home, join(home, '.config'), userDataDir, join(home, 'elsewhere', 'home-link')]) {
      await assert.rejects(register(folder), refused, folder);
    }
    const bootstrap = await runtime.facade.read({ requestId: 'request:refused', read: 'bootstrap', params: {} });
    assert.deepEqual(bootstrap.workspaces, []);
    assert.equal((await register(join(home, 'project'))).workspaceId, 'workspace:one');
  });

test('a workspace admits only connected accounts', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-connections-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-connections-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:one', absolutePath: workspaceRoot,
    displayName: 'Workspace', expectedRevision: 0,
  });
  const participation = await runtime.facade.read({
    requestId: 'request:participation', read: 'workspace_participation', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_participation'];
  await assert.rejects(() => runtime.facade.command({
    requestId: 'request:set-participation', command: 'set_workspace_participation',
    expectedRevision: participation.revision,
    payload: { workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'account' }] },
  }), /requires a connected provider account: account:one/);
  const updated = await runtime.facade.read({
    requestId: 'request:participation:updated', read: 'workspace_participation', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_participation'];
  assert.deepEqual(updated.accountParticipation, []);
});

test('a desktop command that completes wakes every window to read everything again', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-command-refresh-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-command-refresh-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:one', absolutePath: workspaceRoot,
    displayName: 'Workspace', expectedRevision: 0,
  });
  const events: AnyDesktopEventEnvelope[] = [];
  t.after(runtime.subscribe((event) => events.push(event)));
  const participation = await runtime.facade.read({
    requestId: 'request:participation', read: 'workspace_participation', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_participation'];

  await runtime.facade.command({
    requestId: 'request:set-participation', command: 'set_workspace_participation',
    expectedRevision: participation.revision, payload: { workspaceId: 'workspace:one', accountParticipation: [] },
  });

  // The phone listens only to state changes; a window with a task open reads the whole app, not that task alone.
  assert.deepEqual(events.map((event) => [event.event, refreshPlanForEvent(event, 'task:in-view')]),
    [['state_changed', 'full']]);
});

test('a turn\'s reading of its pool wakes the window in view to read the pools again, not that task alone', () => {
  // A turn that hit the provider's usage limit records its account's pool for every task; the task in view's panel
  // reads the pools from the whole read.
  for (const type of ['subscription_resource_observed', 'subscription_resource_unknown']) {
    const payload = stateChangeOfEvent({ type, taskId: 'task:in-view', detail: 'reading' });
    assert.equal(refreshPlanForEvent({ event: 'state_changed', cursor: 1, payload }, 'task:in-view'), 'full', type);
  }
  // A change of the task itself still reads that task alone.
  const payload = stateChangeOfEvent({ type: 'routing_blocked', taskId: 'task:in-view' });
  assert.equal(refreshPlanForEvent({ event: 'state_changed', cursor: 1, payload }, 'task:in-view'), 'task');
});

test('disconnect removes the account and prevents restoring its workspace participation', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-disconnect-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-disconnect-workspace-'));
  const runtime = await connectedRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:one', absolutePath: workspaceRoot,
    displayName: 'Workspace', expectedRevision: 0,
  });
  const launched = await runtime.facade.read({
    requestId: 'request:connections', read: 'connection_status', params: {},
  }) as ReadResults['connection_status'];
  const connection = launched.connections[0]!;
  assert.deepEqual([connection.status, connection.detail],
    ['not_connected', 'This account cannot be used now: it has not been checked yet.']);
  await runtime.facade.command({
    requestId: 'request:check', command: 'check_connection', expectedRevision: connection.revision,
    payload: { connectionId: connection.connectionId },
  });
  const ready = await runtime.facade.read({
    requestId: 'request:ready', read: 'connection_status', params: {},
  }) as ReadResults['connection_status'];
  assert.equal(ready.connections[0]?.status, 'connected');
  const participation = await runtime.facade.read({
    requestId: 'request:participation', read: 'workspace_participation', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_participation'];
  await runtime.facade.command({
    requestId: 'request:grant', command: 'set_workspace_participation', expectedRevision: participation.revision,
    payload: { workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: OPENAI_BINDING, accountGroupId: 'openai-chat' }] },
  });
  // The one check of a disconnect: a card read before the connection last changed, or a connection that is not
  // saved, removes nothing.
  await assert.rejects(runtime.facade.command({
    requestId: 'request:disconnect-stale', command: 'disconnect_connection', expectedRevision: connection.revision,
    payload: { connectionId: connection.connectionId },
  }), /provider connection revision conflict/);
  await assert.rejects(runtime.facade.command({
    requestId: 'request:disconnect-unknown', command: 'disconnect_connection',
    expectedRevision: ready.connections[0]!.revision, payload: { connectionId: 'account:unsaved' },
  }), /unknown provider connection: account:unsaved/);
  const kept = await runtime.facade.read({
    requestId: 'request:kept', read: 'workspace_participation', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_participation'];
  assert.deepEqual(kept.accountParticipation, [{ accountBindingId: OPENAI_BINDING, accountGroupId: 'openai-chat' }]);
  await runtime.facade.command({
    requestId: 'request:disconnect', command: 'disconnect_connection', expectedRevision: ready.connections[0]!.revision,
    payload: { connectionId: ready.connections[0]!.connectionId },
  });

  const disconnected = await runtime.facade.read({
    requestId: 'request:disconnected', read: 'connection_status', params: {},
  }) as ReadResults['connection_status'];
  assert.deepEqual(disconnected.connections, [], 'a disconnected account is no longer a connection');
  const revoked = await runtime.facade.read({
    requestId: 'request:revoked', read: 'workspace_participation', params: { workspaceId: 'workspace:one' },
  }) as ReadResults['workspace_participation'];
  assert.deepEqual(revoked.accountParticipation, []);
  await assert.rejects(() => runtime.facade.command({
    requestId: 'request:restore-grant', command: 'set_workspace_participation', expectedRevision: revoked.revision,
    payload: { workspaceId: 'workspace:one', accountParticipation: [{ accountBindingId: OPENAI_BINDING, accountGroupId: 'openai-chat' }] },
  }), /requires a connected provider account/);
});

test('desktop utility registers a main-authorized workspace without exposing its path to bootstrap', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-runtime-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }),
    rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const events: AnyDesktopEventEnvelope[] = [];
  const unsubscribe = runtime.subscribe((event) => events.push(event));
  t.after(unsubscribe);

  const registered = await runtime.internal({
    kind: 'register_workspace',
    workspaceId: 'workspace:one',
    absolutePath: workspaceRoot,
    displayName: 'Research Folder',
    expectedRevision: 0,
  });
  assert.equal((registered as { workspaceId: string }).workspaceId, 'workspace:one');
  assert.equal((registered as { acceptedRevision: number }).acceptedRevision > 0, true);

  const bootstrap = await runtime.facade.read({ requestId: 'request:bootstrap', read: 'bootstrap', params: {} });
  assert.deepEqual(bootstrap, {
    revision: (registered as { acceptedRevision: number }).acceptedRevision,
    workspaceId: 'workspace:one',
    workspaces: [{ workspaceId: 'workspace:one', displayName: 'Research Folder' }],
    tasks: [],
    sessions: [],
  });
  assert.equal(JSON.stringify(bootstrap).includes(workspaceRoot), false);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    event: 'state_changed', cursor: events[0]!.cursor,
    payload: { scope: 'bootstrap' },
  });
  assert.ok(events[0]!.cursor > 0);
  await assert.rejects(() => runtime.facade.command({
    requestId: 'request:stale-task', command: 'create_task', expectedRevision: 0,
    payload: { workspaceId: 'workspace:one', goal: 'Must not be created', agentFolder: '.' },
  }), /workspace revision conflict/);
});

test('user-selected workspace files become revision-pinned task inputs and supersede stale work', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-input-runtime-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-input-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }),
    rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:inputs', absolutePath: workspaceRoot,
    displayName: 'Inputs', expectedRevision: 0,
  });
  const bootstrap = await runtime.facade.read({ requestId: 'request:inputs:bootstrap', read: 'bootstrap', params: {} });
  const created = await runtime.facade.command({
    requestId: 'request:inputs:create', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId: 'workspace:inputs', goal: 'Analyze the attached brief.', agentFolder: '.' },
  });
  const selectedPath = join(workspaceRoot, 'brief.md');
  await writeFile(selectedPath, '# Exact brief\n');
  const beforeAttach = await runtime.facade.read({
    requestId: 'request:inputs:before-attach', read: 'task', params: { taskId: created.taskId },
  });

  const attached = await runtime.internal({
    kind: 'attach_user_files', workspaceId: 'workspace:inputs', taskId: created.taskId,
    selectedPaths: [selectedPath], expectedRevision: beforeAttach.revision,
  });

  assert.ok(attached.acceptedRevision > beforeAttach.revision);
  assert.equal(attached.artifactIds.length, 1);
  const task = await runtime.facade.read({ requestId: 'request:inputs:task', read: 'task', params: { taskId: created.taskId } });
  assert.equal(task.revision, 2, 'the task read names the instruction revision its commands are checked against');
  const lastConversationItem = task.conversation.at(-1);
  assert.match(lastConversationItem?.kind === 'user_instruction' ? lastConversationItem.text : '', /brief\.md/);
  const files = await runtime.facade.read({
    requestId: 'request:inputs:files', read: 'files', params: { workspaceId: 'workspace:inputs' },
  });
  // The task's routing records the model profiles it wrote in the app folder beside the files the user chose.
  const chosen = ({ provenance, relativePath }: { provenance: string; relativePath: string }) =>
    provenance === 'user_supplied' && !relativePath.startsWith('.native-ai/');
  const brief = files.artifacts.find(chosen);
  assert.equal(brief?.relativePath, 'brief.md');
  assert.equal(brief?.revisionHash, sha256('# Exact brief\n'));
  assert.deepEqual(files.tree.roots.map(({ rootId, label }) => ({ rootId, label })), [
    { rootId: 'primary', label: 'Workspace' },
  ]);
  assert.ok(files.tree.roots[0]?.entries.some((entry) =>
    entry.relativePath === 'brief.md' && entry.kind === 'file'));
  assert.equal(files.tree.roots[0]?.omissions.skippedSymlinks, 0);

  await assert.rejects(() => runtime.internal({
    kind: 'attach_user_files', workspaceId: 'workspace:inputs', taskId: created.taskId,
    selectedPaths: [selectedPath], expectedRevision: beforeAttach.revision,
  }), /instruction revision conflict/);
  assert.equal((await runtime.facade.read({
    requestId: 'request:inputs:files:after-stale', read: 'files', params: { workspaceId: 'workspace:inputs' },
  })).artifacts.filter(chosen).length, 1);
  // The attached file is a new instruction, which routes the task in the background and writes its memory files in
  // the workspace; the workspace is removed only after that routing settles.
  await runtime.internal({ kind: 'run_until_idle' });
});

test('desktop update application stays deferred while a durable local job may still be active', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-update-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-update-workspace-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }),
    rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:update', absolutePath: workspaceRoot,
    displayName: 'Update workspace', expectedRevision: 0,
  });

  assert.deepEqual(await runtime.internal({ kind: 'stage_update', version: '2.0.0' }), {
    state: 'ready', version: '2.0.0',
  });
  const blocker = await createBlockingTemplate(runtime, 'workspace:update');
  await runtime.internal({
    kind: 'start_job_template', workspaceId: 'workspace:update', templateId: blocker.templateId, args: [],
    jobId: 'job:update-blocker',
  });
  assert.deepEqual(await runtime.internal({ kind: 'update_status' }), {
    state: 'deferred', version: '2.0.0', reason: 'active native turns or local jobs',
  });
  assert.deepEqual(await runtime.internal({ kind: 'begin_update_install', version: '2.0.0' }), {
    state: 'deferred', version: '2.0.0', reason: 'active native turns or local jobs',
  });
  await runtime.internal({ kind: 'shutdown_jobs' });
  assert.deepEqual(await runtime.internal({ kind: 'begin_update_install', version: '2.0.0' }), {
    state: 'installing', version: '2.0.0',
  });
});

test('native-only desktop commands return typed unsupported results', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-runtime-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  assert.deepEqual(await runtime.facade.command({
    requestId: 'request:open', command: 'open_session', expectedRevision: 0, payload: { sessionId: 'session:one' },
  }), {
    status: 'unsupported',
    operation: 'open_session',
    detail: 'The exact native session is unavailable.',
  });
});

test('a check whose account owner cannot answer leaves the connection not connected, saying why', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-connection-check-failure-'));
  let unreachable = false;
  const runtime = await connectedRuntime(userDataDir, (binding) => {
    if (unreachable) throw new Error('The Chrome extension is not connected to the app.');
    return signedIn(binding);
  });
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  let reads = 0;
  const status = async () => (await runtime.facade.read({
    requestId: `request:status:${reads += 1}`, read: 'connection_status', params: {},
  }) as ReadResults['connection_status']).connections[0]!;
  const check = async (expectedRevision: number) => runtime.facade.command({
    requestId: `request:check:${reads += 1}`, command: 'check_connection', expectedRevision,
    payload: { connectionId: OPENAI_BINDING },
  });

  const checked = await check((await status()).revision);
  const connected = await status();
  assert.deepEqual(checked, { acceptedRevision: connected.revision });
  assert.equal(connected.status, 'connected');

  unreachable = true;
  const failed = await check(connected.revision);
  const notConnected = await status();
  const detail = 'This account cannot be used now: its latest check found it unreachable: ' +
    'The Chrome extension is not connected to the app.';
  assert.deepEqual(failed, {
    status: 'failed', operation: 'check_connection', detail, retainedRevision: notConnected.revision,
  });
  assert.deepEqual([notConnected.status, notConnected.detail], ['not_connected', detail]);
  // A check against what the card no longer shows changes nothing.
  await assert.rejects(() => check(connected.revision), /provider connection revision conflict/);
});

test('the connection card lists what a saved account offers, available once its owner answers signed in', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-connection-targets-'));
  const runtime = await connectedRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const status = async (requestId: string) => runtime.facade.read({ requestId, read: 'connection_status', params: {} });
  const availability = (targets: ReadResults['connection_status']['targets']) =>
    [...new Set(targets.map(({ identity, availability, availabilityDetail }) =>
      `${identity.accountBindingId} ${availability} ${availabilityDetail ?? ''}`.trim()))];

  const before = await status('request:before');
  assert.ok(before.targets.length > 0);
  assert.deepEqual(availability(before.targets),
    [`${OPENAI_BINDING} unavailable This account cannot be used now: it has not been checked yet.`]);
  const result = await runtime.facade.command({
    requestId: 'request:check', command: 'check_connection', expectedRevision: before.connections[0]!.revision,
    payload: { connectionId: OPENAI_BINDING },
  });
  assert.ok('acceptedRevision' in result);
  const after = await status('request:after');
  const connection = after.connections.find(({ connectionId }) => connectionId === OPENAI_BINDING)!;
  assert.deepEqual([connection.status, connection.detail, connection.accountName],
    ['connected', undefined, 'owner@example.com']);
  assert.deepEqual(availability(after.targets), [`${OPENAI_BINDING} available`]);
});

// DeepSeek's chat, sent the notes refresh with Search off, refused it for want of web access; its Search mode searches.
test('the connection card says which modes search the web as the provider package declares, apart from which plan',
  async (t) => {
    const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-connection-search-'));
    const runtime = await connectedRuntime(userDataDir, signedIn, { ...OPENAI_IDENTITY, providerId: 'deepseek' });
    t.after(() => runtime.close());
    t.after(() => rm(userDataDir, { recursive: true, force: true }));
    const status = await runtime.facade.read({
      requestId: 'request:status', read: 'connection_status', params: {},
    }) as ReadResults['connection_status'];
    assert.deepEqual([...new Set(status.targets.map(({ identity, plans, searchesWeb }) =>
      `${identity.providerId}/${identity.nativeModeId} plans ${plans} searches ${searchesWeb}`))].sort(),
    ['deepseek/chat plans true searches false', 'deepseek/search plans false searches true']);
  });

test('desktop dispatch approval round-trips its exact revision and action digest', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-dispatch-approval-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-dispatch-workspace-'));
  const at = '2026-09-19T00:00:00.000Z';
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.savePolicy(createDefaultPolicy(), 0, at);
  await database.putWorkspace({
    workspaceId: 'workspace:dispatch', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'Workspace', accountParticipation: [],
  }, at);
  await database.createTask({
    ...taskAuthority(2),
    taskId: 'task:dispatch', workspaceId: 'workspace:dispatch', goal: 'Approve one exact dispatch',
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 2,
    createdAt: at, updatedAt: at,
  }, {
    instructionId: 'instruction:dispatch', taskId: 'task:dispatch', revision: 1,
    text: 'Approve one exact dispatch', createdAt: at,
  }, {
    eventId: 'event:dispatch', taskId: 'task:dispatch', source: 'user', correlationId: 'event:dispatch',
    type: 'instruction', payload: {}, receivedAt: at,
  }, {
    queueItemId: 'queue:dispatch', taskId: 'task:dispatch', kind: 'route', urgency: 1, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
  });
  const task = (await database.readTask('task:dispatch'))!;
  await database.beginRouting({
    routingRunId: 'routing:dispatch', taskId: task.taskId, inputRevision: 1,
    policyRevision: 1, payload: {}, at,
  });
  const confirmation = await database.requireDispatchConfirmation(
    'routing:dispatch', task, {
      actionId: 'action:dispatch', kind: 'create_assignment',
      artifactIds: [], artifactRevisions: {},
      targetId: catalogTargetId('openai/chat/default', 'provider_default'),
      objective: 'Perform the approved action',
    }, at, 'routing:dispatch',
  );
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }),
    rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const approvals = await runtime.facade.read({
    requestId: 'request:dispatch:read', read: 'approvals', params: { taskId: task.taskId },
  });
  assert.deepEqual(approvals.items, [{
    approvalId: confirmation.approvalId, taskId: task.taskId,
    summary: confirmation.summary, decision: 'pending',
    revision: 1, actionDigest: confirmation.actionDigest,
    display: confirmation.display,
  }]);
  // Allow once is the widest choice: the command contract every renderer and phone command crosses refuses wider.
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:dispatch:widen', command: 'decide_approval', expectedRevision: approvals.revision,
    payload: {
      taskId: task.taskId, approvalId: confirmation.approvalId, choice: 'allow_task',
      approvalRevision: confirmation.revision, actionDigest: confirmation.actionDigest,
    },
  }), /choice/);
  const result = await runtime.facade.command({
    requestId: 'request:dispatch:allow-once', command: 'decide_approval', expectedRevision: approvals.revision,
    payload: {
      taskId: task.taskId, approvalId: confirmation.approvalId, choice: 'allow_once',
      approvalRevision: confirmation.revision, actionDigest: confirmation.actionDigest,
    },
  });
  assert.notEqual(result.acceptedRevision, approvals.revision);
  // No clock ends a confirmation, so one proposed long before today's clock is approved. Its route then runs in the
  // background and writes the task's memory files in the workspace, which is removed only after that routing settles.
  await runtime.internal({ kind: 'run_until_idle' });
  // The decided item reads as the pending one did, its decision and revision moved on and nothing added. The read
  // contract the utility boundary applies parses it first, so a field the stored record and the read both carry but
  // the contract refuses fails here and not only in the running app.
  assert.deepEqual(parse(READ_RESULTS.approvals, await runtime.facade.read({
    requestId: 'request:dispatch:decided', read: 'approvals', params: { taskId: task.taskId },
  }), 'approvals').items, [{
    approvalId: confirmation.approvalId, taskId: task.taskId,
    summary: confirmation.summary, decision: 'approved',
    revision: 2, actionDigest: confirmation.actionDigest,
    display: confirmation.display,
  }]);
});

test('deletion planning includes only files proven to be generated by a native session', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-desktop-runtime-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-desktop-workspace-'));
  const at = '2026-09-19T00:00:00.000Z';
  const emptyHash = createHash('sha256').update('').digest('hex');
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.putWorkspace({
    workspaceId: 'workspace:one', rootPath: workspaceRoot, additionalRootPaths: [],
    displayName: 'Workspace', accountParticipation: [],
  }, at);
  await database.createTask({
    ...taskAuthority(1),
    taskId: 'task:one', workspaceId: 'workspace:one', goal: 'Test deletion', instructionRevision: 1,
    policyRevision: 0, state: 'completed', remainingTurnBudget: 0,
    createdAt: at, updatedAt: at,
  }, {
    instructionId: 'instruction:one', taskId: 'task:one', revision: 1, text: 'Test deletion', createdAt: at,
  }, {
    eventId: 'event:one', taskId: 'task:one', source: 'user', correlationId: 'instruction:one',
    type: 'instruction', payload: {}, receivedAt: at,
  }, {
    queueItemId: 'queue:one', taskId: 'task:one', kind: 'route', urgency: 1, availableAt: at,
    leaseOwner: null, leaseExpiresAt: null, state: 'done', payload: {}, createdAt: at, updatedAt: at,
  });
  await database.putArtifact('task:one', {
    artifactId: 'artifact:native', workspaceId: 'workspace:one', relativePath: 'native.txt',
    readiness: 'ready', revisionHash: emptyHash, sourceTimestamp: at, producerAttemptId: 'attempt:native',
    provenance: 'native_write', accessMethod: 'live',
  }, at);
  await database.putArtifact('task:one', {
    artifactId: 'artifact:controller', workspaceId: 'workspace:one', relativePath: 'input.txt',
    readiness: 'ready', revisionHash: emptyHash, sourceTimestamp: at, producerAttemptId: 'attempt:controller',
    provenance: 'controller_authored', accessMethod: 'snapshot',
  }, at);
  await writeFile(join(workspaceRoot, 'native.txt'), '', 'utf8');
  await writeFile(join(workspaceRoot, 'input.txt'), '', 'utf8');
  database.close();

  const runtime = await createDesktopCoordinatorRuntime(userDataDir);
  t.after(() => runtime.close());
  t.after(() => Promise.all([
    rm(userDataDir, { recursive: true, force: true }), rm(workspaceRoot, { recursive: true, force: true }),
  ]));
  const plan = await runtime.internal({ kind: 'deletion_plan', workspaceId: 'workspace:one' });
  assert.equal('generatedFiles' in plan, true);
  if ('generatedFiles' in plan) {
    assert.deepEqual(plan.generatedFiles.map(({ artifactId }) => artifactId), ['artifact:native']);
    const deleted = await runtime.internal({
      kind: 'delete_workspace_records',
      workspaceId: 'workspace:one',
      expectedFingerprint: plan.applicationRecords.fingerprint,
    });
    assert.equal('counts' in deleted && deleted.counts.artifacts, 2);
    assert.deepEqual(await runtime.facade.read({
      requestId: 'request:after-delete', read: 'bootstrap', params: {},
    }), { revision: 0, workspaces: [], tasks: [], sessions: [] });
  }
});

const OPENAI_IDENTITY = {
  method: 'browser', providerId: 'openai', browserProfileId: 'profile-1', accountId: 'owner@example.com',
} as const;
const OPENAI_BINDING = bindingIdOf(OPENAI_IDENTITY);

function signedIn(binding: AccountBindingRecord): AccountObservationRecord {
  return { bindingId: binding.bindingId, observedAt: '2026-09-19T00:01:00.000Z', state: 'signed_in', models: {} };
}

/** A runtime with a browser account, OpenAI's unless `identity` says otherwise, saved and checked by `answer`. */
async function connectedRuntime(
  userDataDir: string,
  answer: (binding: AccountBindingRecord) => AccountObservationRecord = signedIn,
  identity: Omit<typeof OPENAI_IDENTITY, 'providerId'> & { providerId: string } = OPENAI_IDENTITY,
) {
  const database = await CoordinatorDatabase.open({ userDataDir });
  await database.saveAccountBinding({
    ...identity, bindingId: bindingIdOf(identity), createdAt: '2026-09-19T00:00:00.000Z',
  });
  database.close();
  return createDesktopCoordinatorRuntime(userDataDir, {
    providers: testProviders({ accountObserver: { observe: async (binding) => answer(binding) } }),
  });
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}
