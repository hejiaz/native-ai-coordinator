import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SEED_MODEL_NOTES } from '@native-ai/policy';
import { renderDelta, renderFullBrief, type RouterInput } from '@native-ai/routing';
import { sha256 } from '@native-ai/shared';

import { CoordinatorService } from '../src/index.ts';
import {
  TARGET, FakeClock, FakeEndpoint, SequentialIds, targets, sendDecision, finishDecision, optionTo, policy,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// A finish that carries the planner's own answer after a session replied is accepted: refusing it would make the
// planner send the step again instead of finishing. The planner's answer is its summary, shown beside the replies it
// summarizes, so a native result is never silently replaced.
test('a finish is accepted with the planner\'s answer as its summary beside each session\'s latest successful reply',
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'native-ai-attributed-finish-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceRoot = join(root, 'workspace');
    await mkdir(workspaceRoot);
    const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
    t.after(() => database.close());
    await database.savePolicy(policy(), 0);
    offerTargets(database, targets());
    let assigned = false;
    const service = new CoordinatorService({
      database,
      endpointResolver: { resolve: async () => new FakeEndpoint() },
      router: { decide: async (routed) => assigned
        ? finishDecision({ answer: 'Node.js 24.' })
        : (assigned = true, sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId,
            objective: 'Which Node.js release is current?', artifactIds: [],
          }, routed)) },
      clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'attributed-finish',
    });
    await service.start();
    await service.addWorkspace({
      workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    });
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Which Node.js?', agentFolder: '.' });

    await service.runUntilIdle();

    const [outcome] = await database.listOutcomes(task.taskId);
    assert.equal(outcome?.reportedStatus, 'candidate_ready');
    assert.equal((await database.readTask(task.taskId))?.state, 'completed');
    const events = await database.listEvents(task.taskId);
    assert.equal(events.find(({ type }) => type === 'direct_answer'), undefined,
      'an answer beside a session\'s reply is a summary, not the planner\'s own answer');
    const finished = events.find(({ type }) => type === 'goal_finished');
    assert.deepEqual(finished?.payload, {
      answer: 'Node.js 24.', outcomeIds: [outcome!.outcomeId], artifactIds: outcome!.artifactIds, limitations: [],
    });
  });

// A worker's reply is stored as the provider returned it, a NUL included: its step completes, the planner reads its
// finding, and the task finishes with it.
test('a worker reply holding a NUL completes its step and reaches the planner and the finish', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-nul-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const reply = 'before\0after';
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = { provenance: 'native_export_to_local', reply };
  const inputs: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      inputs.push(structuredClone(input));
      return inputs.length === 1
        ? sendDecision({ kind: 'create_assignment', targetId: TARGET.targetId, objective: 'Say it.', artifactIds: [] },
          input)
        : finishDecision({ answer: 'Done.' });
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'nul-reply',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'Say it.', agentFolder: '.' });
  await service.runUntilIdle();

  const read = await database.readTask(task.taskId);
  assert.equal(read?.state, 'completed', read?.pauseReason);
  const [outcome] = await database.listOutcomes(task.taskId);
  assert.equal(outcome?.reportedStatus, 'candidate_ready');
  assert.equal(outcome?.conciseFinding, `Native reply excerpt: ${reply}`);
  assert.equal(inputs[1]?.outcomeContext?.[0]?.finding, outcome?.conciseFinding);
});

