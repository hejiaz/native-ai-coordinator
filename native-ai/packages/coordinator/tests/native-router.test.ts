import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  PENDING_NATIVE_LOCATOR,
  recordWorkspaceFile,
  type NativeSessionRecord,
  type ResolvedTarget,
} from '@native-ai/shared';
import { SEED_MODEL_NOTES, taskPlanningPreferencesFromPolicy, type DerivedTarget } from '@native-ai/policy';
import {
  plannerReplySchema, renderFullBrief, resolveSend, validateExecutableDispatch,
  type BriefSnapshot, type PlannerDecision, type RouterInput,
} from '@native-ai/routing';
import {
  AdapterOperationError, NativeSessionLostError, NativeTurnNotCompletedError,
  NativeTurnNotSentError, browserTurn, fitsBrowserTurn, resolveReadyFileInputs,
  type NativeAdapter, type RecordedTurn,
} from '@native-ai/endpoint';
import { presentSource, publishArtifact } from '@native-ai/workspace';
import type { EndpointResolutionContext } from '../src/runtime/contracts.ts';
import {
  CoordinatorDatabase, CoordinatorService, DurableNativeRouter, RouterTurnLostError, RouterTurnPendingError,
  stepFilesNotInline,
} from '../src/index.ts';
import { writeTask } from './database-test-support.ts';
import {
  RouterAdapter, TARGET, beginSendOf, targets, createRoutedTask, input, nativeRouter, policy, reserveRouterTurn,
  routedService, routerContext, routerTurn, setup,
} from './native-router-support.ts';
import { assignmentAuthority, workerRequest } from './canonical-fixtures.ts';
import { leaseSend } from './send-authority-support.ts';
import { cancellationWrites, FakeClock, ManualClock } from './service-test-support.ts';
import { offerTargets, signedOut } from './target-support.ts';

// Complete replay text of two native reports, with section symbols spelled out. The lemma review's decisive correction
// is at the end, and the quote comparison's differences follow its introductory measurements, so neither is in the
// reply's truncated excerpt.
const REPORT_CAPTURES = [
  { file: 'lemma-review-report.replay.md', sha256: 'e0ebabeb0472ea95e66fee90a43f0c4a790101dc0b965cceb3f9b843608cb9cd',
    decisive: 'The literal current Lemma 3 requires compactness' },
  { file: 'quote-comparison-report.replay.md', sha256: '20bb5c7197d11cf3a02d5c2181fc0ca2b141fd5b6d2c32bcf52728c1f1a745d5',
    decisive: 'Tax charged at 8.25% on the $238 subtotal' },
] as const;

/** A turn as its chat is sent it: its message text and the files attached to it. */
type PresentedTurn = Awaited<ReturnType<typeof browserTurn>>;

/** Whether `turn` attaches a file whose text holds `text`. */
const attaches = (turn: PresentedTurn, text: string) => turn.attachments.some((file) => file.text.includes(text));

/** The text `turn` attaches under the name `name`. */
const attachedAs = (turn: PresentedTurn, name: string) => turn.attachments.find((file) => file.name === name)?.text;

/**
 * A planner on a chat that takes its files attached, through the queued router lifecycle and the existing snapshot
 * transport: `presented` keeps each turn its chat is sent, composed as the browser adapter composes it, and `publish`
 * records a file a step wrote.
 */
async function chatPlanner(t: TestContext, instanceId: string) {
  const { database, workspaceRoot } = await setup(t);
  const offered = targets();
  offered[0]!.entry.operations.workspace_read = { support: 'supported', evidence: 'policy_assessment' };
  offerTargets(database, offered);
  const adapter = new RouterAdapter();
  let surface!: EndpointResolutionContext;
  const presented: PresentedTurn[] = [];
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (locator, turn) => {
    const files = await resolveReadyFileInputs(turn.request, surface.resolveArtifact);
    const received = await surface.receivedInputRevisions?.();
    presented.push(await browserTurn(turn.request, files,
      { tier: 'snapshot', workspaceRoot, ...received ? { received } : {} }));
    return submit(locator, turn);
  };
  const router = nativeRouter({ database, endpointResolver: {
    resolve: async (_target, context) => { surface = context; return adapter; },
  }, instanceId });
  const publish = async (artifactId: string, relPath: string, content: string, producerAttemptId: string) => {
    const file = { ...await publishArtifact({ artifactId, workspaceDir: workspaceRoot, workspaceId: 'workspace',
      relPath, bytes: content, producerAttemptId }),
    provenance: 'native_export_to_local' as const, accessMethod: 'snapshot' as const };
    await database.putArtifact('task', file, '2026-09-19T00:00:02.000Z');
    return file;
  };
  return { database, workspaceRoot, adapter, router, presented, publish, surface: () => surface };
}

/** The steps a task sent, one for each of `outcomes` and labelled in order, as the planning input lists them. */
function stepsOf(outcomes: readonly { assignmentId: string }[]) {
  return outcomes.map(({ assignmentId }, index) => ({ label: `step-${index + 1}`, assignmentId, artifactIds: [] }));
}

/** A current outcome of step `index` whose files are `files`, the first its reply. */
function currentOutcome(index: number, files: readonly { artifactId: string }[]) {
  return {
    assignmentId: `assignment:worker-${index}`, status: 'candidate_ready' as const,
    finding: `Native reply excerpt: step ${index} begins`, relevance: 'current' as const, producerTarget: TARGET,
    artifactIds: files.map(({ artifactId }) => artifactId), replyArtifactId: files[0]!.artifactId,
  };
}

/** Existing queued router lifecycle and existing snapshot transport, with one current replayed report. */
async function reportContinuation(t: TestContext, capture: typeof REPORT_CAPTURES[number] = REPORT_CAPTURES[0]) {
  const { database, workspaceRoot, adapter, router, presented, publish, surface } = await chatPlanner(t, 'report-reader');
  await router.decide(input(), routerContext());
  await database.finishRouting('route', 'completed', {}, '2026-09-19T00:00:01.000Z');
  const bytes = await readFile(new URL(`./fixtures/${capture.file}`, import.meta.url), 'utf8');
  const report = await publish('artifact:worker:reply', 'working/report.md', bytes, 'worker');
  assert.equal(report.revisionHash, capture.sha256, 'fixture bytes match the declared replay text');
  const extra = await publish('artifact:worker:changed-file', 'working/changed-source.txt', 'other output', 'worker');
  const prior = await publish('artifact:old-worker:reply', 'working/old-report.md', 'old report', 'old-worker');
  const outcomeContext = [
    { assignmentId: 'assignment:worker', status: 'candidate_ready' as const,
      finding: `Native reply excerpt: ${bytes.slice(0, 600)}…[truncated]`, relevance: 'current' as const,
      producerTarget: TARGET, artifactIds: [report.artifactId, extra.artifactId], replyArtifactId: report.artifactId },
    { assignmentId: 'assignment:old-worker', status: 'candidate_ready' as const,
      finding: 'Native reply excerpt: old result', relevance: 'prior' as const, producerTarget: TARGET,
      artifactIds: [prior.artifactId], replyArtifactId: prior.artifactId },
  ];
  const routed = { ...input(), artifacts: [report, extra, prior], outcomeContext, steps: stepsOf(outcomeContext) };
  await database.beginRouting({ routingRunId: 'route-report', taskId: 'task', inputRevision: 1, policyRevision: 1,
    payload: {}, at: '2026-09-19T00:00:03.000Z' });
  const context = { ...routerContext(), routingRunId: 'route-report' };
  return { database, workspaceRoot, adapter, router, report, extra, bytes, routed, context, presented, publish, surface };
}

// The folder's one profile file is shared by every task planned in it, so its bytes follow the folder's accounts, not
// the options one task may use: a task that may use no worker still writes the profiles every task in the folder reads.
test('the model profiles are one file in the folder\'s app folder, written from the folder\'s accounts', async (t) => {
  const { database, workspaceRoot, router } = await chatPlanner(t, 'profiles');
  await router.decide({ ...input(), eligible: [], unavailable: [] }, routerContext());
  const profiles = await readFile(join(workspaceRoot, '.native-ai', 'model-profiles.md'), 'utf8');
  assert.match(profiles, /\n## fake\n/, 'the folder\'s account is profiled though this task may not use it');
  const recorded = (await database.listArtifacts('task')).map(({ relativePath }) => relativePath);
  assert.ok(recorded.includes('.native-ai/model-profiles.md'), recorded.join(', '));
  assert.ok(!recorded.some((path) => path.startsWith('.native-ai/tasks/') && path.endsWith('/model-profiles.md')),
    'no task folder holds its own copy');
});

for (const capture of REPORT_CAPTURES) {
  test(`planner continuation receives the complete current ${capture.file} and its step's other file at their pinned revisions`, async (t) => {
    const fixture = await reportContinuation(t, capture);
    await fixture.router.decide(fixture.routed, fixture.context);
    const sent = (await fixture.database.readRouterTurn('route-report'))!;
    assert.equal(sent.briefing?.mode, 'delta');
    assert.deepEqual(await besideProfiles(fixture.database, sent.request.inputArtifactIds), [fixture.report.artifactId, fixture.extra.artifactId],
      'attach the current step\'s saved reply and the other file it wrote, not a prior step\'s report');
    assert.deepEqual(await revisionsBesideProfiles(fixture.database, sent.request),
      { [fixture.report.artifactId]: fixture.report.revisionHash, [fixture.extra.artifactId]: fixture.extra.revisionHash },
      'the durable turn owns its exact input revisions');
    assert.equal(attachedAs(fixture.presented[1]!, 'changed-source.txt'), 'other output',
      'the step\'s other file arrives whole');
    assert.equal(attachedAs(fixture.presented[1]!, 'report.md'), fixture.bytes,
      'the existing snapshot path hands in every report byte');
    assert.ok(attaches(fixture.presented[1]!, capture.decisive), 'the decisive material survives beyond the excerpt');
    assert.ok(!fixture.presented[1]!.text.includes(capture.decisive), 'the message itself holds no report text');
    assert.ok(!sent.request.objective.includes(fixture.routed.outcomeContext[0]!.finding),
      'planner metadata does not carry a competing truncated copy of the report');
    assert.match(sent.request.objective, /\n- step-1, \S+: replied and wrote working\/changed-source\.txt, both attached\.\n/);
    assert.match(sent.request.objective, /\n- step-2, \S+, for an earlier instruction: replied in working\/old-report\.md \(not supplied\)\.(\n|$)/,
      'a prior report not attached is said to have replied, with no excerpt standing in for it');
    assert.doesNotMatch(sent.request.objective, /Native reply excerpt/);
    assert.ok(fixture.presented[1]!.text.includes(`\n- step-1's reply: ${fixture.report.relativePath} (attached as ` +
      'report.md)'), 'under its heading');
  });
}

// A chat planner cannot open a folder path, so a rule stated only in the folder's README.md ("Anything computed should
// be reproducible from files in this folder") reaches it only as the file's text, carried at its revision.
test('a chat planner\'s turn carries the user\'s folder file at its revision, and names it once its chat holds it',
  async (t) => {
    const { database, workspaceRoot, router, presented } = await chatPlanner(t, 'folder-reader');
    const readme = '# Questions\n\nAnything computed should be reproducible from files in this folder.\n';
    await writeFile(join(workspaceRoot, 'README.md'), readme);
    const routed = { ...input(), workspaceFiles: ['README.md'] };
    await router.decide(routed, routerContext());
    const first = (await database.readRouterTurn('route'))!.request;
    const file = await recordWorkspaceFile(workspaceRoot, 'workspace', 'task', 'README.md');
    assert.deepEqual(await besideProfiles(database, first.inputArtifactIds), [file.artifactId], 'the first planner turn carries README.md');
    assert.deepEqual(await revisionsBesideProfiles(database, first),
      { [file.artifactId]: file.revisionHash }, 'at the revision the folder holds');
    assert.equal(attachedAs(presented[0]!, 'README.md'), readme, 'the chat is sent its bytes whole');
    assert.ok(first.objective.endsWith('\n\nFILES (the user\'s, in the folder):\n- README.md'), first.objective);
    assert.ok(presented[0]!.text.includes('\n\nFILES (the user\'s, in the folder):\n- README.md\n\n' +
      'Attached to this message:\n- README.md (attached)\n- .native-ai/model-profiles.md (attached as model-profiles.md)'), 'the brief lists it under the user\'s ' +
      'files, which a step is handed by naming its path, attached before the model profiles');

    await database.finishRouting('route', 'completed', {}, '2026-09-19T00:00:01.000Z');
    await database.beginRouting({ routingRunId: 'route-next', taskId: 'task', inputRevision: 1, policyRevision: 1,
      payload: {}, at: '2026-09-19T00:00:02.000Z' });
    await router.decide(routed, { ...routerContext(), routingRunId: 'route-next' });
    assert.deepEqual(await besideProfiles(database, (await database.readRouterTurn('route-next'))!.request.inputArtifactIds), [file.artifactId],
      'the next turn carries it again');
    assert.ok(!attaches(presented[1]!, readme), 'its chat holds those bytes, so they are not sent again');
    const next = (await database.readRouterTurn('route-next'))!.request.objective;
    assert.doesNotMatch(next, /README\.md|OTHER FILES/,
      'recorded since, the unchanged file stays the user\'s, which the chat was shown under FILES');
  });

/** A file selected from a prior task, with that task's pinned identity, through native inline presentation. */
async function selectedInputReplay(t: TestContext) {
  const fixture = await chatPlanner(t, 'selected-input');
  const capture = JSON.parse(await readFile(new URL('./fixtures/selected-input.replay.json', import.meta.url), 'utf8'));
  const { database, workspaceRoot, adapter } = fixture;
  const task = (await database.readTask('task'))!;
  const sourceTask = { ...task, taskId: capture.sourceTaskId };
  const at = task.createdAt;
  await database.createTask(sourceTask,
    { instructionId: 'source-instruction', taskId: sourceTask.taskId, revision: 1, text: capture.goal, createdAt: at },
    { eventId: 'source-event', taskId: sourceTask.taskId, source: 'user', correlationId: 'source-event',
      type: 'instruction', payload: {}, receivedAt: at },
    { queueItemId: 'source-route', taskId: sourceTask.taskId, kind: 'route', urgency: 1, availableAt: at,
      leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: at, updatedAt: at });
  await writeFile(join(workspaceRoot, capture.relativePath), capture.notes);
  const selected = await recordWorkspaceFile(workspaceRoot, 'workspace', sourceTask.taskId, capture.relativePath);
  assert.equal(selected.artifactId, capture.selectedArtifactId, 'the capture replays the selected prior-task identity');
  assert.equal(selected.revisionHash, capture.revision);
  await database.putArtifact(sourceTask.taskId, selected, at);
  const constraints = { requiredArtifactIds: [selected.artifactId] };
  await writeTask(database, { ...task, constraints });
  // Only the provider destination is substituted; the native proposal's instruction and path input stay as the fixture
  // holds them.
  adapter.collect = async () => ({ provenance: 'native_write', reply: JSON.stringify({ ...capture.decision,
    steps: capture.decision.steps.map((step: object) => ({ ...step, to: 'fake/work/model' })),
  }) });
  const routed: RouterInput = { ...input(), taskConstraints: constraints, workspaceFiles: [capture.relativePath],
    artifacts: await database.listArtifacts('task'),
    operationSupportByTarget: { [TARGET.targetId]: ['attach', 'submit', 'observe', 'collect', 'workspace_read'] },
  };
  return { ...fixture, capture, selected, routed };
}

test('a selected file keeps its identity through native planning and path dispatch', async (t) => {
  const { database, router, routed, selected, presented, capture } = await selectedInputReplay(t);
  routed.artifacts = await database.listArtifacts('task');
  const identities = routed.artifacts.map(({ artifactId }) => artifactId);
  const decision = await router.decide(routed, routerContext());
  const { request } = (await database.readRouterTurn('route'))!;
  assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [selected.artifactId], 'carry the selected input, not a competing copy');
  assert.equal(attachedAs(presented[0]!, capture.relativePath), capture.notes,
    'the native planner receives the complete recorded notes');
  const current = { ...routed, artifacts: await database.listArtifacts('task') };
  assert.deepEqual((await recordedBesideProfiles(database)).map(({ artifactId }) => artifactId), identities,
    'no additional identity is minted');
  assert.equal(decision.kind, 'send');
  if (decision.kind !== 'send') throw new Error('the captured native proposal is a send');
  const [action] = resolveSend(decision, current, []).actions;
  assert.deepEqual(action!.artifactIds, [selected.artifactId]);
  assert.deepEqual(action!.artifactRevisions, { [selected.artifactId]: selected.revisionHash });
  assert.deepEqual(validateExecutableDispatch(action!, current), { ok: true }, 'the real path input satisfies the selected requirement');
});

