import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import type {
  BridgeGrant,
  BridgeHandlerResult,
  BridgeOperation,
  BridgeOperationPayload,
  BridgeSession,
} from '@native-ai/native-bridge';
import {
  BridgeExtensionReloadError, BridgeExtensionReloadingError, BridgeHostUnreachableError, SocketBridgeClient,
  browserProfileSocketPath, browserProfileSockets, createInstallationKey, encodeNativeMessage, MAX_SEND_TURN_BYTES,
  startNativeMessagingBroker,
} from '@native-ai/native-bridge';
import {
  createWorkerTurnRequest, everyOperation, PENDING_NATIVE_LOCATOR, catalogTargetId, type ReadyFileArtifactRef,
  type ResolvedTarget,
} from '@native-ai/shared';
import {
  createNativeBridgeEndpointComposition, fitsBrowserTurn,
  type NativeBridgeOperationClient,
  type NativeBridgeSurfaceConfig,
} from '../src/providers/browser/native-bridge-adapter.ts';
import type { NativeAdapter, RecordedTurn } from '../src/sdk/adapter.ts';
import {
  AdapterOperationError, NativeAccountUnusableError, NativeSessionBusyError, NativeSessionLostError,
  NativeTurnInputRefusedError, NativeTurnNotCompletedError, NativeTurnNotSentError, formatTurnRequest,
} from '../src/sdk/adapter.ts';
import {
  ANOTHER_ACCOUNT, MAX_TEXT_LENGTH, NO_ACCOUNT, SEND_DEADLINE_MS, SESSION_BUSY, SESSION_TAB_LOST, TURN_NOT_COMPLETED,
  TURN_NOT_SENT,
} from '@native-ai/native-bridge/protocol-contract';
import { publishArtifact } from '@native-ai/workspace';
import { PROVIDER_MANIFEST } from '../src/providers/manifest.ts';
import { trustedCapabilities } from '../src/providers/targets.ts';

// A Unix socket path holds at most 103 bytes on macOS, and its tmpdir() is long: socket folders go under /tmp there.
const socketTmp = process.platform === 'darwin' ? '/tmp' : tmpdir();

const target: ResolvedTarget = {
  targetId: catalogTargetId('openai/chat/account-1/provider-default', 'provider_default'),
  surfaceId: 'openai/chat/account-1/provider-default',
  key: {
    providerId: 'openai', accountBindingId: 'account-binding-1', nativeModeId: 'chat',
    modelId: 'provider_default', effortId: 'provider_default',
  },
};
const grant: BridgeGrant = {
  surfaceKey: target.key,
  providerOrigin: 'https://chatgpt.com', browserProfileId: 'profile-1', accountId: 'native-account-1',
};
const LOCATOR = 'https://chatgpt.com/c/conversation-1';
const MINTED = 'https://chatgpt.com/c/minted-1';
const supported = everyOperation((operation) => ({
  support: ['select_model_effort', 'workspace_read', 'workspace_write'].includes(operation)
    ? 'unsupported'
    : 'supported',
  evidence: 'maintainer_experiment',
}));
const surface: NativeBridgeSurfaceConfig = {
  target, grant, capacityPoolId: 'openai-chat', operations: supported, source: 'maintainer_experiment',
};
/** ChatGPT's chat as the product serves it: on its package's data path, by the operation map that path gives. */
const chatDataPath = PROVIDER_MANIFEST.openai!.surfaces.chat!.dataPath;
const servedChat: NativeBridgeSurfaceConfig = {
  ...surface, dataPath: chatDataPath, source: 'maintainer_experiment',
  operations: trustedCapabilities(PROVIDER_MANIFEST.openai!.browserSurface!, 'chat', chatDataPath),
};

const UNSERVED = { status: 'unknown', operation: 'open', detail: 'no surface serves this target' } as const;

/** The bridge's resolver over these surfaces, each target found by its exact catalog id. */
function composition(client: NativeBridgeOperationClient, surfaces: readonly NativeBridgeSurfaceConfig[] = [surface]) {
  return createNativeBridgeEndpointComposition(async (wanted) =>
    surfaces.find(({ target: served }) => served.targetId === wanted.targetId) ?? UNSERVED, () => client);
}

function workerRequest(objective: string, attemptId = 'attempt-1') {
  return createWorkerTurnRequest({
    agentFolder: '.',
    attemptId,
    taskId: 'task-1',
    assignmentId: 'assignment-1',
    instructionRevision: 1,
    objective,
    instructions: [{ instructionId: 'instruction-1', revision: 1, text: objective,
      createdAt: '2026-11-04T00:00:00.000Z' }],
    taskFolder: '.native-ai/tasks/2026-10-17-0a1b2c3d',
    inputArtifactIds: [],
    inputArtifactRevisions: {},
  });
}

function conversationIdOf(locator: string | undefined): string | null {
  return locator ? locator.slice(locator.lastIndexOf('/') + 1) : null;
}

function discoveryValue(conversationLocator: string | null, overrides: Record<string, unknown> = {}) {
  return {
    profileId: 'fixture-v1', providerOrigin: grant.providerOrigin, accountId: grant.accountId,
    conversationId: conversationIdOf(conversationLocator ?? undefined), conversationLocator,
    observedNativeModeId: 'chat', observedModelId: 'provider_default', observedEffortId: 'provider_default',
    ...overrides,
  };
}

/** The claim the extension keys a coordinator session's tab by. */
function claimFor(sessionId: string): string {
  return `session:${createHash('sha256').update(`coordinator-session\n${sessionId}`).digest('hex').slice(0, 32)}`;
}
const SESSION_ID = 'coordinator-session-1';
const CLAIM = claimFor(SESSION_ID);

const ANCHOR = 'turn-anchor:none';

/**
 * Stands in for the extension: each session claim holds one tab, opened by a create; a pending chat whose claim holds
 * no tab is lost; a session-less discovery reads a spare; and the provider mints `mintOnSend` as the tab's
 * conversation once a turn is sent there.
 */
class FakeBridgeClient implements NativeBridgeOperationClient {
  readonly calls: Array<{ operation: BridgeOperation; payload: BridgeOperationPayload; session: BridgeSession }> = [];
  runningDetail: string | undefined;
  detailState: 'sending' | 'running' | 'unknown' = 'running';
  replyText: string | undefined;
  replyIncomplete = false;
  exportedFile: string | undefined;
  mintOnSend: string | undefined;
  /** Conversation a tab shows without the session naming it: minted by a send, or navigated to by the page. */
  readonly tabConversations = new Map<string, string>();
  readonly claimedTabs = new Map<string, string>();
  readonly closedTabs: string[] = [];
  private nextTab = 8;

  async invoke(
    operation: BridgeOperation,
    payload: BridgeOperationPayload,
    session: BridgeSession = {},
  ): Promise<BridgeHandlerResult> {
    this.calls.push({ operation, payload, session: { ...session } });
    if (operation === 'close_session') return this.close(session.sessionClaim);
    if (operation === 'release_hold') return { status: 'ok', value: { released: true } };
    const creating = operation === 'open_session' && (payload as { mode: string }).mode === 'create';
    const { sessionClaim: claim, conversationLocator } = session;
    if (claim !== undefined && !conversationLocator && !creating && !this.claimedTabs.has(claim)) {
      return { status: 'unknown', detail: SESSION_TAB_LOST };
    }
    const tab = this.tabFor(claim);
    if (operation === 'send_turn' && this.mintOnSend && !conversationLocator) {
      this.tabConversations.set(tab, this.mintOnSend);
    }
    const conversation = conversationLocator ?? this.tabConversations.get(tab);
    const result = this.respond(operation, payload, conversation);
    return result.status === 'ok'
      ? { ...result, session: { browserTargetId: tab, ...(conversation ? { conversationLocator: conversation } : {}) } }
      : result;
  }

  private tabFor(claim: string | undefined): string {
    if (claim === undefined) return 'tab:spare';
    const tab = this.claimedTabs.get(claim) ?? `tab:${this.nextTab++}`;
    this.claimedTabs.set(claim, tab);
    return tab;
  }

  private close(claim: string | undefined): BridgeHandlerResult {
    const tab = claim === undefined ? undefined : this.claimedTabs.get(claim);
    if (tab === undefined) return { status: 'ok', value: { closed: false } };
    this.claimedTabs.delete(claim!);
    this.closedTabs.push(tab);
    return { status: 'ok', value: { closed: true }, session: { browserTargetId: tab } };
  }

  respond(operation: BridgeOperation, payload: BridgeOperationPayload, conversation: string | undefined): BridgeHandlerResult {
    const { attemptId } = payload as { attemptId: string };
    if (operation === 'discover') return { status: 'ok', value: discoveryValue(conversation ?? null) };
    if (operation === 'open_session' || operation === 'reopen') {
      return { status: 'ok', value: {
        conversationId: conversationIdOf(conversation),
        observedNativeModeId: 'chat', observedModelId: 'provider_default', observedEffortId: 'provider_default',
      } };
    }
    if (operation === 'prepare_turn') return { status: 'ok', value: { attemptId, nativeAttemptAnchor: ANCHOR } };
    if (operation === 'send_turn') return { status: 'ok', value: { attemptId } };
    if (operation === 'observe') return this.runningDetail
      ? { status: 'ok', value: { attemptId, state: this.detailState, detail: this.runningDetail } }
      : { status: 'ok', value: { attemptId, state: 'completed', responseId: 'response-1' } };
    if (operation === 'collect') return { status: 'ok', value: {
      attemptId, responseId: 'response-1', text: this.replyText ?? 'Exact native reply.',
      ...(this.exportedFile ? { exportedFile: this.exportedFile } : {}),
      ...(this.replyIncomplete ? { incomplete: true } : {}),
    } };
    return { status: 'unsupported', detail: `${operation} unavailable` };
  }
}

