import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_IPC_MESSAGE_BYTES,
  validateCommandEnvelope,
  validateEventEnvelope,
  validateReadEnvelope,
} from '../shared/schema.ts';
import type {
  AnyCommandEnvelope,
  AnyReadEnvelope,
  CommandEnvelope,
  CommandName,
  CommandResults,
  DesktopEventEnvelope,
} from '../shared/contracts.ts';
import { MODEL_NOTES_LIMITS, ModelNotes, ModelNotesRefresh, parse } from '@native-ai/shared';

import { createDesktopIpcReceiver } from '../main/ipc/receiver.ts';
import { validateUtilityResponse } from '../main/ipc/utility-protocol.ts';
import { createNativeAIBridge, installNativeAIBridge } from '../preload/api.ts';
import { TEST_ROOTS } from './canonical-fixtures.ts';

const command = (): unknown => ({
  requestId: 'request:create-task:1',
  command: 'create_task',
  expectedRevision: 4,
  payload: {
    workspaceId: 'workspace:1',
    goal: 'Determine what changed.',
    agentFolder: '.',
  },
});

const sender = {
  frameUrl: 'app://native-ai/index.html',
  isMainFrame: true,
  webContentsId: 7,
};

test('receiver validates an authorized command before invoking the service', async () => {
  const commands: AnyCommandEnvelope[] = [];
  const receiver = createDesktopIpcReceiver({
    command: async <K extends CommandName>(request: CommandEnvelope<K>): Promise<CommandResults[K]> => {
      commands.push(request);
      return { acceptedRevision: request.expectedRevision + 1 } as CommandResults[K];
    },
    read: async () => { throw new Error('read must not be invoked'); },
  }, { appOrigin: 'app://native-ai', webContentsId: 7 }, TEST_ROOTS);

  assert.deepEqual(await receiver.handleCommand(sender, command()), { acceptedRevision: 5 });
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command, 'create_task');
});

test('task creation accepts canonical constraints and rejects malformed pins', () => {
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:create-task:pinned', command: 'create_task', expectedRevision: 4,
    payload: {
      workspaceId: 'workspace:1', goal: 'Determine what changed.', agentFolder: '.',
      constraints: {
        pinProviders: ['openai'], pinSurfaces: ['work'], pinModels: ['gpt-5.6'], pinEfforts: ['high'],
        pinSessionIds: ['session:exact'],
        requiredOps: ['create', 'submit', 'collect'],
      },
    },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:create-task:data-scope', command: 'create_task', expectedRevision: 4,
    payload: {
      workspaceId: 'workspace:1', goal: 'Determine what changed.', agentFolder: '.',
      constraints: { requiredDataScopes: [{ scope: 'project-files' }] },
    },
  }), /requiredDataScopes is not recognized/);
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:create-task:bad-pin', command: 'create_task', expectedRevision: 4,
    payload: {
      workspaceId: 'workspace:1', goal: 'Determine what changed.', agentFolder: '.',
      constraints: { pinEfforts: ['high'], requiredOps: ['invented-operation'] },
    },
  }), /requiredOps/);
});

