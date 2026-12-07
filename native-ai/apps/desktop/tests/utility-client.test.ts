import assert from 'node:assert/strict';
import test from 'node:test';

import type { UtilityProcess } from 'electron';
import { DesktopInternalRequest } from '../main/coordinator/internal-contracts.ts';
import { createUtilityServiceFacade } from '../main/ipc/utility-client.ts';
import { validateUtilityRequest, validateUtilityResponse } from '../main/ipc/utility-protocol.ts';
import { MAX_IPC_MESSAGE_BYTES } from '../shared/schema.ts';

class FakeUtilityProcess {
  readonly sent: Array<{ id: number }> = [];
  private readonly listeners = new Map<string, Array<(value?: unknown) => void>>();

  on(event: string, listener: (value: unknown) => void): this {
    this.add(event, listener);
    return this;
  }

  once(event: string, listener: () => void): this {
    this.add(event, listener);
    return this;
  }

  postMessage(value: { id: number }): void {
    this.sent.push(value);
  }

  respond(value: unknown): void {
    this.emit('message', value);
  }

  emit(event: string, value?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value);
  }

  private add(event: string, listener: (value?: unknown) => void): void {
    const current = this.listeners.get(event) ?? [];
    current.push(listener);
    this.listeners.set(event, current);
  }
}

test('utility responses resolve only the matching concurrent request id', async () => {
  const child = new FakeUtilityProcess();
  const facade = createUtilityServiceFacade(child as unknown as UtilityProcess);
  const first = facade.internal({ kind: 'update_status' });
  const second = facade.internal({ kind: 'update_status' });
  assert.deepEqual(child.sent.map(({ id }) => id), [1, 2]);

  child.respond({ id: 2, ok: true, value: { state: 'ready', version: 'second' } });
  child.respond({ id: 1, ok: true, value: { state: 'ready', version: 'first' } });
  assert.deepEqual(await Promise.all([first, second]), [
    { state: 'ready', version: 'first' },
    { state: 'ready', version: 'second' },
  ]);

  const third = facade.internal({ kind: 'update_status' });
  child.respond({ id: 999, ok: true, value: { state: 'ready', version: 'foreign' } });
  child.respond({ id: 3, ok: true, value: { state: 'idle' } });
  assert.deepEqual(await third, { state: 'idle' });
});

test('utility request validation rejects unvalidated envelopes before service dispatch', () => {
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'command', extra: true,
    value: { requestId: 'request:one', command: 'pause_task', expectedRevision: 1, payload: { taskId: 'task:one' } },
  }), /\.extra is not recognized/);
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'read',
    value: { requestId: 'request:one', read: 'bootstrap', params: { injected: true } },
  }), /\.injected is not recognized/);
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'internal', value: { kind: 'update_status', extra: true },
  }), /\.extra is not recognized/);
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'internal',
    value: { kind: 'register_workspace', workspaceId: 'workspace:one', absolutePath: '/tmp',
      displayName: 'One', expectedRevision: '1' },
  }), /expectedRevision/);
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'internal',
    value: { kind: 'restore_workspace_bridges', configs: [{
      workspaceId: 'workspace:one', connectionId: 'connection:one', bearerToken: 't'.repeat(32),
      pathSecret: 's'.repeat(32), injected: true,
    }] },
  }), /\.injected is not recognized/);
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'internal', value: {
      kind: 'start_job_template', workspaceId: 'workspace:one', templateId: 'template:one', jobId: 'job:one',
      args: ['ok', 42],
    },
  }), /args/);
});

test('main-process-only commands and reads never reach the coordinator utility', () => {
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'command',
    value: { requestId: 'request:one', command: 'pick_workspace', expectedRevision: 0, payload: {} },
  }), /command is handled by the desktop main process: pick_workspace/);
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'read', value: { requestId: 'request:one', read: 'remote_control', params: {} },
  }), /read is handled by the desktop main process: remote_control/);
  assert.throws(() => validateUtilityRequest({
    id: 1, kind: 'read', value: { requestId: 'request:one', read: 'keep_awake', params: {} },
  }), /read is handled by the desktop main process: keep_awake/, 'only main holds the power-save blocker');
  assert.equal(validateUtilityRequest({
    id: 1, kind: 'read', value: { requestId: 'request:one', read: 'quit_impact', params: {} },
  }).kind, 'read');
});

