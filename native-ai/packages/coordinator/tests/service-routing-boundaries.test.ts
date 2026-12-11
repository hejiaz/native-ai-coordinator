import assert from 'node:assert/strict';
import { manifestAccountGroup } from '@native-ai/endpoint';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { PlannerDecision, RouterInput } from '@native-ai/routing';
import { CoordinatorService } from '../src/index.ts';
import { recordWorkspaceFile, sha256File, type ArtifactRef } from '@native-ai/shared';
import {
  askUserDecision,
  sendDecision,
  FakeClock,
  FakeEndpoint,
  finishDecision,
  policy,
  policyWithSearch,
  targets,
  targetsWithSearch,
  SEARCH,
  SequentialIds,
  TARGET,
  optionTo,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('a task requiring a workspace file another task attached plans with that file and its exact revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-shared-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, 'input.md'), 'apple\npear\nplum\n');
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const seen = new Map<string, RouterInput['artifacts']>();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => {
      if (!seen.has(input.instructions[0]!.text)) seen.set(input.instructions[0]!.text, input.artifacts);
      return input.instructions[0]!.text === 'reuse the input'
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'read it', artifactIds: [input.artifacts[0]!.artifactId],
          }, input)
        : askUserDecision('Anything else?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'shared-input',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const first = await service.createTask({ workspaceId: 'workspace-1', goal: 'record the input', agentFolder: '.' });
  const file = await stat(join(workspaceDir, 'input.md'));
  const input: ArtifactRef = {
    artifactId: 'artifact:user:input', workspaceId: 'workspace-1', relativePath: 'input.md',
    revisionHash: await sha256File(join(workspaceDir, 'input.md')), byteSize: file.size, readiness: 'ready',
    provenance: 'user_supplied', accessMethod: 'controller', sourceTimestamp: file.mtime.toISOString(),
  };
  await service.attachUserArtifacts(first.taskId, [input], 1);
  await service.runUntilIdle();

  const second = await service.createTask({
    agentFolder: '.',
    workspaceId: 'workspace-1', goal: 'reuse the input', constraints: { requiredArtifactIds: [input.artifactId] },
  });
  await service.runUntilIdle();

  assert.deepEqual(seen.get('reuse the input')?.map(({ artifactId }) => artifactId), [input.artifactId]);
  const [attempt] = await database.listAttempts(second.taskId);
  assert.deepEqual(attempt?.request.inputArtifactIds, [input.artifactId]);
});

// A step's inputs are not only files some step wrote: any file the user left in the folder, however deep, is the
// planner's to hand to a step by its path, even one sent to a surface with no folder. The path is checked against the
// folder when the step names it, so no list bounds what can be named.
test('a file the user left in the folder, however deep, is handed to a step that names it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-folder-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(join(workspaceDir, 'quotes'), { recursive: true });
  await mkdir(join(workspaceDir, '.git'));
  await writeFile(join(workspaceDir, 'my-notes.md'), 'representation means the population code\n');
  await writeFile(join(workspaceDir, 'quotes', 'a.txt'), 'quote A\n');
  await writeFile(join(workspaceDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await mkdir(join(workspaceDir, 'archive', '2024', 'q1', 'drafts', 'old'), { recursive: true });
  await writeFile(join(workspaceDir, 'archive', '2024', 'q1', 'drafts', 'old', 'far.md'), 'a far draft\n');
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const briefs: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => {
      briefs.push(input);
      return briefs.length === 1
        ? { kind: 'send', steps: [{ to: optionTo(input, TARGET.targetId), instruction: 'read the notes',
          inputs: ['my-notes.md', 'archive/2024/q1/drafts/old/far.md'] }] }
        : askUserDecision('Anything else?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'folder-input',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Read my-notes.md', agentFolder: '.' });
  await service.runUntilIdle();

  assert.match(briefs[0]?.folderListFile ?? '', /^\.native-ai\/tasks\/\d{4}-\d\d-\d\d-[0-9a-f]{8}\/folder-files\.md$/,
    'the folder list is one file in the task\'s folder');
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.request.inputArtifactIds.length, 2, 'both named files are handed in');
  const handed = await database.listArtifacts(task.taskId);
  assert.deepEqual(attempt!.request.inputArtifactIds.map((id) => handed.find(({ artifactId }) => artifactId === id)
    ?.relativePath), ['my-notes.md', 'archive/2024/q1/drafts/old/far.md']);
  const notes = handed.find(({ artifactId }) => artifactId === attempt!.request.inputArtifactIds[0]);
  assert.equal(notes?.relativePath, 'my-notes.md');
  assert.equal(notes?.provenance, 'user_supplied');
  assert.equal(notes?.revisionHash, await sha256File(join(workspaceDir, 'my-notes.md')),
    'at the bytes it had when the step was sent');
});