// The selected file is carried only while its send would take it at the revision the task selected. Past that, the
// send would refuse the planner's own turn, so the planner could neither ask nor finish and its task would pause after
// three; the file is left out and named by its path instead.
for (const state of ['changed', 'removed'] as const)
test(`a selected input ${state} before inline planning is left out of the planner's turn and named by its path`,
  async (t) => {
    const { database, router, workspaceRoot, routed, capture, adapter } = await selectedInputReplay(t);
    const path = join(workspaceRoot, capture.relativePath);
    if (state === 'changed') await writeFile(path, 'Changed after the user selected the file.\n');
    else await rm(path);
    if (state === 'removed') routed.workspaceFiles = [];
    await router.reserve(routed, routerContext());
    await router.settle();
    const turn = (await database.readRouterTurn('route'))!;
    assert.deepEqual(await besideProfiles(database, turn.request.inputArtifactIds), [], 'the turn carries no revision its send would refuse');
    assert.equal(adapter.submissions, 1, 'the planner is asked');
    assert.notEqual(turn.sendStartedAt, undefined);
    assert.match(turn.request.objective, state === 'changed'
      ? /\n\nFILES \(the user's, in the folder\):\n- my-notes\.md$/ : /\n\nOTHER FILES:\n- my-notes\.md\n/,
    'the brief names the file by its path, as it names a file the turn does not carry');
  });

// The chat holds a folder file an earlier turn sent, which the transport does not send again: a later turn that shows
// the user's files again, for a new one, lists it by path, as it does a file that does not follow the brief.
test('a chat planner\'s later turn lists by path a folder file its chat holds when it shows the user\'s files again',
  async (t) => {
    const { database, workspaceRoot, router, presented } = await chatPlanner(t, 'held-folder');
    const readme = '# Questions\n\nAnswer both questions.\n';
    await writeFile(join(workspaceRoot, 'README.md'), readme);
    await router.decide({ ...input(), workspaceFiles: ['README.md'] }, routerContext());
    await database.finishRouting('route', 'completed', {}, '2026-09-19T00:00:01.000Z');
    const notes = 'Notes added since.\n';
    await writeFile(join(workspaceRoot, 'notes.md'), notes);
    await database.beginRouting({ routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 1,
      payload: {}, at: '2026-09-19T00:00:02.000Z' });
    await router.decide({ ...input(), workspaceFiles: ['README.md', 'notes.md'] },
      { ...routerContext(), routingRunId: 'route-2' });
    assert.equal((await database.readRouterTurn('route-2'))!.briefing?.mode, 'delta');
    assert.ok(presented[1]!.text.endsWith('\n\nFILES (the user\'s, in the folder):\n- README.md\n- notes.md\n\n' +
      'Attached to this message:\n- notes.md (attached)'), presented[1]!.text);
    assert.deepEqual(presented[1]!.attachments.map(({ name, text }) => [name, text]), [['notes.md', notes]]);
  });

test('a folder file the snapshot transport cannot attach stays listed by path, and the rest are carried', async (t) => {
  const { database, workspaceRoot, router, presented } = await chatPlanner(t, 'folder-reader');
  await writeFile(join(workspaceRoot, 'README.md'), 'Read the figures.\n');
  await writeFile(join(workspaceRoot, 'figure.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await writeFile(join(workspaceRoot, 'large.txt'), 'x'.repeat(1024 * 1024 + 1));
  await router.decide({ ...input(), workspaceFiles: ['README.md', 'figure.png', 'large.txt'] }, routerContext());
  const { request } = (await database.readRouterTurn('route'))!;
  const readme = await recordWorkspaceFile(workspaceRoot, 'workspace', 'task', 'README.md');
  assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [readme.artifactId],
    'a file that is not text, or past the per-file bound, is not carried; the text file is');
  assert.ok(request.objective.endsWith('\n\nFILES (the user\'s, in the folder):\n- README.md\n- figure.png\n- large.txt'),
    request.objective);
  assert.equal(attachedAs(presented[0]!, 'README.md'), 'Read the figures.\n');
});

// The folder listing names every regular file; one this process may not read is left out of the turn like one the
// transport cannot inline, never failing the route.
test('a folder file the router may not read stays listed by path, and the rest are carried', async (t) => {
  const { database, workspaceRoot, router } = await chatPlanner(t, 'unreadable-folder-file');
  await writeFile(join(workspaceRoot, 'README.md'), 'Read the notes.\n');
  await writeFile(join(workspaceRoot, 'private.md'), 'Not for this process.\n');
  await chmod(join(workspaceRoot, 'private.md'), 0o000);
  await router.decide({ ...input(), workspaceFiles: ['README.md', 'private.md'] }, routerContext());
  const { request } = (await database.readRouterTurn('route'))!;
  const readme = await recordWorkspaceFile(workspaceRoot, 'workspace', 'task', 'README.md');
  assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [readme.artifactId]);
  assert.ok(request.objective.endsWith('\n\nFILES (the user\'s, in the folder):\n- README.md\n- private.md'),
    request.objective);
});

// The folder listing names every regular file, one whose name the workspace's path rule refuses included (on a Mac, a
// Finder name with a slash is stored with a colon); the reader refuses it, so it is left out of the turn by path like
// one this process may not read, never failing the route.
test('a folder file whose name the workspace refuses as a path stays listed by path, and the rest are carried',
  async (t) => {
    const { database, workspaceRoot, router } = await chatPlanner(t, 'refused-name-folder-file');
    await writeFile(join(workspaceRoot, 'C:C++ notes.md'), 'Notes on C and C++.\n');
    await writeFile(join(workspaceRoot, 'README.md'), 'Read the notes.\n');
    await writeFile(join(workspaceRoot, 'win\\notes.md'), 'Notes with a backslash in their name.\n');
    await router.decide({ ...input(), workspaceFiles: ['C:C++ notes.md', 'README.md', 'win\\notes.md'] },
      routerContext());
    const { request } = (await database.readRouterTurn('route'))!;
    const readme = await recordWorkspaceFile(workspaceRoot, 'workspace', 'task', 'README.md');
    assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [readme.artifactId]);
    assert.ok(request.objective.endsWith(
      '\n\nFILES (the user\'s, in the folder):\n- C:C++ notes.md\n- README.md\n- win\\notes.md'), request.objective);
  });

// A transferred file keeps its source's provenance, a user's file's included; only its producer says it came from
// another source.
test('a folder file another source recorded, such as one transferred in, is left as that source recorded it',
  async (t) => {
    const { database, workspaceRoot, router } = await chatPlanner(t, 'transfer-reader');
    const transferred = { ...await publishArtifact({ artifactId: 'artifact:transfer:one', workspaceDir: workspaceRoot,
      workspaceId: 'workspace', relPath: 'notes.md', bytes: 'Notes from another workspace.\n',
      producerAttemptId: 'transfer:grant:one' }),
    provenance: 'user_supplied' as const, derivedFromArtifactId: 'artifact:user:source' };
    await database.putArtifact('task', transferred, '2026-09-19T00:00:00.500Z');
    await router.decide({ ...input(), workspaceFiles: ['notes.md'], artifacts: [transferred] }, routerContext());
    assert.deepEqual(await besideProfiles(database, (await database.readRouterTurn('route'))!.request.inputArtifactIds), [],
      'it is not carried as the user\'s folder file');
    assert.deepEqual((await recordedBesideProfiles(database)).map(({ artifactId, readiness }) => [artifactId, readiness]),
      [[transferred.artifactId, 'ready']], 'nor recorded again as one');
  });

// A step's reply can point at a file the step wrote beside it ("The full answers are in …answers.md"), so the next
// planner turn carries the step's files with its reply, each one a chat reads attached.
test('a chat planner\'s turn after a step carries the files the step wrote beside its reply, those a chat reads attached',
  async (t) => {
    const { database, router, presented, publish } = await chatPlanner(t, 'step-reader');
    const reply = await publish('artifact:worker-1:reply', 'working/step-1.md',
      'I answered both questions. The full answers are in working/output-1/answers.md.', 'worker-1');
    const answersText = '# Answers\n\nThe README asks that anything computed be reproducible from files in this folder.\n';
    const answers = await publish('artifact:worker-1:answers', 'working/output-1/answers.md', answersText, 'worker-1');
    const exported = await publish('artifact:worker-1:pdf', 'working/output-1/report.pdf', '%PDF-1.7\n%%EOF\n', 'worker-1');
    await router.decide({
      ...input(), artifacts: [reply, answers, exported], outcomeContext: [currentOutcome(1, [reply, answers, exported])],
      steps: [{ label: 'step-1', assignmentId: 'assignment:worker-1',
        artifactIds: [reply.artifactId, answers.artifactId, exported.artifactId] }],
    }, routerContext());
    const { request } = (await database.readRouterTurn('route'))!;
    assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [reply.artifactId, answers.artifactId],
      'the reply and the file it points to; the exported PDF needs a native file reader');
    assert.deepEqual(await revisionsBesideProfiles(database, request),
      { [reply.artifactId]: reply.revisionHash, [answers.artifactId]: answers.revisionHash });
    assert.equal(attachedAs(presented[0]!, 'answers.md'), answersText, 'answers.md arrives whole');
    assert.match(request.objective,
      /\n- step-1, \S+: replied and wrote working\/output-1\/answers\.md and working\/output-1\/report\.pdf; the reply and working\/output-1\/answers\.md are attached\.\n/,
      'the step\'s line names the files it wrote by their paths, and which are attached');
    assert.ok(presented[0]!.text.includes('\n- working/output-1/answers.md, written by step-1 (attached as answers.md)'),
      'answers.md is attached under its heading');
    assert.doesNotMatch(request.objective, /OTHER FILES/, 'each of the step\'s files is named once, on its line');
  });

// A reply carried whole under a friendly heading still shows its separately selectable text path in that heading.
test('an attached reply has a selectable text path beside its step association in the actual browser payload', async (t) => {
  const capture = JSON.parse(await readFile(new URL('./fixtures/reply-reference.replay.json', import.meta.url), 'utf8'));
  const { database, workspaceRoot, router, presented, publish } = await chatPlanner(t, 'reply-reference');
  const reply = await publish('artifact:research:reply', capture.replyPath, capture.replyText, 'worker-1');
  const pdf = await publish('artifact:research:pdf', capture.pdfPath, '%PDF-1.7\n%%EOF\n', 'worker-1');
  const routed = { ...input(), artifacts: [reply, pdf], outcomeContext: [currentOutcome(1, [reply, pdf])],
    steps: [{ label: 'step-1', assignmentId: 'assignment:worker-1', artifactIds: [reply.artifactId, pdf.artifactId] }] };
  await router.decide(routed, routerContext());
  const { request } = (await database.readRouterTurn('route'))!;
  assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [reply.artifactId], 'planner transport carries text, not PDF bytes');
  const sent = presented[0]!;
  const name = reply.relativePath.slice(reply.relativePath.lastIndexOf('/') + 1);
  const heading = sent.text.split('\n').find((line) => line.startsWith(`- ${capture.nativeHeading}`));
  assert.equal(heading, `- ${capture.nativeHeading}: ${reply.relativePath} (attached as ${name})`,
    'the heading names the reply\'s own selectable path beside its friendly name');
  assert.equal(attachedAs(sent, name), capture.replyText, 'all captured reply bytes are attached once');
  assert.equal(sent.attachments.filter((file) => file.text === capture.replyText).length, 1);
  assert.match(sent.text, /inputs \(optional\): file paths, earlier steps' output files/);
  assert.doesNotMatch(sent.text, /artifact:research:|revisionHash/);

  const select = (reference: string) => resolveSend({ kind: 'send', steps: [
    { to: 'fake/work/model', instruction: 'Review the supplied report.', inputs: [reference] },
  ] }, routed, ['step-1']).actions[0]!;
  const pathFromHeading = heading!.slice(`- ${capture.nativeHeading}: `.length, -` (attached as ${name})`.length);
  const textOnly = select(pathFromHeading);
  assert.deepEqual(textOnly.artifactIds, [reply.artifactId]);
  assert.deepEqual(textOnly.artifactRevisions, { [reply.artifactId]: reply.revisionHash });
  assert.throws(() => select(capture.nativeHeading), /no file the brief lists/, 'no new alias is introduced');
  const bundle = select('step-1');
  assert.deepEqual(bundle.artifactIds, [reply.artifactId, pdf.artifactId], 'a step still means all its outputs');
  const workerText = async (action: typeof textOnly) => {
    const next = workerRequest({ attemptId: 'review', taskId: 'task', assignmentId: 'review', instructionRevision: 1,
      objective: 'Review the supplied report.', inputArtifactIds: action.artifactIds,
      inputArtifactRevisions: action.artifactRevisions });
    const files = await resolveReadyFileInputs(next, async (id) => ({
      artifact: routed.artifacts.find(({ artifactId }) => artifactId === id)!, sourceRoot: workspaceRoot,
    }));
    return browserTurn(next, files, { tier: 'snapshot', workspaceRoot });
  };
  assert.equal(attachedAs(await workerText(textOnly), name), capture.replyText,
    'the selected text is the complete pinned file');
  await assert.rejects(workerText(bundle), new RegExp(capture.refusal), 'explicit PDF selection remains refused');
});

// A step's file still recorded as ready can be gone from the folder by the next planner turn (renamed, or removed by the
// user). Its send would refuse it, and that refusal would be the planner's own turn, so the turn leaves it out and its
// step's result line names it by its path, as it names any file the turn does not carry.
test('a step\'s file gone from the folder before a chat planner\'s turn is left out of it and named by its path',
  async (t) => {
    const { database, workspaceRoot, adapter, router, publish } = await chatPlanner(t, 'gone-file');
    const reply = await publish('artifact:worker-1:reply', 'working/step-1.md', 'See answers.md.', 'worker-1');
    const answers = await publish('artifact:worker-1:answers', 'working/output-1/answers.md', '# Answers\n', 'worker-1');
    await rm(join(workspaceRoot, 'working/output-1/answers.md'));
    const outcomeContext = [currentOutcome(1, [reply, answers])];
    await router.reserve({ ...input(), artifacts: [reply, answers], outcomeContext, steps: stepsOf(outcomeContext) },
      routerContext());
    await router.settle();
    const sent = (await database.readRouterTurn('route'))!;
    assert.deepEqual(await besideProfiles(database, sent.request.inputArtifactIds), [reply.artifactId], 'the turn carries no file its send would refuse');
    assert.equal(adapter.submissions, 1, 'the planner is asked');
    assert.notEqual(sent.sendStartedAt, undefined);
    assert.match(sent.request.objective,
      /\n- step-1, \S+: replied and wrote working\/output-1\/answers\.md; the reply is attached\.(\n|$)/);
  });

// Through the service: carrying a step's reply the user removed or edited (the task's folder holds only files, as its
// README says) would make the send refuse the planner's next turn. A refused turn gives no decision, so the planner
// would be asked again on the same files without ever being reached, and the task would pause as routing_rejected after
// three. The turn goes out without the file instead, whether its planner takes its files inline or reads the folder
// itself; so it does for a reply this process can no longer read as a regular file, which the send refuses as well:
// replaced by a folder, made unreadable, or replaced by a link out of the folder.
const SEND_ONE_STEP =
  '```json\n{"kind": "send", "steps": [{"to": "fake/work/model", "instruction": "Answer the two questions."}]}\n```';
for (const planner of ['chat', 'folder'] as const)
for (const state of [
  'removed', 'edited', 'replaced by a folder', 'made unreadable', 'replaced by a link out of the folder',
] as const)
test(`a step's reply ${state} before a ${planner} planner's next turn is left out of it, and the planner decides`,
  async (t) => {
    const { database, workspaceRoot } = await setup(t, false);
    if (planner === 'folder') {
      const offered = targets();
      offered[0]!.entry.liveWorkspace = true;
      offered[0]!.entry.operations.workspace_read = { support: 'supported', evidence: 'policy_assessment' };
      offerTargets(database, offered);
    }
    const adapter = new RouterAdapter();
    // The planner's chat and the step's session are conversations of their own.
    adapter.create = async () => ({ locator: `chat-${++adapter.createCalls}` });
    const identify = adapter.identify.bind(adapter);
    adapter.identify = async (locator?: string) => ({ ...await identify(), nativeLocator: locator ?? null });
    const briefs: string[] = [];
    const submit = adapter.submit.bind(adapter);
    adapter.submit = async (locator: string, turn: RecordedTurn) => {
      if (turn.request.requestKind === 'router') briefs.push(turn.request.objective);
      return submit(locator, turn);
    };
    // The planner sends one step, then finishes; the step replies with its answers.
    const finish = adapter.collect.bind(adapter);
    const native: NativeAdapter = adapter;
    native.collect = async (_locator, turn) => turn.request.requestKind !== 'router'
      ? { provenance: 'native_write' as const, reply: '1. Yes.\n2. No.\n' }
      : briefs.length === 1 ? { provenance: 'native_write' as const, reply: SEND_ONE_STEP } : finish();
    const { service, drain, clock } = routedService(database, { resolve: async () => adapter });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    // One queue item at a time until the step's reply is saved; the user then removes or edits it.
    let reply: Awaited<ReturnType<CoordinatorDatabase['listArtifacts']>>[number] | undefined;
    for (let item = 0; !reply; item++) {
      assert.ok(item < 50, 'the step replies');
      if ((await service.runUntilIdle({ maxOperations: 1 })).processed === 0) {
        clock.advanceTo((await database.nextQueueWakeAt())!);
      }
      reply = (await database.listArtifacts(task.taskId)).find(({ producerAttemptId }) => producerAttemptId);
    }
    const path = join(workspaceRoot, reply.relativePath);
    if (state === 'edited') await writeFile(path, 'Edited by the user.\n');
    else if (state === 'made unreadable') await chmod(path, 0o000);
    else {
      await rm(path);
      if (state === 'replaced by a folder') await mkdir(path);
      if (state === 'replaced by a link out of the folder') {
        const outside = join(workspaceRoot, '..', 'outside-reply.md');
        await writeFile(outside, '1. Yes.\n2. No.\n');
        await symlink(outside, path);
      }
    }
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the planner finishes');
    assert.equal(briefs.length, 2, 'the planner is asked once more');
    assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'router_decision_rejected'),
      'and its turn is not refused');
    const [chat] = (await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router');
    const last = (await database.listTurnsBySession(chat!.sessionId)).at(-1)!;
    assert.deepEqual(await besideProfiles(database, last.request.inputArtifactIds), [], 'its turn carries no file its send would refuse');
    assert.ok(briefs[1]!.includes(planner === 'chat' ? `\n- step-1, fake/work/model: replied in ${reply.relativePath} (not supplied).\n`
      : `\n- step-1, fake/work/model: replied in ${reply.relativePath}.\n`), briefs[1]);
  });

// A full brief is written as if its chat held nothing: after an unparseable reply, which a planner can send, the router
// sends it again in the same chat, so every file it says is attached ("both attached", FILES) is carried again.
test('a chat planner\'s full brief sent again in its chat carries again every file it says follows', async (t) => {
  const { database, workspaceRoot, adapter, router, presented, publish } = await chatPlanner(t, 'rebrief');
  const readme = '# Questions\n\nAnswer both questions.\n';
  await writeFile(join(workspaceRoot, 'README.md'), readme);
  const routed = { ...input(), workspaceFiles: ['README.md'] };
  await router.decide(routed, routerContext());
  await database.finishRouting('route', 'completed', {}, '2026-09-19T00:00:01.000Z');
  const replyText = 'Both are answered in answers.md.\n';
  const answersText = '# Answers\n\n1. Yes.\n2. No.\n';
  const reply = await publish('artifact:worker-1:reply', 'working/step-1.md', replyText, 'worker-1');
  const answers = await publish('artifact:worker-1:answers', 'working/output-1/answers.md', answersText, 'worker-1');
  const later = {
    ...routed, artifacts: [reply, answers], outcomeContext: [currentOutcome(1, [reply, answers])],
    steps: [{ label: 'step-1', assignmentId: 'assignment:worker-1', artifactIds: [reply.artifactId, answers.artifactId] }],
  };
  const routeAgain = async (routingRunId: string, at: string) => {
    await database.beginRouting({ routingRunId, taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at });
    const decided = await router.decide(later, { ...routerContext(), routingRunId }).then(() => true, () => false);
    await database.finishRouting(routingRunId, decided ? 'completed' : 'failed', {}, at);
    return (await database.readRouterTurn(routingRunId))!;
  };
  adapter.collect = async () => ({ provenance: 'native_write' as const, reply: 'Sure! Here is my plan.' });
  assert.equal((await routeAgain('route-2', '2026-09-19T00:00:03.000Z')).briefing?.mode, 'delta');
  assert.ok(attaches(presented[1]!, answersText) && !attaches(presented[1]!, readme), 'the delta sends only what is new');
  adapter.collect = RouterAdapter.prototype.collect;

  const full = await routeAgain('route-3', '2026-09-19T00:00:04.000Z');
  assert.equal(full.briefing?.mode, 'full', 'the unparseable reply resets the chat to the full brief');
  assert.match(full.request.objective, /\n- step-1, \S+: replied and wrote working\/output-1\/answers\.md, both attached\.\n/);
  assert.ok(presented[2]!.text.includes('FILES (the user\'s, in the folder):\n- README.md\n'), presented[2]!.text);
  assert.ok(presented[2]!.text.includes(`\n- step-1's reply: ${reply.relativePath} (attached as step-1.md)\n`),
    presented[2]!.text);
  assert.ok(presented[2]!.text.includes('\n- working/output-1/answers.md, written by step-1 (attached as answers.md)'),
    presented[2]!.text);
  assert.deepEqual([readme, replyText, answersText].map((text) => attaches(presented[2]!, text)), [true, true, true]);

  assert.equal((await routeAgain('route-4', '2026-09-19T00:00:05.000Z')).briefing?.mode, 'delta');
  assert.ok(![readme, replyText, answersText].some((text) => attaches(presented[3]!, text)),
    'the next delta sends none of them again: the full brief carried them');
});

