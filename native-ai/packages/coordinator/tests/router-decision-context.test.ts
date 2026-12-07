import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { plannerTurnFiles, renderFullBrief, type RouterInput } from '@native-ai/routing';
import { CoordinatorService } from '../src/index.ts';
import {
  TARGET,
  FakeClock,
  FakeEndpoint,
  SequentialIds,
  targets,
  sendDecision,
  finishDecision,
  askUserDecision,
  policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

test('coordinator supplies catalog and revision-labelled outcome context', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-router-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  // The provider package declares how mature the integration is; the router reads it with the option.
  offerTargets(database, targets().map(({ entry }) => ({ entry: {
    ...entry, maturity: 'experimental' as const,
  } })));
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = {
    provenance: 'native_export_to_local', reply: 'Reviewed.',
  };
  const routedInputs: RouterInput[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      routedInputs.push(structuredClone(input));
      return routedInputs.length === 1
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Inspect records',
            artifactIds: [],
          }, input)
        : finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'router-context',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review transactions', agentFolder: '.' });

  await service.runUntilIdle();

  const first = routedInputs[0]!;
  // The router is sent only what it reads: no copy of the catalog's planner bit, evidence source or confidence.
  assert.deepEqual(first.targetContextById?.[TARGET.targetId], {
    reachesWorkspace: true,
    maturity: 'experimental',
    allowance: 'unknown',
  });
  assert.equal(routedInputs.length, 2, JSON.stringify({
    task: await database.readTask(task.taskId),
    events: await database.listEvents(task.taskId),
    attempts: await database.listAttempts(task.taskId),
    outcomes: await database.listOutcomes(task.taskId),
  }));
  const second = routedInputs[1]!;
  assert.equal(second.outcomeContext?.[0]?.relevance, 'current');
});

// A step's result answers the instruction its step was sent under. Once the user gives a later one, the brief tells the
// result as for an earlier instruction, and the planner turn no longer carries its files: it carries the current
// results' files alone.
test('a result for an earlier instruction is told so in the brief, and its reply is no longer carried', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-router-prior-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = { provenance: 'native_export_to_local', reply: 'Reviewed.' };
  const briefs: { input: RouterInput; text: string }[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      briefs.push({ input: structuredClone(input), text: renderFullBrief(input, SEED_MODEL_NOTES).text });
      if (briefs.length === 1) {
        return sendDecision({
          kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Inspect records', artifactIds: [],
        }, input);
      }
      return briefs.length === 2 ? askUserDecision('Which quarter?') : finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'router-prior',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Review transactions', agentFolder: '.' });
  await service.runUntilIdle();
  await service.addInstruction(task.taskId, 'Only the last quarter.', 1);
  await service.runUntilIdle();

  assert.equal(briefs.length, 3);
  const [outcome] = await database.listOutcomes(task.taskId);
  assert.ok(outcome?.replyArtifactId);
  const [, current, prior] = briefs as [unknown, typeof briefs[0], typeof briefs[0]];
  assert.match(current.text, /\n- step-1, \S+: replied/);
  assert.deepEqual(plannerTurnFiles(current.input, { attached: false }).map(({ artifactId }) => artifactId),
    [outcome.replyArtifactId], 'a result for the current instruction carries its reply');
  assert.match(prior.text, /\n- step-1, \S+, for an earlier instruction: replied/);
  assert.deepEqual(plannerTurnFiles(prior.input, { attached: false }), [], 'a result for an earlier one carries none');
});