async function resolveAdapter(
  t: TestContext | undefined,
  client: NativeBridgeOperationClient,
  sessionId: string | null = SESSION_ID,
): Promise<NativeAdapter> {
  const resolved = await composition(client).endpointResolver.resolve(target, await resolutionContext(t, sessionId));
  if ('status' in resolved) assert.fail(resolved.detail);
  return resolved;
}

async function releaseSession(
  t: TestContext | undefined,
  client: NativeBridgeOperationClient,
  sessionId: string | null = SESSION_ID,
  releasedTarget = target,
): Promise<void> {
  await composition(client).endpointResolver.releaseSession(releasedTarget, await resolutionContext(t, sessionId));
}

async function resolutionContext(t: TestContext | undefined, sessionId: string | null) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'native-bridge-endpoint-'));
  t?.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  return { workspaceRoot, additionalWorkspaceRoots: [], ...(sessionId ? { sessionId } : {}) };
}

/** A turn as the coordinator's record holds it once sent: its request, state, and what its send recorded. */
function recorded(request: ReturnType<typeof workerRequest>, fields: Partial<RecordedTurn> = {}): RecordedTurn {
  return {
    attemptId: request.attemptId, request, state: { delivery: 'unknown', turn: 'running', artifact: 'not_expected' },
    sendStartedAt: '2026-10-14T00:00:00.000Z', nativeAttemptAnchor: ANCHOR, attemptStartedAtMs: 1, ...fields,
  };
}

test('an adapter keeps no turn: a freshly resolved adapter reads and collects a turn from its record', async (t) => {
  const client = new FakeBridgeClient();
  const request = workerRequest('Answer exactly.');
  const before = await resolveAdapter(t, client);
  const prepared = await before.preflight!(LOCATOR, request);
  const submitted = await before.submit(LOCATOR, recorded(request, { ...prepared, attemptStartedAtMs: undefined }));
  client.calls.length = 0;

  const after = await resolveAdapter(t, client);
  const turn = recorded(request, { attemptStartedAtMs: submitted.attemptStartedAtMs });
  const observed = await after.observe(LOCATOR, turn);
  assert.equal(observed.nativeTurnId, 'response-1', 'the reply the page named is kept by the turn record');
  assert.equal((await after.collect(LOCATOR, { ...turn, nativeTurnId: observed.nativeTurnId })).reply,
    'Exact native reply.');
  const reading = {
    attemptId: 'attempt-1', nativeAttemptAnchor: ANCHOR, textStart: 'Answer exactly.',
    startedAtMs: submitted.attemptStartedAtMs,
  };
  assert.deepEqual(client.calls.map(({ operation, payload }) => [operation, payload]), [
    ['observe', reading], ['collect', { ...reading, responseId: 'response-1' }],
  ], 'each reading carries the record\'s anchor, the start of its request, its start and its reply');
});

test('a submit sends with the anchor its record holds, whichever adapter prepared it, and needs one', async (t) => {
  const client = new FakeBridgeClient();
  const request = workerRequest('Answer exactly.');
  await (await resolveAdapter(t, client)).preflight!(LOCATOR, request);
  client.calls.length = 0;

  const after = await resolveAdapter(t, client);
  await assert.rejects(() => after.submit(LOCATOR, recorded(request, { nativeAttemptAnchor: undefined })),
    /nativeAttemptAnchor/);
  assert.deepEqual(client.calls, [], 'a turn with no recorded anchor sends nothing');
  await after.submit(LOCATOR, recorded(request));
  // The anchor is the page's own unit key, as long as the provider makes it.
  const longAnchor = `turn-anchor:${'k'.repeat(600)}`;
  await after.submit(LOCATOR, recorded(request, { nativeAttemptAnchor: longAnchor }));
  assert.deepEqual(client.calls.map(({ operation, payload }) => [operation, payload]), [
    ['send_turn',
      { attemptId: 'attempt-1', text: formatTurnRequest(request, [], 'browser'), nativeAttemptAnchor: ANCHOR }],
    ['send_turn',
      { attemptId: 'attempt-1', text: formatTurnRequest(request, [], 'browser'), nativeAttemptAnchor: longAnchor }],
  ]);
});

// Told that task.md and plan.md are in the task's folder, Claude's and ChatGPT's chats each name a blocker (seen
// 2026-10-18): the files "were not found", and "The specified plan.md path was not accessible in the working
// container". Each works from instructions given inline.
test('a browser worker turn carries its step alone and points the chat at no task folder', async (t) => {
  const client = new FakeBridgeClient();
  const request = workerRequest('Answer exactly.');
  await (await resolveAdapter(t, client)).submit(LOCATOR, recorded(request));
  const { text } = client.calls.find(({ operation }) => operation === 'send_turn')!.payload as { text: string };
  assert.ok(text.startsWith('Your assigned worker step:\nAnswer exactly.\n\n'), text);
  assert.ok(!text.includes("The user's instructions"), 'the user\'s instructions are not sent');
  assert.ok(!/task\.md|plan\.md/.test(text), 'a browser chat cannot read task.md or plan.md');
  assert.ok(!text.includes(request.taskFolder), 'a browser chat cannot reach the task folder');
});

/**
 * The served chat's adapter over a workspace holding `files` (path to bytes), each published as a ready input, and a
 * worker request that hands it every one of them; `received` names the revisions the session already holds.
 */
async function snapshotChat(
  t: TestContext, files: ReadonlyArray<[string, string]>, client = new FakeBridgeClient(), received: string[] = [],
) {
  const context = await resolutionContext(t, SESSION_ID);
  const inputs: ReadyFileArtifactRef[] = [];
  for (const [relPath, bytes] of files) {
    inputs.push(await publishArtifact({
      workspaceDir: context.workspaceRoot, workspaceId: 'workspace-1', artifactId: `artifact:${relPath}`, relPath,
      bytes, producerAttemptId: 'attempt-0',
    }));
  }
  const adapter = await composition(client, [servedChat]).endpointResolver.resolve(target, {
    ...context,
    resolveArtifact: async (artifactId) => {
      const artifact = inputs.find((input) => input.artifactId === artifactId);
      return artifact && { artifact, sourceRoot: context.workspaceRoot };
    },
    receivedInputRevisions: async () => new Set(received),
  });
  if ('status' in adapter) assert.fail(adapter.detail);
  const request = () => createWorkerTurnRequest({
    ...workerRequest('Compare them.'), inputArtifactIds: inputs.map(({ artifactId }) => artifactId),
    inputArtifactRevisions: Object.fromEntries(inputs.map((input) => [input.artifactId, input.revisionHash])),
  });
  return { adapter, client, context, inputs, request };
}

const sentPayload = (client: FakeBridgeClient) => client.calls.find(({ operation }) => operation === 'send_turn')!
  .payload as { text: string; attachments?: Array<{ name: string; path: string }> };
const sentText = (client: FakeBridgeClient) => sentPayload(client).text;
/** The files a send attached, each by its name and the text the app wrote at the path the send names. */
const attachedFiles = async (client: FakeBridgeClient) => Promise.all(
  ((sentPayload(client).attachments ?? []) as unknown as Array<{ name: string; path: string }>)
    .map(async ({ name, path }) => ({ name, text: await readFile(path, 'utf8') })));

test('a resolver cannot replace a request-pinned revision with different fresh bytes before browser preparation', async (t) => {
  const fixture = await snapshotChat(t, [['report.md', 'The request-pinned original report.']]);
  const request = fixture.request();
  const replacement = 'A different, freshly resolved report.';
  await writeFile(join(fixture.context.workspaceRoot, 'report.md'), replacement);
  fixture.inputs[0]!.revisionHash = createHash('sha256').update(replacement).digest('hex');
  await assert.rejects(fixture.adapter.preflight!(LOCATOR, request),
    { message: 'input artifact revision changed before send: report.md' });
  assert.deepEqual(fixture.client.calls, [], 'freshness alone must not authorize a different requested revision');
});

test('a snapshot turn names an input its session already received at that exact revision, and sends any other',
  async (t) => {
    const kept = 'bytes the chat already holds';
    const keptHash = createHash('sha256').update(kept).digest('hex');
    const { adapter, client, request } = await snapshotChat(t,
      [['kept.txt', kept], ['fresh.txt', 'bytes it has not seen']], undefined, [`artifact:kept.txt@${keptHash}`]);

    await adapter.submit(LOCATOR, recorded(request()));
    const text = sentText(client);
    assert.doesNotMatch(text, /bytes the chat already holds/, 'the received revision is not sent again');
    assert.ok(text.includes('\n\nSent earlier in this chat, unchanged: kept.txt.\n\n'), text);
    assert.deepEqual(await attachedFiles(client), [{ name: 'fresh.txt', text: 'bytes it has not seen' }],
      'a revision the session never received is attached whole, and only it');
  });

