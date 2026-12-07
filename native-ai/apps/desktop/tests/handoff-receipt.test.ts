import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { CoordinatorDatabase } from '@native-ai/coordinator';
import type { ArtifactRef, AssignmentRecord, AttemptRecord, NativeSessionRecord } from '@native-ai/shared';
import { taskTeamProjection } from '../main/coordinator/team-projection.ts';
import { createDesktopAppController, type DesktopAppState } from '../renderer/controller.ts';
import { createVisualFixture } from '../renderer/development/visual-fixture.ts';
import { eventSentence, liveStage } from '../renderer/views/task/team-model.ts';
import { importView } from './tsx-views.ts';

// Replay the private receipt reader at runtime without importing another package's source into the desktop build.
const { receivedInputRevisions } = await import(new URL(
  '../../../packages/coordinator/src/runtime/session-surface.ts', import.meta.url).href) as {
    receivedInputRevisions(database: CoordinatorDatabase, session: NativeSessionRecord): Promise<ReadonlySet<string>>;
  };

interface Replay {
  blocked: AttemptRecord;
  acknowledged: AttemptRecord;
  artifacts: ArtifactRef[];
}
const capture = JSON.parse(readFileSync(new URL('./fixtures/review-receipt.replay.json', import.meta.url), 'utf8')) as Replay;
const blocked = capture.blocked;
const acknowledged = capture.acknowledged;

function session(sessionId: string, providerId = 'deepseek', nativeModeId = 'chat'): NativeSessionRecord {
  return {
    sessionId, controlRevision: 1, purpose: 'worker',
    requested: { targetId: `target:${sessionId}`, surfaceId: `surface:${sessionId}`,
      key: { providerId, accountBindingId: 'account:replay', nativeModeId,
        modelId: 'provider_default', effortId: 'provider_default' } },
    nativeLocator: `https://example.test/${sessionId}`, observedModel: null, observedEffort: null,
    evidence: 'native_reported', workspaceBindingIds: ['workspace:review'], state: 'ready', controllerInstanceId: null,
    updatedAt: acknowledged.updatedAt,
  };
}
const reviewer = session('session:review');
function assignment(assignmentId: string, sessionId: string, state: AssignmentRecord['state']): AssignmentRecord {
  return {
    assignmentId, taskId: 'task:review', sessionId, objective: 'Review the existing native deliverables.',
    deliveryFingerprint: assignmentId, instructionRevision: 1,
    planning: { decisionId: 'decision:replay', actionId: assignmentId }, state,
    createdAt: blocked.preparedAt, updatedAt: acknowledged.updatedAt,
  };
}
function project(attempts: AttemptRecord[], artifacts: ArtifactRef[] = capture.artifacts) {
  return taskTeamProjection({ task: { taskId: 'task:review', state: 'active' }, activeTurns: [],
    sessions: [reviewer, session('session:research', 'openai', 'deep_research'),
      session('session:code', 'anthropic', 'coding_agent')],
    assignments: [assignment('assignment:blocked-review', reviewer.sessionId, 'blocked'),
      assignment('assignment:review', reviewer.sessionId, 'candidate_ready'),
      assignment('assignment:research', 'session:research', 'candidate_ready'),
      assignment('assignment:code', 'session:code', 'candidate_ready')], attempts, artifacts });
}

// A recorded review prepared 27 inputs but refused the binary PDF before send; the next native turn acknowledged nine.
test('the recorded unsent 27-input review creates zero receipt edges or receipt timeline events', () => {
  assert.equal(blocked.request.inputArtifactIds.length, 27);
  assert.equal(blocked.state.delivery, 'failed');
  assert.equal(blocked.sendStartedAt, undefined);
  const team = project([blocked]);
  assert.equal(team.handoffs.length, 0);
  assert.equal(team.timeline.filter(({ kind }) => kind === 'handed_off').length, 0);
});

test('only the nine acknowledged revisions are received, at acknowledgment rather than preparation/update', () => {
  const team = project([blocked, acknowledged]);
  assert.equal(acknowledged.request.inputArtifactIds.length, 9);
  assert.equal(team.handoffs.length, 9);
  assert.deepEqual(team.handoffs.map(({ artifactId, revisionHash }) => [artifactId, revisionHash]).sort(),
    Object.entries(acknowledged.request.inputArtifactRevisions).sort());
  assert.ok(team.handoffs.every(({ at }) => at === acknowledged.acknowledgedAt));
  assert.notEqual(acknowledged.acknowledgedAt, acknowledged.preparedAt);
  assert.notEqual(acknowledged.acknowledgedAt, acknowledged.updatedAt);
  assert.ok(team.handoffs.every(({ toAssignmentId }) => toAssignmentId === acknowledged.request.assignmentId));
});

for (const delivery of ['prepared', 'submitted', 'unknown', 'failed'] as const)
test(`${delivery} delivery is not a receipt even with a stale acknowledgment timestamp`, () => {
  const attempt: AttemptRecord = { ...acknowledged,
    state: { delivery, turn: delivery === 'unknown' ? 'unknown' : 'not_started', artifact: 'unavailable' } };
  assert.ok(attempt.acknowledgedAt, 'the stale timestamp must not override its delivery axis');
  assert.equal(project([attempt]).handoffs.length, 0);
});