// A path is checked against the folder when a step names it: one naming no file there is refused with what may be
// named, and a link or a folder is refused as no file to hand in, so the planner decides again with the reason. A hidden
// file or the app's own folder is never the user's file to hand in, and a file named by another spelling than its own
// path is refused naming that path; none of them is recorded.
const ANOTHER_TASKS_FILE = '.native-ai/tasks/2026-01-01-other/plan.md';
for (const [name, input, reason] of [
  ['no file', 'missing.md', /^input "missing\.md" is no file in the folder or the brief and no step; /],
  ['a link', 'link.md', /^folder file link\.md could not be handed in: /],
  ['a folder', 'quotes', /^folder file quotes could not be handed in: /],
  ['a hidden file', '.env', /^input "\.env" is no file in the folder or the brief and no step; /],
  ['another task\'s file', ANOTHER_TASKS_FILE, /^input "\.native-ai\/tasks\/2026-01-01-other\/plan\.md" is no file in /],
  ['a file by a dotted path', './notes.md', /^input "\.\/notes\.md" is no file in the folder or the brief and no step; /],
  ['a file in other letter case', 'NOTES.md', /^input "NOTES\.md" is the folder file notes\.md; name it by that path$/],
] as const)
test(`a step naming ${name} in the folder is refused when the decision is made, saying why`, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-folder-refusal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(join(workspaceDir, 'quotes'), { recursive: true });
  await writeFile(join(root, 'outside.md'), 'not the folder\'s\n');
  await symlink(join(root, 'outside.md'), join(workspaceDir, 'link.md'));
  await writeFile(join(workspaceDir, 'notes.md'), 'the user\'s notes\n');
  await writeFile(join(workspaceDir, '.env'), 'TOKEN=secret\n');
  await mkdir(join(workspaceDir, ANOTHER_TASKS_FILE, '..'), { recursive: true });
  await writeFile(join(workspaceDir, ANOTHER_TASKS_FILE), 'another task\'s plan\n');
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const briefs: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (routed) => {
      briefs.push(routed);
      return briefs.length === 1
        ? { kind: 'send', steps: [{ to: optionTo(routed, TARGET.targetId), instruction: 'read it', inputs: [input] }] }
        : askUserDecision('Anything else?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: `folder-refusal-${name}`,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Read it', agentFolder: '.' });
  await service.runUntilIdle();

  const [refused] = await database.listRoutingRuns(task.taskId);
  assert.match(String(refused?.payload.rejected), reason);
  assert.deepEqual(await database.listAttempts(task.taskId), [], 'no step is sent');
  assert.ok(briefs.length >= 2, 'the planner decides again');
  assert.deepEqual((await database.listArtifacts(task.taskId)).filter(({ relativePath }) =>
    ['notes.md', '.env', ANOTHER_TASKS_FILE].includes(relativePath)), [], 'and the file is not recorded');
});

// A worker is sent its step alone; a step that needs the user's own words is handed the task's instructions file,
// which the planner is told the path of, at the bytes it holds when the step is decided (owner, 2026-11-28).
test('the task\'s instructions file is named for the planner and handed to a step that names it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-task-file-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const briefs: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => {
      briefs.push(input);
      return briefs.length === 1
        ? { kind: 'send', steps: [{ to: optionTo(input, TARGET.targetId), instruction: 'answer the question',
          inputs: [input.instructionsFile!] }] }
        : askUserDecision('Anything else?');
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'task-file-input',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Ask what the capital of Egypt is', agentFolder: '.' });
  await service.runUntilIdle();

  const path = briefs[0]?.instructionsFile;
  assert.match(path ?? '', /^\.native-ai\/tasks\/[^/]+\/task\.md$/);
  const [attempt] = await database.listAttempts(task.taskId);
  assert.equal(attempt?.request.inputArtifactIds.length, 1, 'the named file is handed in');
  const file = (await database.listArtifacts(task.taskId))
    .find(({ artifactId }) => artifactId === attempt!.request.inputArtifactIds[0]);
  assert.equal(file?.relativePath, path);
  assert.equal(file?.revisionHash, await sha256File(join(workspaceDir, path!)), 'at the bytes it had when sent');
});