// A browser chat reaches no folder: the turn attaches the step's input files, and the reply the chat gives is handed
// back for the app to save as the step's file.
test('a browser chat\'s turn attaches its input files, never pasting them, and hands back its reply', async (t) => {
  const { adapter, client, request } = await snapshotChat(t, [['notes/brief.md', 'The brief, in full.']]);
  const turn = recorded(request(), { state: { delivery: 'unknown', turn: 'running', artifact: 'pending' } });
  assert.deepEqual(await adapter.preflight!(LOCATOR, turn.request), { nativeAttemptAnchor: ANCHOR });
  assert.equal((await adapter.submit(LOCATOR, turn)).state.artifact, 'pending');
  assert.ok(sentText(client).endsWith('\n\nThe files you are given are attached to this message:\n' +
    '- notes/brief.md (attached as brief.md)'), sentText(client));
  assert.doesNotMatch(sentText(client), /The brief, in full/, "the message holds no file's contents");
  assert.deepEqual(await attachedFiles(client), [{ name: 'brief.md', text: 'The brief, in full.' }]);
  assert.equal(sentText(client).split('notes/brief.md').length - 1, 1, 'the file is named once, by its own label');
  assert.doesNotMatch(sentText(client), /Input (artifacts|files)|artifact:notes/);

  client.replyText = 'The design, as the chat wrote it.';
  const collected = await adapter.collect(LOCATOR, { ...turn, nativeTurnId: 'response-1' });
  assert.equal(collected.provenance, 'native_export_to_local');
  assert.equal(collected.reply, client.replyText);
  assert.equal(collected.exportedFile, undefined);

  client.replyIncomplete = true;
  const partial = await adapter.collect(LOCATOR, { ...turn, nativeTurnId: 'response-1' });
  assert.equal(partial.reply, client.replyText);
  assert.equal(partial.incomplete, true, 'the native incomplete marker crosses the checked bridge boundary');
  assert.equal(partial.reason, undefined, 'a reason says why no answer came; this reply came');
  client.replyIncomplete = false;

  // ChatGPT's Deep research report, exported by its card as a PDF the browser downloads (seen 2026-10-28).
  client.exportedFile = '/Users/owner/Downloads/Report title.pdf';
  const exported = await adapter.collect(LOCATOR, { ...turn, nativeTurnId: 'response-1' });
  assert.equal(exported.reply, client.replyText);
  assert.equal(exported.exportedFile, client.exportedFile, 'the file the page exported is handed back with the reply');
});

// Chrome drops a file only from disk, under the name its path ends in, so a browser turn's attached files are written
// with the exact bytes its request pinned into its task's folder, one folder per attempt, and the send names each by
// that path; it carries no file's text (owner, 2026-11-29: Chrome's own drag carries a submit's files).
test('a browser turn writes each attached file\'s pinned bytes into its attempt\'s folder and sends their paths',
  async (t) => {
    const { adapter, client, context, request } = await snapshotChat(t,
      [['notes/brief.md', 'The brief, in full.'], ['reply.md', 'A step\'s whole reply.\n']]);
    const turn = recorded(request());
    await adapter.preflight!(LOCATOR, turn.request);
    await adapter.submit(LOCATOR, turn);
    const folder = join(context.workspaceRoot, turn.request.taskFolder,
      `attached-${createHash('sha256').update(turn.attemptId).digest('hex').slice(0, 8)}`);
    const sent = sentPayload(client).attachments;
    assert.deepEqual(sent, [{ name: 'brief.md', path: join(folder, 'brief.md') },
      { name: 'reply.md', path: join(folder, 'reply.md') }], 'each file by its name and the path it was written to');
    assert.equal(await readFile(join(folder, 'brief.md'), 'utf8'), 'The brief, in full.');
    assert.equal(await readFile(join(folder, 'reply.md'), 'utf8'), 'A step\'s whole reply.\n');
    assert.doesNotMatch(JSON.stringify(sentPayload(client)), /The brief, in full/, 'no file\'s text is sent');
  });

// A provider can hand back a PDF, which a text-only turn cannot carry, so it is refused before browser preparation.
// This exercises the transport boundary, not a claim that a fixture reproduces the provider's PDF renderer.
test('a required PDF cannot reach browser preparation or become an acknowledged text input', async (t) => {
  const fixture = await snapshotChat(t, [['report.md', 'The complete native report.'], ['report.pdf', 'placeholder']]);
  const pdf = Buffer.from([...Buffer.from('%PDF-1.7\n%'), 0xe2, 0xe3, 0xcf, 0xd3]);
  await writeFile(join(fixture.context.workspaceRoot, 'report.pdf'), pdf);
  fixture.inputs[1]!.revisionHash = createHash('sha256').update(pdf).digest('hex');
  const error = await fixture.adapter.preflight!(LOCATOR, fixture.request()).then(() => undefined, (reason) => reason);
  assert.ok(error instanceof AdapterOperationError, 'the unsupported input is refused before browser preparation');
  assert.equal(error.madeNothing, true);
  assert.match(error.message, /report\.pdf.*(?:text|unsupported)|(?:text|unsupported).*report\.pdf/i);
  assert.deepEqual(fixture.client.calls, [], 'neither prepare nor send is attempted for omitted bytes');

  fixture.inputs.splice(1, 1);
  await fixture.adapter.preflight!(LOCATOR, fixture.request());
  await fixture.adapter.submit(LOCATOR, recorded(fixture.request()));
  assert.deepEqual(await attachedFiles(fixture.client), [{ name: 'report.md', text: 'The complete native report.' }]);
  assert.doesNotMatch(sentText(fixture.client), /report\.pdf/);
});

// Told that task.md is in a folder it cannot reach, a browser chat names a blocker (seen 2026-10-18); told to write a
// file there, it can only say it cannot. Its reply is saved as its file, so the turn asks for the deliverable as the
// reply.
test('a browser worker turn asks for the deliverable as its reply, and an official client may write files', async (t) => {
  const { adapter, client, request } = await snapshotChat(t, []);
  await adapter.submit(LOCATOR, recorded(request()));
  const text = sentText(client);
  assert.ok(text.includes("Your reply is saved as this step's result, so answer with the deliverable itself."), text);
  assert.doesNotMatch(text, /files you produce in/);
  assert.ok(formatTurnRequest({ ...request(), workspaceToolSessionId: 'session:official-fixture' }, [],
    'official_client', '/workspace')
    .includes('Put any other files you produce in '), 'a client that reaches the folder writes files');
});

// The bridge carries one turn's text up to its own limit, under the snapshot bounds: a turn past it would be refused by
// the extension with an answer that cannot say the turn was not sent, so the adapter refuses it first.
test('input files beyond the snapshot bounds, or a turn longer than the bridge carries, are refused before anything ' +
  'is sent, saying which bound', async (t) => {
  const MiB = 1024 * 1024;
  const over: Array<[string, ReadonlyArray<[string, string]>, RegExp]> = [
    ['33 files', Array.from({ length: 33 }, (_, index) => [`many/${index}.txt`, `file ${index}`]), /32 artifacts/],
    ['a file over 1 MiB', [['big.txt', 'x'.repeat(MiB + 1)]], /big\.txt exceeds the size limit of 1048576 bytes/],
    ['over 4 MiB in all', Array.from({ length: 5 }, (_, index) => [`part/${index}.txt`, 'y'.repeat(MiB - 1)]),
      /4 MiB total/],
  ];
  for (const [name, files, bound] of over) {
    const { adapter, client, request } = await snapshotChat(t, files);
    const error = await adapter.preflight!(LOCATOR, request()).then(() => assert.fail(name), (e) => e);
    assert.ok(error instanceof NativeTurnInputRefusedError, `${name}: the turn's own input is refused`);
    assert.equal(error.madeNothing, true, `${name}: the turn was not sent`);
    assert.match(error.message, bound, name);
    assert.deepEqual(client.calls, [], `${name}: nothing reached the page`);
    await assert.rejects(() => adapter.submit(LOCATOR, recorded(request())),
      (raised) => raised instanceof NativeTurnInputRefusedError && raised.madeNothing && bound.test(raised.message));
    assert.deepEqual(client.calls, [], `${name}: a submit sends nothing either`);
  }
});

// Chrome reads a turn's attached files from disk, so their bytes are not in the turn's one native message (which Chrome
// bounds at 1 MiB): files past it, within the snapshot bounds, are sent, named by path.
test('attached files past one native message, within the snapshot bounds, are sent by path', async (t) => {
  const { adapter, client, request } = await snapshotChat(t, [['a.txt', 'w'.repeat(600_000)], ['b.txt', 'v'.repeat(600_000)]]);
  const turn = recorded(request());
  await adapter.preflight!(LOCATOR, turn.request);
  await adapter.submit(LOCATOR, turn);
  assert.deepEqual(await attachedFiles(client),
    [{ name: 'a.txt', text: 'w'.repeat(600_000) }, { name: 'b.txt', text: 'v'.repeat(600_000) }]);
  assert.ok(Buffer.byteLength(JSON.stringify(sentPayload(client)), 'utf8') < MAX_SEND_TURN_BYTES);
});

// A turn's own text, its files aside, is bounded by what the bridge carries as text.
test('a turn whose own text is longer than the bridge carries is refused before anything is sent', async (t) => {
  const client = new FakeBridgeClient();
  const adapter = await resolveAdapter(t, client);
  const error = await adapter.preflight!(LOCATOR, workerRequest('w'.repeat(MAX_TEXT_LENGTH)))
    .then(() => assert.fail('refused'), (e) => e);
  assert.ok(error instanceof NativeTurnInputRefusedError && error.madeNothing);
  assert.match(error.message, new RegExp(`more than the ${MAX_TEXT_LENGTH} characters`));
  assert.deepEqual(client.calls, []);
});

// A request that never reached the browser made nothing: no host serves the profile (nothing listens on its
// socket), or the host refuses it while the extension runs another build. Its submit or prepare is a fault of the
// harness that made nothing, tried again, never a turn whose delivery is unknown.
test('a submit or a prepare that never reached the browser, its host unreachable or its extension reloading, made '
  + 'nothing', async (t) => {
  for (const undelivered of [
    new BridgeHostUnreachableError(), new BridgeExtensionReloadingError(), new BridgeExtensionReloadError(),
  ]) {
    const client = new FakeBridgeClient();
    const adapter = await resolveAdapter(t, client);
    const request = workerRequest('Answer exactly.');
    const prepared = await adapter.preflight!(LOCATOR, request);
    const original = client.invoke.bind(client);
    client.invoke = async (operation, payload, session) => {
      if (operation === 'send_turn' || operation === 'prepare_turn') throw undelivered;
      return original(operation, payload, session);
    };
    for (const [step, run] of [
      ['submit', () => adapter.submit(LOCATOR, recorded(request, { ...prepared }))],
      ['prepare', () => adapter.preflight!(LOCATOR, request)],
    ] as const) {
      const error = await run().then(() => assert.fail(step), (raised: unknown) => raised);
      assert.ok(error instanceof AdapterOperationError, `${step}: ${String(error)}`);
      assert.equal(error.madeNothing, true, `${step} made nothing: ${undelivered.message}`);
      assert.ok(error.message.includes(undelivered.message), error.message);
    }
  }
});