test('internal utility values name the exact failing path in the shared wording', () => {
  const internal = (value: Record<string, unknown>) => () => validateUtilityRequest({ id: 1, kind: 'internal', value });
  const workspace = { kind: 'register_workspace', workspaceId: 'workspace:one', absolutePath: '/tmp', displayName: 'One' };
  const job = { kind: 'start_job_template', workspaceId: 'workspace:one', templateId: 'template:one', jobId: 'job:one' };
  const template = { kind: 'create_job_template', workspaceId: 'workspace:one', templateId: 'template:one', label: 'Echo',
    executable: '/bin/echo', executableSha256: 'a'.repeat(64), fixedArgs: [], allowUserArgs: false };
  const bridge = {
    workspaceId: 'workspace:one', connectionId: 'connection:one',
    bearerToken: 't'.repeat(32), pathSecret: 's'.repeat(32),
  };
  const files = { kind: 'attach_user_files', workspaceId: 'workspace:one', taskId: 'task:one', expectedRevision: 1 };
  for (const [value, message] of [
    [{ ...workspace, expectedRevision: -1 }, /internal request\.expectedRevision must be an integer of at least 0$/],
    [{ ...workspace, absolutePath: ' ', expectedRevision: 1 }, /internal request\.absolutePath must be a non-empty string$/],
    [{ ...job, args: ['ok', 42] }, /internal request\.args\[1\] must be a string$/],
    [{ ...template, timeoutMs: 0 }, /internal request\.timeoutMs must be an integer of at least 1$/],
    [{ ...files, selectedPaths: ['/a', ''] }, /internal request\.selectedPaths\[1\] must be a non-empty string$/],
    [{ ...files, selectedPaths: Array.from({ length: 33 }, (_, index) => `/f${index}`) },
      /internal request\.selectedPaths must have at most 32 entries$/],
    [{ kind: 'connect_official_client', providerId: 'openai', executable: 7 },
      /internal request\.executable must be a non-empty string$/],
    [{ kind: 'restore_workspace_bridges', configs: [{ ...bridge, injected: 1 }] }, /internal request\.configs\[0\]\.injected is not recognized$/],
    [{ ...workspace, expectedRevision: 1, injected: true }, /internal request\.injected is not recognized$/],
    [{ ...template, executableSha256: 'abc' }, /internal request\.executableSha256 must be a SHA-256 hex digest$/],
    [{ kind: 'restore_workspace_bridges', configs: Array.from({ length: 129 }, () => bridge) },
      /internal request\.configs must have at most 128 entries$/],
    [{ kind: 'restore_workspace_bridges', configs: [{ ...bridge, pathSecret: 'secret' }] },
      /internal request\.configs\[0\]\.pathSecret must be 32 to 512 of: letters, digits, _ and -$/],
    [{ kind: 'configure_workspace_bridge', ...bridge, connectionId: '../connection', enabled: true },
      /internal request\.connectionId must be a durable identifier$/],
    [{ kind: 'configure_workspace_bridge', ...bridge, bearerToken: 'token', enabled: true },
      /internal request\.bearerToken must be 32 to 512 of: letters, digits, _ and -$/],
  ] as const) assert.throws(internal(value), message);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: {
      workspaceId: 'workspace:one', connectionId: 'connection:one', state: 'paused',
      reachability: 'loopback_only', providerAttachment: 'unverified',
    } },
    { kind: 'internal', operation: 'configure_workspace_bridge' },
  ), /configure_workspace_bridge result\.state must be one of: running, stopped$/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: { revision: 1, entries: [{ level: 'info', event: 'e', at: 'soon' }] } },
    { kind: 'internal', operation: 'diagnostics_snapshot' },
  ), /diagnostics_snapshot result\.entries\[0\]\.at must be a timestamp$/);
});