test('connection and workspace-participation commands carry only durable identities', () => {
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:configure-cli', command: 'configure_official_client_connection', expectedRevision: 1,
    payload: { connectionId: 'connection:cli' },
  }));
  for (const method of ['browser', 'official_client']) {
    assert.doesNotThrow(() => validateCommandEnvelope({
      requestId: 'request:connect', command: 'begin_connection', expectedRevision: 0,
      payload: { providerId: 'openai', method },
    }));
  }
  // The method is one of the binding's own values; no second vocabulary names it.
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:connect-old', command: 'begin_connection', expectedRevision: 0,
    payload: { providerId: 'openai', method: 'browser-extension' },
  }), /\.method must be one of: browser, official_client/);
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:participation', command: 'set_workspace_participation', expectedRevision: 3,
    payload: { workspaceId: 'workspace:1', accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'account' }] },
  }));
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:detect', command: 'connect_detected_accounts', expectedRevision: 2, payload: {},
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:detect-path', command: 'connect_detected_accounts', expectedRevision: 2,
    payload: { executable: '/usr/local/bin/claude' },
  }), /\.executable is not recognized/);
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:configure', command: 'configure_browser_connection', expectedRevision: 2,
    payload: { connectionId: 'connection:one' },
  }), /unsupported command/);
  // A connection is named by its account binding's id alone.
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:check-account', command: 'check_connection', expectedRevision: 2,
    payload: { connectionId: 'connection:one' },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:check-account-twice', command: 'check_connection', expectedRevision: 2,
    payload: { connectionId: 'connection:one', accountBindingId: 'connection:one' },
  }), /\.accountBindingId is not recognized/);
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:connect-secret', command: 'begin_connection', expectedRevision: 0,
    payload: { providerId: 'openai', method: 'browser', pairingSecret: 'must-not-cross-ipc' },
  }), /\.pairingSecret is not recognized/);
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:configure-secret', command: 'configure_official_client_connection', expectedRevision: 2,
    payload: { connectionId: 'connection:one', configurationPath: '/tmp/binding.json', pairingSecret: 'secret' },
  }), /\.configurationPath is not recognized/);
});

test('workspace authority IPC reads by workspace id, and no command grants a data source or repeats an artifact', () => {
  assert.doesNotThrow(() => validateReadEnvelope({
    requestId: 'request:authority', read: 'workspace_authority', params: { workspaceId: 'workspace:one' },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:data-grant', command: 'set_data_grant', expectedRevision: 2,
    payload: {
      workspaceId: 'workspace:one', targetId: 'surface:work#high', bindingId: 'data-binding:one',
      source: 'drive', account: 'drive-account',
      scopes: ['documents'], operations: ['read'], enabled: true,
    },
  }), /command/, 'no command grants a data source');
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:replace-dup-artifact', command: 'replace_session', expectedRevision: 2,
    payload: {
      taskId: 'task:1', sessionId: 'session:1', text: 'Replace with the reviewed drafts.',
      artifactIds: ['artifact:one', 'artifact:one'],
    },
  }), /payload\.artifactIds must not repeat a value$/);
});

test('desktop schema names the exact failing path in the shared wording', () => {
  const replace = { taskId: 'task:1', sessionId: 'session:1', text: 'Replace it.', artifactIds: ['artifact:one'] };
  const replaceSession = (payload: Record<string, unknown>, expectedRevision: unknown = 2) => () =>
    validateCommandEnvelope({ requestId: 'request:replace', command: 'replace_session', expectedRevision, payload });
  const baseline = (value: string) => () => validateCommandEnvelope({
    requestId: 'request:worktree', command: 'create_worktree', expectedRevision: 2,
    payload: { workspaceId: 'workspace:one', assignmentId: 'assignment:one', baseline: value },
  });
  assert.throws(replaceSession(replace, -1),
    /SchemaError: command\.expectedRevision must be an integer of at least 0$/);
  assert.throws(baseline(' '), /\.baseline must be a non-empty string of at most 512 characters$/);
  assert.throws(replaceSession({ ...replace, artifactIds: ['artifact:one', ''] }),
    /\.artifactIds\[1\] must be a non-empty string of at most 512 characters$/);
  assert.throws(replaceSession({ ...replace, artifactIds: Array.from({ length: 65 }, (_, index) => `a${index}`) }),
    /\.artifactIds must have at most 64 entries$/);
  assert.throws(replaceSession({ ...replace, injected: true }),
    /SchemaError: command\.payload\.injected is not recognized$/);
});

test('policy save requires an explicit affected-turn cancellation decision', () => {
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:save-policy', command: 'save_policy', expectedRevision: 2,
    payload: {
      policyJson: '{"schema_version":1}', 
      cancelAffectedActiveTurns: false,
    },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:save-policy-missing-choice', command: 'save_policy', expectedRevision: 2,
    payload: { policyJson: '{"schema_version":1}' },
  }), /cancelAffectedActiveTurns/);
});