// Only a request the bridge says never reached the browser made nothing. A submit whose client failed any other way
// (the host answered twice, its answer could not be decoded, its socket broke) may have been sent, so its error stands
// as it is, never one that made nothing and may be sent again.
test('a submit whose client failed other than by never reaching the browser surfaces as it is, never made nothing',
  async (t) => {
    for (const failure of [
      new Error('native bridge returned multiple responses'),
      new SyntaxError('Unexpected token } in JSON at position 12'),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    ]) {
      const client = new FakeBridgeClient();
      const adapter = await resolveAdapter(t, client);
      const request = workerRequest('Answer exactly.');
      const prepared = await adapter.preflight!(LOCATOR, request);
      const original = client.invoke.bind(client);
      client.invoke = async (operation, payload, session) => {
        if (operation === 'send_turn') throw failure;
        return original(operation, payload, session);
      };
      const error = await adapter.submit(LOCATOR, recorded(request, { ...prepared }))
        .then(() => assert.fail('submitted'), (raised: unknown) => raised);
      assert.equal(error, failure, `${failure.message}: the client's own error surfaces`);
      assert.notEqual((error as { madeNothing?: boolean }).madeNothing, true, `${failure.message}: never made nothing`);
    }
  });

// Every other operation so refused never reached the browser either: an open, a collect, a reopen, a discovery, a
// close or a hold's release made nothing, so its caller tries it again or routes it as a fault of the harness, never
// as a failure of unknown cause. A reading so refused reads nothing of the turn, and says why.
test('any operation that never reached the browser, its host unreachable or its extension reloading, made nothing',
  async (t) => {
    for (const undelivered of [
      new BridgeHostUnreachableError(), new BridgeExtensionReloadingError(), new BridgeExtensionReloadError(),
    ]) {
      const client = new FakeBridgeClient();
      const adapter = await resolveAdapter(t, client);
      const request = workerRequest('Answer exactly.');
      const prepared = await adapter.preflight!(LOCATOR, request);
      client.invoke = async () => { throw undelivered; };
      const turn = recorded(request, { ...prepared, state: { delivery: 'acknowledged', turn: 'running',
        artifact: 'not_expected' } });
      for (const [step, run] of [
        ['open_session', () => adapter.attach!(LOCATOR)],
        ['collect', () => adapter.collect(LOCATOR, turn)],
        ['reopen', () => adapter.reopen!(LOCATOR)],
        ['discover', () => adapter.identify(LOCATOR)],
        ['close_session', () => releaseSession(t, client)],
        ['release_hold', async () => composition(client).endpointResolver.releaseHold(target,
          await resolutionContext(t, SESSION_ID))],
      ] as const) {
        const error = await (run as () => Promise<unknown>)().then(() => assert.fail(step), (raised: unknown) => raised);
        assert.ok(error instanceof AdapterOperationError, `${step}: ${String(error)}`);
        assert.equal(error.madeNothing, true, `${step} made nothing: ${undelivered.message}`);
        assert.ok(error.message.includes(undelivered.message), error.message);
      }
      const read = await adapter.observe(LOCATOR, turn);
      assert.equal(read.state.turn, 'unknown');
      assert.equal(read.state.delivery, 'acknowledged', 'a reading that reached nothing keeps the recorded delivery');
      assert.match(read.detail ?? '', /never reached the browser/);
    }
  });

// What the app's client reads where the host gave no answer, over the real socket client: a prepare it waited
// past the host's wait for, or whose connection the host closed first, never sends a turn, so it made nothing and is
// tried again; a submit the host delivered and then lost may have been sent, so its delivery stays unknown, never sent
// again as one that made nothing.
test('a prepare the host gave no answer for made nothing; a submit the host lost after delivering it did not',
  async (t) => {
    const directory = await mkdtemp(join(socketTmp, 'native-ai-client-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const key = createInstallationKey();
    const request = workerRequest('Answer exactly.');
    const prepare = async (client: NativeBridgeOperationClient) =>
      (await resolveAdapter(t, client)).preflight!(LOCATOR, request).then(() => assert.fail('prepared'), (e) => e);

    // A host that never answers within the client's wait.
    const silentPath = join(directory, 'silent.sock');
    const silentInput = new PassThrough();
    const silentOutput = new PassThrough();
    const silent = await startNativeMessagingBroker({ socketPath: silentPath, installationKey: async () => key.publicKey,
      browserInput: silentInput, browserOutput: silentOutput, responseTimeoutMs: 60_000 });
    t.after(() => silent.close());
    silentInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
      'fromChrome'));
    while ((await browserProfileSockets(silentPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
    // A host that closes each connection before answering.
    const closingPath = join(directory, 'closing.sock');
    const closing = createServer((socket) => socket.end());
    await new Promise<void>((done) => closing.listen(browserProfileSocketPath(closingPath, grant.browserProfileId), done));
    t.after(() => new Promise<void>((done) => closing.close(() => done())));
    for (const [client, why] of [
      [new SocketBridgeClient({ socketPath: silentPath, installationKey: key.privateKey, grant, timeoutMs: 100 }),
        'native bridge invocation timed out'],
      [new SocketBridgeClient({ socketPath: closingPath, installationKey: key.privateKey, grant }),
        'native bridge disconnected before responding'],
    ] as const) {
      const error = await prepare(client);
      assert.ok(error instanceof AdapterOperationError, String(error));
      assert.equal(error.madeNothing, true, `a prepare that got no answer made nothing: ${why}`);
      assert.match(error.message, new RegExp(`stopped at no_page_answer: ${why}`));
    }
    // That host closed before it challenged the connection, so the client never wrote the submit: it made nothing.
    const unwritten = await (await resolveAdapter(t,
      new SocketBridgeClient({ socketPath: closingPath, installationKey: key.privateKey, grant })))
      .submit(LOCATOR, recorded(request)).then(() => assert.fail('submitted'), (e: unknown) => e);
    assert.ok(unwritten instanceof AdapterOperationError, String(unwritten));
    assert.equal(unwritten.madeNothing, true, 'a submit never written to the host made nothing');

    // A host that delivered the submit, then lost the browser.
    const lostPath = join(directory, 'lost.sock');
    const lostInput = new PassThrough();
    const lostOutput = new PassThrough();
    const lost = await startNativeMessagingBroker({ socketPath: lostPath, installationKey: async () => key.publicKey,
      browserInput: lostInput, browserOutput: lostOutput });
    t.after(() => lost.close());
    lostInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
      'fromChrome'));
    while ((await browserProfileSockets(lostPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
    lostOutput.once('data', () => lostInput.end());
    const adapter = await resolveAdapter(t,
      new SocketBridgeClient({ socketPath: lostPath, installationKey: key.privateKey, grant }));
    const error = await adapter.submit(LOCATOR, recorded(request))
      .then(() => assert.fail('submitted'), (e: unknown) => e);
    assert.ok(error instanceof AdapterOperationError, String(error));
    assert.equal(error.madeNothing, false, 'a submit the host lost after delivering it may have been sent');
    assert.match(error.message, /browser bridge disconnected/);
  });

// A native host that stops (Chrome quits, or the app is replaced) while the submit's connection waits between its
// challenge and its invocation never relays the submit: it never reached the browser, so it made nothing.
test('a submit the native host stopped before relaying it made nothing', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'native-ai-closing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = createInstallationKey();
  const socketPath = join(directory, 'bridge.sock');
  const browserInput = new PassThrough();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let lookups = 0;
  const host = await startNativeMessagingBroker({ socketPath, browserInput, browserOutput: new PassThrough(),
    installationKey: async () => { lookups += 1; await held; return key.publicKey; } });
  t.after(() => host.close());
  browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
    'fromChrome'));
  while ((await browserProfileSockets(socketPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
  lookups = 0;
  const adapter = await resolveAdapter(t, new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant }));
  const submitted = adapter.submit(LOCATOR, recorded(workerRequest('Answer exactly.')))
    .then(() => assert.fail('submitted'), (e: unknown) => e);
  while (lookups === 0) await new Promise((done) => setTimeout(done, 5));
  browserInput.end();
  const closing = host.close();
  release();
  const error = await submitted;
  await closing;
  assert.ok(error instanceof AdapterOperationError, String(error));
  assert.equal(error.madeNothing, true, 'a submit the host never relayed made nothing');
  assert.match(error.message, /native host is closed/);
});

// A turn whose message to Chrome would pass the 1 MB Chrome carries (its text within the turn text's length, but
// escaped past it) is refused before it is sent to the host, so it reached no browser and made nothing: it is tried
// again by the unsent rule, never reconciled as a turn of unknown delivery.
test('a submit whose message to Chrome is past 1 MB made nothing, and nothing reaches the browser', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'native-ai-oversized-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = createInstallationKey();
  const socketPath = join(directory, 'bridge.sock');
  const browserInput = new PassThrough();
  const browserOutput = new PassThrough();
  const relayed: unknown[] = [];
  browserOutput.on('data', (chunk: Buffer) => { relayed.push(chunk); });
  const host = await startNativeMessagingBroker({ socketPath, browserInput, browserOutput,
    installationKey: async () => key.publicKey });
  t.after(() => host.close());
  browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
    'fromChrome'));
  while ((await browserProfileSockets(socketPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
  const adapter = await resolveAdapter(t, new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant }));
  // Each control character is one character of text and six bytes of JSON: 200,000 make 1.2 MB of the step alone.
  const error = await adapter.submit(LOCATOR, recorded(workerRequest('\u0001'.repeat(200_000))))
    .then(() => assert.fail('submitted'), (e: unknown) => e);
  assert.ok(error instanceof AdapterOperationError, String(error));
  assert.equal(error.madeNothing, true, 'a submit never carried to the host made nothing');
  assert.match(error.message, /bytes, more than the \d+ bytes one browser turn carries/);
  assert.deepEqual(relayed, [], 'nothing reaches the browser');
});