// A folder file is the user's: a step naming it is handed the bytes it holds when that step is decided, however often
// it was handed before. A later step is not pinned to the revision an earlier step recorded, so its send does not
// refuse the file as stale after the user edits it.
test('a folder file the user edited after an earlier step was handed it reaches a later step at its new bytes',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-edited-folder-input-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    await writeFile(join(workspaceDir, 'my-notes.md'), 'first version\n');
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    let asked = 0;
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => new FakeEndpoint() },
      router: { decide: async (routed) => {
        asked += 1;
        if (asked === 1) return { kind: 'send', steps: [{ to: optionTo(routed, TARGET.targetId), instruction: 'read', inputs: ['my-notes.md'] }] };
        if (asked > 2) return askUserDecision('Anything else?');
        await writeFile(join(workspaceDir, 'my-notes.md'), 'second version, edited by the user\n');
        return { kind: 'send', steps: [{ to: 'step-1', instruction: 'read it again', inputs: ['my-notes.md'] }] };
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'edited-folder-input',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Read my-notes.md twice', agentFolder: '.' });
    await service.runUntilIdle();

    const [first, second] = await database.listAttempts(task.taskId);
    const artifacts = await database.listArtifacts(task.taskId);
    const revisionOf = (attempt: typeof first) =>
      artifacts.find(({ artifactId }) => artifactId === attempt!.request.inputArtifactIds[0])?.revisionHash;
    assert.notEqual(revisionOf(first), revisionOf(second), 'each step is handed the bytes of its own time');
    assert.equal(revisionOf(second), await sha256File(join(workspaceDir, 'my-notes.md')), 'the edited bytes');
    assert.equal(second?.ambiguityReason, undefined, 'the later step is not refused as stale');
    assert.equal(second?.state.delivery, 'acknowledged');
    assert.deepEqual(artifacts.filter(({ relativePath }) => relativePath === 'my-notes.md')
      .map(({ revisionHash, readiness }) => [revisionHash === revisionOf(first), readiness]).sort(),
    [[false, 'ready'], [true, 'superseded']], 'the store keeps the earlier revision, superseded');
  });

test('a planner\'s own answer is accepted when the task names a required artifact, which the brief carries', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-direct-answer-required-artifact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, 'checkpoint.md'), 'The checkpoint.\n');
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async () => finishDecision({ answer: 'ignored the required checkpoint' }) },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'direct-answer-required-artifact',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  // The checkpoint is a file of the workspace another task recorded, as New task offers it.
  const recorder = await service.createTask({ workspaceId: 'workspace-1', goal: 'record it', agentFolder: '.' });
  const checkpoint = await recordWorkspaceFile(workspaceDir, 'workspace-1', recorder.taskId, 'checkpoint.md');
  await database.putArtifact(recorder.taskId, checkpoint, '2026-09-19T00:00:00.000Z');
  const task = await service.createTask({
    agentFolder: '.',
    workspaceId: 'workspace-1', goal: 'use the checkpoint',
    constraints: { requiredArtifactIds: [checkpoint.artifactId] },
  });

  await service.runUntilIdle();

  assert.equal((await database.readTask(task.taskId))?.state, 'completed');
  assert.deepEqual((await database.listEvents(task.taskId)).find(({ type }) => type === 'direct_answer')?.payload,
    { answer: 'ignored the required checkpoint', attribution: 'native_answer' });
});

test('router input contains only pending events and terminal routing marks its input events handled', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-event-handling-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  // The pending events each planner run routes; its brief says an instruction in TASK, not as an event.
  const routedEventIds: string[][] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input, context) => {
      routedEventIds.push((await database.readRoutingRun(context.routingRunId))!.payload.triggerEventIds as string[]);
      assert.ok([...input.refused ?? [], ...input.jobResults ?? []].every(({ id }) => routedEventIds.at(-1)!.includes(id)),
        'the brief lists only those');
      return routedEventIds.length === 1
        ? askUserDecision('Provide the final instruction.')
        : finishDecision({ answer: 'updated' });
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'event-handling',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'wait once', agentFolder: '.' });
  await service.runUntilIdle();
  const answered = await service.addInstruction(task.taskId, 'answer now', 1);
  assert.equal(answered.state, 'active', 'an instruction answering the current router question resumes routing');
  await service.runUntilIdle();

  assert.equal(routedEventIds.length, 2);
  assert.equal(routedEventIds[0]?.length, 1);
  assert.equal(routedEventIds[1]?.length, 2, 'the question and its answering instruction are the new evidence');
  assert.notEqual(routedEventIds[0]?.[0], routedEventIds[1]?.[0]);
  const instructions = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'instruction');
  assert.ok(instructions.every(({ handledAt }) => handledAt !== undefined));
});