test('update control exposes no feed URL or process authority to the renderer', () => {
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:update', command: 'apply_update', expectedRevision: 3, payload: {},
  }));
  assert.doesNotThrow(() => validateReadEnvelope({
    requestId: 'request:update:status', read: 'update_status', params: {},
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:update:bad', command: 'apply_update', expectedRevision: 3,
    payload: { feedUrl: 'https://attacker.example/update' },
  }), /\.feedUrl is not recognized/);
});

test('receiver denies untrusted frames, malformed payloads, and oversized messages before service code', async () => {
  let calls = 0;
  const receiver = createDesktopIpcReceiver({
    command: async () => { calls++; throw new Error('command must not be invoked'); },
    read: async () => { calls++; throw new Error('read must not be invoked'); },
  }, { appOrigin: 'app://native-ai', webContentsId: 7 }, TEST_ROOTS);

  await assert.rejects(
    receiver.handleCommand({ ...sender, frameUrl: 'https://attacker.example/' }, command()),
    /untrusted IPC sender/,
  );
  await assert.rejects(receiver.handleCommand({ ...sender, isMainFrame: false }, command()), /main frame/);
  await assert.rejects(
    receiver.handleCommand({ ...sender, webContentsId: 8 }, command()),
    /webContents identity/,
  );
  await assert.rejects(
    receiver.handleCommand(sender, {
      ...(command() as object),
      payload: { workspaceId: 'workspace:1', goal: 'y', agentFolder: '.', injected: true },
    }),
    /\.injected is not recognized/,
  );
  await assert.rejects(
    receiver.handleCommand(sender, {
      ...(command() as object),
      payload: { workspaceId: 'workspace:1', goal: 'x'.repeat(MAX_IPC_MESSAGE_BYTES) },
    }),
    /message exceeds/,
  );
  assert.equal(calls, 0);
});

test('receiver redacts privileged paths and secret values from service failures', async () => {
  const receiver = createDesktopIpcReceiver({
    command: async () => { throw new Error('open /private/user/project/secret.txt failed; token=abc123'); },
    read: async () => { throw new Error('read C:\\Users\\person\\private.txt failed; password=hunter2'); },
  }, { appOrigin: 'app://native-ai', webContentsId: 7 }, TEST_ROOTS);

  await assert.rejects(receiver.handleCommand(sender, command()), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /\/private\/user|secret\.txt|abc123/);
    assert.match(error.message, /\[private path\]/);
    return true;
  });
  await assert.rejects(receiver.handleRead(sender, {
    requestId: 'request:read:redacted', read: 'bootstrap', params: {},
  }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /C:\\Users|private\.txt|hunter2/);
    return true;
  });

  // A bare file:// host authority (no embedded path slashes) is only stripped by the
  // dedicated file:// branch; the filesystem-path regex cannot catch it.
  const fileUrlReceiver = createDesktopIpcReceiver({
    command: async () => { throw new Error('load failed for file://server-name here; token=zzz'); },
    read: async () => { throw new Error('read must not be invoked'); },
  }, { appOrigin: 'app://native-ai', webContentsId: 7 }, TEST_ROOTS);
  await assert.rejects(fileUrlReceiver.handleCommand(sender, command()), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message, /file:\/\//);
    assert.doesNotMatch(error.message, /server-name/);
    assert.match(error.message, /\[private path\]/);
    return true;
  });
});

test('receiver names the home and data folders it was given in a failure, and shows no part of the path', async () => {
  const roots = {
    home: '/Users/John Smith', userData: '/Users/John Smith/Library/Application Support/Native AI Coordinator',
  };
  const receiver = createDesktopIpcReceiver({
    command: async () => {
      throw new Error("ENOENT: no such file or directory, realpath '/Users/John Smith/My Projects/plan'");
    },
    read: async () => {
      throw new Error(`EACCES: permission denied, open '${roots.userData}/native-bridge/host.json'`);
    },
  }, { appOrigin: 'app://native-ai', webContentsId: 7 }, roots);

  await assert.rejects(receiver.handleCommand(sender, command()),
    { message: "ENOENT: no such file or directory, realpath '[home]/…'" });
  await assert.rejects(receiver.handleRead(sender, { requestId: 'request:read:roots', read: 'bootstrap', params: {} }),
    { message: "EACCES: permission denied, open '[user-data]/…'" });
});