// A later turn's fit measures its files as if the chat held none, so a new step's large files can push out a file of an
// earlier step that the chat already holds. That step's line is then shown again, and it may say only of what follows.
test('a chat planner\'s later turn says a step\'s files are attached only when it sends them', async (t) => {
  const { database, router, presented, publish } = await chatPlanner(t, 'held-below');
  const reply = await publish('artifact:worker-1:reply', 'working/step-1.md', 'x'.repeat(40_000), 'worker-1');
  const a = await publish('artifact:worker-1:a', 'working/output-1/a.md', '# A\n', 'worker-1');
  const b = await publish('artifact:worker-1:b', 'working/output-1/b.md', '# B\n', 'worker-1');
  const first = [currentOutcome(1, [reply, a, b])];
  await router.decide({ ...input(), artifacts: [reply, a, b], outcomeContext: first, steps: stepsOf(first) },
    routerContext());
  await database.finishRouting('route', 'completed', {}, '2026-09-19T00:00:01.000Z');
  assert.match((await database.readRouterTurn('route'))!.request.objective,
    /\n- step-1, \S+: replied and wrote working\/output-1\/a\.md and working\/output-1\/b\.md, all attached\.(\n|$)/);
  const reply2 = await publish('artifact:worker-2:reply', 'working/step-2.md', 'y'.repeat(470_000), 'worker-2');
  const c = await publish('artifact:worker-2:c', 'working/output-2/c.md', 'z'.repeat(470_000), 'worker-2');
  const both = [...first, currentOutcome(2, [reply2, c])];
  await database.beginRouting({ routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 1,
    payload: {}, at: '2026-09-19T00:00:03.000Z' });
  const routed = { ...input(), artifacts: [reply, a, b, reply2, c], outcomeContext: both, steps: stepsOf(both) };
  await router.decide(routed, { ...routerContext(), routingRunId: 'route-2' });
  await database.finishRouting('route-2', 'completed', {}, '2026-09-19T00:00:03.000Z');
  const later = (await database.readRouterTurn('route-2'))!;
  assert.equal(later.briefing?.mode, 'delta');
  assert.equal(presented.at(-1)!.attachments.some(({ name }) => name === 'a.md'), false,
    'the chat holds a.md, so it is not sent again');
  assert.doesNotMatch(later.request.objective, /\n- step-1, [^\n]*attached/, 'so no line says it is attached');

  await database.beginRouting({ routingRunId: 'route-3', taskId: 'task', inputRevision: 1, policyRevision: 1,
    payload: {}, at: '2026-09-19T00:00:04.000Z' });
  await router.decide(routed, { ...routerContext(), routingRunId: 'route-3' });
  assert.doesNotMatch((await database.readRouterTurn('route-3'))!.request.objective, /RESULTS/,
    'a step whose files the chat now holds has not changed, so the next turn does not show it again');
});

test('a chat planner\'s turn too large for all its files lets the user\'s folder files go first, then the oldest step\'s',
  async (t) => {
    const { database, workspaceRoot, router, publish } = await chatPlanner(t, 'fit-order');
    // Attached files are bounded by the snapshot's 4 MiB in all (Chrome reads them from disk, outside the turn's
    // native message), so the folder file and four replies of 1 MB do not fit together.
    await writeFile(join(workspaceRoot, 'README.md'), 'r'.repeat(1_000_000));
    const replies = [];
    for (const index of [0, 1, 2, 3]) {
      replies.push(await publish(`artifact:worker-${index}:reply`, `working/step-${index}.md`,
        `${index}`.repeat(1_000_000), `worker-${index}`));
    }
    const outcomeContext = replies.map((reply, index) => currentOutcome(index, [reply]));
    await router.decide({
      ...input(), workspaceFiles: ['README.md'], artifacts: replies, outcomeContext, steps: stepsOf(outcomeContext),
    }, routerContext());
    const { request } = (await database.readRouterTurn('route'))!;
    assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), replies.map(({ artifactId }) => artifactId),
      'every reply fits once the folder file goes');
    assert.match(request.objective, /\n\nFILES \(the user's, in the folder\):\n- README\.md(\n|$)/,
      'which stays listed by path');
    assert.deepEqual((await recordedBesideProfiles(database)).map(({ relativePath }) => relativePath).sort(),
      ['working/step-0.md', 'working/step-1.md', 'working/step-2.md', 'working/step-3.md'],
      'and is not recorded, as no turn carries it');
  });

test('a planner on the live tier is handed each current reply by name, and no folder file is recorded for it',
  async (t) => {
    const { database, workspaceRoot } = await setup(t);
    const offered = targets();
    // A mode on the live tier supports reading and writing the workspace, as every folder mode does.
    offered[0]!.entry.liveWorkspace = true;
    for (const operation of ['workspace_read', 'workspace_write'] as const) {
      offered[0]!.entry.operations[operation] = { support: 'supported', evidence: 'policy_assessment' };
    }
    offerTargets(database, offered);
    await writeFile(join(workspaceRoot, 'README.md'), 'The folder\'s own requirements.\n');
    const publish = async (artifactId: string, relPath: string, content: string) => {
      const file = await publishArtifact({ artifactId, workspaceDir: workspaceRoot, workspaceId: 'workspace', relPath,
        bytes: content, producerAttemptId: 'worker-1' });
      await database.putArtifact('task', file, '2026-09-19T00:00:02.000Z');
      return file;
    };
    const reply = await publish('artifact:worker-1:reply', 'working/step-1.md', 'See answers.md.');
    const answers = await publish('artifact:worker-1:answers', 'working/output-1/answers.md', 'The answers.');
    const harness = nativeRouter({ database, endpointResolver: { resolve: async () => new RouterAdapter() },
      instanceId: 'live-planner' });
    const outcomeContext = [currentOutcome(1, [reply, answers])];
    await harness.reserve({
      ...input(), workspaceFiles: ['README.md'], artifacts: [reply, answers], outcomeContext,
      steps: stepsOf(outcomeContext),
    }, routerContext());
    const { request } = (await database.readRouterTurn('route'))!;
    assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [reply.artifactId], 'it opens the rest from the folder itself');
    assert.match(request.objective,
      /\n- step-1, \S+: replied in working\/step-1\.md and wrote working\/output-1\/answers\.md\.(\n|$)/,
      'its brief names the reply and the written file by path, and says nothing follows it');
    assert.deepEqual((await recordedBesideProfiles(database)).map(({ artifactId }) => artifactId).sort(),
      [answers.artifactId, reply.artifactId].sort(), 'no folder file is recorded for its turn');
  });

// The tier alone does not make a planner read the folder: one whose mode cannot read the workspace is handed its files
// attached, as a chat is, rather than told to open them by a path it cannot read.
test('a planner on the live tier whose mode cannot read the workspace takes its files attached', async (t) => {
  const { database, workspaceRoot } = await setup(t);
  const offered = targets();
  offered[0]!.entry.liveWorkspace = true;
  offerTargets(database, offered);
  await writeFile(join(workspaceRoot, 'README.md'), 'The folder\'s own requirements.\n');
  const reply = await publishArtifact({ artifactId: 'artifact:worker-1:reply', workspaceDir: workspaceRoot,
    workspaceId: 'workspace', relPath: 'working/step-1.md', bytes: 'The answers.', producerAttemptId: 'worker-1' });
  await database.putArtifact('task', reply, '2026-09-19T00:00:02.000Z');
  const harness = nativeRouter({ database, endpointResolver: { resolve: async () => new RouterAdapter() },
    instanceId: 'live-tier-without-read' });
  const outcomeContext = [currentOutcome(1, [reply])];
  await harness.reserve({
    ...input(), workspaceFiles: ['README.md'], artifacts: [reply], outcomeContext, steps: stepsOf(outcomeContext),
  }, routerContext());
  const { request } = (await database.readRouterTurn('route'))!;
  const readme = await recordWorkspaceFile(workspaceRoot, 'workspace', 'task', 'README.md');
  assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), [readme.artifactId, reply.artifactId],
    'the folder file and the reply go with its turn');
});

/**
 * A planner on a chat that takes a step's files attached (its data path is on the snapshot tier) reserves a full-brief
 * turn over `count` current reply reports of `length` characters each, listed oldest first as the task's outcomes
 * are. Returns the reports, the reserved request, and the turn that chat is sent for it.
 */
async function plannerTurnOverReports(t: TestContext, count: number, length: number) {
  const { database, workspaceRoot } = await setup(t);
  const offered = targets();
  offered[0]!.entry.operations.workspace_read = { support: 'supported', evidence: 'policy_assessment' };
  offerTargets(database, offered);
  const reports = [];
  for (let index = 0; index < count; index += 1) {
    const report = { ...await publishArtifact({ artifactId: `artifact:worker-${index}:reply`, workspaceDir: workspaceRoot,
      workspaceId: 'workspace', relPath: `working/report-${index}.md`, bytes: `${index % 10}`.repeat(length),
      producerAttemptId: `worker-${index}` }),
    provenance: 'native_export_to_local' as const, accessMethod: 'snapshot' as const };
    await database.putArtifact('task', report, '2026-09-19T00:00:02.000Z');
    reports.push(report);
  }
  const outcomeContext = reports.map((report, index) => ({
    assignmentId: `assignment:worker-${index}`, status: 'candidate_ready' as const,
    finding: `Native reply excerpt: report ${index} begins`, relevance: 'current' as const, producerTarget: TARGET,
    artifactIds: [report.artifactId], replyArtifactId: report.artifactId,
  }));
  const harness = nativeRouter({ database, endpointResolver: { resolve: async () => new RouterAdapter() },
    instanceId: 'report-limit' });
  await harness.reserve({ ...input(), artifacts: reports, outcomeContext, steps: stepsOf(outcomeContext) },
    routerContext());
  const { request } = (await database.readRouterTurn('route'))!;
  const files = (await database.listArtifacts('task')).filter(({ artifactId }) => request.inputArtifactIds.includes(artifactId))
    .map((file) => ({ ...file, sourceRoot: workspaceRoot }));
  const sentTurn = () => browserTurn(request, files as never, { tier: 'snapshot', workspaceRoot });
  const fits = async () => fitsBrowserTurn(await sentTurn(), request, workspaceRoot);
  return { database, reports, request, sentTurn, fits };
}

test('a browser planner turn carries the newest current reports one browser turn can take; a report left out is ' +
  'named, with no excerpt',
  async (t) => {
    // Four reports of 1 MB fit the snapshot's 4 MiB in all beside the model profiles; a fifth does not.
    const { database, reports, request, fits } = await plannerTurnOverReports(t, 5, 1_000_000);
    assert.ok(await fits(), 'the turn fits what one browser turn carries');
    assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), reports.slice(1).map(({ artifactId }) => artifactId),
      'the newest reports that fit are carried');
    assert.match(request.objective, /\n- step-1, \S+: replied in \S+ \(not supplied\)\.\n/, 'the report left out is said to have replied');
    assert.match(request.objective, /\n- step-3, \S+: replied, attached\.\n- step-2, \S+: replied, attached\.\n/,
      'a carried one is attached');
    assert.doesNotMatch(request.objective, /Native reply excerpt/, 'no excerpt stands in for a report');
  });

test('a browser planner turn carries no more current reports than one snapshot takes, however short they are',
  async (t) => {
    const { database, reports, request, fits } = await plannerTurnOverReports(t, 33, 2_000);
    assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), reports.slice(2).map(({ artifactId }) => artifactId),
      'the newest 31 reports are carried beside the model profiles, as many files as one snapshot takes');
    assert.ok(await fits(), 'the turn fits what one browser turn carries');
  });

// No turn carries more than one snapshot's 32 files, so the fit over 1,000 carried reports starts from the newest 31
// beside the model profiles rather than dropping one file per pass, rendering the brief and reading the carried files
// again each time.
test('a browser planner turn over a thousand current reports carries the newest 31 without trying the rest one by one',
  { timeout: 30_000 }, async (t) => {
    const { database, reports, request } = await plannerTurnOverReports(t, 1000, 10);
    assert.deepEqual(await besideProfiles(database, request.inputArtifactIds), reports.slice(-31).map(({ artifactId }) => artifactId));
  });

test('a planner brief past 128 KiB is queued whole for the turn to measure, not refused as it is written', async (t) => {
  const { database } = await setup(t);
  const harness = nativeRouter({ database, endpointResolver: { resolve: async () => new RouterAdapter() },
    instanceId: 'controller' });
  const outcomeContext = Array.from({ length: 12 }, (_, index) => ({
    ...currentOutcome(index, [{ artifactId: `artifact:worker-${index}:reply` }]),
    status: 'blocked' as const, replyArtifactId: undefined, finding: `outcome-${index}:${'o'.repeat(900)}`,
  }));
  const routed = {
    ...input(),
    workspaceFiles: Array.from({ length: 200 }, (_, index) => `notes/${String(index).padStart(3, '0')}-${'p'.repeat(600)}.md`),
    refused: Array.from({ length: 16 }, (_, index) => ({ id: `event:${index}`, summary: `refusal-${index}:${'e'.repeat(1_000)}` })),
    outcomeContext, steps: stepsOf(outcomeContext),
  };
  await harness.reserve(routed, routerContext());
  const { objective } = (await database.readRouterTurn('route'))!.request;
  assert.ok(Buffer.byteLength(objective, 'utf8') > 128 * 1024, String(Buffer.byteLength(objective, 'utf8')));
  assert.match(objective, /\n- notes\/199-p/);
  assert.match(objective, /\n- refusal-15:e/);
});

test('a planner report revision changed after reservation is refused before send and spends no turn', async (t) => {
  const fixture = await reportContinuation(t);
  await fixture.router.reserve(fixture.routed, fixture.context);
  const before = (await fixture.database.readTask('task'))!.remainingTurnBudget;
  await writeFile(join(fixture.workspaceRoot, fixture.report.relativePath), 'changed after planning');
  await fixture.router.settle();
  const refused = (await fixture.database.readRouterTurn('route-report'))!;
  assert.equal(fixture.adapter.submissions, 1, 'only the initial brief was sent');
  assert.equal(refused.sendStartedAt, undefined);
  assert.equal((await fixture.database.readTask('task'))!.remainingTurnBudget, before);
  assert.match(refused.ambiguityReason ?? '', /revision|stale|changed/i);
});

for (const sourceState of ['fresh', 'changed', 'wrong-baseline', 'removed', 'escaped'] as const)
test(`planner input reads its producer worktree without moving the planner checkout (${sourceState})`, async (t) => {
  const fixture = await reportContinuation(t);
  const worktreeRoot = join(fixture.workspaceRoot, '..', 'isolated-checkout');
  await mkdir(worktreeRoot);
  await fixture.database.putAssignment({ ...assignmentAuthority('isolated'), assignmentId: 'assignment:isolated',
    taskId: 'task', sessionId: null, objective: 'Produce the isolated report.', instructionRevision: 1,
    deliveryFingerprint: 'isolated-producer', state: 'candidate_ready',
    createdAt: '2026-09-19T00:00:02.000Z', updatedAt: '2026-09-19T00:00:02.000Z' });
  await fixture.database.putWorktree({ worktreeId: 'isolated-tree', workspaceId: 'workspace',
    assignmentId: 'assignment:isolated', rootPath: worktreeRoot, baselineCommit: 'a'.repeat(40), state: 'active',
    createdAt: '2026-09-19T00:00:02.000Z', updatedAt: '2026-09-19T00:00:02.000Z' });
  const isolatedText = `Producer checkout evidence.\n${fixture.bytes}`;
  const isolated = { ...await publishArtifact({
    artifactId: 'artifact:isolated:reply', workspaceDir: worktreeRoot, workspaceId: 'workspace',
    relPath: 'working/isolated-report.md', bytes: isolatedText, producerAttemptId: 'isolated',
  }), provenance: 'native_export_to_local' as const, accessMethod: 'snapshot' as const,
  worktreeId: 'isolated-tree', baseCommit: (sourceState === 'wrong-baseline' ? 'b' : 'a').repeat(40) };
  await fixture.database.putArtifact('task', isolated, '2026-09-19T00:00:02.000Z');
  const recordedSource = await fixture.database.readArtifact(isolated.artifactId);
  await writeFile(join(fixture.workspaceRoot, isolated.relativePath), 'Wrong checkout; never a replacement input.');
  fixture.routed.artifacts.push(isolated);
  fixture.routed.outcomeContext.push({
    assignmentId: 'assignment:isolated', status: 'candidate_ready', relevance: 'current', producerTarget: TARGET,
    finding: 'Native reply excerpt: Producer checkout evidence.', artifactIds: [isolated.artifactId],
    replyArtifactId: isolated.artifactId,
  });
  fixture.routed.steps = stepsOf(fixture.routed.outcomeContext);
  // A source the send would refuse when the planner's turn is decided is left out of that turn, and never replaced by
  // the file at its path in another checkout; one that turns invalid after is refused by the send of the turn carrying it.
  if (sourceState === 'wrong-baseline') {
    await fixture.router.decide(fixture.routed, fixture.context);
    const sent = (await fixture.database.readRouterTurn('route-report'))!;
    assert.deepEqual(await besideProfiles(fixture.database, sent.request.inputArtifactIds), [fixture.report.artifactId, fixture.extra.artifactId]);
    assert.ok(!attaches(fixture.presented[1]!, 'Wrong checkout'));
    assert.doesNotMatch(fixture.presented[1]!.text, /Wrong checkout/);
    return;
  }
  if (sourceState !== 'fresh') {
    await fixture.router.reserve(fixture.routed, fixture.context);
    const before = (await fixture.database.readTask('task'))!.remainingTurnBudget;
    if (sourceState === 'changed') await writeFile(join(worktreeRoot, isolated.relativePath), 'Changed producer bytes.');
    if (sourceState === 'removed') {
      const worktree = (await fixture.database.listWorktrees('workspace'))[0]!;
      await fixture.database.putWorktree({ ...worktree, state: 'removed' });
    }
    if (sourceState === 'escaped') {
      const outside = join(worktreeRoot, '..', 'outside-report.md');
      await writeFile(outside, isolatedText);
      await rm(join(worktreeRoot, isolated.relativePath));
      await symlink(outside, join(worktreeRoot, isolated.relativePath));
    }
    await fixture.router.settle();
    const refused = (await fixture.database.readRouterTurn('route-report'))!;
    assert.equal(fixture.adapter.submissions, 1, 'only the initial brief was sent; invalid source cannot be omitted or replaced');
    assert.equal(refused.sendStartedAt, undefined);
    assert.equal((await fixture.database.readTask('task'))!.remainingTurnBudget, before);
    assert.match(refused.ambiguityReason ?? '', /input artifact|artifact reference/,
      'the exact source refusal, not an unrelated record failure, is explained to planning');
    return;
  }
  await fixture.router.decide(fixture.routed, fixture.context);
  const sent = (await fixture.database.readRouterTurn('route-report'))!;
  assert.deepEqual(await besideProfiles(fixture.database, sent.request.inputArtifactIds), [fixture.report.artifactId, fixture.extra.artifactId, isolated.artifactId]);
  assert.equal(fixture.surface().workspaceRoot, fixture.workspaceRoot, 'read access does not move the execution checkout');
  assert.ok(fixture.presented[1]!.attachments.some(({ text }) => text === isolatedText),
    'the complete worktree reply is supplied, including its ending');
  assert.ok(!attaches(fixture.presented[1]!, 'Wrong checkout'));
  assert.doesNotMatch(fixture.presented[1]!.text, /Wrong checkout/);
  assert.doesNotMatch(sent.request.objective, /Native reply excerpt: Producer checkout evidence/);
  assert.deepEqual(await fixture.database.readArtifact(isolated.artifactId), recordedSource,
    'the original revision and checkout metadata remain authoritative; no copied main-workspace artifact');
  assert.equal(attachedAs(fixture.presented[1]!, 'report.md'), fixture.bytes, 'the main report still arrives whole');
});