// A native host refuses a connection at its authentication, before it relays anything: its installation key
// config unreadable (as while the app replaces host.json), or the connection's key not the installation's. A submit or
// a prepare so refused never reached the browser, so it made nothing.
test('a submit or a prepare the native host refused at authentication made nothing', async (t) => {
  const directory = await mkdtemp(join(socketTmp, 'native-ai-refusing-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = createInstallationKey();
  const socketPath = join(directory, 'bridge.sock');
  const browserInput = new PassThrough();
  const host = await startNativeMessagingBroker({ socketPath, browserInput, browserOutput: new PassThrough(),
    installationKey: async () => { throw new Error('EACCES: host.json is being replaced'); } });
  t.after(() => host.close());
  browserInput.write(encodeNativeMessage({ kind: 'browser_profile_hello', browserProfileId: grant.browserProfileId },
    'fromChrome'));
  while ((await browserProfileSockets(socketPath)).length === 0) await new Promise((done) => setTimeout(done, 5));
  const adapter = await resolveAdapter(t, new SocketBridgeClient({ socketPath, installationKey: key.privateKey, grant }));
  const request = workerRequest('Answer exactly.');
  for (const [step, run] of [
    ['submit', () => adapter.submit(LOCATOR, recorded(request))],
    ['prepare', () => adapter.preflight!(LOCATOR, request)],
  ] as const) {
    const error = await run().then(() => assert.fail(step), (e: unknown) => e);
    assert.ok(error instanceof AdapterOperationError, `${step}: ${String(error)}`);
    assert.equal(error.madeNothing, true, `a ${step} the host refused before relaying it made nothing`);
    assert.match(error.message, /native host config is unreadable or invalid/);
  }
});

// Whether the product took a turn is what its page shows: the turn's own message. A submit whose page showed it
// records the turn delivered; one whose page did not keeps delivery unknown until an observation shows it. A reading
// that found the message and then failed keeps the turn delivered, its state unknown.
test('a submit whose page showed its turn records it delivered; a reading that found it, then failed, keeps it so',
  async (t) => {
    const client = new FakeBridgeClient();
    const adapter = await resolveAdapter(t, client);
    const request = workerRequest('Answer exactly.');
    const prepared = await adapter.preflight!(LOCATOR, request);
    const original = client.respond.bind(client);
    let seen = true;
    client.respond = (operation, payload, conversation) => {
      const answer = original(operation, payload, conversation);
      return operation === 'send_turn' && seen && answer.status === 'ok'
        ? { ...answer, value: { ...(answer.value as object), seen: true } } : answer;
    };
    assert.equal((await adapter.submit(LOCATOR, recorded(request, { ...prepared }))).state.delivery, 'acknowledged');
    seen = false;
    assert.equal((await adapter.submit(LOCATOR, recorded(request, { ...prepared }))).state.delivery, 'unknown');

    client.respond = (operation, payload, conversation) => operation === 'observe'
      ? { status: 'unknown', detail: 'browser operation could not be verified: more than one reply follows the turn ' +
        'message (reply 1: unit 2; reply 2: unit 3)', stage: 'locate', sent: true }
      : original(operation, payload, conversation);
    const observed = await adapter.observe(LOCATOR, recorded(request, { ...prepared }));
    assert.deepEqual([observed.state.delivery, observed.state.turn], ['acknowledged', 'unknown']);
    assert.match(observed.detail ?? '', /more than one reply/);

    // A page that shows the turn taken (a keyed unit or a reply after its anchor) without its message it reads.
    for (const state of ['sending', 'unknown'] as const) {
      client.respond = (operation, payload, conversation) => operation === 'observe'
        ? { status: 'ok', value: { attemptId: request.attemptId, state, seen: true,
          detail: 'the page shows a turn unit but not this turn\'s message 200 s after the turn started' } }
        : original(operation, payload, conversation);
      const taken = await adapter.observe(LOCATOR, recorded(request, { ...prepared }));
      assert.deepEqual([taken.state.delivery, taken.state.turn], ['acknowledged', state === 'sending' ? 'running' : state],
        state);
    }
  });

// The bridge refuses a send's files past its own bound (their count, a name repeated or longer than a file name), so
// a turn whose files it would refuse is one no browser turn carries, and a planner's files are chosen to fit it.
test('a turn whose attached files the bridge would refuse does not fit one browser turn', () => {
  const file = (name: string) => ({ name, relativePath: name, text: 'x' });
  const request = createWorkerTurnRequest(workerRequest('Go.'));
  const fits = (attachments: ReturnType<typeof file>[]) =>
    fitsBrowserTurn({ text: 'Go.', attachments }, request, '/Users/owner/Studio');
  assert.equal(fits([file('a.md')]), true);
  assert.equal(fits([file('a.md'), file('a.md')]), false, 'a name repeated');
  assert.equal(fits([file(`${'n'.repeat(256)}.md`)]), false, 'a long name');
  assert.equal(fits(Array.from({ length: 33 }, (_, index) => file(`${index}.md`))),
    false, 'more files than one send attaches');
});

// Kimi refuses a turn of about 48,000 characters and puts it back in its composer (seen 2026-10-18); the page reads
// such a turn as not sent, and so does the adapter, so the turn fails unsent rather than waiting on a reply.
test('a snapshot turn the provider refuses for its size reads as not sent', async (t) => {
  const client = new FakeBridgeClient();
  const original = client.respond.bind(client);
  const refusal = `${TURN_NOT_SENT}: this turn's message not seen 5 s after the turn started`;
  client.respond = (operation, payload, conversation) =>
    operation === 'send_turn' || operation === 'observe'
      ? { status: 'unknown', detail: refusal }
      : original(operation, payload, conversation);
  const { adapter, request } = await snapshotChat(t, [['long.md', 'z'.repeat(48_000)]], client);
  const turn = recorded(request());
  await adapter.preflight!(LOCATOR, turn.request);
  for (const step of [() => adapter.submit(LOCATOR, turn), () => adapter.observe(LOCATOR, turn)]) {
    await assert.rejects(step, (error) => error instanceof NativeTurnNotSentError && error.madeNothing);
  }
  assert.deepEqual(await attachedFiles(client), [{ name: 'long.md', text: 'z'.repeat(48_000) }],
    'the whole file was attached');
});

// A turn whose delivery stays unknown is read once more on its conversation loaded again: the page reads the
// provider's transcript, and one that shows neither the turn's message nor a reply proves it unsent.
test('an observe that loads its conversation again asks the page for it, and a transcript without the turn is unsent',
  async (t) => {
    const client = new FakeBridgeClient();
    const adapter = await resolveAdapter(t, client);
    const turn = recorded(workerRequest('Answer exactly.'));
    assert.equal(adapter.reloadAfterMs, SEND_DEADLINE_MS,
      'a conversation loaded again can tell only from the bridge send deadline on');
    await adapter.observe(LOCATOR, turn);
    await adapter.observe(LOCATOR, turn, { reload: true });
    assert.deepEqual(client.calls.map(({ operation, payload }) => [operation, (payload as { reload?: true }).reload]),
      [['observe', undefined], ['observe', true]], 'only the read asked to load its conversation again says so');

    const original = client.respond.bind(client);
    client.respond = (operation, payload, conversation) => operation === 'observe'
      ? { status: 'unknown', stage: 'locate', sent: false, detail: `${TURN_NOT_SENT}: the conversation loaded again ` +
        'shows neither this turn\'s message nor a reply 200 s after the turn started' }
      : original(operation, payload, conversation);
    await assert.rejects(adapter.observe(LOCATOR, turn, { reload: true }),
      (error) => error instanceof NativeTurnNotSentError && error.madeNothing);

    // A conversation loaded again whose page shows no account is unread, which proves nothing of the turn: it reads
    // unknown, its delivery kept, so its step is blocked and nothing is sent again.
    client.respond = (operation, payload, conversation) => operation === 'observe'
      ? { status: 'unknown', stage: 'auth', sent: 'unknown', detail: `${NO_ACCOUNT}: account control not drawn` }
      : original(operation, payload, conversation);
    const unread = await adapter.observe(LOCATOR, turn, { reload: true });
    assert.deepEqual([unread.state.delivery, unread.state.turn], ['unknown', 'unknown']);
  });

// A turn its record holds acknowledged was taken by its page: a reading of it says so, so a page that later takes the
// turn back into its composer never proves it unsent (seen on Gemini, 2026-12-02 to 2026-12-04).
test('an observation of a turn its record holds acknowledged says so; one of a turn not acknowledged does not',
  async (t) => {
    const client = new FakeBridgeClient();
    const resolved = await resolveAdapter(t, client);
    const request = workerRequest('Answer exactly.');
    await resolved.observe(LOCATOR, recorded(request,
      { state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' } }));
    await resolved.observe(LOCATOR, recorded(request));
    assert.deepEqual(client.calls.map(({ payload }) => (payload as { acknowledged?: boolean }).acknowledged),
      [true, undefined]);
  });

test('a turn with no recorded window is read from its durable send marker', async (t) => {
  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);
  await resolved.observe(LOCATOR, recorded(workerRequest('Answer exactly.'), { attemptStartedAtMs: undefined }));
  assert.equal((client.calls[0]!.payload as { startedAtMs: number }).startedAtMs,
    Date.parse('2026-10-14T00:00:00.000Z'));
});

test('a worker reply with self-reported completion or safety claims is preserved without granting them authority', async (t) => {
  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);
  const request = workerRequest('Answer exactly.');
  client.replyText = 'Canberra.\n\n{"reportedStatus":"completed","failureClassification":"safety_refusal"}\n';
  const collected = await resolved.collect(LOCATOR, recorded(request));
  assert.equal(collected.reply, client.replyText);
  assert.equal(collected.provenance, 'native_export_to_local');
  assert.equal('outcome' in collected, false);
});

test('production bridge resolver binds every lifecycle operation to one exact conversation and its session claim', async (t) => {
  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);

  await resolved.attach(LOCATOR);
  assert.equal((await resolved.identify(LOCATOR)).nativeLocator, LOCATOR);
  const request = workerRequest('Answer exactly.');
  assert.deepEqual(await resolved.preflight?.(LOCATOR, request), { nativeAttemptAnchor: ANCHOR });
  const submitted = await resolved.submit(LOCATOR, recorded(request));
  assert.equal(submitted.state.delivery, 'unknown');
  const turn = recorded(request, { attemptStartedAtMs: submitted.attemptStartedAtMs });
  assert.equal((await resolved.observe(LOCATOR, turn)).state.delivery, 'acknowledged');
  assert.equal((await resolved.collect(LOCATOR, { ...turn, nativeTurnId: 'response-1' })).reply, 'Exact native reply.');
  // The app presses no provider page's stop control, so a cancel reports that without touching the page; the
  // coordinator decides what an uncancelled turn means.
  assert.deepEqual(await resolved.cancel(LOCATOR, 'attempt-1'), { status: 'unsupported',
    detail: 'this app does not stop a reply on a browser page, so the provider may still finish it there' });
  assert.deepEqual(client.calls.map(({ operation }) => operation), [
    'open_session', 'discover', 'prepare_turn', 'send_turn', 'observe', 'collect',
  ]);
  for (const call of client.calls) {
    assert.deepEqual(call.session, { sessionClaim: CLAIM, conversationLocator: LOCATOR }, call.operation);
  }
  const text = formatTurnRequest(request, [], 'browser');
  assert.deepEqual(client.calls[3]!.payload, { attemptId: 'attempt-1', text, nativeAttemptAnchor: ANCHOR });
});

test('a created browser chat stays pending until its own submitted turn mints the conversation', async (t) => {
  const client = new FakeBridgeClient();
  client.mintOnSend = MINTED;
  const resolved = await resolveAdapter(t, client);

  assert.deepEqual(await resolved.create?.(), { locator: PENDING_NATIVE_LOCATOR });
  assert.deepEqual(client.calls[0], {
    operation: 'open_session',
    payload: { mode: 'create' },
    session: { sessionClaim: CLAIM },
  });
  assert.equal((await resolved.identify(PENDING_NATIVE_LOCATOR)).nativeLocator, null,
    'a new-chat page has no conversation yet');
  await assert.rejects(() => resolved.attach(PENDING_NATIVE_LOCATOR), /exact conversation/);

  const request = workerRequest('Start the chat.');
  const submitted = await resolved.submit(PENDING_NATIVE_LOCATOR, recorded(request));
  assert.equal(submitted.boundLocator, MINTED, 'the conversation the turn minted goes to the session record');
  assert.equal((await resolved.observe(PENDING_NATIVE_LOCATOR, recorded(request))).boundLocator, MINTED,
    'the coordinator may keep using PENDING until it records the minted conversation');
  assert.equal((await resolved.collect(MINTED, recorded(request))).reply, 'Exact native reply.');
  assert.deepEqual(client.calls.at(-1)!.session, { sessionClaim: CLAIM, conversationLocator: MINTED });
  assert.ok(client.calls.every(({ session }) => session.sessionClaim === CLAIM),
    'every call names the session claim that holds the tab the create opened');
});

test('a failed create made no conversation, since the provider mints one only on the first submit', async (t) => {
  const client = new FakeBridgeClient();
  client.respond = () => ({ status: 'unknown', detail: 'browser operation could not be verified: setting marker is ambiguous' });
  const resolved = await resolveAdapter(t, client);
  await assert.rejects(() => resolved.create!(), (error) => error instanceof AdapterOperationError &&
    error.madeNothing && /setting marker is ambiguous/.test(error.message));
});

test('a create refused for another account, for an account it cannot read, or as unsupported made nothing and keeps ' +
  'its class, and only another account is an answer about the account',
  async (t) => {
    const refusals: Array<[BridgeHandlerResult, string | undefined, string | undefined]> = [
      [{ status: 'unknown', detail: ANOTHER_ACCOUNT }, 'account_changed',
        'Another account is signed in at chatgpt.com.'],
      [{ status: 'unknown', detail: `${NO_ACCOUNT}: marker missing` }, undefined, undefined],
      [{ status: 'unsupported', detail: 'model x is not supported by this surface profile' }, 'capability_changed',
        undefined],
      [{ status: 'unknown', detail: 'native bridge invocation timed out' }, undefined, undefined],
    ];
    for (const [result, classification, reason] of refusals) {
      const client = new FakeBridgeClient();
      client.respond = () => result;
      const error = await (await resolveAdapter(t, client)).create().then(() => assert.fail('created'), (e) => e);
      assert.ok(error instanceof AdapterOperationError, result.status);
      assert.equal(error.madeNothing, true);
      assert.equal(error.classification, classification);
      assert.equal(error instanceof NativeAccountUnusableError ? error.answer.reason : undefined, reason,
        'an account answer is the error itself, as every other operation throws it');
    }

    const client = new FakeBridgeClient();
    client.invoke = async () => { throw new Error('native host connection closed'); };
    const error = await (await resolveAdapter(t, client)).create().then(() => assert.fail('created'), (e) => e);
    assert.ok(error instanceof AdapterOperationError);
    assert.deepEqual([error.madeNothing, error.classification, error.message],
      [true, undefined, 'native host connection closed'], 'a failure the bridge never decoded made nothing too');
  });

test('each proven bridge outcome says whether its operation made nothing, and what kind of failure it was',
  async (t) => {
    const turn = recorded(workerRequest('Answer exactly.'));
    const failures: Array<[BridgeOperation, BridgeHandlerResult, boolean, string | undefined]> = [
      ['send_turn', { status: 'unknown', detail: `${TURN_NOT_SENT}: page shows 0` }, true, undefined],
      ['send_turn', { status: 'unknown', detail: ANOTHER_ACCOUNT }, true, 'account_changed'],
      // A submit whose page check read no account answers it before its text was written: it sent nothing.
      ['send_turn', { status: 'unknown', detail: `${NO_ACCOUNT}: marker missing`, stage: 'auth', sent: false }, true,
        undefined],
      ['send_turn', { status: 'unknown', detail: 'native bridge invocation timed out' }, false, undefined],
      ['send_turn', { status: 'unsupported', detail: 'effort x is not supported' }, false, 'capability_changed'],
      ['observe', { status: 'unknown', detail: SESSION_TAB_LOST }, false, undefined],
      ['collect', { status: 'unknown', detail: `${TURN_NOT_COMPLETED}: it reads as running` }, false, undefined],
    ];
    for (const [failing, result, madeNothing, classification] of failures) {
      const client = new FakeBridgeClient();
      const original = client.respond.bind(client);
      client.respond = (operation, payload, conversation) => operation === failing
        ? result : original(operation, payload, conversation);
      const adapter = await resolveAdapter(t, client);
      const run = { send_turn: () => adapter.submit(LOCATOR, turn), observe: () => adapter.observe(LOCATOR, turn),
        collect: () => adapter.collect(LOCATOR, turn) }[failing as 'send_turn' | 'observe' | 'collect'];
      const error = await run().then(() => assert.fail('answered'), (e) => e);
      assert.ok(error instanceof AdapterOperationError, result.status);
      assert.deepEqual([error.madeNothing, error.classification], [madeNothing, classification], error.message);
    }
  });

// The settings an open chooses are its grant's key, which the client carries on every request: named once.
test('a create or attach names only its mode', async (t) => {
  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);

  await resolved.create!();
  await resolved.attach(LOCATOR);
  assert.deepEqual(client.calls.map(({ operation, payload }) => ({ operation, payload })), [
    { operation: 'open_session', payload: { mode: 'create' } },
    { operation: 'open_session', payload: { mode: 'attach' } },
  ]);
});

test('a pending chat prepares in the tab its create opened, or opens its new chat again once that tab is gone',
  async (t) => {
    const client = new FakeBridgeClient();
    const live = await resolveAdapter(t, client);
    await live.create!();
    await live.preflight!(PENDING_NATIVE_LOCATOR, workerRequest('Resume.'));
    assert.deepEqual(client.calls.map(({ operation }) => operation), ['open_session', 'prepare_turn']);

    // A browser restart lost the claim's tab before the prepared turn was sent, so nothing reached the page.
    client.claimedTabs.clear();
    client.calls.length = 0;
    const restarted = await resolveAdapter(t, client);
    assert.deepEqual(await restarted.preflight!(PENDING_NATIVE_LOCATOR, workerRequest('Resume.')),
      { nativeAttemptAnchor: ANCHOR });
    assert.deepEqual(client.calls.map(({ operation }) => operation), ['prepare_turn', 'open_session', 'prepare_turn']);
    assert.equal((client.calls[1]!.payload as { mode: string }).mode, 'create');
  });

test('concurrent sessions on one surface each keep their own claim, tab and conversation', async (t) => {
  const client = new FakeBridgeClient();
  const planner = await resolveAdapter(t, client, 'router-session');
  const worker = await resolveAdapter(t, client, 'worker-session');

  await planner.attach(LOCATOR);
  client.mintOnSend = MINTED;
  await worker.create!();
  await worker.submit(PENDING_NATIVE_LOCATOR, recorded(workerRequest('Worker turn.')));
  await planner.submit(LOCATOR, recorded(workerRequest('Planner turn.')));

  const [plannerClaim, workerClaim] = [claimFor('router-session'), claimFor('worker-session')];
  assert.deepEqual([...client.claimedTabs.keys()], [plannerClaim, workerClaim]);
  assert.deepEqual([...client.claimedTabs.values()], ['tab:8', 'tab:9']);
  const byClaim = new Map<string, Set<string | undefined>>();
  for (const { session } of client.calls) {
    byClaim.set(session.sessionClaim!, (byClaim.get(session.sessionClaim!) ?? new Set()).add(session.conversationLocator));
  }
  assert.deepEqual(byClaim, new Map<string, Set<string | undefined>>([
    [plannerClaim!, new Set([LOCATOR])],
    [workerClaim!, new Set([undefined])],
  ]));
  assert.equal((await worker.observe(MINTED, recorded(workerRequest('Worker turn.')))).boundLocator, MINTED);
  assert.deepEqual(client.calls.at(-1)!.session, { sessionClaim: workerClaim, conversationLocator: MINTED });
});

test('reopen names the exact conversation and a pending chat has nothing to reopen', async (t) => {
  const pendingClient = new FakeBridgeClient();
  const pending = await resolveAdapter(t, pendingClient);
  await pending.create!();
  assert.equal((await pending.reopen!(PENDING_NATIVE_LOCATOR))?.status, 'unknown');
  assert.equal(pendingClient.calls.length, 1);

  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);
  assert.deepEqual(await resolved.reopen!(LOCATOR), { status: 'supported', value: undefined });
  assert.deepEqual(client.calls[0], {
    operation: 'reopen', payload: {}, session: { sessionClaim: CLAIM, conversationLocator: LOCATOR },
  }, 'reopen asks for the conversation, not the possibly closed tab');
});