test('schemas require durable identifiers, nonnegative expected revisions, and known operations', () => {
  assert.throws(() => validateCommandEnvelope({ ...(command() as object), requestId: '../escape' }), /requestId/);
  assert.throws(() => validateCommandEnvelope({ ...(command() as object), expectedRevision: -1 }), /expectedRevision/);
  assert.throws(() => validateCommandEnvelope({ ...(command() as object), command: 'run_sql' }), /unsupported command/);
  assert.throws(
    () => validateReadEnvelope({ requestId: 'request:1', read: 'session', params: { sessionId: '' } }),
    /sessionId/,
  );
});

test('session input requires an explicit ask or queue mode', () => {
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:session-input:ask', command: 'send_session_input', expectedRevision: 3,
    payload: {
      taskId: 'task:1', sessionId: 'session:1', content: 'What evidence supports this?',
      mode: 'ask', expectedSessionRevision: 7,
    },
  }));
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:session-input:queue', command: 'send_session_input', expectedRevision: 3,
    payload: {
      taskId: 'task:1', sessionId: 'session:1', content: 'Use the corrected constraint.',
      mode: 'queue', expectedSessionRevision: 7,
    },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:session-input:ambiguous', command: 'send_session_input', expectedRevision: 3,
    payload: {
      taskId: 'task:1', sessionId: 'session:1', content: 'Maybe redirect.',
      expectedSessionRevision: 7,
    },
  }), /mode/);
  const withPayload = (payload: Record<string, unknown>) => () => validateCommandEnvelope({
    requestId: 'request:session-input:invalid', command: 'send_session_input', expectedRevision: 3,
    payload: {
      taskId: 'task:1', sessionId: 'session:1', content: 'x', mode: 'queue', expectedSessionRevision: 7, ...payload,
    },
  });
  assert.throws(withPayload({ text: 'The content field carries the text.' }), /payload\.text is not recognized/);
  assert.throws(withPayload({ mode: 'queue_next_turn' }), /payload\.mode must be one of: ask, queue$/m);
});

test('job events are content-free wake-ups carrying only the durable job identity', () => {
  assert.doesNotThrow(() => validateEventEnvelope({
    event: 'job_changed', cursor: 1, payload: { jobId: 'job:1' },
  }));
  // A lifecycle status must not travel on the event; the truth comes from the read it provokes.
  assert.throws(() => validateEventEnvelope({
    event: 'job_changed', cursor: 1, payload: { jobId: 'job:1', status: 'running' },
  }), /\.status is not recognized/);
});

test('desktop event cursors are durable nonnegative change positions', () => {
  assert.doesNotThrow(() => validateEventEnvelope({
    event: 'state_changed', cursor: 19,
    payload: { scope: 'task', entityId: 'task:1' },
  }));
  assert.throws(() => validateEventEnvelope({
    event: 'state_changed', cursor: -1,
    payload: { scope: 'task', entityId: 'task:1' },
  }), /cursor/);
  // The cursor is the sole change position on an envelope; a stray revision field is rejected.
  assert.throws(() => validateEventEnvelope({
    event: 'state_changed', revision: 4, cursor: 19,
    payload: { scope: 'task', entityId: 'task:1' },
  }), /\.revision is not recognized/);
});