test('a planner session reuses only its acknowledged report revisions through the existing snapshot transport', async (t) => {
  const fixture = await reportContinuation(t);
  await fixture.router.reserve(fixture.routed, fixture.context);
  // The session's first turn was sent the model profiles; this turn's files are only prepared.
  const profiles = (await fixture.database.listArtifacts('task'))
    .find(({ relativePath }) => relativePath.endsWith('/model-profiles.md'))!;
  const first = `${profiles.artifactId}@${profiles.revisionHash}`;
  assert.deepEqual([...await fixture.surface().receivedInputRevisions!()], [first], 'prepared is not received');
  await fixture.router.settle();
  const sent = (await fixture.database.readRouterTurn('route-report'))!;
  assert.equal(sent.state.delivery, 'acknowledged');
  const received = await fixture.surface().receivedInputRevisions!();
  assert.deepEqual([...received].sort(), [first, `${fixture.report.artifactId}@${fixture.report.revisionHash}`,
    `${fixture.extra.artifactId}@${fixture.extra.revisionHash}`].sort(),
  'the same native turn records own planner and worker file-delivery history');
  const unchanged = await presentSource({ tier: 'snapshot', workspaceDir: fixture.workspaceRoot,
    body: 'Continue deciding.', artifacts: [{ ...fixture.report, sourceRoot: fixture.workspaceRoot }], received });
  assert.ok(unchanged.text.endsWith(`\n\nSent earlier in this chat, unchanged: ${fixture.report.relativePath}.`),
    unchanged.text);
  assert.deepEqual(unchanged.attachments, [], 'unchanged bytes do not consume the chat again');
  const changed = await publishArtifact({ artifactId: fixture.report.artifactId,
    workspaceDir: fixture.workspaceRoot, workspaceId: 'workspace', relPath: fixture.report.relativePath,
    bytes: 'A new report revision.', producerAttemptId: 'worker' });
  assert.ok((await presentSource({ tier: 'snapshot', workspaceDir: fixture.workspaceRoot,
    body: 'Continue deciding.', artifacts: [{ ...changed, sourceRoot: fixture.workspaceRoot }], received }))
    .attachments.some(({ text }) => text === 'A new report revision.'),
  'an old acknowledged revision does not suppress new bytes');
});

// A deliverable is an ordinary file in the task's working folder, never in the app's own folder (owner, 2026-12-01), so
// the planner is told which folder that is.
for (const [agentFolder, named] of [['reports', 'reports/'], ['.', "the folder's top"]] as const)
test(`a planner's brief names the task's working folder (${agentFolder}) as where its deliverables go`, async (t) => {
  const { database, workspaceRoot } = await setup(t, false);
  await mkdir(join(workspaceRoot, 'reports'));
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const router = nativeRouter({ database, endpointResolver, instanceId: 'native-router' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'write the report', agentFolder });
  await service.runUntilIdle();
  const [{ routingRunId }] = await database.listRoutingRuns(task.taskId);
  const { objective } = (await database.readRouterTurn(routingRunId))!.request;
  assert.ok(objective.includes(`\nDeliverables go in the task's working folder, ${named}, as ` +
    'ordinary files; paths are from the workspace root. Only a mode that works in the folder writes a deliverable ' +
    '(named path, no save_as); other replies reach it by save_as or a finish naming them.\n'),
  objective);
});

test('coordinator routes through a durable native session instead of a local decision callback', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const router = nativeRouter({ database, endpointResolver, instanceId: 'native-router' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal(adapter.submissions, 1);
  assert.equal((await database.listAttempts(task.taskId)).length, 0, 'router turns are not worker assignments');
  const [{ routingRunId }] = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed');
  const routerTurn = (await database.readRouterTurn(routingRunId))!;
  assert.ok(routerTurn.sendStartedAt);
  assert.deepEqual((await database.listUsage(task.taskId)).map((usage) => ({
    usageId: usage.usageId,
    attemptId: usage.attemptId,
    value: usage.value,
    scope: usage.scope,
    confidence: usage.confidence,
  })), [{
    usageId: `usage:${routerTurn.attemptId}`, attemptId: routerTurn.attemptId, value: null, scope: 'router_attempt',
    confidence: 'unknown',
  }]);
});

test('a task that excludes the router\'s target from its own work is still routed by it', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  const endpointResolver = { resolve: async () => adapter };
  const router = nativeRouter({ database, endpointResolver, instanceId: 'native-router' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  await service.start();
  const task = await service.createTask({
    workspaceId: 'workspace', goal: 'route me', agentFolder: '.', planningPreferences: {
    ...taskPlanningPreferencesFromPolicy(policy()), excludedTargetIds: [TARGET.targetId],
  } });
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal(adapter.submissions, 1);
  const [{ routingRunId }] = (await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed');
  const turn = await database.readRouterTurn(routingRunId);
  assert.deepEqual((await database.readSession(turn!.sessionId))?.requested, TARGET);
});

test('native router persists exact session and send marker before returning its envelope', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
  const context = routerContext();
  const action = await router.decide(input(), context);
  assert.equal(action.kind, 'finish');
  assert.equal(adapter.submissions, 1);
  const durableAttempt = await database.readRouterTurn('route');
  assert.ok(durableAttempt?.sendStartedAt);
  assert.equal(durableAttempt?.request.version, 1);
  assert.equal(durableAttempt?.request.requestKind, 'router');
  assert.equal('goal' in durableAttempt!.request, false, 'the brief carries the instructions; the request no copy');
  assert.equal('instructionRevision' in durableAttempt!.request, false, 'the routing run holds its revision');
  assert.equal((await database.listSessions('workspace'))[0]?.purpose, 'router');
  const recovered = nativeRouter({
    database,
    endpointResolver: { resolve: async () => { throw new Error('persisted reply should avoid endpoint recovery'); } },
    instanceId: 'controller-after-reply',
  });
  assert.equal((await recovered.decide(input(), context)).kind, 'finish');
});

// A planner told it has one turn left, when its own turn spends that one, would propose a step the budget then refuses.
// Its brief projects what its decision can spend, while the task still charges only at native send start.
for (const remaining of [1, 2]) {
  test(`native router briefs ${remaining - 1} decision turns from ${remaining} remaining and recovery charges nothing`, async (t) => {
    const { database } = await setup(t);
    const task = (await database.readTask('task'))!;
    await writeTask(database, { ...task, remainingTurnBudget: remaining });
    const plannerInput = {
      ...input(),
      capacityNow: { now: task.updatedAt, availableTaskTurns: remaining },
    };
    const adapter = new RouterAdapter();
    const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
    await router.reserve(plannerInput, routerContext());
    assert.equal((await database.readTask('task'))?.remainingTurnBudget, remaining, 'preparing a brief spends no turn');
    await router.settle();
    assert.equal((await router.decide(plannerInput, routerContext())).kind, 'finish');
    const sent = (await database.readRouterTurn('route'))!;
    assert.equal((await database.readTask('task'))?.remainingTurnBudget, remaining - 1, 'the native send spends once');

    const recovered = nativeRouter({
      database, instanceId: 'after-restart',
      endpointResolver: { resolve: async () => { throw new Error('a collected decision needs no native action'); } },
    });
    const currentInput = { ...plannerInput, capacityNow: { ...plannerInput.capacityNow, availableTaskTurns: remaining - 1 } };
    assert.equal((await recovered.decide(currentInput, routerContext())).kind, 'finish');
    assert.equal((await database.readTask('task'))?.remainingTurnBudget, remaining - 1, 'recovery never charges again');
    assert.equal(adapter.submissions, 1);
    assert.equal((await database.readRouterTurn('route'))?.request.objective, sent.request.objective, 'recovery preserves the sent brief');
    assert.equal(plannerInput.capacityNow.availableTaskTurns, remaining, 'brief projection does not mutate shared input');
    assert.equal(sent.request.objective.split('\n').find((line) => line.startsWith('TURNS LEFT: ')),
      `TURNS LEFT: ${remaining - 1}, your own turns included`);
  });
}

test('a router that names an option as its brief shows it gets that exact target, fresh and from the persisted reply', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  adapter.collect = async () => ({ provenance: 'native_write' as const, reply: JSON.stringify({
    kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Answer directly.' }],
  }) });
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
  const context = routerContext();
  const targetOf = (decision: PlannerDecision) => {
    const [action] = decision.kind === 'send' ? resolveSend(decision, input(), []).actions : [];
    return action?.kind === 'create_assignment' ? action.targetId : undefined;
  };
  assert.equal(targetOf(await router.decide(input(), context)), TARGET.targetId);
  const recovered = nativeRouter({
    database,
    endpointResolver: { resolve: async () => { throw new Error('persisted reply should avoid endpoint recovery'); } },
    instanceId: 'controller-after-reply',
  });
  assert.equal(targetOf(await recovered.decide(input(), context)), TARGET.targetId);
});

test('native router preflight failure leaves its durable attempt unsent', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  adapter.preflightError = 'Claude Code project configuration blocked: project hooks are executable';
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
  });
  await assert.rejects(() => router.decide(input(), routerContext()), /project hooks/);
  assert.equal(adapter.preflights, 1);
  assert.equal(adapter.submissions, 0);
  // A failed preflight ends the turn unsent, never sent; its run reads why.
  const turn = await database.readRouterTurn('route');
  assert.equal(turn?.sendStartedAt, undefined);
  assert.equal(turn?.state.delivery, 'failed');
});

// A setup fault that made nothing is tried again on its own within the retry ceiling, never pausing its task (owner,
// 2026-11-23): the run waits on its open, which creates once its retry is due.
test('a router create that made no native session is tried again on its own', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const create = adapter.create.bind(adapter);
  let failure: Error | undefined =
    new AdapterOperationError('open_session unknown: page not rendered', { madeNothing: true });
  adapter.create = async () => {
    const pending = failure;
    failure = undefined;
    if (pending) { adapter.createCalls++; throw pending; }
    return create();
  };
  const clock = new ManualClock();
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller', now: () => clock.now(),
  });
  const context = routerContext();

  await assert.rejects(() => router.decide(input(), context), RouterTurnPendingError, 'the run waits on its open');
  assert.equal(adapter.createCalls, 1);
  assert.equal((await database.readTask('task'))?.state, 'active', 'the fault pauses nothing');
  clock.advanceTo((await database.nextQueueWakeAt())!);
  assert.equal((await router.decide(input(), context)).kind, 'finish', 'nothing was created, so the retry creates');
  assert.equal(adapter.createCalls, 2);
  assert.equal(adapter.submissions, 1);
});

// A setup fault routes again rather than pausing (owner, 2026-11-23): a planner chat whose create has an unknown
// outcome is closed, never created again, and the route asks in a new chat.
test('a router create of unknown outcome routes in a new chat, never paused; the unknown chat is never created again',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    const create = adapter.create.bind(adapter);
    let timeouts = 1;
    adapter.create = async () => {
      if (timeouts === 0) return create();
      timeouts--;
      adapter.createCalls++;
      throw new Error('create timed out');
    };
    const released: string[] = [];
    const { service, drain } = routedService(database, {
      resolve: async () => adapter,
      releaseSession: async (_target, { sessionId }) => { released.push(sessionId!); },
    });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'operation_failed'),
      'the task never paused');
    // Sessions list by their random ids, so the unknown chat is the one the task no longer plans in.
    const planner = await database.readPlannerSessionId(task.taskId);
    const [unknown] = (await database.listSessions('workspace')).filter(({ sessionId }) => sessionId !== planner);
    assert.equal(unknown?.state, 'closed', 'a create whose outcome is unknown closes its chat');
    assert.equal(adapter.createCalls, 2, 'one create in each chat');
    assert.equal((await database.listSessions('workspace')).filter(({ state }) => state !== 'closed').length, 1);
    assert.deepEqual(released, [unknown!.sessionId], 'a tab the unknown create may have opened is closed');
  });

test('a provisional router chat whose first turn was never sent is reused, in this run or after a restart', async (t) => {
  for (const restart of [false, true]) {
    const { database } = await setup(t);
    // A browser chat has no URL until its first message, so its create returns the provisional locator.
    const browserChat = () => {
      const chat = new RouterAdapter();
      chat.submittedBoundLocator = 'router-thread:one';
      const identify = chat.identify.bind(chat);
      chat.identify = async () => ({ ...await identify(), nativeLocator: chat.submissions ? 'router-thread:one' : null });
      chat.create = async () => { chat.createCalls++; return { locator: PENDING_NATIVE_LOCATOR }; };
      return chat;
    };
    const adapter = browserChat();
    const reserve = database.reserveRouterTurn.bind(database);
    let busy = true;
    database.reserveRouterTurn = async (...args) => {
      if (busy) { busy = false; throw new Error('capacity pool fake is exhausted for the router'); }
      return reserve(...args);
    };
    const context = routerContext();
    const first = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
    await assert.rejects(() => first.decide(input(), context), /exhausted for the router/);

    const fresh = browserChat();
    const router = restart
      ? nativeRouter({ database, endpointResolver: { resolve: async () => fresh }, instanceId: 'restarted' })
      : first;
    assert.equal((await router.decide(input(), context)).kind, 'finish', 'nothing was sent, so the waiting chat takes the turn');
    assert.equal(adapter.createCalls + fresh.createCalls, 1, 'no second chat is created');
    assert.equal(adapter.submissions + fresh.submissions, 1);
    assert.equal((await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router').length, 1);
  }
});

for (const firstTurn of ['completed', 'failed'] as const) {
  test(`after a ${firstTurn} turn in a chat whose conversation was never named, the next route opens a new chat`,
    async (t) => {
      const { database } = await setup(t, false);
      // A browser chat whose page never reports the conversation its first turn minted.
      const adapter = new RouterAdapter();
      adapter.create = async () => { adapter.createCalls++; return { locator: PENDING_NATIVE_LOCATOR }; };
      const identify = adapter.identify.bind(adapter);
      adapter.identify = async () => ({ ...await identify(), nativeLocator: null });
      const submit = adapter.submit.bind(adapter);
      adapter.submit = async (locator: string, turn: RecordedTurn) => {
        const handle = await submit(locator, turn);
        return adapter.submissions === 1 ? { ...handle, state: { ...handle.state, turn: firstTurn } } : handle;
      };
      const released: string[] = [];
      const { service, drain } = routedService(database, {
        resolve: async () => adapter,
        releaseSession: async (_target, { sessionId }) => { released.push(sessionId!); },
      });
      await service.start();
      const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
      await drain();
      // A failed turn gave no decision, so its planner was asked again at once, in a new chat that was never named
      // either; a completed turn finished the task.
      const chats = await database.listSessions('workspace');
      assert.equal(chats.length, firstTurn === 'completed' ? 1 : 2);
      assert.ok(chats.every(({ state }) => state === 'closed'),
        'its turn may have made a conversation another turn would duplicate');
      assert.deepEqual(released.toSorted(), chats.map(({ sessionId }) => sessionId).toSorted(),
        'each closed chat\'s tab is closed');
      assert.equal((await database.readTask(task.taskId))?.state, 'completed');
      if (firstTurn === 'completed') {
        await service.addInstruction(task.taskId, 'one more thing', task.instructionRevision);
        await drain();
      }

      assert.equal((await database.readTask(task.taskId))?.state, 'completed');
      assert.deepEqual([adapter.createCalls, adapter.submissions], [2, 2], 'the next route opened a new chat');
      assert.equal((await database.listSessions('workspace')).length, 2);
    });
}

async function assertUnsentAttemptReleased(database: CoordinatorDatabase) {
  const attempt = await database.readRouterTurn('route');
  assert.equal(attempt?.sendStartedAt, undefined);
  assert.equal(attempt?.state.delivery, 'failed');
  assert.equal(attempt?.state.turn, 'failed');
  assert.equal((await database.turnLeaseUsage()).all, 0, 'an unsent router turn cannot hold native-turn capacity');
  assert.equal(await database.readActiveTurn(attempt!.sessionId), null, 'the router chat stays reusable');
}

// A router turn the page provably never sent is no reply of its run: it ends unsent, and a successor in the same chat
// takes the run's request, the same brief, and its lease. The planner hears nothing of it.
test('a router turn the page provably never sent ends unsent, its successor in the same chat taking its request', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  adapter.submit = async () => { throw new NativeTurnNotSentError('the turn was not sent: composer does not hold the turn text'); };
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });

  // The run waits on the successor, whose send is tried again on its own (owner, 2026-11-23).
  await assert.rejects(() => router.decide(input(), routerContext()), RouterTurnPendingError);
  assert.ok((await database.listEvents('task')).some(({ type, payload }) => type === 'operation_retrying' &&
    /the turn was not sent: composer does not hold the turn text/.test(String((payload as { detail?: unknown }).detail))),
  'the retry names the fault for the owner');
  const successor = await database.readRouterTurn('route');
  const [unsent, next] = await database.listTurnsBySession(successor!.sessionId);
  assert.deepEqual([unsent?.state.delivery, unsent?.state.turn], ['failed', 'failed']);
  assert.ok(unsent?.sendStartedAt, 'its send had started');
  assert.equal(next?.attemptId, successor!.attemptId, 'the run\'s turn is the successor');
  assert.deepEqual([successor?.state.delivery, successor?.request.objective], ['prepared', unsent!.request.objective]);
  assert.equal((await database.readActiveTurn(successor!.sessionId))?.attemptId, successor!.attemptId);
  assert.equal((await database.turnLeaseUsage()).all, 1, 'the unsent turn passed its lease and holds none');
});