for (const turn of ['running', 'completed', 'failed'] as const)
test(`acknowledged input receipt survives native work ${turn} and output state`, () => {
  const attempt: AttemptRecord = { ...acknowledged,
    state: { delivery: 'acknowledged', turn,
      artifact: turn === 'running' ? 'pending' : turn === 'completed' ? 'ready' : 'unavailable' } };
  const team = project([attempt]);
  assert.equal(team.handoffs.length, 9);
  assert.ok(team.handoffs.every(({ at }) => at === acknowledged.acknowledgedAt));
});

test('a newer unsent retry cannot erase or move an earlier acknowledged edge', () => {
  const retry: AttemptRecord = { ...acknowledged, attemptId: 'attempt:newer-unsent',
    request: { ...acknowledged.request, attemptId: 'attempt:newer-unsent', objective: 'A retry that was never sent.' },
    state: { delivery: 'failed', turn: 'failed', artifact: 'unavailable' },
    preparedAt: '2026-11-09T04:30:00.000Z', updatedAt: '2026-11-09T04:31:00.000Z' };
  for (const attempts of [[acknowledged, retry], [retry, acknowledged]]) {
    const team = project(attempts);
    assert.equal(team.handoffs.length, 9);
    assert.ok(team.handoffs.every(({ at, purpose }) => at === acknowledged.acknowledgedAt &&
      purpose === acknowledged.request.objective));
  }
});

test('receipt projection is independent of the separate policy-gated unchanged-upload optimization', async () => {
  for (const avoid of [false, true]) {
    const database = { readPolicy: async () => ({ policy: { efficiency: { avoid_unchanged_uploads: avoid } } }),
      listTurnsBySession: async () => [acknowledged] } as unknown as Parameters<typeof receivedInputRevisions>[0];
    assert.equal((await receivedInputRevisions(database, reviewer)).size, avoid ? 9 : 0);
    assert.equal(project([acknowledged]).handoffs.length, 9, 'receipt is a recorded fact in either upload policy');
  }
});

test('acknowledged pins preserve explicit producer and user attribution without inferring file authorship', () => {
  const userId = acknowledged.request.inputArtifactIds[0]!;
  const produced = capture.artifacts.find(({ producerAssignmentId }) => producerAssignmentId === 'assignment:code')!;
  assert.ok(produced.revisionHash);
  // A derived acknowledgment variant exercises an original Code artifact. The actual nine-file retry selected
  // root user-file records; matching Code-authored bytes must not silently supply producer provenance to those.
  const variant: AttemptRecord = { ...acknowledged, request: { ...acknowledged.request,
    inputArtifactIds: [userId, produced.artifactId], inputArtifactRevisions: {
      [userId]: acknowledged.request.inputArtifactRevisions[userId]!, [produced.artifactId]: produced.revisionHash,
    } } };
  const team = project([variant]);
  assert.equal(team.handoffs.find(({ artifactId }) => artifactId === userId)!.fromSessionId, null);
  const code = team.handoffs.find(({ artifactId }) => artifactId === produced.artifactId)!;
  assert.equal(code.fromSessionId, 'session:code');
  assert.equal(code.revisionHash, produced.revisionHash);
});

test('actual event narration says received rather than claiming cognitive reading', () => {
  const team = project([acknowledged]);
  const event = team.timeline.find(({ kind }) => kind === 'handed_off')!;
  const name = team.members.find(({ sessionId }) => sessionId === event.sessionId)!.identity.displayName;
  assert.equal(eventSentence(event, team), `${name} received ${event.summary.split('/').at(-1)}`);
});

const { FilePanel } = await importView<{ FilePanel: (props: Record<string, unknown>) => React.JSX.Element }>(
  '../renderer/views/task/file-panel.tsx');
async function renderFile(team: ReturnType<typeof project>, artifactId: string): Promise<string> {
  const controller = createDesktopAppController(createVisualFixture('?fixture=team').api);
  await controller.start();
  const original = controller.getState();
  assert.ok(original.task);
  const task = { ...original.task, team };
  const state: DesktopAppState = { ...original, task };
  return renderToStaticMarkup(React.createElement(FilePanel, {
    app: new Proxy({}, { get: () => () => Promise.resolve() }), state, task,
    view: liveStage(team), artifactId, docked: true, onClose() {}, onOpen() {},
  }));
}

test('actual FilePanel omits failed delivery and labels acknowledged delivery Received by', async () => {
  const artifactId = acknowledged.request.inputArtifactIds[0]!;
  assert.doesNotMatch(await renderFile(project([blocked]), artifactId), /(?:Read|Received) by/);
  const received = await renderFile(project([acknowledged]), artifactId);
  assert.match(received, /Received by/);
  assert.doesNotMatch(received, /Read by/);
});

test('actual stale FilePanel records older receipt without claiming the worker is still working', async () => {
  const oldId = acknowledged.request.inputArtifactIds[0]!;
  const old = capture.artifacts.find(({ artifactId }) => artifactId === oldId)!;
  const newer: ArtifactRef = { ...old, artifactId: 'artifact:newer-readme', revisionHash: 'b'.repeat(64),
    readiness: 'ready', sourceTimestamp: '2026-11-09T04:30:00.000Z' };
  const team = project([acknowledged], [...capture.artifacts.map((artifact) => artifact.artifactId === oldId
    ? { ...artifact, readiness: 'superseded' as const } : artifact), newer]);
  const html = await renderFile(team, newer.artifactId);
  assert.match(html, /received an older version/);
  assert.doesNotMatch(html, /still working|Read by/);
  const edge = team.handoffs.find(({ artifactId }) => artifactId === newer.artifactId)!;
  assert.equal(edge.revisionHash, acknowledged.request.inputArtifactRevisions[oldId]);
});