test('preload exposes only a frozen command/read/subscribe API and validates events', async () => {
  const invocations: Array<{ channel: string; value: unknown }> = [];
  let eventListener: ((value: unknown) => void) | undefined;
  const api = createNativeAIBridge({
    invoke: async (channel, value) => {
      invocations.push({ channel, value });
      return { revision: 3 };
    },
    on: (channel, listener) => {
      assert.equal(channel, 'native-ai:event');
      eventListener = listener;
      return () => { eventListener = undefined; };
    },
  });

  assert.deepEqual(Object.keys(api).sort(), ['command', 'read', 'subscribe']);
  assert.equal(Object.isFrozen(api), true);
  await api.command(validateCommandEnvelope(command()));
  await api.read(validateReadEnvelope({ requestId: 'request:read:1', read: 'bootstrap', params: {} }));
  assert.deepEqual(invocations.map(({ channel }) => channel), ['native-ai:command', 'native-ai:read']);

  // command/read re-validate fail-closed before crossing IPC: a malformed envelope must reject
  // and never reach transport.invoke.
  const invocationsBeforeMalformed = invocations.length;
  await assert.rejects(
    api.command({ requestId: 'request:bad', command: 'run_sql', expectedRevision: 0, payload: {} } as never),
    /unsupported command/,
  );
  await assert.rejects(
    api.read({ requestId: 'request:bad-read', read: 'run_sql', params: {} } as never),
    /unsupported read/,
  );
  assert.equal(invocations.length, invocationsBeforeMalformed);

  const received: DesktopEventEnvelope[] = [];
  const unsubscribe = api.subscribe('job_changed', (event) => received.push(event));
  eventListener?.(validateEventEnvelope({
    event: 'job_changed',
    cursor: 9,
    payload: { jobId: 'job:1' },
  }));
  eventListener?.({ event: 'job_changed', cursor: -1, payload: { jobId: 'job:1' } });
  assert.equal(received.length, 1);
  unsubscribe();

  const exposed: Array<{ key: string; value: unknown }> = [];
  installNativeAIBridge({ exposeInMainWorld: (key, value) => exposed.push({ key, value }) }, api);
  assert.deepEqual(exposed, [{ key: 'nativeAI', value: api }]);
});

test('read envelopes accept IDs rather than renderer-provided filesystem paths', () => {
  const request: AnyReadEnvelope = validateReadEnvelope({
    requestId: 'request:files:1',
    read: 'files',
    params: { workspaceId: 'workspace:1' },
  });
  assert.deepEqual(request.params, { workspaceId: 'workspace:1' });
  assert.throws(
    () => validateReadEnvelope({
      requestId: 'request:files:2',
      read: 'files',
      params: { workspaceId: 'workspace:1', path: '/etc/passwd' },
    }),
    /\.path is not recognized/,
  );
});

test('activity history pagination is bounded and cursor based', () => {
  assert.doesNotThrow(() => validateReadEnvelope({
    requestId: 'request:activity:1', read: 'activity',
    params: { taskId: 'task:1', before: 'event:older', limit: 50 },
  }));
  assert.throws(() => validateReadEnvelope({
    requestId: 'request:activity:2', read: 'activity', params: { taskId: 'task:1', limit: 101 },
  }), /limit/);
});

test('workspace transfer IPC carries only durable IDs and a bounded relative destination', () => {
  assert.doesNotThrow(() => validateReadEnvelope({
    requestId: 'request:transfer-preview', read: 'workspace_transfer_preview', params: {
      sourceArtifactId: 'artifact:source', destinationTaskId: 'task:destination',
      destinationRelativePath: 'working/transfers/reviewed.md',
    },
  }));
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:transfer', command: 'execute_workspace_transfer', expectedRevision: 4,
    payload: { previewToken: 'workspace-transfer-preview:one' },
  }));
  assert.throws(() => validateReadEnvelope({
    requestId: 'request:transfer-preview-bad', read: 'workspace_transfer_preview', params: {
      sourceArtifactId: 'artifact:source', destinationTaskId: 'task:destination',
      destinationRelativePath: `working/${'x'.repeat(600)}`,
    },
  }), /destinationRelativePath/);
});

test('job commands accept only an executable ID and structured args, never a renderer path or environment', () => {
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:job:1', command: 'start_job', expectedRevision: 0,
    payload: { workspaceId: 'workspace:1', executableId: 'approved-tool', args: ['--check'] },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:job:2', command: 'start_job', expectedRevision: 0,
    payload: {
      workspaceId: 'workspace:1', executableId: 'approved-tool', args: [],
      executable: '/bin/sh', env: { TOKEN: 'secret' },
    },
  }), /\.executable is not recognized/);
});