// Exact native bytes of a report whose session states it did no computation or source checking. A planner shown
// candidate_ready beside such a reply can cite it as its deciding check, so the brief names the step's reply by its
// file and no lifecycle token stands beside it. The hash below pins the fixture, and the saved report must equal the
// collected reply; there is no synthetic correct answer.
test('a collected candidate stays evidence rather than machine-authored goal acceptance in full and delta briefs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-completion-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const reply = await readFile(new URL('./fixtures/unverified-answers-report.md', import.meta.url), 'utf8');
  assert.equal(sha256(reply), '9babbd6409cbf8348d83a835fc4ec1e9d2372f40319a21dc5f4964e32a75f277');
  const endpoint = new FakeEndpoint();
  endpoint.collectOverride = { provenance: 'native_export_to_local', reply };
  const inputs: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      inputs.push(structuredClone(input));
      return inputs.length === 1
        ? sendDecision({ kind: 'create_assignment', targetId: TARGET.targetId,
            objective: 'Read README.md and answer both questions in it.', artifactIds: [] }, input)
        : finishDecision({ answer: 'The recorded reply is available.' });
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'completion-contract',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({ workspaceId: 'workspace-1',
    goal: 'Read README.md and answer both questions in it.', agentFolder: '.' });
  await service.runUntilIdle();

  assert.equal(inputs.length, 2);
  const outcome = inputs[1]!.outcomeContext![0]!;
  assert.equal(outcome.status, 'candidate_ready');
  assert.match(outcome.finding, /did not check the folder for data files, run any computation, or search the web/);
  const artifacts = await database.listArtifacts(task.taskId);
  const report = artifacts.find(({ artifactId }) => outcome.artifactIds.includes(artifactId));
  if (!report) throw new Error('native reply report is missing');
  assert.equal(report.revisionHash, sha256(reply));
  assert.equal(await readFile(join(workspaceRoot, report.relativePath), 'utf8'), reply);
  const first = renderFullBrief(inputs[0]!, SEED_MODEL_NOTES);
  for (const text of [renderFullBrief(inputs[1]!, SEED_MODEL_NOTES).text,
    renderDelta(inputs[1]!, SEED_MODEL_NOTES, first.snapshot).text]) {
    assert.doesNotMatch(text, /candidate_ready/);
    assert.ok(text.includes(`: replied in ${report.relativePath}`), text);
    assert.doesNotMatch(text, /ACCEPTANCE CRITERIA|\b(?:UN)?SATISFIED:|current_outcome_available|current_assignments_terminal/,
      'native lifecycle and file availability must not be presented as acceptance of the user goal');
  }
});

test('ordinary review steps retain native attribution without a harness-authored semantic review verdict', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-ordinary-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  await mkdir(workspaceRoot);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  const replies = ['Candidate report.', 'Review report: the candidate still has unresolved work.'];
  endpoint.uniqueCreateLocators = true;
  let decisions = 0;
  const answer = 'The reports are available; unresolved work remains.';
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (routed) => {
      if (decisions === 2) return finishDecision({ answer });
      endpoint.collectOverride = { provenance: 'native_export_to_local', reply: replies[decisions]! };
      return { kind: 'send', steps: [{ to: optionTo(routed, TARGET.targetId),
        instruction: decisions++ === 0 ? 'Produce the candidate.' : 'Independently review the candidate.',
        inputs: decisions === 2 ? ['step-1'] : [],
      }] };
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: 'ordinary-review',
  });
  await service.start();
  await service.addWorkspace({ workspaceId: 'workspace-1', rootPath: workspaceRoot, displayName: 'Fixture',
    accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }] });
  const task = await service.createTask({
    workspaceId: 'workspace-1', goal: 'Produce and review a candidate.', agentFolder: '.',
  });
  await service.runUntilIdle();

  const attempts = await database.listAttempts(task.taskId);
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0]!.sessionId, attempts[1]!.sessionId);
  const outcomes = await database.listOutcomes(task.taskId);
  assert.equal(outcomes.length, 2);
  assert.deepEqual(attempts[1]!.request.inputArtifactIds, outcomes[0]!.artifactIds);
  const finished = (await database.listEvents(task.taskId)).find(({ type }) => type === 'goal_finished');
  assert.deepEqual(finished?.payload, {
    answer, outcomeIds: outcomes.map(({ outcomeId }) => outcomeId),
    artifactIds: outcomes.flatMap(({ artifactIds }) => artifactIds), limitations: [],
  }, 'completion preserves the planner summary and both native reports; code neither certifies nor denies their semantic review');
});