// Each fact of the task's state has one section of the brief that owns it: the instructions in TASK, the sessions a
// step may continue in SESSIONS, by the steps that ran in them, the steps' results and the files they wrote in RESULTS, the user's files in FILES and
// any other ready file in OTHER FILES, and the refusals not yet routed in REFUSED. The brief carries no second copy of
// them under another heading, and no id the harness minted.
test('the brief shows the task\'s state once, in the section that owns each fact, and no trajectory copy of it',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-router-brief-state-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, 'workspace');
    await mkdir(workspaceDir);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    const endpoint = new FakeEndpoint();
    endpoint.collectOverride = {
      provenance: 'native_export_to_local', reply: 'Reviewed.',
    };
    const briefs: { input: RouterInput; text: string }[] = [];
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => endpoint },
      router: { decide: async (input) => {
        briefs.push({ input: structuredClone(input), text: renderFullBrief(input, SEED_MODEL_NOTES).text });
        return briefs.length === 1
          ? sendDecision({
              kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Inspect records',
              artifactIds: [],
            }, input)
          : finishDecision();
      } },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'router-brief-state',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    await service.createTask({ workspaceId: 'workspace-1', goal: 'Review transactions', agentFolder: '.' });
    await service.runUntilIdle();

    assert.equal(briefs.length, 2);
    const { input, text } = briefs[1]!;
    const section = (title: string) => {
      const start = text.indexOf(`\n\n${title}`);
      assert.notEqual(start, -1, `the brief has ${title}`);
      const end = text.indexOf('\n\n', start + 2);
      return text.slice(start + 2, end === -1 ? undefined : end);
    };
    assert.deepEqual(input.instructions.map(({ text: instruction }) => instruction), ['Review transactions']);
    // TASK holds the instruction and, once, the file that renders it, which a step names to be handed the user's words.
    assert.match(section('TASK'), /^TASK \(\d{4}-\d{2}-\d{2}\): Review transactions\n- File \.native-ai\/tasks\/[^/]+\/task\.md holds these instructions word for word; [^\n]*$/);
    assert.ok(input.activeSessions.length > 0 && input.outcomeContext!.length > 0, 'a session and a result to show');
    // A session is named in SESSIONS by the step that ran in it; its id is the harness's.
    assert.match(section('SESSIONS'), /^SESSIONS \([^\n]*\):\n- step-1: \S+$/);
    for (const { sessionId } of input.activeSessions) assert.ok(!text.includes(sessionId), sessionId);
    for (const { assignmentId } of input.outcomeContext!) {
      const label = input.steps?.find((step) => step.assignmentId === assignmentId)?.label;
      assert.match(section('RESULTS'), new RegExp(`\\n- ${label}, \\S+: replied`), assignmentId);
      assert.ok(!text.includes(assignmentId), 'a step is named by its label, not its assignment id');
    }
    for (const { artifactId, relativePath } of input.artifacts) {
      assert.equal(text.split(relativePath).length - 1, 1, `${relativePath} is named once`);
      assert.ok(!text.includes(artifactId), 'a file is named by its path, not its artifact id');
    }
    for (const { summary } of input.refused ?? []) assert.ok(section('REFUSED').includes(`\n- ${summary}`), summary);
    assert.doesNotMatch(text, /PENDING EVENTS|OUTCOMES|ARTIFACTS|ACTIVE SESSIONS|candidate_ready|\[ready\]/);
    assert.doesNotMatch(text, /TRAJECTORY|instruction_revision=|routing=|state=unresolved/);
  });

// The planner is told a mode reaches the workspace folder exactly when its turns are bound to the workspace tools, by
// reachesWorkspace: a mode on the live tier that cannot read the folder is a chat its inputs are handed to, not a writer
// of files there, though its operation map lists workspace writes.
test('the menu says a mode reaches the folder only where reachesWorkspace does', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-router-reach-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets().map(({ entry }) => ({ entry: { ...entry, operations: {
    ...entry.operations, workspace_read: { support: 'unsupported' as const, evidence: 'policy_assessment' as const },
  } } })));
  const briefs: string[] = [];
  const service = new CoordinatorService({
    database,
    endpointResolver: { resolve: async () => new FakeEndpoint() },
    router: { decide: async (input) => {
      briefs.push(renderFullBrief(input, SEED_MODEL_NOTES).text);
      return finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'router-reach',
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  await service.createTask({ workspaceId: 'workspace-1', goal: 'Review transactions', agentFolder: '.' });
  await service.runUntilIdle();

  const options = briefs[0]!.slice(briefs[0]!.indexOf('\n\nOPTIONS'));
  assert.match(options, /\n {2}mode [^\n,]*, (?:takes no file inputs|supplied text only)(?:;|:)/, options);
  assert.doesNotMatch(options, /saves its reply/, options);
  assert.doesNotMatch(options, /works in the folder/, options);
});