test('a restarted coordinator reaches a submitted pending create by its claim and learns the conversation it minted',
  async (t) => {
    const client = new FakeBridgeClient();
    client.mintOnSend = MINTED;
    const before = await resolveAdapter(t, client);
    await before.create!();
    const request = workerRequest('Start the chat.');
    const prepared = await before.preflight!(PENDING_NATIVE_LOCATOR, request);
    await before.submit(PENDING_NATIVE_LOCATOR, recorded(request, { ...prepared }));
    client.calls.length = 0;

    // The send's acknowledgement was lost, so the coordinator never recorded MINTED and reads the turn under PENDING.
    const after = await resolveAdapter(t, client);
    assert.equal((await after.observe(PENDING_NATIVE_LOCATOR, recorded(request))).boundLocator, MINTED);
    assert.deepEqual(client.calls[0]!.session, { sessionClaim: CLAIM }, 'the fresh adapter names the same claim');
    assert.equal((await after.collect(MINTED, recorded(request))).reply, 'Exact native reply.');
    assert.deepEqual([...client.claimedTabs.values()], ['tab:8'], 'no second tab was opened');
    assert.equal(client.calls.some(({ operation }) => ['send_turn', 'open_session'].includes(operation)), false);
  });

test('a pending session whose page is gone is lost; a timeout on a live tab reads as unknown, not lost', async (t) => {
  const readOn = async (client: FakeBridgeClient) =>
    (await resolveAdapter(t, client)).observe(PENDING_NATIVE_LOCATOR, recorded(workerRequest('Start the chat.')));
  await assert.rejects(() => readOn(new FakeBridgeClient()), NativeSessionLostError);

  const down = new FakeBridgeClient();
  down.claimedTabs.set(CLAIM, 'tab:8');
  down.respond = () => ({ status: 'unknown', detail: 'native bridge invocation timed out' });
  const observed = await readOn(down);
  assert.equal(observed.state.turn, 'unknown', 'a bridge timeout reads as unknown, not an error');
  assert.match(observed.detail!, /timed out/);
});

