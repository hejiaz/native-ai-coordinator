import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { NativeTurnNotCompletedError, resolveReadyFileInputs } from '@native-ai/endpoint';
import { createWorkerTurnRequest, sha256 } from '@native-ai/shared';
import type { ArtifactRef, ReadyFileArtifactRef } from '@native-ai/shared';

import {
  CoordinatorDatabase,
  CoordinatorService,
} from '../src/index.ts';
import { artifactSourceResolver } from '../src/runtime/input-artifact-authority.ts';
import { INVALID_STORED_TURN } from '../src/runtime/stored-turn.ts';
import type { RouterInput } from '@native-ai/routing';

import {
  TARGET, targets, sendDecision, FakeClock, FakeEndpoint,
  finishDecision, policy, SequentialIds,
} from './service-test-support.ts';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';

// Collection and input-artifact resolution.
async function collectionHarness(t: TestContext, name: string) {
  const root = await mkdtemp(join(tmpdir(), `native-ai-${name}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'user-data') });
  t.after(() => database.close());
  await database.savePolicy(policy(), 0);
  offerTargets(database, targets());
  const endpoint = new FakeEndpoint();
  endpoint.operationLog = [];
  const briefs: RouterInput[] = [];
  const service = new CoordinatorService({
    database, endpointResolver: { resolve: async () => endpoint },
    router: { decide: async (input) => {
      briefs.push(structuredClone(input));
      return input.outcomeContext.length === 0
        ? sendDecision({
            kind: 'create_assignment', targetId: TARGET.targetId, objective: 'answer once', artifactIds: [],
          }, input)
        : finishDecision();
    } },
    clock: new FakeClock(), ids: new SequentialIds(), instanceId: name,
  });
  await service.start();
  await service.addWorkspace({
    workspaceId: 'workspace-1', rootPath: workspaceDir, displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
  });
  return { database, endpoint, service, briefs };
}

test('a failed turn\'s provider reason and class reach the next brief with its producer target', async (t) => {
  const { database, endpoint, service, briefs } = await collectionHarness(t, 'failed-turn-reason');
  endpoint.submitAsRunning = true;
  const reason = 'Claude Opus is not available on your plan. Switch models with /model.';
  endpoint.observe = async (_locator, { attemptId }) => ({
    attemptId, attemptStartedAtMs: 1, detail: reason, classification: 'capability_changed',
    state: { delivery: 'acknowledged', turn: 'failed', artifact: 'pending' },
  });
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'answer once', agentFolder: '.' });
  await service.runUntilIdle();

  assert.equal(briefs.length >= 2, true, 'the refused model is routed again, not paused for the owner');
  assert.deepEqual(briefs[1]!.outcomeContext!.map(({ finding, producerTarget, failureClassification }) =>
    [finding, producerTarget.targetId, failureClassification]), [[reason, TARGET.targetId, 'capability_changed']]);
  assert.equal((await database.listOutcomes(task.taskId))[0]?.failureClassification, 'capability_changed');
});

test('a worker turn its page reads as completed stays open until collected, and is observed again if not', async (t) => {
  const { database, endpoint, service } = await collectionHarness(t, 'uncollected-turn');
  endpoint.collectFailures = [new NativeTurnNotCompletedError('the turn has not completed on the page: it reads as running')];
  const collect = endpoint.collect.bind(endpoint);
  const heldAtCollect: Array<[string, boolean]> = [];
  endpoint.collect = async (locator, turn) => {
    const attempt = (await database.readAttempt(turn.attemptId))!;
    const held = await database.readActiveTurn(attempt.sessionId);
    heldAtCollect.push([attempt.state.turn, held?.attemptId === turn.attemptId]);
    return collect(locator, turn);
  };
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'answer once', agentFolder: '.' });
  await service.runUntilIdle();
  assert.deepEqual(heldAtCollect, [['running', true], ['running', true]],
    'a completed reading records the turn as running and keeps its session until the reply is collected');
  assert.deepEqual(endpoint.operationLog!.filter((op) => op !== 'create'), ['submit', 'collect', 'observe', 'collect']);
  assert.equal(endpoint.submissions, 1, 'a turn whose collection found it unfinished is observed, never resent');
  const attempt = (await database.listAttempts(task.taskId))[0]!;
  assert.equal(attempt.state.turn, 'completed');
  assert.equal(attempt.state.artifact, 'ready');
});

test('a stored worker turn recorded as completed without its result fails closed and is never collected or resent', async (t) => {
  const { database, endpoint, service } = await collectionHarness(t, 'invalid-stored-turn');
  const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'answer once', agentFolder: '.' });
  while (endpoint.submissions === 0) await service.runUntilIdle({ maxOperations: 1 });
  const [sent] = await database.listAttempts(task.taskId);
  assert.equal(sent!.state.turn, 'running');
  await database.updateAttempt(sent!.attemptId, {
    state: { ...sent!.state, turn: 'completed' }, updatedAt: '2026-09-19T00:00:01.000Z',
  });
  await service.runUntilIdle();
  assert.equal(endpoint.operationLog!.includes('collect'), false);
  assert.equal(endpoint.submissions, 1);
  const attempt = (await database.listAttempts(task.taskId))[0]!;
  assert.equal(attempt.ambiguityReason, INVALID_STORED_TURN);
  assert.equal(attempt.state.artifact, 'unavailable');
});

// An unsent turn is released by the pause itself (owner, 2026-11-23), and Resume sends its step's new turn once.
test('resume classifies each stored turn by its phase: unsent is sent anew, open observed, invalid failed closed', async (t) => {
  for (const stored of ['unsent', 'open', 'invalid'] as const) {
    const { database, endpoint, service } = await collectionHarness(t, `resume-${stored}`);
    const task = await service.createTask({ workspaceId: 'workspace-1', goal: 'answer once', agentFolder: '.' });
    const pending = async () => (await database.listAttempts(task.taskId))[0];
    while (stored === 'unsent' ? !(await pending()) : endpoint.submissions === 0) {
      await service.runUntilIdle({ maxOperations: 1 });
    }
    // The turn's own queued item is lost, so what resume does is decided by the stored phase alone.
    const lost = await database.claimNextQueue('test', '2026-09-20T00:00:00.000Z', '2026-09-20T00:01:00.000Z');
    assert.equal(lost?.kind, stored === 'unsent' ? 'send' : 'collect');
    await database.finishQueue(lost!.queueItemId, 'failed', '2026-09-20T00:00:00.000Z');
    await service.pauseTask(task.taskId);
    const stale = (await pending())!;
    if (stored === 'invalid') {
      await database.updateAttempt(stale.attemptId, {
        state: { ...stale.state, turn: 'completed' }, updatedAt: '2026-09-19T00:00:01.000Z',
      });
    }
    endpoint.operationLog = [];
    await service.resumeTask(task.taskId);
    await service.runUntilIdle();
    assert.equal(endpoint.submissions, 1, `a resumed ${stored} turn is sent exactly once`);
    const turns = await database.listAttempts(task.taskId);
    if (stored === 'unsent') {
      assert.equal(turns.length, 2, 'the released turn is replaced by one new turn');
      assert.equal((await database.readAttempt(stale.attemptId))?.state.delivery, 'failed', 'the pause released it');
    }
    const attempt = stored === 'unsent' ? turns.at(-1)! : (await database.readAttempt(stale.attemptId))!;
    if (stored === 'invalid') {
      assert.deepEqual(endpoint.operationLog, []);
      assert.equal(attempt.ambiguityReason, INVALID_STORED_TURN);
    } else {
      assert.deepEqual(endpoint.operationLog, stored === 'unsent' ? ['submit', 'collect'] : ['observe', 'collect']);
      assert.equal(attempt.state.artifact, 'ready');
    }
  }
});

test('a send hands in a ready pinned file and refuses one the resolver refuses, before reading its bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-input-artifact-authority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(join(workspaceDir, 'working'), { recursive: true });
  const bytes = 'the exact pinned revision\n';
  await writeFile(join(workspaceDir, 'working', 'input.md'), bytes, 'utf8');

  // A valid, ready, revision-pinned input file whose on-disk bytes still match its revisionHash.
  const readyArtifact: ReadyFileArtifactRef = {
    artifactId: 'artifact:input', workspaceId: 'workspace-1',
    relativePath: 'working/input.md', revisionHash: sha256(bytes), readiness: 'ready',
    producerAttemptId: 'attempt:prod', producerAssignmentId: 'assignment:prod',
    provenance: 'native_write', accessMethod: 'live', sourceTimestamp: '2026-09-19T00:00:00.000Z',
  };

  const databaseFor = (artifact: ArtifactRef) => ({
    readArtifact: async () => artifact,
    readWorkspace: async () => ({
      workspaceId: 'workspace-1', rootPath: workspaceDir, additionalRootPaths: [],
      displayName: 'Test', accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
    }),
    listWorktrees: async () => [],
  } as unknown as CoordinatorDatabase);

  const request = createWorkerTurnRequest({
    attemptId: 'consumer', taskId: 'task-1', assignmentId: 'assignment-1', instructionRevision: 1,
    objective: 'Read the selected report.', instructions: [{ instructionId: 'i1', revision: 1, text: 'Read the report.',
      createdAt: '2026-11-04T00:00:00.000Z' }],
    inputArtifactIds: [readyArtifact.artifactId],
    inputArtifactRevisions: { [readyArtifact.artifactId]: readyArtifact.revisionHash },
    taskFolder: '.native-ai/tasks/2026-10-30-12345678', agentFolder: '.',
  });
  // Accept side: the resolver resolves the source; the send checks the exact pin and bytes.
  assert.deepEqual(
    await resolveReadyFileInputs(request, artifactSourceResolver(databaseFor(readyArtifact), 'workspace-1')),
    [{ ...readyArtifact, sourceRoot: workspaceDir }],
  );

  // Deny side: a row the resolver refuses is not resolvable at send, before the pin or freshness check runs, even
  // though the on-disk bytes would still pass isFresh. A row of this workspace is named by its path, the name the
  // planner's brief shows; a row of another workspace names no path of it, only the id the request carried.
  const refusedInputs: Array<[ArtifactRef, string]> = [
    [{ ...readyArtifact, readiness: 'writing' }, 'working/input.md'],
    [{ ...readyArtifact, readiness: 'unavailable' }, 'working/input.md'],
    [{ ...readyArtifact, readiness: 'superseded' }, 'working/input.md'],
    [{ ...readyArtifact, workspaceId: 'workspace-other' }, 'artifact:input'],
  ];
  for (const [refused, named] of refusedInputs) {
    await assert.rejects(
      resolveReadyFileInputs(request, artifactSourceResolver(databaseFor(refused), 'workspace-1')),
      { message: `input artifact is not resolvable: ${named}` },
      `readiness=${refused.readiness} workspaceId=${refused.workspaceId}`,
    );
  }
});