test('a provisional router chat whose first turn the page proved never sent takes that turn\'s successor', async (t) => {
  const { database } = await setup(t);
  // A first turn that finds no Send control has started its send; the chat must stay open for the run's next turn.
  const adapter = new RouterAdapter();
  adapter.create = async () => { adapter.createCalls++; return { locator: PENDING_NATIVE_LOCATOR }; };
  const identify = adapter.identify.bind(adapter);
  adapter.identify = async () => ({
    ...await identify(), nativeLocator: adapter.submissions ? 'router-thread:one' : null,
  });
  adapter.submittedBoundLocator = 'router-thread:one';
  const submit = adapter.submit.bind(adapter);
  let unsent = true;
  adapter.submit = async (locator: string, turn: RecordedTurn) => {
    if (!unsent) return submit(locator, turn);
    unsent = false;
    throw new NativeTurnNotSentError('the turn was not sent: submit must resolve to one element (page shows 0)');
  };
  const context = routerContext();
  const resolver = { resolve: async () => adapter };
  const clock = new ManualClock();
  const router = nativeRouter({ database, endpointResolver: resolver, instanceId: 'controller', now: () => clock.now() });
  await assert.rejects(() => router.decide(input(), context), RouterTurnPendingError);
  // Its task never pauses on the fault: the successor's send is tried again on its own once due (owner, 2026-11-23).
  clock.advanceTo((await database.nextQueueWakeAt())!);

  assert.equal((await router.decide(input(), context)).kind, 'finish', 'the successor\'s send reaches the page');
  assert.equal(adapter.createCalls, 1, 'the waiting chat takes the successor; no second chat is created');
  assert.equal((await database.listSessions('workspace')).filter(({ purpose }) => purpose === 'router').length, 1);
});

// The open that reserves a router turn commits the turn while its own queue item is still leased; the item is marked
// done only afterwards. An app that dies between the two leaves the open queued again by recovery beside a turn that
// is the run's: once that turn settles, its run reads the reply, and the open reserves no second turn.
test('a router turn reserved by an open the app died before finishing is read once it settles, never asked again',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    const endpointResolver = { resolve: async () => adapter };
    const clock = new ManualClock();
    const coordinator = (instanceId: string) => new CoordinatorService({
      database, endpointResolver, clock, instanceId,
      router: new DurableNativeRouter({ database, instanceId: `router-${instanceId}`, now: () => clock.now() }),
    });
    const first = coordinator('before-crash');
    await first.start();
    const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    const budget = (await database.readTask(task.taskId))!.remainingTurnBudget;
    // The app dies after the open reserved its turn, before it marked the open done.
    const finish = database.finishQueue.bind(database);
    let reserved = false;
    database.finishQueue = async (queueItemId, ...rest) => {
      if (!reserved && (await database.readPlannerTurn(task.taskId))) {
        reserved = true;
        return;
      }
      return finish(queueItemId, ...rest);
    };
    for (let step = 0; step < 20 && !reserved; step++) await first.runUntilIdle({ maxOperations: 1 });
    assert.ok(reserved, 'the open reserved the run\'s router turn');
    database.finishQueue = finish;
    await first.shutdown();

    const restarted = coordinator('after-crash');
    await restarted.start();
    for (let round = 0; round < 8; round++) {
      await restarted.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      clock.advanceTo(wake);
    }

    assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'the run read the reply');
    assert.equal(adapter.submissions, 1, 'the planner is asked once');
    const turns = (await database.listActiveTurns()).length;
    assert.equal(turns, 0);
    assert.equal((await database.readTask(task.taskId))!.remainingTurnBudget, budget - 1, 'one turn spent');
  });

test('native router restart sends one prepared first turn with a provisional locator', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session:pending', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: PENDING_NATIVE_LOCATOR, observedModel: null, observedEffort: null,
    evidence: 'unknown', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'before-crash', updatedAt: at,
  };
  await database.putSession('workspace', session);
  await reserveRouterTurn(database, routerTurn('router-attempt:pending', session.sessionId, at), session);
  const adapter = new RouterAdapter();
  adapter.submittedBoundLocator = 'router-thread:one';
  adapter.identityLocator = 'router-thread:one';
  const restarted = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'after-crash',
  });

  assert.equal((await restarted.decide(input(), routerContext())).kind, 'finish');
  assert.equal(adapter.submissions, 1);
  assert.equal(adapter.attachCalls, 0);
  assert.equal((await database.readSession(session.sessionId))?.nativeLocator, 'router-thread:one');
});

test('native router restart reads a submitted first turn in a provisional session by its record, without attaching',
  async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session:sent', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: PENDING_NATIVE_LOCATOR, observedModel: null, observedEffort: null,
    evidence: 'unknown', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'before-crash', updatedAt: at,
  };
  await database.putSession('workspace', session);
  await reserveRouterTurn(database, routerTurn('router-attempt:sent', session.sessionId, at), session);
  await beginSendOf(database, 'router-attempt:sent', at);
  await database.recover(at, 'recovering-instance');
  const adapter = new RouterAdapter();
  const observedAt: string[] = [];
  const observe = adapter.observe.bind(adapter);
  adapter.observe = async (locator, turn) => {
    observedAt.push(locator);
    return observe(locator, turn);
  };
  const sessionIds: Array<string | undefined> = [];
  const restarted = nativeRouter({
    database, instanceId: 'after-crash',
    endpointResolver: { resolve: async (_target, context) => {
      sessionIds.push(context.sessionId);
      return adapter;
    } },
  });

  assert.equal((await restarted.decide(input(), routerContext())).kind, 'finish');
  assert.equal(adapter.submissions, 0, 'a started router send is observed, never resent');
  assert.equal(adapter.attachCalls, 0);
  assert.deepEqual(observedAt, [PENDING_NATIVE_LOCATOR]);
  assert.deepEqual(sessionIds, [session.sessionId], 'the router resolves the exact session it reads');
});

test('native router attaches an exact pre-bound session when generic create is unavailable', async (t) => {
  const { database } = await setup(t, true, false);
  const adapter = new RouterAdapter();
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
  });
  assert.equal((await router.decide(input(), routerContext())).kind, 'finish');
  assert.equal(adapter.createCalls, 0);
  assert.equal(adapter.attachCalls, 1);
});

test('native router selection and opening reuse the same deterministic exact session of this task only', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  // The newest ready session belongs to another task; each task keeps its own router chat, so it is never reused here.
  for (const [suffix, routerTaskId] of [['a', 'task'], ['z', 'task'], ['zz', 'task:other']] as const) {
    const locator = `router-thread:${suffix}`;
    await database.putSession('workspace', {
      sessionId: `router-session:${suffix}`,
      controlRevision: 1,
      purpose: 'router',
      routerTaskId,
      requested: TARGET,
      nativeLocator: locator,
      observedModel: TARGET.key.modelId,
      observedEffort: TARGET.key.effortId,
      evidence: 'control_observed',
      workspaceBindingIds: ['workspace'],
      state: suffix === 'z' ? 'disconnected' : 'ready',
      controllerInstanceId: `prior-controller:${suffix}`,
      updatedAt: at,
    });
  }
  const adapter = new RouterAdapter();
  adapter.identityLocator = 'router-thread:z';
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
  });

  assert.equal((await router.decide(input(), routerContext())).kind, 'finish');
  assert.deepEqual(adapter.attachedLocators, ['router-thread:z']);
  assert.equal(adapter.createCalls, 0);
});

test('a router chat that a turn still holds is not reused; the run reuses an idle chat of its task', async (t) => {
  const { database } = await setup(t, false);
  const roomy = policy();
  roomy.autonomy.max_parallel_native_turns = 4;
  await database.savePolicy(roomy, 1, '2026-09-19T00:00:00.000Z');
  await createRoutedTask(database, 2);
  const at = '2026-09-19T00:00:01.000Z';
  const chats = ['a', 'z'].map((suffix): NativeSessionRecord => ({
    sessionId: `router-session:${suffix}`, controlRevision: 1, purpose: 'router', routerTaskId: 'task',
    requested: TARGET, nativeLocator: `router-thread:${suffix}`, observedModel: TARGET.key.modelId,
    observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  }));
  for (const chat of chats) await database.putSession('workspace', chat);
  // An earlier run ended while its turn still holds the newer chat; that turn's send is taken up elsewhere.
  const earlier = routerTurn('router-attempt:earlier', chats[1]!.sessionId, '2026-09-19T00:00:00.000Z', {
    capacityPoolId: 'another-pool',
  });
  await reserveRouterTurn(database, earlier, chats[1]!);
  await leaseSend(database, 'router-attempt:earlier');
  await database.finishRouting('route', 'stale', {}, at);
  await database.beginRouting({
    routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 2, payload: {}, at,
  });
  const adapter = new RouterAdapter();
  adapter.identityLocator = 'router-thread:a';
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
  });

  assert.equal((await router.decide(input(), { ...routerContext(), routingRunId: 'route-2' })).kind, 'finish');
  assert.deepEqual(adapter.attachedLocators, ['router-thread:a']);
  assert.equal(adapter.createCalls, 0);
});

test('an idle router chat whose conversation is named is reused before a newer chat never created', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  for (const [suffix, nativeLocator] of [['a', 'router-thread:a'], ['b', null]] as const) {
    await database.putSession('workspace', {
      sessionId: `router-session:${suffix}`, controlRevision: 1, purpose: 'router', routerTaskId: 'task',
      requested: TARGET, nativeLocator, observedModel: TARGET.key.modelId, observedEffort: TARGET.key.effortId,
      evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: nativeLocator ? 'ready' : 'disconnected', controllerInstanceId: 'controller', updatedAt: at,
    });
  }
  const adapter = new RouterAdapter();
  adapter.identityLocator = 'router-thread:a';
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
  });

  assert.equal((await router.decide(input(), routerContext())).kind, 'finish');
  assert.deepEqual([adapter.attachedLocators, adapter.createCalls], [['router-thread:a'], 0],
    'the named chat takes the turn; no new conversation is created');
});

/** Removes every account from the router's workspace, as the account-holder's participation change does. */
async function leaveWorkspace(database: CoordinatorDatabase): Promise<void> {
  const { revision } = await database.readWorkspaceParticipation('workspace');
  await database.setWorkspaceAccountParticipation('workspace', [], revision, '2026-09-19T00:00:01.000Z');
}

test('native router never receives the goal once its account leaves the workspace', async (t) => {
  const { database } = await setup(t);
  await leaveWorkspace(database);
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
  await assert.rejects(() => router.router.decide(input(), routerContext()), RouterTurnPendingError);
  await router.settle();
  assert.match(String((await database.readRoutingRun('route'))?.payload.error), /does not participate in this workspace/);
  assert.deepEqual([adapter.createCalls, adapter.submissions], [0, 0], 'its chat is never opened');
});

test('an account leaving the workspace during endpoint setup is rechecked before native submission', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const router = nativeRouter({
    database,
    endpointResolver: {
      resolve: async () => {
        await leaveWorkspace(database);
        return adapter;
      },
    },
    instanceId: 'controller',
  });
  await assert.rejects(() => router.router.decide(input(), routerContext()), RouterTurnPendingError);
  await router.settle();
  assert.match(String((await database.readRoutingRun('route'))?.payload.error), /does not participate in this workspace/);
  assert.deepEqual([adapter.createCalls, adapter.submissions], [0, 0]);
  assert.equal(await database.readRouterTurn('route'), null, 'the open itself rechecks participation');
  assert.equal((await database.turnLeaseUsage()).all, 0);
});

test('a router target that cannot attach is refused where every chat opens, before anything is created', async (t) => {
  const { database } = await setup(t);
  const unattachable = targets();
  unattachable[0]!.entry.operations.attach = { support: 'unknown', evidence: 'policy_assessment' };
  offerTargets(database, unattachable);
  const adapter = new RouterAdapter();
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
  });

  // The run queues its chat's open as for any target; the open start checks the target once, as every open does, and
  // its refusal fails the run.
  await assert.rejects(() => router.router.decide(input(), routerContext()), RouterTurnPendingError);
  await router.settle();
  assert.match(String((await database.readRoutingRun('route'))?.payload.error),
    /^native target is not eligible: operation "attach" is not supported/);
  assert.deepEqual([adapter.createCalls, adapter.attachCalls, adapter.submissions], [0, 0, 0]);
  assert.equal(await database.readRouterTurn('route'), null);
});

test('a valid-looking router envelope with unknown provenance is never executed', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  adapter.replyProvenance = 'unknown';
  const clock = new ManualClock();
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller', now: () => clock.now(),
  });
  await assert.rejects(() => router.decide(input(), routerContext()), RouterTurnPendingError);
  clock.advanceTo(clock.after(1_000));
  await assert.rejects(() => router.decide(input(), routerContext()), RouterTurnLostError);
  assert.equal((await database.readRouterTurn('route'))?.reply, undefined, 'its reply is never taken');
});

test('decide never touches the native product; the queued turn lifecycle sends, observes and collects the router turn', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  // As on a real page, the accepted turn is still running when the send returns.
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (locator, request) => ({
    ...await submit(locator, request),
    state: { delivery: 'acknowledged' as const, turn: 'running' as const, artifact: 'pending' as const },
  });
  const context = routerContext();
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
    now: () => '2026-09-19T00:00:30.000Z',
  });
  await router.reserve(input(), context);
  await assert.rejects(() => router.router.decide(input(), context), RouterTurnPendingError,
    'deciding again while the turn is open waits on it');
  assert.deepEqual([adapter.submissions, adapter.observations], [0, 0], 'decide only reserves the turn');
  assert.deepEqual((await database.readRouterTurn('route'))?.state,
    { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' });

  assert.deepEqual(await router.settle(), ['send', 'observe', 'collect']);
  const settled = await database.readRouterTurn('route');
  assert.deepEqual(settled?.state, { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' });
  assert.match(settled?.reply ?? '', /"kind":"finish"/);
  assert.equal((await router.router.decide(input(), context)).kind, 'finish');
  assert.deepEqual([adapter.submissions, adapter.observations], [1, 1], 'the decision reads the stored reply');
});

test('native router observes an uncertain durable send without submitting twice', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  const context = routerContext();
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller',
    now: () => '2026-09-19T00:00:30.000Z',
  });
  assert.deepEqual(await router.reserve(input(), context, 1), ['send']);
  adapter.throwAfterAccept = false;
  const { attemptId } = (await database.readRouterTurn('route'))!;
  const pending = await database.claimNextQueue('controller', '2026-09-19T00:01:00.000Z', '2026-09-19T00:01:30.000Z');
  assert.deepEqual([pending?.kind, pending?.payload.attemptId], ['reconcile', attemptId]);
  for (const now of ['2026-09-19T00:02:00.000Z', '2026-09-19T00:04:00.000Z']) {
    await database.recover(now, 'recovering-instance');
    const recovery = await database.claimNextQueue('controller-restarted', now, '2026-09-19T00:09:00.000Z');
    assert.deepEqual([recovery?.kind, recovery?.payload.attemptId], ['reconcile', attemptId],
      'every restart reconciles the still-unresolved turn again');
    await database.finishQueue(recovery!.queueItemId, 'done', now);
  }
  await database.recover('2026-09-19T00:05:00.000Z', 'recovering-instance');
  const recovered = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller-restarted',
    now: () => '2026-09-19T00:05:00.000Z',
  });
  const action = await recovered.decide(input(), context);
  assert.equal(action.kind, 'finish');
  assert.equal(adapter.submissions, 1);
});

test('an account leaving the workspace after a router send cannot prevent exact-turn reconciliation', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  const context = routerContext();
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
  await router.reserve(input(), context, 1);
  await leaveWorkspace(database);
  adapter.throwAfterAccept = false;
  const action = await router.decide(input(), context);
  assert.equal(action.kind, 'finish');
  assert.equal(adapter.submissions, 1, 'leaving cannot turn reconciliation into a duplicate send');
});

async function sentRouterTurn(t: TestContext) {
  const { database } = await setup(t);
  const context = routerContext();
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
  await router.reserve(input(), context, 1);
  adapter.throwAfterAccept = false;
  const reconciles = async () => {
    assert.equal((await router.decide(input(), context)).kind, 'finish');
    assert.equal(adapter.submissions, 1, 'reconciliation observes the sent turn instead of abandoning it');
    assert.equal((await database.turnLeaseUsage()).all, 0);
  };
  return { database, reconciles };
}

test('a target change that drops router attach support after a send cannot abandon the in-flight turn', async (t) => {
  const { database, reconciles } = await sentRouterTurn(t);
  const refreshed = targets(true);
  refreshed[0]!.entry.operations.attach = { support: 'unknown', evidence: 'policy_assessment' };
  offerTargets(database, refreshed);
  await reconciles();
});

test('an unsent prepared router turn is rechecked when sent and released once its account left', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session:pending', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: PENDING_NATIVE_LOCATOR, observedModel: null, observedEffort: null,
    evidence: 'unknown', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'before-crash', updatedAt: at,
  };
  await database.putSession('workspace', session);
  await reserveRouterTurn(database, routerTurn('router-attempt:pending', session.sessionId, at), session);
  await leaveWorkspace(database);
  const adapter = new RouterAdapter();
  const restarted = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'after-crash',
  });
  // The send is refused where every turn's send begins, as it would be for a worker turn.
  await assert.rejects(() => restarted.decide(input(), routerContext()), /does not participate in this workspace/);
  assert.equal(adapter.submissions, 0);
  await assertUnsentAttemptReleased(database);
});