test('workspace bridge and worktree IPC expose only opaque identities and explicit revisions', () => {
  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:bridge', command: 'configure_workspace_bridge', expectedRevision: 3,
    payload: { workspaceId: 'workspace:1', connectionId: 'connection:1', enabled: true },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:bridge-secret', command: 'configure_workspace_bridge', expectedRevision: 3,
    payload: {
      workspaceId: 'workspace:1', connectionId: 'connection:1', enabled: true,
      bearerToken: 'renderer-must-not-supply-secrets',
    },
  }), /\.bearerToken is not recognized/);

  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:worktree', command: 'create_worktree', expectedRevision: 5,
    payload: { workspaceId: 'workspace:1', assignmentId: 'assignment:1', baseline: 'abc123' },
  }));
  assert.throws(() => validateCommandEnvelope({
    requestId: 'request:worktree-path', command: 'create_worktree', expectedRevision: 5,
    payload: {
      workspaceId: 'workspace:1', assignmentId: 'assignment:1', baseline: 'abc123',
      worktreePath: '/private/path',
    },
  }), /\.worktreePath is not recognized/);
});

test('a model notes document at its size limit, with its last refresh\'s sources at theirs, fits one IPC message',
  () => {
  // Three-byte characters are the worst case: JSON leaves them unescaped, so each costs three UTF-8 bytes.
  const notes: ModelNotes = { version: 3, plannerInstructions: '', plans: {}, modes: [], vendors: [], models: [] };
  const wide = '界'.repeat(MODEL_NOTES_LIMITS.fact);
  const size = 2 * (MODEL_NOTES_LIMITS.fact + 20) + 200;
  for (let index = 0; JSON.stringify(notes).length + size < MODEL_NOTES_LIMITS.documentChars; index++) {
    notes.models.push({
      providerId: 'provider', modelId: `model-${index}`, strengths: wide, weaknesses: wide,
      updatedAt: '2026-09-23T00:00:00.000Z', locked: false, origin: 'user',
    });
  }
  notes.plannerInstructions = '界'.repeat(Math.min(MODEL_NOTES_LIMITS.instructions,
    MODEL_NOTES_LIMITS.documentChars - JSON.stringify(notes).length));
  const notesJson = JSON.stringify(parse(ModelNotes, notes, 'model notes'));
  assert.ok(notesJson.length > MODEL_NOTES_LIMITS.documentChars - size);
  const source =
    { providerId: '界'.repeat(50), modelId: 'model', fact: 'strengths', url: `https://example.com/${'x'.repeat(200)}` };
  const sources = Array.from({ length: Math.floor(MODEL_NOTES_LIMITS.sourceBytes /
    Buffer.byteLength(`${JSON.stringify(source)},`)) }, () => source);
  const refresh = { taskId: 'task:refresh', startedAt: '2026-09-23T00:00:00.000Z', state: 'applied', appliedRevision: 1,
    finishedAt: '2026-09-23T00:01:00.000Z', sources };
  assert.doesNotThrow(() => parse(ModelNotesRefresh, refresh, 'refresh'), 'sources at their limit');

  assert.doesNotThrow(() => validateCommandEnvelope({
    requestId: 'request:save-notes', command: 'save_model_notes', expectedRevision: 1, payload: { notesJson },
  }));
  assert.doesNotThrow(() => validateUtilityResponse({ id: 1, ok: true, value: { revision: 1, notes, refresh } },
    { kind: 'read', operation: 'model_notes' }));
  assert.doesNotThrow(() => validateUtilityResponse({ id: 1, ok: true, value: {
    revision: 1, notes,
    refresh: { taskId: 'task:refresh', startedAt: '2026-09-23T00:00:00.000Z', state: 'failed', detail: '界'.repeat(2000),
      finishedAt: '2026-09-23T00:01:00.000Z' },
  } }, { kind: 'read', operation: 'model_notes' }));
});