test('every internal request keeps the renderer-sized bound', () => {
  assert.throws(() => validateUtilityRequest({
    id: 2, kind: 'internal', value: { kind: 'connect_official_client', providerId: 'x'.repeat(MAX_IPC_MESSAGE_BYTES),
      executable: '/usr/local/bin/codex' },
  }), /exceeds the IPC message limit/);
});

test('the largest value each internal request schema admits fits the IPC bound', () => {
  // A durable id at its 128-character limit, a bridge secret at its 512, a path at Linux's PATH_MAX, and a long job
  // argument.
  const id = (index: number) => `id:${String(index).padStart(125, '0')}`;
  const secret = (index: number) => String(index).padStart(512, 's');
  const path = (length: number) => (index: number) => `/${String(index).padStart(length - 1, 'p')}`;
  const longest: Record<string, { item: (index: number) => unknown; rest: Record<string, unknown> }> = {
    'attach_user_files.selectedPaths': {
      item: path(4096), rest: { workspaceId: id(0), taskId: id(1), expectedRevision: 1 },
    },
    'restore_workspace_bridges.configs': {
      item: (index) => ({
        workspaceId: id(index), connectionId: id(index), bearerToken: secret(index), pathSecret: secret(index),
      }),
      rest: {},
    },
    'create_job_template.fixedArgs': {
      item: path(1024), rest: { workspaceId: id(0), templateId: id(1), label: 'Build', executable: path(1024)(0),
        executableSha256: 'a'.repeat(64), allowUserArgs: true, timeoutMs: 1 },
    },
    'start_job_template.args': {
      item: path(1024), rest: { workspaceId: id(0), templateId: id(1), jobId: id(2) },
    },
    'mark_artifacts_unavailable.artifactIds': { item: id, rest: { workspaceId: id(0) } },
  };
  type Field = { literal?: string; pipe?: Array<{ type: string; requirement?: unknown }> };
  const { options } = DesktopInternalRequest as unknown as { options: Array<{ entries: Record<string, Field> }> };
  const lists = options.flatMap(({ entries }) => Object.entries(entries).flatMap(([field, schema]) => {
    const max = schema.pipe?.find(({ type }) => type === 'max_length')?.requirement;
    return schema.pipe?.some(({ type }) => type === 'array') ? [{ kind: entries.kind!.literal!, field, max }] : [];
  }));
  assert.deepEqual(lists.map(({ kind, field }) => `${kind}.${field}`).sort(), Object.keys(longest).sort());
  for (const { kind, field, max } of lists) {
    const { item, rest } = longest[`${kind}.${field}`]!;
    const value = { kind, ...rest, [field]: Array.from({ length: max as number }, (_, index) => item(index)) };
    assert.doesNotThrow(() => validateUtilityRequest({ id: 1, kind: 'internal', value }), `${kind}.${field}`);
  }
  assert.throws(() => validateUtilityRequest({ id: 1, kind: 'internal', value: {
    kind: 'mark_artifacts_unavailable', workspaceId: id(0), artifactIds: [`${id(0)}x`],
  } }), /internal request\.artifactIds\[0\]/, 'an artifact id is a durable id, at most 128 characters');
});