/** A prepared, unsent router turn in a ready chat, then the targets replaced with `next`. */
async function preparedRouterTurnUnder(t: TestContext, next: DerivedTarget[]) {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: 'router-session', observedModel: 'model',
    observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', session);
  await reserveRouterTurn(database, routerTurn('router-attempt', session.sessionId, at), session);
  offerTargets(database, next);
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'router' });
  return { database, adapter, router };
}

test('a target change that leaves the router target eligible does not stop its prepared turn', async (t) => {
  const relabeled = targets();
  relabeled[0]!.entry.confidence = 'high';
  const { adapter, router } = await preparedRouterTurnUnder(t, relabeled);

  assert.equal((await router.decide(input(), routerContext())).kind, 'finish');
  assert.equal(adapter.submissions, 1);
});

test('its account signing out makes the router target ineligible and refuses its send with the reason', async (t) => {
  const { database, adapter, router } = await preparedRouterTurnUnder(t, signedOut(targets()));

  await assert.rejects(
    () => router.decide(input(), routerContext()),
    /not eligible: its account is not available now/,
  );
  assert.equal(adapter.submissions, 0);
  await assertUnsentAttemptReleased(database);
});

test('cancelling an unsent prepared router turn releases it without touching the native product', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session:pending', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: PENDING_NATIVE_LOCATOR, observedModel: null, observedEffort: null,
    evidence: 'unknown', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', session);
  await reserveRouterTurn(database, routerTurn('router-attempt:pending', session.sessionId, at), session);
  const adapter = new RouterAdapter();
  const router = nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller', now: () => at,
  });

  await database.enqueue({
    queueItemId: 'cancel', taskId: 'task', kind: 'cancel', urgency: 100, availableAt: at, leaseOwner: null,
    leaseExpiresAt: null, state: 'ready', payload: { attemptId: 'router-attempt:pending' }, createdAt: at, updatedAt: at,
  });
  assert.deepEqual(await router.settle(), ['cancel', 'send'], 'the cancelled turn\'s send does nothing');
  assert.equal(adapter.cancellations, 0);
  assert.equal(adapter.submissions, 0);
  assert.equal((await database.readRouterTurn('route'))?.ambiguityReason, 'cancelled before native send');
  await assertUnsentAttemptReleased(database);
});

test('a router turn its task\'s Stop cancels before its send records its cancellation once, in the write that ends it',
  async (t) => {
    const { database } = await setup(t);
    const at = '2026-09-19T00:00:01.000Z';
    const stoppedAt = '2026-09-19T00:00:02.000Z';
    const session: NativeSessionRecord = {
      sessionId: 'router-session', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
      nativeLocator: 'router-thread:one', observedModel: null, observedEffort: null, evidence: 'unknown',
      workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
    };
    await database.putSession('workspace', session);
    await reserveRouterTurn(database, routerTurn('router-attempt', session.sessionId, at), session);
    const adapter = new RouterAdapter();
    const router = nativeRouter({
      database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller', now: () => stoppedAt,
    });
    const task = (await database.readTask('task'))!;
    assert.equal(await database.stopTask({ ...task, state: 'stopped', updatedAt: stoppedAt }), true);
    const written = cancellationWrites(database, 'router-attempt');

    assert.deepEqual(await router.settle(), ['cancel'], 'the Stop dropped the turn\'s send');
    const turn = await database.readRouterTurn('route');
    assert.deepEqual(written, [turn?.cancellation], 'one write records the cancellation');
    assert.deepEqual(turn?.cancellation, {
      requestedAt: stoppedAt, resultAt: stoppedAt, status: 'acknowledged', detail: 'cancelled before native send',
    });
    assert.deepEqual(turn?.state, { delivery: 'failed', turn: 'failed', artifact: 'not_expected' });
    assert.equal(turn?.ambiguityReason, 'cancelled before native send');
    assert.deepEqual([adapter.cancellations, adapter.submissions], [0, 0], 'the product is never reached');
  });

test('a replayed send of a router turn that failed before its send never reaches the product', async (t) => {
  // Its run, task and target all still hold, so only the turn's own delivery says it may not go.
  const { database, adapter, router } = await preparedRouterTurnUnder(t, targets());
  await database.updateAttempt('router-attempt', {
    state: { delivery: 'failed', turn: 'failed', artifact: 'not_expected' }, updatedAt: '2026-09-19T00:00:02.000Z',
  });

  assert.deepEqual(await router.settle(), ['send']);
  assert.deepEqual([adapter.preflights, adapter.submissions], [0, 0]);
  assert.equal((await database.readRouterTurn('route'))?.sendStartedAt, undefined);
});

test('coordinator restart reconciles its durable native router turn before acting', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  const endpointResolver = { resolve: async () => adapter };
  const first = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-before-crash' }),
    instanceId: 'controller-before-crash',
  });
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await first.runUntilIdle();
  assert.equal(adapter.submissions, 1);
  await first.shutdown();

  adapter.throwAfterAccept = false;
  const recovered = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-after-crash' }),
    instanceId: 'controller-after-crash',
  });
  await recovered.start();
  await recovered.runUntilIdle();
  assert.equal(adapter.submissions, 1, 'an uncertain router send is observed, never submitted again');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

test('a recovered router turn does not hold the worker capacity its own dispatch needs', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  // Each create makes a conversation of its own, so the worker's chat is not the planner's: a step whose open is
  // refused is blocked and routed again (owner, 2026-11-23), which would dispatch a second step.
  adapter.create = async () => {
    adapter.createCalls++;
    adapter.identityLocator = `thread:${adapter.createCalls}`;
    return { locator: adapter.identityLocator };
  };
  // The planner dispatches one step, and finishes once that step replied.
  const replies = [
    { kind: 'send', steps: [{ to: 'fake/work/model', instruction: 'Answer directly.' }] },
    { kind: 'finish' },
  ];
  adapter.collect = async (locator?: string) => ({ provenance: 'native_write' as const,
    reply: locator === 'thread:1' ? JSON.stringify(replies.shift()) : 'The answer.' });
  const endpointResolver = { resolve: async () => adapter };
  const first = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-before-crash' }),
    instanceId: 'controller-before-crash',
  });
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await first.runUntilIdle();
  await first.shutdown();

  adapter.throwAfterAccept = false;
  const recovered = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-after-crash' }),
    instanceId: 'controller-after-crash',
  });
  await recovered.start();
  await recovered.runUntilIdle();
  const rejections = (await database.listRoutingRuns(task.taskId)).map(({ payload }) => payload.rejected);
  assert.ok(!rejections.some((reason) => /capacity/.test(String(reason))), String(rejections));
  assert.equal((await database.listAssignments(task.taskId)).length, 1);
  assert.equal((await database.readTask(task.taskId))?.state, 'completed', 'its dispatch ran');
});

test('a recovered native router result is preserved but rejected after a policy revision', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  // The turn is still running when the first controller shuts down.
  let running = true;
  const observeCompleted = adapter.observe.bind(adapter);
  adapter.observe = async (locator: string, turn: RecordedTurn) => (running
    ? {
      attemptId: turn.attemptId, attemptStartedAtMs: 1,
      state: { delivery: 'acknowledged' as const, turn: 'running' as const, artifact: 'pending' as const },
    }
    : observeCompleted(locator, turn));
  const endpointResolver = { resolve: async () => adapter };
  const first = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-before-policy-change' }),
    instanceId: 'controller-before-policy-change',
  });
  await first.start();
  const task = await first.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await first.runUntilIdle();
  const [{ routingRunId }] = await database.listRoutingRuns(task.taskId);
  const pendingAttempt = await database.readRouterTurn(routingRunId);
  assert.ok(pendingAttempt?.sendStartedAt && !pendingAttempt.reply);
  await first.shutdown();
  await database.savePolicy(policy(), 1, '2026-09-19T00:00:02.000Z');

  adapter.throwAfterAccept = false;
  running = false;
  const recovered = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-after-policy-change' }),
    instanceId: 'controller-after-policy-change',
  });
  await recovered.start();
  await recovered.runUntilIdle();
  assert.equal(adapter.submissions, 1);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed'), []);
  assert.match((await database.readRouterTurn(pendingAttempt.routingRunId))?.reply ?? '', /"version":1/);
});

test('Stop durably requests cancellation of an in-flight native router turn', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  adapter.cancelAcknowledged = true;
  // The turn is still running when Stop arrives.
  adapter.observe = async (_locator: string, { attemptId }: RecordedTurn) => {
    adapter.observations++;
    return { attemptId, state: { delivery: 'acknowledged' as const, turn: 'running' as const, artifact: 'pending' as const }, attemptStartedAtMs: 1 };
  };
  const endpointResolver = { resolve: async () => adapter };
  const service = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-stop' }),
    instanceId: 'controller-stop',
  });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();
  await service.stopTask(task.taskId);
  await service.runUntilIdle();
  assert.equal(adapter.cancellations, 1);
  assert.equal(adapter.submissions, 1);
  assert.equal((await database.readTask(task.taskId))?.state, 'stopped');
  assert.deepEqual((await database.listRoutingRuns(task.taskId)).filter(({ state }) => state === 'completed'), [], 'cancelled routing is stale, never a delivered decision');
});

test('a stopped task\'s router turn that can be neither cancelled nor observed stops holding a native turn', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  let observable = false;
  let stop = async () => {};
  adapter.observe = async (_locator: string, { attemptId }: RecordedTurn) => {
    adapter.observations++;
    if (!observable) {
      // The owner stops the task while its router turn cannot be read.
      await stop();
      throw new Error('multiple responses appeared after the attempt anchor');
    }
    return { attemptId, state: { delivery: 'acknowledged' as const, turn: 'completed' as const, artifact: 'not_expected' as const }, attemptStartedAtMs: 1 };
  };
  const endpointResolver = { resolve: async () => adapter };
  // Each read of this clock moves it on, so a retry scheduled a moment later becomes due.
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-unresolved', now: () => clock.now() }),
    clock,
    instanceId: 'controller-unresolved',
  });
  await service.start();
  const stuck = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  stop = async () => { await service.stopTask(stuck.taskId); };
  await service.runUntilIdle();
  assert.equal((await database.readTask(stuck.taskId))?.state, 'stopped');
  const [unresolved] = (await database.listRoutingRuns(stuck.taskId)).map(({ routingRunId }) => routingRunId);
  const attempt = await database.readRouterTurn(unresolved!);
  assert.equal(attempt?.state.turn, 'failed', 'the stopped task will never reconcile it');
  assert.equal(attempt?.state.delivery, 'unknown', 'what reached the product stays unknown');

  adapter.throwAfterAccept = false;
  observable = true;
  const next = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();
  assert.equal((await database.readTask(next.taskId))?.state, 'completed', 'another task routes with the only turn slot');
});

// A turn whose delivery stays unknown never pauses its task: a router turn whose reads keep failing past the
// retries ends as a lost router turn does, never resent, its chat closed, and its run asks again in a new chat.
test('a router turn of unknown delivery whose reads fail past the retries is lost, never paused or resent', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (locator: string, turn: RecordedTurn) => {
    if (adapter.submissions === 0) {
      adapter.submissions++;
      throw new Error('lost acknowledgement');
    }
    return submit(locator, turn);
  };
  const observe = adapter.observe.bind(adapter);
  let lost: string | undefined;
  adapter.observe = async (locator: string, turn: RecordedTurn) => {
    lost ??= turn.attemptId;
    if (turn.attemptId === lost) throw new Error('observe unknown: the page did not answer');
    return observe(locator, turn);
  };
  const clock = new FakeClock();
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => adapter },
    router: new DurableNativeRouter({ database, instanceId: 'router-lost', now: () => clock.now() }),
    clock, instanceId: 'controller-lost',
  });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();

  const events = (await database.listEvents(task.taskId)).map(({ type }) => type);
  assert.deepEqual(events.filter((type) => ['reconciliation_required', 'operation_failed', 'routing_blocked']
    .includes(type)), [], 'the task never pauses');
  const [first] = (await database.listRoutingRuns(task.taskId)).map(({ routingRunId }) => routingRunId);
  const turn = await database.readRouterTurn(first!);
  assert.equal(turn?.attemptId, lost);
  assert.equal(turn?.state.turn, 'failed', 'the unreadable router turn ends');
  assert.match(turn?.ambiguityReason ?? '', /native turn lost: .*never resent/);
  assert.equal(adapter.submissions, 2, 'its run asks again in a new chat, once');
  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
});

// An unreadable router turn ends as lost by its kind alone, whatever its page showed of its delivery: a router turn its
// page showed taken whose reads then keep failing past the retries is lost as an unreadable one of unknown delivery
// is, never paused or resent.
test('a router turn its page showed taken whose reads fail past the retries is lost, never paused or resent',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    const submit = adapter.submit.bind(adapter);
    let lost: string | undefined;
    adapter.submit = async (locator: string, turn: RecordedTurn) => {
      const handle = await submit(locator, turn);
      lost ??= turn.attemptId;
      return turn.attemptId === lost ? { ...handle, state: { ...handle.state, turn: 'running' as const } } : handle;
    };
    const observe = adapter.observe.bind(adapter);
    adapter.observe = async (locator: string, turn: RecordedTurn) => {
      if (turn.attemptId === lost) throw new Error('observe unknown: the page did not answer');
      return observe(locator, turn);
    };
    const clock = new FakeClock();
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => adapter },
      router: new DurableNativeRouter({ database, instanceId: 'router-taken', now: () => clock.now() }),
      clock, instanceId: 'controller-taken',
    });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    for (let round = 0; round < 12; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      if (Date.parse(wake) > Date.parse(clock.now())) clock.advanceTo(wake);
    }

    const events = (await database.listEvents(task.taskId)).map(({ type }) => type);
    assert.deepEqual(events.filter((type) => ['reconciliation_required', 'operation_failed', 'routing_blocked']
      .includes(type)), [], 'the task never pauses');
    const [first] = (await database.listRoutingRuns(task.taskId)).map(({ routingRunId }) => routingRunId);
    const turn = await database.readRouterTurn(first!);
    assert.equal(turn?.attemptId, lost);
    assert.equal(turn?.state.delivery, 'acknowledged');
    assert.equal(turn?.state.turn, 'failed', 'the unreadable router turn ends');
    assert.match(turn?.ambiguityReason ?? '', /native turn lost: .*never resent/);
    assert.equal(adapter.submissions, 2, 'its run asks again in a new chat, once');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  });

/** A service whose router chat replies with `replies` in turn, then with a finish it accepts; it records each brief. */
async function replyingRouter(t: TestContext, replies: string[]) {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  const briefs: string[] = [];
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (locator: string, turn: RecordedTurn) => {
    briefs.push(turn.request.objective);
    return submit(locator, turn);
  };
  const accepted = RouterAdapter.prototype.collect.bind(adapter);
  adapter.collect = async () => {
    const reply = replies.shift();
    return reply === undefined ? accepted() : { provenance: 'native_write' as const, reply };
  };
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => adapter },
    router: new DurableNativeRouter({ database, instanceId: 'router-envelope' }),
    instanceId: 'controller-envelope',
  });
  await service.start();
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  const routerTurns = async () => (await Promise.all((await database.listRoutingRuns(task.taskId))
    .map(({ routingRunId }) => database.readRouterTurn(routingRunId)))).filter((turn) => turn !== null);
  return { database, adapter, briefs, service, task, routerTurns };
}

const MALFORMED_SEND = '{"kind":"send","steps":"ask the researcher"}';
const MALFORMED_REFUSAL = /planner decision\.steps must be a list \(a JSON array\)/;

test('a reply that breaks the envelope format is refused and the planner asked again in the same chat, saying why', async (t) => {
  const { database, adapter, briefs, service, task, routerTurns } = await replyingRouter(t, [MALFORMED_SEND]);
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal(briefs.length, 2);
  assert.match(briefs[1]!, new RegExp(
    `\\n- your last decision was refused and not executed: ${MALFORMED_REFUSAL.source}`,
  ));
  const turns = await routerTurns();
  assert.equal(turns.length, 2, 'the re-ask is a turn of its own');
  assert.notEqual(turns[0]!.attemptId, turns[1]!.attemptId);
  assert.equal(turns[0]!.sessionId, turns[1]!.sessionId, 'asked again in the same chat');
  assert.equal(adapter.createCalls, 1);
  assert.equal(adapter.submissions, 2, 'each turn is sent once, never resent');
  assert.equal((await database.readTask(task.taskId))?.remainingTurnBudget, task.remainingTurnBudget - 2,
    'each turn is charged once');
  assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'operation_failed'));
});

test('a reply that breaks the envelope format after the instructions changed is stale, not a refusal', async (t) => {
  const { database, adapter, briefs, service, task } = await replyingRouter(t, []);
  const accepted = adapter.collect.bind(adapter);
  adapter.collect = async (...args: Parameters<RouterAdapter['collect']>) => {
    if (briefs.length > 1) return accepted(...args);
    await service.addInstruction(task.taskId, 'and say so briefly', task.instructionRevision);
    return { provenance: 'native_write' as const, reply: MALFORMED_SEND };
  };
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  const [first] = await database.listRoutingRuns(task.taskId);
  assert.equal(first?.state, 'stale');
  assert.match(String(first?.payload.rejected), MALFORMED_REFUSAL);
  assert.equal(briefs.length, 2);
  assert.doesNotMatch(briefs[1]!, /refused and not executed/);
  assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'router_decision_rejected'));
});

test('envelope and validation refusals count together: the third refused reply in a row pauses the task', async (t) => {
  const unoffered = JSON.stringify({
    kind: 'send', steps: [{ to: 'not-an-offered-target', instruction: 'Answer directly.' }],
  });
  const { database, adapter, briefs, service, task, routerTurns } = await replyingRouter(
    t, [MALFORMED_SEND, unoffered, 'Here is my decision: finish.'],
  );
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal(adapter.submissions, 3);
  assert.equal((await routerTurns()).length, 3);
  const rejected = (await database.listRoutingRuns(task.taskId)).map(({ payload }) => String(payload.rejected));
  assert.match(rejected[0]!, MALFORMED_REFUSAL);
  assert.match(rejected[1]!, /not-an-offered-target/, 'the second reply parsed and named no option the brief offers');
  assert.ok(briefs[2]!.includes(rejected[1]!), 'the third ask says why the second was refused');
  const pause = (await database.listEvents(task.taskId)).find(({ type }) => type === 'routing_rejected');
  assert.match(String((pause?.payload as { detail?: unknown } | undefined)?.detail), /holds no valid JSON object/);
});

/** A replying router whose first `count` collected replies the page attributes to no turn. */
async function unattributedReplies(t: TestContext, count: number) {
  const fixture = await replyingRouter(t, []);
  const accepted = fixture.adapter.collect.bind(fixture.adapter);
  let left = count;
  fixture.adapter.collect = async () => left-- > 0
    ? { provenance: 'unknown' as const, reply: '{"kind":"finish"}' }
    : accepted();
  /** Runs until idle, then again at each wake a retry is queued for, for up to `rounds` wakes. */
  const drain = async (rounds = 12) => {
    for (let round = 0; round < rounds; round++) {
      await fixture.service.runUntilIdle();
      const wake = await fixture.database.nextQueueWakeAt();
      if (!wake) break;
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(wake) - Date.now()) + 5));
    }
  };
  return { ...fixture, drain };
}