async function rejectionRerouteSetup(t: import('node:test').TestContext, prefix: string, decide: (input: RouterInput) => PlannerDecision) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const inputs: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => { inputs.push(structuredClone(input)); return decide(input); } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: prefix,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'route past a rejected decision', agentFolder: '.',
  });
  return { database, endpoint, inputs, service, task };
}

const unofferedDispatch = (input: RouterInput): PlannerDecision => sendDecision({
  kind: 'create_assignment', targetId: 'not-an-offered-target', objective: 'rejected by the guard', artifactIds: [],
}, input);

test('a rejected router decision re-routes with the rejection reason instead of pausing', async (t) => {
  // Once its accepted step has answered, the planner finishes rather than sending that step again.
  const { database, endpoint, inputs, service, task } = await rejectionRerouteSetup(
    t, 'native-ai-rejected-reroute-', (input) => inputs.length === 1 ? unofferedDispatch(input)
      : input.outcomeContext.length > 0 ? finishDecision() : sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'accepted on the second decision',
        artifactIds: [],
      }, input),
  );

  await service.runUntilIdle();

  const [rejectedRun] = await database.listRoutingRuns(task.taskId);
  const reason = rejectedRun?.payload.rejected;
  assert.equal(typeof reason, 'string');
  assert.ok(inputs.length >= 2, 'the router is asked again after its decision is rejected');
  assert.ok(inputs[1]!.refused!.some(({ summary }) => summary.includes(reason as string)),
    'the second brief carries the rejection reason back to the router');
  assert.notEqual((await database.readTask(task.taskId))?.state, 'paused');
  assert.ok(endpoint.submissions >= 1, 'the second, accepted decision is executed');
});

test('a router that keeps returning rejected decisions pauses after a bounded number of re-routes', async (t) => {
  const { database, endpoint, inputs, service, task } = await rejectionRerouteSetup(
    t, 'native-ai-rejected-reroute-bound-', unofferedDispatch,
  );

  await service.runUntilIdle();

  assert.equal(inputs.length, 3);
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
  assert.equal(endpoint.submissions, 0);
  const rejections = (await database.listEvents(task.taskId)).filter(({ type }) => type === 'router_decision_rejected');
  assert.equal(rejections.length, 2);
  assert.ok(rejections.every(({ handledAt }) => handledAt !== undefined), 'a resumed task starts with a fresh rejection budget');

  await service.resumeTask(task.taskId);
  await service.runUntilIdle();
  assert.equal(inputs.length, 6, 'the resumed task gets the full bounded budget again');
  assert.equal((await database.readTask(task.taskId))?.state, 'paused');
});

/** An adapter that shows nothing of a session's mode, model or effort, as an official client before its first turn. */
class UnreportedIdentityEndpoint extends FakeEndpoint {
  override async identify() {
    return {
      observed: { accountAlias: null, nativeModeId: null, modelId: null, effortId: null },
      nativeLocator: this.identityLocator, evidence: 'control_observed' as const,
    };
  }
}

test('a target pinned to a model and effort its adapter never reports opens its session and completes its turn',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-unreported-identity-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    const pinned = policy();
    pinned.providers.fake!.accounts['fake-account']!.modes.work!.models['pinned-model'] =
      { enabled: true, efforts: { high: true } };
    await database.savePolicy(pinned, 0);
    const entry = { ...structuredClone(targets()[0]!.entry), surfaceId: 'pinned-surface', modelId: 'pinned-model',
      effortIds: ['high'] };
    offerTargets(database, [...targets(), { entry }]);
    const endpoint = new UnreportedIdentityEndpoint();
    endpoint.collectOverride = {
      provenance: 'native_export_to_local', reply: 'Answer.',
    };
    let dispatched = false;
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (routed) => {
        if (dispatched) return finishDecision();
        dispatched = true;
        return sendDecision({
          kind: 'create_assignment', targetId: 'pinned-surface#high', objective: 'Answer briefly.', artifactIds: [],
        }, routed);
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'unreported-identity',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({
      workspaceId: 'workspace-1', goal: 'Answer with the pinned model.', agentFolder: '.',
    });
    await service.runUntilIdle();

    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    assert.equal(endpoint.submissions, 1);
    const [assignment] = await database.listAssignments(task.taskId);
    const session = (await database.readSession(assignment!.sessionId!))!;
    assert.deepEqual([session.requested.key.modelId, session.requested.key.effortId, session.observedModel,
      session.observedEffort, session.state], ['pinned-model', 'high', null, null, 'ready']);
  });