test('a bridge timeout during observe returns unknown turn state so the coordinator retries, not an immediate error', async (t) => {
  const client = new FakeBridgeClient();
  client.claimedTabs.set(CLAIM, 'tab:8');
  const original = client.respond.bind(client);
  client.respond = (operation: BridgeOperation, payload: BridgeOperationPayload, conversation: string | undefined) =>
    operation === 'observe'
      ? { status: 'unknown' as const, detail: 'browser bridge response timed out' }
      : original(operation, payload, conversation);
  const resolved = await resolveAdapter(t, client);
  const turn = recorded(workerRequest('Answer exactly.'));
  const observed = await resolved.observe(LOCATOR, turn);
  assert.equal(observed.state.turn, 'unknown', 'a bridge timeout reads as unknown, entering the retry path');
  assert.match(observed.detail!, /timed out/, 'the timeout detail says why the turn state is unknown');
  assert.equal(observed.state.delivery, turn.state.delivery, 'a timeout does not promote delivery');

  const down = new FakeBridgeClient();
  down.claimedTabs.set(CLAIM, 'tab:8');
  down.invoke = async () => { throw new Error('native host connection closed'); };
  const disconnected = await (await resolveAdapter(t, down)).observe(LOCATOR, turn);
  assert.equal(disconnected.state.turn, 'unknown', 'a connection drop also reads as unknown');
  assert.match(disconnected.detail!, /connection closed/);
});

test('releasing a closed session closes its tab by its claim, and a target without a tab or a session releases nothing', async (t) => {
  const client = new FakeBridgeClient();
  await (await resolveAdapter(t, client)).create!();
  await releaseSession(t, client);
  assert.deepEqual(client.calls.at(-1), { operation: 'close_session', payload: {}, session: { sessionClaim: CLAIM } });
  assert.deepEqual(client.closedTabs, ['tab:8']);
  await releaseSession(t, client);
  assert.deepEqual(client.closedTabs, ['tab:8'], 'a session holding no tab has nothing to close');

  client.calls.length = 0;
  await releaseSession(t, client, null);
  await releaseSession(t, client, SESSION_ID, { ...target, targetId: 'another-target' });
  assert.deepEqual(client.calls, [], 'no session, or no exact configured target, sends nothing');
});

test('releasing a session\'s hold names its session claim and touches nothing else; a session-less release sends nothing', async (t) => {
  const client = new FakeBridgeClient();
  const resolver = composition(client).endpointResolver;
  await resolver.releaseHold(target, await resolutionContext(t, SESSION_ID));
  assert.deepEqual(client.calls, [{ operation: 'release_hold', payload: {}, session: { sessionClaim: CLAIM } }]);
  client.calls.length = 0;
  const recordedSession = { ...await resolutionContext(t, SESSION_ID), nativeLocator: LOCATOR };
  await resolver.releaseHold(target, recordedSession);
  await resolver.releaseSession(target, recordedSession);
  assert.deepEqual(client.calls.map(({ session }) => session), [
    { sessionClaim: CLAIM, conversationLocator: LOCATOR }, { sessionClaim: CLAIM, conversationLocator: LOCATOR },
  ], 'a session\'s recorded conversation finds its tab');

  client.calls.length = 0;
  await resolver.releaseHold(target, await resolutionContext(t, null));
  await resolver.releaseHold({ ...target, targetId: 'another-target' }, await resolutionContext(t, SESSION_ID));
  assert.deepEqual(client.calls, []);

  const refused = new FakeBridgeClient();
  refused.invoke = async () => ({ status: 'unknown', detail: 'native bridge invocation timed out' });
  await assert.rejects(() => composition(refused).endpointResolver
    .releaseHold(target, { workspaceRoot: '/', additionalWorkspaceRoots: [], sessionId: SESSION_ID }),
  /timed out/);
});

test('an adapter resolved outside any coordinator session names no claim, so it can only read a spare', async (t) => {
  const client = new FakeBridgeClient();
  const unbound = await resolveAdapter(t, client, null);
  await unbound.identify();
  await unbound.attach(LOCATOR);
  assert.deepEqual(client.calls.map(({ session }) => session), [{}, { conversationLocator: LOCATOR }]);
});

test('a running turn carries the page\'s settle diagnostic, so a reply that never settles says why', async (t) => {
  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);
  client.runningDetail = 'reply is still changing 60 s after it appeared (quiet 0 of 6 s needed); page hidden';
  const observed = await resolved.observe(LOCATOR, recorded(workerRequest('Answer exactly.')));
  assert.equal(observed.state.turn, 'running');
  assert.equal(observed.detail, client.runningDetail);
});

test('a turn the page can name no state for says what the page showed, so the paused task says why', async (t) => {
  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);
  client.detailState = 'unknown';
  client.runningDetail = 'no reply or busy control seen 40 s after submit (0 replies on the page, 0 before this turn; ' +
    'submitted in this page); page hidden';
  const observed = await resolved.observe(LOCATOR, recorded(workerRequest('Answer exactly.')));
  assert.equal(observed.state.turn, 'unknown');
  assert.equal(observed.detail, client.runningDetail);
});