// A reply the page did not attribute to the turn was not read: it is read again within the retries, never refused.
test('a planner reply the page did not attribute is read again, and its decision taken once a read attributes it',
  async (t) => {
    const { database, adapter, briefs, drain, task } = await unattributedReplies(t, 1);
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.equal(adapter.submissions, 1, 'the turn is never sent again');
    assert.equal(briefs.length, 1, 'the planner is not asked again');
    assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'operation_failed'));
  });

// Past the retries it ends as an unreadable router turn does: lost, never resent, its chat given up, and the planner
// asked again in a new chat.
test('a planner reply the page never attributes ends its turn as lost, and the planner is asked again in a new chat',
  async (t) => {
    const { database, adapter, drain, routerTurns, task } = await unattributedReplies(t, 2);
    await drain();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    const [lost, asked, ...others] = await routerTurns();
    assert.equal(others.length, 0);
    assert.equal(lost?.lost, true, 'the unread turn is lost');
    assert.equal(lost?.reply, undefined, 'its reply is never taken');
    assert.match(lost?.ambiguityReason ?? '', /^native turn lost: native reply is unavailable; never resent$/);
    assert.equal((await database.readSession(lost!.sessionId))?.state, 'closed', 'its chat is given up');
    assert.notEqual(asked?.sessionId, lost?.sessionId, 'the planner is asked again in a new chat');
    assert.equal(adapter.submissions, 2, 'each turn is sent once');
    assert.ok(!(await database.listEvents(task.taskId)).some(({ type }) => type === 'operation_failed'));
  });

// Every finish is accepted: an empty planner reply is the reply, which holds no decision, so the planner is asked again
// by the reader's own rule.
test('an empty planner reply is taken, and the planner asked again because it holds no decision', async (t) => {
  const { database, adapter, briefs, service, task, routerTurns } = await replyingRouter(t, ['']);
  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.equal((await routerTurns())[0]?.reply, '', 'the empty reply is the turn\'s reply');
  assert.equal(adapter.submissions, 2);
  assert.match(briefs[1]!, /\n- your last decision was refused and not executed: /);
  assert.doesNotMatch(briefs[1]!, /native reply is unavailable/);
});

test('a task waiting for the only native turn records no routing runs until the turn ends, then routes', async (t) => {
  const { database } = await setup(t, false);
  const adapter = new RouterAdapter();
  adapter.throwAfterAccept = true;
  let finished = false;
  adapter.observe = async (_locator: string, { attemptId }: RecordedTurn) => ({
    attemptId,
    state: { delivery: 'acknowledged' as const, turn: finished ? 'completed' as const : 'running' as const, artifact: 'not_expected' as const },
    attemptStartedAtMs: 1,
  });
  const endpointResolver = { resolve: async () => adapter };
  const clock = new ManualClock();
  const service = new CoordinatorService({
    database,
    endpointResolver,
    router: new DurableNativeRouter({ database, instanceId: 'router-capacity', now: () => clock.now() }),
    clock,
    instanceId: 'controller-capacity',
  });
  await service.start();
  const holder = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  await service.runUntilIdle();
  adapter.throwAfterAccept = false;
  const waiting = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
  const tick = async () => {
    clock.advanceTo(clock.after(1_000));
    await service.runUntilIdle();
  };
  await service.runUntilIdle();
  for (let second = 0; second < 5; second++) await tick();
  assert.deepEqual(await database.listRoutingRuns(waiting.taskId), [], 'waiting is not a routing run');

  finished = true;
  // The holder's turn is read on its bounded poll backoff, at most 30 seconds apart.
  for (let second = 0; second < 40; second++) await tick();
  assert.equal((await database.readTask(holder.taskId))?.state, 'completed');
  assert.equal((await database.readTask(waiting.taskId))?.state, 'completed');
});

test('a router chat gets the full brief first, then only deltas after a parsed reply, across a restart; an unparseable reply resets it to full', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const routerAt = (instanceId: string, now: string) => nativeRouter({
    database, endpointResolver: { resolve: async () => adapter }, instanceId, now: () => now,
  });
  let minute = 0;
  const route = async (routingRunId: string, instanceId: string) => {
    const now = `2026-09-19T00:${String(++minute).padStart(2, '0')}:00.000Z`;
    if (routingRunId !== 'route') {
      await database.beginRouting({ routingRunId, taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at: now });
    }
    const decided = routerAt(instanceId, now).decide(input(), { ...routerContext(), routingRunId });
    const outcome = await decided.then(() => 'decided', (error: unknown) => String(error));
    await database.finishRouting(routingRunId, outcome === 'decided' ? 'completed' : 'failed', {}, now);
    const attempt = (await database.readRouterTurn(routingRunId))!;
    return { mode: attempt.briefing?.mode, objective: attempt.request.objective, sessionId: attempt.sessionId, outcome };
  };

  const first = await route('route', 'controller');
  assert.equal(first.mode, 'full');
  assert.match(first.objective,
    /^One JSON object, pretty-printed with each field on its own line, in one ```json code block:$/m);
  const second = await route('route-2', 'controller');
  assert.equal(second.sessionId, first.sessionId, 'the task keeps its router chat');
  assert.equal(second.mode, 'delta');
  assert.match(second.objective, /^UPDATE since your last brief\. /);
  assert.doesNotMatch(second.objective, /^One JSON object/m, 'a delta does not resend the unchanged contract');
  assert.equal((await route('route-3', 'after-restart')).mode, 'delta', 'the choice is read from durable rows, so it survives a restart');

  adapter.collect = async () => ({ provenance: 'native_write' as const, reply: 'Sure! Here is my plan: dispatch the reviewer.' });
  const unparsed = await route('route-4', 'after-restart');
  assert.equal(unparsed.mode, 'delta');
  assert.notEqual(unparsed.outcome, 'decided');
  adapter.collect = RouterAdapter.prototype.collect;
  const recovered = await route('route-5', 'after-restart');
  assert.equal(recovered.sessionId, first.sessionId);
  assert.equal(recovered.mode, 'full', 'after an unparseable reply the chat may not have read its brief, so it gets it again');
});

// A delta does not echo back the plan the chat's own reply wrote: a plan is the planner's own while it is current, so
// the brief shows it only once a newer instruction has made it stale.
test('a router chat\'s next delta leaves out the plan its own reply wrote, until that plan is stale', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  adapter.collect = async () => ({ provenance: 'native_write' as const,
    reply: '```json\n{"kind": "ask", "question": "Which audience?", "plan": "- draft\\n- review"}\n```' });
  let minute = 0;
  const route = async (routingRunId: string, routed: ReturnType<typeof input>) => {
    const now = `2026-09-19T00:${String(++minute).padStart(2, '0')}:00.000Z`;
    if (routingRunId !== 'route') {
      await database.beginRouting({ routingRunId, taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at: now });
    }
    await nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'plan-owner',
      now: () => now }).decide(routed, { ...routerContext(), routingRunId });
    await database.finishRouting(routingRunId, 'completed', {}, now);
    return (await database.readRouterTurn(routingRunId))!;
  };
  assert.equal((await route('route', input())).briefing?.mode, 'full');
  // The decision was carried out, so its plan is the task's, written for the instruction its run was routed under.
  const planned = { ...input(), plan: { text: '- draft\n- review', instructionRevision: 1 } };
  const next = await route('route-2', planned);
  assert.equal(next.briefing?.mode, 'delta');
  assert.doesNotMatch(next.request.objective, /\nPLAN/, next.request.objective);
  const stale = await route('route-3', { ...planned, instructions: [...planned.instructions,
    { revision: 2, text: 'Cover the failover too.', createdAt: '2026-09-19T00:05:00.000Z' }] });
  assert.match(stale.request.objective, /\n\nPLAN \(yours, written before the latest instruction\):\n- draft\n- review\n\n/);
});

// A planner's reply is stored as the provider returned it, a NUL included (JSON escapes it).
test('a planner\'s reply holding a NUL is stored as returned', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const reply = '```json\n{"kind": "ask", "question": "Which audience?"}\n```\n\0';
  adapter.collect = async () => ({ provenance: 'native_write' as const, reply });
  const now = '2026-09-19T00:01:00.000Z';
  await nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'nul',
    now: () => now }).decide(input(), routerContext());
  await database.finishRouting('route', 'completed', {}, now);
  assert.equal((await database.readRouterTurn('route'))?.reply, reply);
});

test('when a task moves to a new router chat, the new chat gets the full brief, not a delta of what the old one saw', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const route = async (routingRunId: string, now: string) => {
    if (routingRunId !== 'route') {
      await database.beginRouting({ routingRunId, taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at: now });
    }
    const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller', now: () => now });
    await router.decide(input(), { ...routerContext(), routingRunId });
    await database.finishRouting(routingRunId, 'completed', {}, now);
    return (await database.readRouterTurn(routingRunId))!;
  };

  const first = await route('route', '2026-09-19T00:01:00.000Z');
  assert.equal(first.briefing?.mode, 'full');
  const old = (await database.readSession(first.sessionId))!;
  await database.closeSession(old.sessionId, old.updatedAt, '2026-09-19T00:01:30.000Z');

  const moved = await route('route-2', '2026-09-19T00:02:00.000Z');
  assert.notEqual(moved.sessionId, first.sessionId, 'the closed chat is not reused');
  assert.equal(moved.briefing?.mode, 'full', 'the new chat never saw the first brief');
});

test('a planner\'s turn carries the schema of a decision on the menu its brief offers', async (t) => {
  const { database } = await setup(t);
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => new RouterAdapter() },
    instanceId: 'controller' });
  await router.decide(input(), routerContext());
  const attempt = (await database.readRouterTurn('route'))!;
  assert.deepEqual(attempt.request.requestKind === 'router' && attempt.request.replySchema, plannerReplySchema(input()));
});

test('a task never reuses another task\'s router chat; it opens its own and briefs it in full', async (t) => {
  const { database } = await setup(t);
  await database.putSession('workspace', {
    sessionId: 'router-session:other', controlRevision: 1, purpose: 'router', routerTaskId: 'task:other', requested: TARGET,
    nativeLocator: 'router-thread:other', observedModel: TARGET.key.modelId,
    observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'prior-controller', updatedAt: '2026-09-19T00:00:01.000Z',
  });
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });

  assert.equal((await router.decide(input(), routerContext())).kind, 'finish');
  assert.equal(adapter.createCalls, 1);
  assert.deepEqual(adapter.attachedLocators, []);
  const attempt = (await database.readRouterTurn('route'))!;
  assert.notEqual(attempt.sessionId, 'router-session:other');
  assert.equal((await database.readSession(attempt.sessionId))?.routerTaskId, 'task');
  assert.equal(attempt.briefing?.mode, 'full');
});

test('the task read carries exactly its own router chats and names the one its latest router turn went to',
  async (t) => {
    const { database } = await setup(t);
    await database.putSession('workspace', {
      sessionId: 'router-session:other', controlRevision: 1, purpose: 'router', routerTaskId: 'task:other',
      requested: TARGET, nativeLocator: 'router-thread:other', observedModel: TARGET.key.modelId,
      observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: 'prior-controller', updatedAt: '2026-09-19T00:00:01.000Z',
    });
    const endpointResolver = { resolve: async () => new RouterAdapter() };
    const router = nativeRouter({ database, endpointResolver, instanceId: 'controller' });
    const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
    const before = await service.taskView('task');
    assert.equal(before.plannerTurn, null, 'no planner before the first router turn');

    assert.equal((await router.decide(input(), routerContext())).kind, 'finish');
    const { sessionId } = (await database.readRouterTurn('route'))!;
    const view = await service.taskView('task');
    assert.deepEqual(view.routerSessions.map((session) => [session.sessionId, session.routerTaskId]),
      [[sessionId, 'task']]);
    assert.deepEqual(view.sessions, [], 'its work used no session');
    assert.equal(view.plannerTurn?.sessionId, sessionId);
  });

test('the task view carries its latest router turn whole, so a reader sees that turn\'s cancellation', async (t) => {
  const { database } = await setup(t);
  const endpointResolver = { resolve: async () => new RouterAdapter() };
  const router = nativeRouter({ database, endpointResolver, instanceId: 'controller' });
  const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
  assert.equal((await service.taskView('task')).plannerTurn, null, 'no router turn yet');
  assert.equal((await router.decide(input(), routerContext())).kind, 'finish');
  const turn = (await database.readRouterTurn('route'))!;
  const view = await service.taskView('task');
  assert.deepEqual(view.plannerTurn, turn);
  assert.deepEqual(view.routerSessions.map(({ sessionId }) => sessionId), [turn.sessionId]);
});

for (const [after, workerTurn] of [
  ['whatever order its chats sort in', false], ['and a worker turn it dispatched since does not move it', true],
] as const) {
  test(`a task's planner and next router turn stay in the chat its latest router turn went to, ${after}`, async (t) => {
    const { database } = await setup(t);
    const at = '2026-09-19T00:00:04.000Z';
    const chats = ['a', 'z'].map((suffix): NativeSessionRecord => ({
      sessionId: `router-session:${suffix}`, controlRevision: 1, purpose: 'router', routerTaskId: 'task',
      requested: TARGET, nativeLocator: `router-thread:${suffix}`, observedModel: TARGET.key.modelId,
      observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
      state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
    }));
    for (const chat of chats) await database.putSession('workspace', chat);
    // The task routed in chat z, then last in chat a, which sorts before it.
    for (const [routingRunId, chat, at] of [
      ['route', chats[1]!, '2026-09-19T00:00:02.000Z'], ['route-1', chats[0]!, '2026-09-19T00:00:03.000Z'],
    ] as const) {
      if (routingRunId !== 'route') {
        await database.beginRouting({
          routingRunId, taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at,
        });
      }
      const turn = routerTurn(`router-attempt:${routingRunId}`, chat.sessionId, at, { routingRunId });
      await reserveRouterTurn(database, turn, chat);
      await beginSendOf(database, turn.attemptId, at);
      await database.updateAttempt(turn.attemptId, {
        state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
        reply: '{"version":1,"kind":"ask_user","question":"which?"}', updatedAt: at,
      });
      for (let item; (item = await database.claimNextQueue('test', at, '2999-01-01T00:00:00.000Z'));) {
        await database.finishQueue(item.queueItemId, 'done', at);
      }
      await database.finishRouting(routingRunId, 'completed', {}, at);
    }
    if (workerTurn) await completeWorkerTurn(database, at);
    await database.beginRouting({
      routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 1, payload: {}, at,
    });
    const adapter = new RouterAdapter();
    adapter.identityLocator = 'router-thread:a';
    const endpointResolver = { resolve: async () => adapter };
    const router = nativeRouter({ database, endpointResolver, instanceId: 'controller' });
    const service = new CoordinatorService({ database, endpointResolver, router, instanceId: 'coordinator' });
    assert.equal((await service.taskView('task')).plannerTurn?.sessionId, chats[0]!.sessionId, 'the task shows chat a');

    assert.equal((await router.decide(input(), { ...routerContext(), routingRunId: 'route-2' })).kind, 'finish');
    assert.deepEqual([adapter.attachedLocators, adapter.createCalls], [['router-thread:a'], 0]);
  });
}

/** A worker turn of the task, in its own session on the router's target, prepared at `at` and completed. */
async function completeWorkerTurn(database: CoordinatorDatabase, at: string): Promise<void> {
  await database.putSession('workspace', {
    sessionId: 'worker-session', controlRevision: 1, purpose: 'worker', requested: TARGET,
    nativeLocator: 'worker-thread', observedModel: TARGET.key.modelId, observedEffort: TARGET.key.effortId,
    evidence: 'control_observed', workspaceBindingIds: ['workspace'], state: 'ready',
    controllerInstanceId: 'controller', updatedAt: at,
  });
  await database.putAssignment({
    ...assignmentAuthority('worker'), assignmentId: 'assignment', taskId: 'task', sessionId: 'worker-session',
    objective: 'work', instructionRevision: 1, deliveryFingerprint: 'fingerprint',
    state: 'queued', createdAt: at, updatedAt: at,
  });
  const attemptId = 'worker-attempt';
  await database.reserveDispatch({
    attempt: {
      attemptId, taskId: 'task', sessionId: 'worker-session', transport: 'fake-router', capacityPoolId: 'fake',
      request: workerRequest({ attemptId, taskId: 'task', assignmentId: 'assignment', instructionRevision: 1,
        objective: 'work' }),
      policyRevision: 1, deliveryFingerprint: 'fingerprint',
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' },
      preparedAt: at, updatedAt: at, resultArtifactIds: [],
    },
    queueItem: {
      queueItemId: `send:${attemptId}`, taskId: 'task', kind: 'send', urgency: 1, availableAt: at, leaseOwner: null,
      leaseExpiresAt: null, state: 'ready', payload: { attemptId }, createdAt: at, updatedAt: at,
    },
  });
  await beginSendOf(database, attemptId, at);
  await database.updateAttempt(attemptId, {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' }, reply: 'done', updatedAt: at,
  });
  for (let item; (item = await database.claimNextQueue('test', at, '2999-01-01T00:00:00.000Z'));) {
    await database.finishQueue(item.queueItemId, 'done', at);
  }
}

test('another task\'s router chat does not make its target sticky for this task', async (t) => {
  const { database } = await setup(t, false);
  const other: ResolvedTarget = {
    targetId: 'fake/work/model-2#provider_default', surfaceId: 'fake/work/model-2',
    key: { ...TARGET.key, modelId: 'model-2' },
  };
  const auto = policy();
  auto.providers.fake!.accounts['fake-account']!.modes.work!.models['model-2'] = { enabled: true, efforts: { provider_default: true } };
  await database.savePolicy(auto, 1, '2026-09-19T00:00:00.000Z');
  const snapshot = targets();
  snapshot.push({ entry: { ...structuredClone(snapshot[0]!.entry), surfaceId: other.surfaceId,
    modelId: 'model-2' } });
  offerTargets(database, snapshot);
  await createRoutedTask(database, 2);
  await database.putSession('workspace', {
    sessionId: 'router-session:other', controlRevision: 1, purpose: 'router', routerTaskId: 'task:other', requested: other,
    nativeLocator: 'router-thread:other', observedModel: 'model-2',
    observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'prior-controller', updatedAt: '2026-09-19T00:00:01.000Z',
  });
  const routed = input();
  routed.eligible = [TARGET, other];
  routed.operationSupportByTarget![other.targetId] = ['attach'];
  routed.targetContextById![other.targetId] = structuredClone(routed.targetContextById![TARGET.targetId]!);
  const context = {
    ...routerContext(), policyRevision: 2, routerEligible: [TARGET, other],
  };
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });

  assert.equal((await router.decide(routed, context)).kind, 'finish');
  const turn = await database.readRouterTurn('route');
  assert.equal((await database.readSession(turn!.sessionId))?.requested.targetId, TARGET.targetId,
    'with no chat of its own, the task takes the first target that can route');
});

