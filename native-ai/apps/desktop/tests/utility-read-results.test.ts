import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { validateUtilityResponse } from '../main/ipc/utility-protocol.ts';
import { createDesktopCoordinatorRuntime } from '../main/coordinator/service.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import type { ReadName, ReadParams, ReadResults } from '../shared/contracts.ts';

test('every read the utility serves passes the utility response boundary with real results, and missing required fields are rejected', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-read-boundary-data-'));
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-ai-read-boundary-workspace-'));
  const destinationRoot = await mkdtemp(join(tmpdir(), 'native-ai-read-boundary-destination-'));
  const runtime = await createDesktopCoordinatorRuntime(userDataDir, { fakeProviderEnabled: true });
  t.after(() => runtime.close());
  t.after(() => Promise.all([userDataDir, workspaceRoot, destinationRoot]
    .map((path) => rm(path, { recursive: true, force: true }))));
  const workspaceId = 'workspace:boundary';
  await runtime.internal({
    kind: 'register_workspace', workspaceId, absolutePath: workspaceRoot, displayName: 'Boundary', expectedRevision: 0,
  });
  const read = async <K extends ReadName>(name: K, params: ReadParams[K]): Promise<ReadResults[K]> =>
    await runtime.facade.read({ requestId: `request:${name}`, read: name, params } as never) as ReadResults[K];
  const bootstrap = await read('bootstrap', {});
  const { taskId } = await runtime.facade.command({
    requestId: 'request:create', command: 'create_task', expectedRevision: bootstrap.revision,
    payload: { workspaceId, goal: 'Produce a fake offline result', agentFolder: '.' },
  }) as { taskId: string };
  await runtime.internal({ kind: 'run_until_idle' });
  const task = await read('task', { taskId });
  const artifactId = task.sessions[0]!.assignments[0]!.artifacts[0]!.artifactId;
  const { policyJson } = await read('policy', {});
  await runtime.internal({
    kind: 'register_workspace', workspaceId: 'workspace:destination', absolutePath: destinationRoot,
    displayName: 'Destination', expectedRevision: (await read('bootstrap', {})).revision,
  });
  const destination = await runtime.facade.command({
    requestId: 'request:create-destination', command: 'create_task',
    expectedRevision: (await read('bootstrap', {})).revision,
    payload: { workspaceId: 'workspace:destination', goal: 'Receive a transferred file', agentFolder: '.' },
  }) as { taskId: string };

  // Keyed by every ReadName so a new read cannot be added without deciding how it crosses the boundary;
  // null marks reads that only the privileged main process answers.
  const params: { [K in ReadName]: ReadParams[K] | null } = {
    bootstrap: {},
    task: { taskId },
    files: { workspaceId },
    file_preview: null,
    session: { sessionId: task.sessions[0]!.sessionId },
    activity: { taskId, limit: 1 },
    usage: { taskId },
    subscription_resources: { workspaceId },
    policy: {},
    policy_preview: { policyJson },
    model_notes: {},
    connection_status: {},
    provider_setup: {},
    workspace_participation: { workspaceId },
    workspace_authority: { workspaceId },
    workspace_transfer_preview: {
      sourceArtifactId: artifactId, destinationTaskId: destination.taskId, destinationRelativePath: 'working/copy.txt',
    },
    approvals: { taskId },
    jobs: null,
    export_preview: null,
    diagnostics_preview: null,
    deletion_preview: null,
    quit_impact: {},
    update_status: null,
    keep_awake: null,
    chrome: null,
    detected_accounts: null,
    remote_control: null,
  };
  const rejected: string[] = [];
  for (const [name, value] of Object.entries(params) as Array<[ReadName, ReadParams[ReadName] | null]>) {
    if (value === null) continue;
    const result = await read(name, value as never);
    try {
      validateUtilityResponse({ id: 1, ok: true, value: result }, { kind: 'read', operation: name });
    } catch (error) {
      rejected.push((error as Error).message);
    }
  }
  assert.deepEqual(rejected, []);

  const validateWithout = (operation: ReadName, result: object, field: string) => {
    const value = { ...result } as Record<string, unknown>;
    delete value[field];
    validateUtilityResponse({ id: 1, ok: true, value }, { kind: 'read', operation });
  };
  assert.throws(() => validateWithout('task', task, 'progress'), /task result\.progress is required$/);
  const activity = await read('activity', { taskId, limit: 1 });
  assert.throws(() => validateWithout('activity', activity, 'hasMore'), /activity result\.hasMore is required$/);
  assert.doesNotThrow(() => validateWithout('task', task, 'constraints'));
});

test('a review action pinned to exact artifact revisions passes the utility response boundary', async () => {
  const { api } = createVisualFixture('?fixture=build-review');
  const task = await api.read({ requestId: 'visual-task', read: 'task', params: { taskId: 'task:launch' } });
  assert.ok(task.planning.frontier?.actions.some((action) => (action.inputArtifacts?.length ?? 0) > 0));
  assert.doesNotThrow(() => validateUtilityResponse({ id: 1, ok: true, value: task }, { kind: 'read', operation: 'task' }));
});