test('an export or deletion plan whose file names a revision hash other than a bare SHA-256 digest is refused', () => {
  const file = {
    workspaceId: 'workspace:one', artifactId: 'artifact:one', relativePath: 'a.md', workspaceRoot: '/tmp',
    absolutePath: '/tmp/a.md', revisionHash: 'a'.repeat(64),
  };
  const exportPlan = (files: unknown[]) => ({
    workspaceId: 'workspace:one', revision: 1, files, excludedSensitiveEntries: [],
    manifest: { schemaVersion: 1, workspaceId: 'workspace:one', taskIds: [], sessionIds: [], artifacts: [] },
  });
  const deletionPlan = (generatedFiles: unknown[]) => ({
    workspaceId: 'workspace:one', revision: 1, generatedFiles,
    applicationRecords: { fingerprint: 'f', counts: {}, blockers: [] },
  });
  for (const [operation, plan, path] of [
    ['export_plan', exportPlan, 'files'], ['deletion_plan', deletionPlan, 'generatedFiles'],
  ] as const) {
    assert.doesNotThrow(() => validateUtilityResponse(
      { id: 1, ok: true, value: plan([file]) }, { kind: 'internal', operation },
    ));
    for (const revisionHash of [`sha256:${'a'.repeat(64)}`, 'A'.repeat(64), 'a'.repeat(63)]) {
      assert.throws(() => validateUtilityResponse(
        { id: 1, ok: true, value: plan([{ ...file, revisionHash }]) }, { kind: 'internal', operation },
      ), new RegExp(`${operation} result\\.${path}\\[0\\]\\.revisionHash must be a SHA-256 hex digest$`));
    }
  }
});

test('utility response validation rejects malformed nested and scalar result values', () => {
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: {} },
    { kind: 'command', operation: 'add_instruction' },
  ), /acceptedRevision/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: {
      revision: 1, workspaceId: 'workspace:one', tree: { roots: [] }, artifacts: [{
        artifactId: {}, relativePath: 'result.md', readiness: 'ready', revision: 1,
        provenance: 'native_write',
      }],
    } },
    { kind: 'read', operation: 'files' },
  ), /artifactId/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: {
      revision: 1, workspaceId: 'workspace:one', tree: { roots: [] }, artifacts: [{
        artifactId: 'artifact:one', relativePath: 'result.md', readiness: 'ready', revision: 1,
        provenance: 'native_write', absolutePath: '/private/result.md',
      }],
    } },
    { kind: 'read', operation: 'files' },
  ), /^SchemaError: files result\.artifacts\[0\]\.absolutePath is not recognized$/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: { processed: '1', pending: 0, nextWakeAt: null } },
    { kind: 'internal', operation: 'run_until_idle' },
  ), /processed/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: { state: 'invented', version: '1.2.3' } },
    { kind: 'internal', operation: 'update_status' },
  ), /state/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: {
      workspaceId: 'workspace:one', artifactId: 'artifact:one', workspaceRoot: '/tmp',
      absolutePath: '/tmp/a', relativePath: 'a', worktreeId: { injected: true },
    } },
    { kind: 'internal', operation: 'resolve_artifact' },
  ), /worktreeId/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: { state: 'idle', version: 'must-not-exist' } },
    { kind: 'internal', operation: 'update_status' },
  ), /version/);
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: { state: 'ready', version: '1.2.3', reason: 'must-not-exist' } },
    { kind: 'internal', operation: 'update_status' },
  ), /reason/);
});

test('utility client rejects malformed or operation-mismatched result envelopes', async () => {
  const child = new FakeUtilityProcess();
  const facade = createUtilityServiceFacade(child as unknown as UtilityProcess);
  const extra = facade.internal({ kind: 'update_status' });
  child.respond({ id: 1, ok: true, value: { state: 'idle', leakedPath: '/private/workspace' } });
  await assert.rejects(extra, /\.leakedPath is not recognized/);

  const inherited = facade.internal({ kind: 'update_status' });
  const value = Object.create({ inherited: true }) as { state: string };
  value.state = 'idle';
  child.respond({ id: 2, ok: true, value });
  await assert.rejects(inherited, /plain objects/);

  const failure = facade.internal({ kind: 'update_status' });
  child.respond({ id: 3, ok: false, error: 'failed', value: { state: 'idle' } });
  await assert.rejects(failure, /\.value is not recognized/);

  const refused = facade.internal({ kind: 'update_status' });
  child.respond({ id: 4, ok: false, error: 'coordinator refused' });
  await assert.rejects(refused, /coordinator refused/);
});