test('a refresh pinned to one provider\'s mode is offered neither another provider\'s targets nor its open chats',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-pinned-refresh-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    // A second provider's coding client, attach-only, so its one open conversation is offered to any task it may use.
    const other = { ...structuredClone(targets()[0]!.entry), surfaceId: 'other-surface', providerId: 'other',
      accountBindingId: 'other-account', nativeModeId: 'coding_agent' };
    other.operations.create = { support: 'unknown', evidence: 'policy_assessment' };
    const both = policyWithSearch();
    both.providers.other = { accounts: { 'other-account': { enabled: true, modes: { coding_agent: { enabled: true,
      models: { model: { enabled: true, efforts: { provider_default: true } } } } } } } };
    await database.savePolicy({ ...both, model_notes: { refresh_target: SEARCH.key } }, 0);
    offerTargets(database, [...targetsWithSearch(), { entry: other }]);
    const otherTarget = {
      targetId: 'other-surface#provider_default', surfaceId: 'other-surface',
      key: { ...TARGET.key, providerId: 'other', accountBindingId: 'other-account', nativeModeId: 'coding_agent' },
    };
    const routed: RouterInput[] = [];
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => new FakeEndpoint() },
      router: { decide: async (input) => { routed.push(structuredClone(input)); return askUserDecision('which?'); } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'pinned-refresh',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test',
      accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }, { accountBindingId: SEARCH.key.accountBindingId,
      accountGroupId: manifestAccountGroup(SEARCH.key.providerId, SEARCH.key.nativeModeId).id }, { accountBindingId: 'other-account', accountGroupId: 'account' }],
    });
    await database.putSession({
      sessionId: 'other-chat', controlRevision: 1, purpose: 'worker', requested: otherTarget,
      nativeLocator: 'other-thread', observedModel: 'model', observedEffort: 'provider_default',
      evidence: 'control_observed', workspaceBindingIds: ['workspace-1'], state: 'ready',
      controllerInstanceId: null, updatedAt: '2026-09-19T00:00:00.000Z',
    });

    await service.refreshModelNotes('workspace-1');
    await service.runUntilIdle();

    assert.equal(routed.length, 1);
    assert.deepEqual(routed[0]!.eligible.map(({ key }) => [key.providerId, key.nativeModeId]),
      [['deepseek', 'search']]);
    assert.deepEqual(routed[0]!.activeSessions, [], 'the other provider\'s open chat is not offered');
  });

test('a task is offered another task\'s chat on its target and account only when its owner pinned it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-cross-task-chat-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = {
    provenance: 'native_export_to_local', reply: 'Answer.',
  };
  const offered = new Map<string, string[]>();
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      if (offered.has(input.instructions[0]!.text)) return finishDecision();
      offered.set(input.instructions[0]!.text, input.activeSessions.map(({ sessionId }) => sessionId));
      return sendDecision({
        kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Answer briefly.', artifactIds: [],
      }, input);
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'cross-task-chat',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const first = await service.createTask({ workspaceId: 'workspace-1', goal: 'Task A.', agentFolder: '.' });
  await service.runUntilIdle();
  const [chat] = (await database.listAssignments(first.taskId)).map(({ sessionId }) => sessionId);
  assert.ok(chat, 'the first task opened a chat');

  await service.createTask({ workspaceId: 'workspace-1', goal: 'Task B, unrelated.', agentFolder: '.' });
  await service.runUntilIdle();
  await service.createTask({
    workspaceId: 'workspace-1', goal: 'Task C.', agentFolder: '.', constraints: { pinSessionIds: [chat] } });
  await service.runUntilIdle();

  assert.deepEqual(offered.get('Task B, unrelated.'), [], 'an unrelated task opens its own chat');
  assert.deepEqual(offered.get('Task C.'), [chat], 'a task its owner pinned to that chat continues it');
});