test('only a page that showed the turn as sent acknowledges its delivery; sending and unknown readings never do', async (t) => {
  const client = new FakeBridgeClient();
  const resolved = await resolveAdapter(t, client);
  const request = workerRequest('Answer exactly.');
  client.runningDetail = "this turn's message not seen 30 s after submit (0 user turns on the page, 0 before this turn)";
  for (const state of ['sending', 'unknown'] as const) {
    client.detailState = state;
    const observed = await resolved.observe(LOCATOR, recorded(request));
    assert.deepEqual([observed.state.delivery, observed.state.turn], ['unknown', state === 'sending' ? 'running' : 'unknown'], state);
    assert.equal(observed.detail, client.runningDetail);
  }
  client.detailState = 'running';
  assert.equal((await resolved.observe(LOCATOR, recorded(request))).state.delivery, 'acknowledged');
  client.detailState = 'unknown';
  const acknowledged = recorded(request,
    { state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' } });
  assert.equal((await resolved.observe(LOCATOR, acknowledged)).state.delivery, 'acknowledged',
    'an acknowledgment the record holds is kept');
});

test('a target no surface serves resolves to why not, and the bridge is never invoked', async () => {
  const client = new FakeBridgeClient();
  const unserved = { ...target, targetId: `${target.targetId}:unserved` };
  const context = { workspaceRoot: '/workspace', additionalWorkspaceRoots: [] };
  assert.deepEqual(await composition(client).endpointResolver.resolve(unserved, context), UNSERVED);
  await composition(client).endpointResolver.releaseSession(unserved, { ...context, sessionId: SESSION_ID });
  assert.equal(client.calls.length, 0);
});

test('a reading outside its wire contract is refused by the field it breaks, never read as a turn', async (t) => {
  const turn = recorded(workerRequest('Answer exactly.'));
  const reply = { attemptId: 'attempt-1', responseId: 'response-1' };
  const readings: Array<[operation: 'observe' | 'collect', value: Record<string, string | string[]>, path: string]> = [
    ['observe', { attemptId: 'attempt-1', state: 'done' }, 'observe result.state'],
    ['observe', { attemptId: 'attempt-1', state: 'completed', responseId: 'a b' }, 'observe result.responseId'],
    ['collect', reply, 'collect result.text'],
    ['collect', { ...reply, text: ['The answer.'] }, 'collect result.text'],
  ];
  for (const [operation, value, path] of readings) {
    const client = new FakeBridgeClient();
    const original = client.respond.bind(client);
    client.respond = (asked, payload, conversation) => asked === operation
      ? { status: 'ok', value }
      : original(asked, payload, conversation);
    const adapter = await resolveAdapter(t, client);
    await assert.rejects(() => adapter[operation](LOCATOR, turn),
      (error) => error instanceof AdapterOperationError && (error as Error).message.startsWith(`${path} `), path);
  }
});

// Every finish is accepted: a reply the page attributed to the turn is its reply whatever it holds, and no bound of the
// app's own limits its length.
test('a reply the page attributed to the turn is collected as it is: empty, blank, or longer than a turn\'s text',
  async (t) => {
    const turn = recorded(workerRequest('Answer exactly.'));
    for (const text of ['', '  \n', 'x'.repeat(2 * 1024 * 1024)]) {
      const client = new FakeBridgeClient();
      client.replyText = text;
      const adapter = await resolveAdapter(t, client);
      const collected = await adapter.collect(LOCATOR, { ...turn, nativeTurnId: 'response-1' });
      assert.deepEqual(collected, { provenance: 'native_export_to_local', reply: text }, `${text.length} characters`);
    }
  });

test('a collect whose page does not read the turn as completed is a typed not-completed result, nothing collected', async (t) => {
  const client = new FakeBridgeClient();
  const original = client.respond.bind(client);
  client.respond = (operation, payload, conversation) => operation === 'collect'
    ? { status: 'unknown', detail: `${TURN_NOT_COMPLETED}: it reads as running` }
    : original(operation, payload, conversation);
  const adapter = await resolveAdapter(t, client);
  const turn = recorded(workerRequest('Answer exactly.'));
  await assert.rejects(() => adapter.collect(LOCATOR, turn),
    (error) => error instanceof NativeTurnNotCompletedError && /it reads as running/.test((error as Error).message));

  client.respond = (operation, payload, conversation) => operation === 'collect'
    ? { status: 'unknown', detail: 'native bridge invocation timed out' }
    : original(operation, payload, conversation);
  await assert.rejects(() => adapter.collect(LOCATOR, turn),
    (error) => !(error instanceof NativeTurnNotCompletedError) && /timed out/.test((error as Error).message));
});

// Right after a browser restart, a page check can find no account button in a background tab. Only a page that shows
// an account answers about it: another account is signed out for this binding, and an operation's page that drew no
// account marker is unread, never an answer about the account, so it never marks a signed-in account signed out. Each
// answer says, as the page check makes it, that nothing was sent, but a read of a turn cannot say: an operation that
// sends nothing made nothing, and a read of a turn on an unread page is a read that cannot say, its turn unknown.
test('a page that shows another account answers for its account as signed out, and an operation\'s page that shows ' +
  'none answers nothing about the account', async (t) => {
  const unrevealed = `${NO_ACCOUNT}: account identity marker is missing or ambiguous (account reveal: account button ` +
    'must resolve to one element (page shows 0))';
  for (const [detail, stage] of [[ANOTHER_ACCOUNT, 'page_mismatch'], [unrevealed, 'auth']] as const) {
    const client = new FakeBridgeClient();
    client.respond = (operation) => ({ status: 'unknown', detail, stage,
      sent: operation === 'observe' ? 'unknown' : false });
    const resolved = await resolveAdapter(t, client);
    for (const operation of [
      () => resolved.preflight!(LOCATOR, workerRequest('Answer exactly.')),
      () => resolved.submit(LOCATOR, recorded(workerRequest('Answer exactly.'))),
      () => resolved.identify(LOCATOR),
      ...detail === ANOTHER_ACCOUNT ? [() => resolved.observe(LOCATOR, recorded(workerRequest('Answer exactly.')))] : [],
    ]) {
      await assert.rejects(operation, (error) => detail === ANOTHER_ACCOUNT
        ? error instanceof NativeAccountUnusableError &&
          isDeepStrictEqual(error.answer, { state: 'signed_out', reason: 'Another account is signed in at chatgpt.com.' })
        : error instanceof AdapterOperationError && !(error instanceof NativeAccountUnusableError) &&
          error.madeNothing && error.message.endsWith(unrevealed), detail);
    }
    if (detail === ANOTHER_ACCOUNT) continue;
    const turn = recorded(workerRequest('Answer exactly.'));
    const read = await resolved.observe(LOCATOR, turn);
    assert.deepEqual(read.state, { ...turn.state, turn: 'unknown' }, 'its delivery kept, its turn unknown');
    assert.ok(read.detail?.endsWith(unrevealed), read.detail);
  }
});

// A prepare's menu step runs before its page check, and its note follows the check's outcome: a busy page whose menu
// did not open is still busy.
test('a prepare on a page busy with a reply made nothing and says the session is busy, whatever its menu step noted',
  async (t) => {
    for (const detail of [SESSION_BUSY, `${SESSION_BUSY} (menu step: model option must resolve to one element)`]) {
      const client = new FakeBridgeClient();
      const original = client.respond.bind(client);
      client.respond = (operation, payload, conversation) => operation === 'prepare_turn'
        ? { status: 'unknown', detail } : original(operation, payload, conversation);
      const resolved = await resolveAdapter(t, client);
      await assert.rejects(() => resolved.preflight!(LOCATOR, workerRequest('Answer exactly.')), (error) =>
        error instanceof NativeSessionBusyError && error.madeNothing &&
        error.message === `prepare turn unknown: ${detail}`, detail);
    }
  });

test('a submit the page pressed nothing for is not sent, while an uncertain submit stays observable', async (t) => {
  const turn = recorded(workerRequest('Answer exactly.'));
  const unsent = new FakeBridgeClient();
  const original = unsent.respond.bind(unsent);
  unsent.respond = (operation, payload, conversation) => operation === 'send_turn'
    ? { status: 'unknown', detail: `${TURN_NOT_SENT}: submit must resolve to one element (page shows 0)` }
    : original(operation, payload, conversation);
  await assert.rejects(() => resolveAdapter(t, unsent).then((adapter) => adapter.submit(LOCATOR, turn)),
    NativeTurnNotSentError);

  const uncertain = new FakeBridgeClient();
  const timedOut = uncertain.respond.bind(uncertain);
  uncertain.respond = (operation, payload, conversation) => operation === 'send_turn'
    ? { status: 'unknown', detail: 'native bridge invocation timed out' }
    : timedOut(operation, payload, conversation);
  const resolved = await resolveAdapter(t, uncertain);
  await assert.rejects(() => resolved.submit(LOCATOR, turn),
    (error) => !(error instanceof NativeTurnNotSentError) && /timed out/.test((error as Error).message));
  assert.equal((await resolved.observe(LOCATOR, turn)).state.turn, 'completed',
    'a send that may have reached the page is still observed');
});

test('a bridge answer is read by the fields the app reads: one carrying more, or lacking the rest, reads the same', async (t) => {
  class ExtraFieldClient extends FakeBridgeClient {
    extraOn: BridgeOperation | undefined;

    override respond(
      operation: BridgeOperation,
      payload: BridgeOperationPayload,
      conversation: string | undefined,
    ): BridgeHandlerResult {
      const result = super.respond(operation, payload, conversation);
      return result.status === 'ok' && operation === this.extraOn
        ? { ...result, value: { ...(result.value as Record<string, never>), extra: 1 } }
        : result;
    }
  }
  const client = new ExtraFieldClient();
  const resolved = await resolveAdapter(t, client);
  const turn = recorded(workerRequest('Answer exactly.'));
  const calls = {
    open_session: () => resolved.attach(LOCATOR),
    discover: () => resolved.identify(LOCATOR),
    observe: () => resolved.observe(LOCATOR, turn),
  } satisfies Partial<Record<BridgeOperation, () => Promise<unknown>>>;
  for (const operation of Object.keys(calls) as Array<keyof typeof calls>) {
    client.extraOn = undefined;
    const exact = await calls[operation]();
    client.extraOn = operation;
    assert.deepEqual(await calls[operation](), exact, `${operation} reads a field beyond its reads as nothing`);
  }

  // A collect reads its reply alone: the page matched the reply its observation named before it answered.
  const bare = new FakeBridgeClient();
  const respond = bare.respond.bind(bare);
  bare.respond = (operation, payload, conversation) => operation === 'collect'
    ? { status: 'ok', value: { text: 'The bare reply.' } }
    : respond(operation, payload, conversation);
  assert.deepEqual(await (await resolveAdapter(t, bare)).collect(LOCATOR, turn),
    { provenance: 'native_export_to_local', reply: 'The bare reply.' });
});