test('refresh_subscription_resource accepts the declared unknown result without an accepted revision', () => {
  const unknown = { status: 'unknown', detail: 'observation impact is undeclared', retainedRevision: 3 };
  const expected = { kind: 'command', operation: 'refresh_subscription_resource' } as const;
  assert.doesNotThrow(() => validateUtilityResponse({ id: 1, ok: true, value: unknown }, expected));
  assert.throws(() => validateUtilityResponse(
    { id: 1, ok: true, value: { status: 'unknown', detail: unknown.detail } }, expected,
  ), /refresh_subscription_resource result\.retainedRevision is required$/);
});

test('utility responses carry verbose job output and retained diagnostics beyond the renderer IPC limit', () => {
  const job = {
    version: 1, jobId: 'job:verbose', workspaceId: 'workspace:one', ownerInstanceId: 'instance:one',
    executable: '/bin/sh', args: [], cwd: '/tmp', state: 'succeeded', timeoutMs: 1_000,
    maxOutputBytesPerStream: 1024 * 1024, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:01.000Z',
    exitCode: 0, stdout: 'x'.repeat(1024 * 1024), stderr: 'y'.repeat(1024 * 1024),
    stdoutTruncated: true, stderrTruncated: true,
  };
  const waited = { kind: 'internal', operation: 'wait_job' } as const;
  assert.doesNotThrow(() => validateUtilityResponse({ id: 1, ok: true, value: { revision: 1, job } }, waited));
  const entries = Array.from({ length: 8_000 }, (_, index) => ({
    level: 'info', event: 'coordinator_event', at: '2026-01-01T00:00:00.000Z', fields: { index, detail: 'z'.repeat(1_000) },
  }));
  assert.doesNotThrow(() => validateUtilityResponse(
    { id: 1, ok: true, value: { revision: 1, entries } },
    { kind: 'internal', operation: 'diagnostics_snapshot' },
  ));
  // Retained diagnostics span up to 8 MiB of short JSONL lines: far more than 10k entries.
  const shortEntries = Array.from({ length: 60_000 }, () => ({
    level: 'info', event: 'coordinator_event', at: '2026-01-01T00:00:00.000Z', fields: {},
  }));
  assert.doesNotThrow(() => validateUtilityResponse(
    { id: 1, ok: true, value: { revision: 1, entries: shortEntries } },
    { kind: 'internal', operation: 'diagnostics_snapshot' },
  ));
});

test('a failed coordinator bootstrap or exited utility process marks the runtime unavailable instead of hanging', async () => {
  const bootstrapFailed = new FakeUtilityProcess();
  const failedFacade = createUtilityServiceFacade(bootstrapFailed as unknown as UtilityProcess);
  assert.equal(failedFacade.unavailable(), undefined);
  const pending = failedFacade.read({ requestId: 'quit-impact:one', read: 'quit_impact', params: {} });
  bootstrapFailed.respond({ kind: 'runtime_unavailable', detail: 'workspace bridge bootstrap failed' });
  bootstrapFailed.respond({ id: 1, ok: false, error: 'workspace bridge bootstrap failed' });
  await assert.rejects(pending, /workspace bridge bootstrap failed/);
  assert.equal(failedFacade.unavailable(), 'workspace bridge bootstrap failed');
  await assert.rejects(failedFacade.internal({ kind: 'shutdown_jobs' }), /workspace bridge bootstrap failed/);
  assert.equal(bootstrapFailed.sent.length, 1, 'requests to an unavailable runtime fail locally');

  const exited = new FakeUtilityProcess();
  const exitedFacade = createUtilityServiceFacade(exited as unknown as UtilityProcess);
  const inFlight = exitedFacade.internal({ kind: 'update_status' });
  exited.emit('exit');
  await assert.rejects(inFlight, /coordinator utility process exited/);
  assert.equal(exitedFacade.unavailable(), 'coordinator utility process exited');
  await assert.rejects(exitedFacade.internal({ kind: 'update_status' }), /coordinator utility process exited/);
  assert.equal(exited.sent.length, 1, 'a request after exit must reject instead of waiting forever');
});