test('storage refuses a router turn in a chat that belongs to another task', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session:other', controlRevision: 1, purpose: 'router', routerTaskId: 'task:other', requested: TARGET,
    nativeLocator: 'router-thread:other', observedModel: TARGET.key.modelId,
    observedEffort: TARGET.key.effortId, evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', session);
  const attempt = (sessionId: string) => routerTurn('router-attempt:one', sessionId, at);
  await assert.rejects(() => reserveRouterTurn(database, attempt(session.sessionId), session), /belongs to another task/);
  const own = { ...session, sessionId: 'router-session:own', routerTaskId: 'task',
    nativeLocator: 'router-thread:own' };
  await database.putSession('workspace', own);
  await reserveRouterTurn(database, attempt(own.sessionId), own);
  assert.equal((await database.readRouterTurn('route'))?.sessionId, own.sessionId);
});

test('a router handed no target with usage fails closed and sends nothing: the route waits or pauses before that', async (t) => {
  const { database } = await setup(t);
  const adapter = new RouterAdapter();
  const router = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'controller' });
  const blocked = { ...input(), unavailable: [{
    targetId: TARGET.targetId, key: TARGET.key, reason: 'reported exhausted', until: null,
  }] };

  await assert.rejects(router.decide(blocked, routerContext()), /no eligible router target has usage to spend/);
  assert.equal(adapter.submissions, 0);
  assert.equal(await database.readRouterTurn('route'), null);
});

async function sentPendingRouterTurn(t: TestContext) {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session:lost', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: PENDING_NATIVE_LOCATOR, observedModel: null, observedEffort: null,
    evidence: 'unknown', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'before-crash', updatedAt: at,
  };
  await database.putSession('workspace', session);
  await reserveRouterTurn(database, routerTurn('router-attempt:lost', session.sessionId, at), session);
  await beginSendOf(database, 'router-attempt:lost', at);
  // The restart: recovery reconciles the sent turn; nothing resends it.
  const clock = new ManualClock();
  await database.recover(clock.now(), 'recovering-instance');
  const adapter = new RouterAdapter();
  const router = nativeRouter({
    database, instanceId: 'after-crash', endpointResolver: { resolve: async () => adapter }, now: () => clock.now(),
  });
  return { database, adapter, router, session, clock };
}

test('a sent router turn whose page was lost before its conversation was recorded fails, never resent', async (t) => {
  const { database, adapter, router, session } = await sentPendingRouterTurn(t);
  const observe = adapter.observe.bind(adapter);
  adapter.observe = async () => { throw new NativeSessionLostError('session tab is gone'); };

  await assert.rejects(router.decide(input(), routerContext()),
    (error) => !(error instanceof RouterTurnPendingError) && /native turn lost/.test(String(error)));
  const attempt = await database.readRouterTurn('route');
  assert.equal(attempt?.state.turn, 'failed', 'a failed turn holds no capacity');
  assert.match(attempt?.ambiguityReason ?? '', /never resent/);
  assert.equal((await database.readSession(session.sessionId))?.state, 'closed', 'the next route opens a new chat');
  assert.equal(adapter.submissions, 0);

  await database.finishRouting('route', 'failed', {}, '2026-09-19T00:00:02.000Z');
  await database.beginRouting({
    routingRunId: 'route-2', taskId: 'task', inputRevision: 1, policyRevision: 1,
    payload: {}, at: '2026-09-19T00:00:03.000Z',
  });
  adapter.observe = observe;
  const context = { ...routerContext(), routingRunId: 'route-2' };
  assert.equal((await router.decide(input(), context)).kind, 'finish', 'the next route asks again in a new chat');
  assert.equal(adapter.submissions, 1);
  assert.notEqual((await database.readRouterTurn('route-2'))?.sessionId, session.sessionId);
});

test('a router turn whose page names no state past the retries fails, never resent, and frees its chat', async (t) => {
  const { database, adapter, router, session, clock } = await sentPendingRouterTurn(t);
  let turn: 'running' | 'unknown' = 'running';
  adapter.observe = async (_locator: string, { attemptId }: RecordedTurn) => ({
    attemptId,
    state: { delivery: 'acknowledged' as const, turn, artifact: 'not_expected' as const },
    attemptStartedAtMs: 1,
    ...(turn === 'unknown' ? { detail: 'no reply or busy control seen 600 s after submit' } : {}),
  });

  await assert.rejects(router.decide(input(), routerContext()), RouterTurnPendingError);
  assert.equal((await database.readRouterTurn('route'))?.state.turn, 'running');

  // Unknown reads count toward the turn's end, so the route does not poll a turn that never steps back from running.
  turn = 'unknown';
  clock.advanceTo('2026-09-19T00:10:00.000Z');
  await assert.rejects(router.decide(input(), routerContext()), RouterTurnPendingError, 'one unknown read is retried');
  assert.equal((await database.readRouterTurn('route'))?.state.turn, 'running', 'it stays open and is read again');
  clock.advanceTo('2026-09-19T00:20:00.000Z');
  await assert.rejects(router.decide(input(), routerContext()), RouterTurnLostError);
  const attempt = await database.readRouterTurn('route');
  assert.equal(attempt?.state.turn, 'failed', 'a failed turn holds no capacity');
  assert.match(attempt?.ambiguityReason ?? '', /lost: no reply or busy control seen 600 s after submit; never resent/);
  assert.equal((await database.readSession(session.sessionId))?.state, 'closed', 'the next route opens a new chat');
  assert.equal(adapter.submissions, 0);
});

test('a sent router turn that cannot be read for any other reason stays pending', async (t) => {
  const { database, adapter, router, session } = await sentPendingRouterTurn(t);
  adapter.observe = async () => { throw new Error('native bridge invocation timed out'); };

  // An ordinary read failure is tried again within the policy, and the turn stays open.
  await assert.rejects(router.decide(input(), routerContext()), RouterTurnPendingError);
  assert.notEqual((await database.readRouterTurn('route'))?.state.turn, 'failed');
  assert.notEqual((await database.readSession(session.sessionId))?.state, 'closed');
});

// A turn whose send began may have reached the product: losing its page ends it, but never records it as unsent.
test('a router turn whose page is lost while it is observed fails, never resent, its delivery not failed', async (t) => {
  const { database, adapter, router } = await sentPendingRouterTurn(t);
  adapter.observe = async () => { throw new NativeSessionLostError('session tab is gone'); };

  await assert.rejects(router.decide(input(), routerContext()),
    (error) => !(error instanceof RouterTurnPendingError) && /native turn lost/.test(String(error)));
  const lost = await database.readRouterTurn('route');
  assert.ok(lost?.sendStartedAt, 'its send began');
  assert.equal(lost?.state.turn, 'failed');
  assert.notEqual(lost?.state.delivery, 'failed', 'a turn that may have been sent is never recorded unsent');
  assert.equal(adapter.submissions, 0);
});

// Freeing the chat at the completed read, before the reply is collected, would leave every retry observing a turn its
// chat no longer runs.
test('a router turn its page reads as completed stays open until its reply is collected, and is observed again if not', async (t) => {
  const { database, adapter, router, session, clock } = await sentPendingRouterTurn(t);
  adapter.observe = async (_locator: string, { attemptId }: RecordedTurn) => {
    adapter.observations++;
    return {
      attemptId, state: { delivery: 'acknowledged' as const, turn: 'completed' as const, artifact: 'not_expected' as const },
      attemptStartedAtMs: 1, boundLocator: 'native:bound',
    };
  };
  let collections = 0;
  const collect = adapter.collect.bind(adapter);
  adapter.collect = async () => {
    collections++;
    if (collections === 1) throw new NativeTurnNotCompletedError('collect unknown: the turn has not completed on the page: it reads as running');
    if (collections === 2) throw new Error('native bridge invocation timed out');
    return collect();
  };

  assert.deepEqual(await router.settle(2), ['reconcile', 'collect']);
  const open = await database.readRouterTurn('route');
  assert.equal(open?.state.turn, 'running', 'a reply not yet collected leaves the turn open');
  assert.equal((await database.readActiveTurn(session.sessionId))?.attemptId, open?.attemptId,
    'the open turn keeps its chat');

  assert.deepEqual(await router.settle(), ['observe', 'collect'], 'a collect that fails is tried again within the policy');
  assert.equal((await database.readRouterTurn('route'))?.state.turn, 'running');
  clock.advanceTo(clock.after(1_000));

  const decision = await router.decide(input(), routerContext());
  assert.equal(decision.kind, 'finish');
  assert.equal(adapter.observations, 2, 'a collect that finds the turn running sends it back to be observed');
  assert.equal(collections, 3);
  assert.equal(adapter.submissions, 0);
  const collected = await database.readRouterTurn('route');
  assert.equal(collected?.state.turn, 'completed');
  assert.ok(collected?.reply, 'the turn completes together with its reply');
  assert.equal(await database.readActiveTurn(session.sessionId), null, 'the collected turn frees its chat');
});

test('a collected router reply that is not an attributable answer is read again, then its turn lost and its chat freed',
  async (t) => {
    const { database, adapter, router, session, clock } = await sentPendingRouterTurn(t);
    adapter.replyProvenance = 'unknown';

    await assert.rejects(router.decide(input(), routerContext()), RouterTurnPendingError);
    assert.notEqual((await database.readRouterTurn('route'))?.state.turn, 'failed', 'the first read is tried again');
    clock.advanceTo(clock.after(1_000));
    await assert.rejects(router.decide(input(), routerContext()), RouterTurnLostError);
    const failed = await database.readRouterTurn('route');
    assert.equal(failed?.state.turn, 'failed');
    assert.equal(failed?.reply, undefined);
    assert.equal(await database.readActiveTurn(session.sessionId), null);
    assert.equal(adapter.submissions, 0, 'never resent');
  });

test('storage never holds a router turn completed without its reply, nor a reply on an open turn', async (t) => {
  const { database } = await sentPendingRouterTurn(t);
  await assert.rejects(() => database.updateAttempt('router-attempt:lost', {
    state: { delivery: 'acknowledged', turn: 'completed', artifact: 'not_expected' },
    updatedAt: '2026-09-19T00:00:02.000Z',
  }), /attempt\.reply must be present exactly when the turn is completed/);
  await assert.rejects(() => database.updateAttempt('router-attempt:lost', {
    state: { delivery: 'acknowledged', turn: 'running', artifact: 'not_expected' },
    updatedAt: '2026-09-19T00:00:02.000Z', reply: 'early',
  }), /attempt\.reply must be present exactly when the turn is completed/);
  const stored = await database.readRouterTurn('route');
  assert.deepEqual([stored?.state.turn, stored?.reply], ['not_started', undefined]);
});

// What a router chat was shown is stored with its turn as a version-1 brief snapshot, the shape its next brief reads
// back as what the chat saw; a record of any other shape is refused where it is stored.
test('a router turn stores the brief snapshot its chat was shown and reads it back unchanged', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session:brief', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: 'router', observedModel: null, observedEffort: null, evidence: 'unknown',
    workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', session);
  const { snapshot } = renderFullBrief(input(), SEED_MODEL_NOTES);
  const turn = (shown: unknown) => routerTurn('router-attempt:brief', session.sessionId, at,
    { briefing: { mode: 'full', snapshot: shown as BriefSnapshot } });
  await assert.rejects(() => reserveRouterTurn(database, turn({ ...snapshot, version: 2 }), session),
    /briefing\.snapshot/);
  await reserveRouterTurn(database, turn(snapshot), session);
  assert.deepEqual((await database.readRouterTurn('route'))?.briefing, { mode: 'full', snapshot });
});

test('a newer instruction fails a never-sent router turn and frees its lease with its dropped send', async (t) => {
  const { database } = await setup(t);
  const at = '2026-09-19T00:00:01.000Z';
  const later = '2026-09-19T00:00:02.000Z';
  const session: NativeSessionRecord = {
    sessionId: 'router-session', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: 'router-thread:one', observedModel: TARGET.key.modelId,
    observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: at,
  };
  await database.putSession('workspace', session);
  await reserveRouterTurn(database, routerTurn('router-attempt:prepared', session.sessionId, at), session);
  assert.equal((await database.turnLeaseUsage()).all, 1);

  const task = (await database.readTask('task'))!;
  await database.appendInstruction({ ...task, instructionRevision: 2, updatedAt: later }, 1, {
    instructionId: 'instruction:revised', taskId: 'task', revision: 2, text: 'revised', createdAt: later,
  }, {
    eventId: 'event:revised', taskId: 'task', source: 'user', correlationId: 'event:revised',
    type: 'instruction', payload: {}, receivedAt: later,
  }, {
    queueItemId: 'route:revised', taskId: 'task', kind: 'route', urgency: 1, availableAt: later,
    leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: {}, createdAt: later, updatedAt: later,
  });

  const turn = await database.readRouterTurn('route');
  assert.deepEqual([turn?.state.delivery, turn?.state.turn], ['failed', 'failed']);
  assert.match(turn?.ambiguityReason ?? '', /superseded by a newer instruction/);
  assert.equal((await database.turnLeaseUsage()).all, 0, 'a turn whose send was dropped holds no capacity');
  assert.equal(await database.readActiveTurn(session.sessionId), null, 'the router chat stays reusable');
});

test('a router turn asked for in its chat after the policy changed is queued, and its send refuses it', async (t) => {
  const { database } = await setup(t);
  await database.putSession('workspace', {
    sessionId: 'router-session', controlRevision: 1, purpose: 'router', routerTaskId: 'task', requested: TARGET,
    nativeLocator: 'router-session', observedModel: TARGET.key.modelId,
    observedEffort: 'provider_default', evidence: 'control_observed', workspaceBindingIds: ['workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: '2026-09-19T00:00:00.000Z',
  });
  await database.savePolicy(policy(), 1, '2026-09-19T00:00:01.000Z');
  const adapter = new RouterAdapter();
  const harness = nativeRouter({ database, endpointResolver: { resolve: async () => adapter }, instanceId: 'router' });

  assert.deepEqual(await harness.reserve(input(), routerContext(), 1), ['send']);
  const turn = await database.readRouterTurn('route');
  assert.equal(turn?.state.delivery, 'failed');
  assert.equal(turn?.ambiguityReason, 'router authority changed before send');
  assert.equal(adapter.submissions, 0);
});

// Seen 2026-11-17: a Deep Research step left its report as Markdown and as an exported PDF; the planner named the step
// for two text-only chats, and each send was refused at turn time because the PDF needs a native file reader.
test('the planning input lists which of a step\'s files a turn reading supplied text only cannot carry alone',
  async (t) => {
  const { database, publish } = await chatPlanner(t, 'not-inline');
  const report = await publish('artifact:step:md', 'working/step-1.md', '# Report\n', 'worker');
  const pdf = await publish('artifact:step:pdf', 'working/step-1.pdf', '%PDF-1.7\nnot text to a chat\n', 'worker');
  const planning: RouterInput = { ...input(), artifacts: [report, pdf],
    steps: [{ label: 'step-1', assignmentId: 'assignment:worker', artifactIds: [report.artifactId, pdf.artifactId] }] };
  assert.deepEqual(await stepFilesNotInline(database, 'workspace', planning), [pdf.artifactId]);
});

/**
 * A planner turn's files before the model profiles, which every turn carries last, kept longest, as the planner picks
 * a model by them.
 */
async function besideProfiles(database: CoordinatorDatabase, ids: readonly string[]): Promise<string[]> {
  const last = ids.at(-1);
  assert.match(last === undefined ? '' : (await database.readArtifact(last))?.relativePath ?? '', /\/model-profiles\.md$/,
    'the model profiles go last');
  return ids.slice(0, -1);
}

/** A planner turn's file revisions, but the model profiles'. */
async function revisionsBesideProfiles(
  database: CoordinatorDatabase, request: { inputArtifactIds: readonly string[]; inputArtifactRevisions?: Record<string, string> },
): Promise<Record<string, string> | undefined> {
  if (request.inputArtifactRevisions === undefined) return undefined;
  const ids = await besideProfiles(database, request.inputArtifactIds);
  return Object.fromEntries(Object.entries(request.inputArtifactRevisions).filter(([id]) => ids.includes(id)));
}

/** The task's recorded files, but the model profiles every planner turn records. */
async function recordedBesideProfiles(database: CoordinatorDatabase) {
  return (await database.listArtifacts('task')).filter(({ relativePath }) => !relativePath.endsWith('/model-profiles.md'));
}

// A route woken by its settled router turn whose planner adapter then fails is tried again as a new run, which runs,
// and past the retries its task pauses naming the planner; it never stalls while active.
test('a recovered route whose planner adapter fails runs again as a new route, then pauses naming the planner',
  async (t) => {
    const { database } = await setup(t, false);
    const adapter = new RouterAdapter();
    const clock = new FakeClock();
    const durable = new DurableNativeRouter({ database, instanceId: 'router-recovered', now: () => clock.now() });
    const runs: string[] = [];
    const service = new CoordinatorService({
      database, endpointResolver: { resolve: async () => adapter },
      router: { decide: async (routed, context) => {
        runs.push(context.routingRunId);
        if (runs.length === 1) return durable.decide(routed, context);
        throw new AdapterOperationError('the planner chat page did not answer');
      } },
      clock, instanceId: 'controller-recovered',
    });
    await service.start();
    const task = await service.createTask({ workspaceId: 'workspace', goal: 'route me', agentFolder: '.' });
    for (let round = 0; round < 12; round++) {
      await service.runUntilIdle();
      const wake = await database.nextQueueWakeAt();
      if (!wake) break;
      if (Date.parse(wake) > Date.parse(clock.now())) clock.advanceTo(wake);
    }

    assert.equal(runs.length, 3, 'the recovered run, then one new run as the retries allow');
    assert.equal(runs[1], runs[0], 'the second ask is the recovered run');
    assert.notEqual(runs[2], runs[1], 'the retry is a new run');
    const pauses = (await database.listEvents(task.taskId)).filter(({ type }) =>
      ['operation_failed', 'reconciliation_required', 'routing_blocked'].includes(type))
      .map(({ type, payload }) => `${type}: ${(payload as { detail?: string }).detail}`);
    assert.deepEqual(pauses, ['routing_blocked: the planner could not be reached: the planner chat page did not answer']);
    assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  });
