import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { NativeTurnRecord } from '@native-ai/coordinator';
import type { CatalogEntry } from '@native-ai/policy';
import { everyOperation, type NativeOperation, type NativeSessionRecord } from '@native-ai/shared';
import { sessionSummary } from '../main/coordinator/task-summary-projections.ts';
import type { DesktopAppState } from '../renderer/controller.ts';
import { messageMode, replacementArtifactIds, sessionActionAvailability } from '../renderer/sessions-view-model.ts';

type Session = NonNullable<DesktopAppState['task']>['sessions'][number];
type Assignment = Session['assignments'][number];

function assignment(artifactIds: string[]): Assignment {
  return {
    assignmentId: `assignment:${artifactIds.join('-') || 'none'}`, objective: 'obj',
    lifecycle: {
      delivery: 'pending', turn: 'idle', artifact: 'none', assignment: 'queued',
      cancellation: 'none',
    },
    artifactIds, artifacts: artifactIds.map((artifactId) => ({ artifactId, relativePath: `${artifactId}.md` })),
  };
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session:one', revision: 1, identity: {
      targetId: 'openai/chat/provider_default#provider_default', displayName: 'ChatGPT', providerId: 'openai',
      accountGroup: { id: 'openai-chat', label: 'ChatGPT Chat' },
      accountBindingId: 'account:one', nativeModeId: 'chat', modelId: 'provider_default',
      effortId: 'provider_default', observedModel: null, observedEffort: null,
    },
    status: 'ready', replacementSupported: false, revalidateSupport: 'unknown',
    nextTurnSupport: 'supported', assignments: [],
    ...overrides,
  };
}

test('ask is offered only for a ready session with a non-empty continuation', () => {
  assert.equal(sessionActionAvailability(session({ status: 'ready' }), 'go').ask, true);
  assert.equal(sessionActionAvailability(session({ status: 'ready' }), '   ').ask, false);
  assert.equal(sessionActionAvailability(session({ status: 'running' }), 'go').ask, false);
});

test('queue is offered for ready/running with text, and never for closed', () => {
  assert.equal(sessionActionAvailability(session({ status: 'ready' }), 'go').queue, true);
  assert.equal(sessionActionAvailability(session({ status: 'running' }), 'go').queue, true);
  assert.equal(sessionActionAvailability(session({ status: 'closed' }), 'go').queue, false);
  assert.equal(sessionActionAvailability(session({ status: 'running' }), '  ').queue, false);
});

/** A Gemini session as the desktop projects it, on a target claiming `claimed`: idle, or holding a running turn. */
function projected(claimed: readonly NativeOperation[], turn?: 'running') {
  const surfaceId = 'google/deep_research/account:google';
  const key = {
    providerId: 'google', accountBindingId: 'account:google', nativeModeId: 'deep_research',
    modelId: 'provider_default', effortId: 'provider_default',
  };
  const entry = {
    surfaceId, providerId: key.providerId, accountBindingId: key.accountBindingId, nativeModeId: key.nativeModeId,
    modelId: key.modelId, effortIds: ['provider_default'],
    operations: everyOperation((operation) => ({
      support: claimed.includes(operation) ? 'supported' : 'unknown', evidence: 'maintainer_experiment',
    })),
    source: 'maintainer_experiment', confidence: 'medium', timestamp: '2026-10-24T00:00:00.000Z',
  } as CatalogEntry;
  const session = {
    sessionId: 'session:1', controlRevision: 1, purpose: 'worker',
    requested: { targetId: `${surfaceId}#provider_default`, surfaceId, key },
    nativeLocator: 'https://gemini.google.com/app/abc', observedModel: null, observedEffort: null,
    evidence: 'unknown', workspaceBindingIds: [], state: 'ready', controllerInstanceId: 'controller:a',
    updatedAt: '2026-10-24T00:00:00.000Z',
  } as NativeSessionRecord;
  const activeTurn = { attemptId: 'turn:1', sessionId: 'session:1', state: { turn } } as NativeTurnRecord;
  return sessionSummary(session, {
    assignments: [], attempts: [], artifacts: [], entries: [entry], ...turn ? { activeTurn } : {},
  });
}

test('a seat whose target takes no next turn has no message box, idle or mid-turn, and one that takes one keeps it',
  () => {
    const oneTurn: NativeOperation[] = ['connect', 'create', 'attach', 'reopen_closed_session', 'submit', 'observe',
      'collect'];
    assert.equal(messageMode(projected(oneTurn)), undefined);
    assert.equal(messageMode(projected(oneTurn, 'running')), undefined);
    assert.equal(messageMode(projected([...oneTurn, 'activate_idle_turn'])), 'ask');
    assert.equal(messageMode(projected([...oneTurn, 'activate_idle_turn'], 'running')), 'queue');
  });

test('replace requires replacement support, text, and at least one collected artifact', () => {
  const withArtifact = session({ replacementSupported: true, assignments: [assignment(['artifact:one'])] });
  assert.equal(sessionActionAvailability(withArtifact, 'go').replace, true);
  assert.equal(sessionActionAvailability(session({ replacementSupported: true, assignments: [assignment([])] }), 'go').replace, false);
  assert.equal(sessionActionAvailability(session({ replacementSupported: false, assignments: [assignment(['artifact:one'])] }), 'go').replace, false);
  assert.equal(sessionActionAvailability(withArtifact, '  ').replace, false);
});

test('revalidate, detach, and cancel track their exact support/status predicates', () => {
  assert.equal(sessionActionAvailability(session({ revalidateSupport: 'supported' }), '').revalidate, true);
  assert.equal(sessionActionAvailability(session({ revalidateSupport: 'unknown' }), '').revalidate, false);
  assert.equal(sessionActionAvailability(session({ status: 'ready' }), '').detach, true);
  assert.equal(sessionActionAvailability(session({ status: 'closed' }), '').detach, false);
  // Detach is offered where the store would close the session: a session it refuses (a running turn, or work queued
  // for it) offers none, and a running turn is cancelled instead.
  const held = session({ status: 'running', currentTurnId: 'turn:1',
    detachRefusal: 'session has unsettled delivery turn:1 and cannot be closed' });
  assert.equal(sessionActionAvailability(held, '').detach, false, 'a session holding a turn offers no Detach');
  assert.equal(sessionActionAvailability(held, '').cancel, true,
    'any running turn can be cancelled, whatever its product supports');
  assert.equal(sessionActionAvailability(session({
    detachRefusal: 'session has queued work queue:1 and cannot be closed' }), '').detach, false,
  'a session with work queued for it offers no Detach, with no turn running');
  assert.equal(sessionActionAvailability(session(), '').cancel, false,
    'a cancel names the turn it means, so a session with no turn offers none');
});

test('replacementArtifactIds preserves assignment order and flattens every artifact', () => {
  const carried = replacementArtifactIds(session({
    assignments: [assignment(['artifact:a', 'artifact:b']), assignment(['artifact:c'])],
  }));
  assert.deepEqual(carried, ['artifact:a', 'artifact:b', 'artifact:c']);
  assert.deepEqual(replacementArtifactIds(session({ assignments: [assignment([])] })), []);
});

test('a seat\'s message box asks a ready seat, queues for one mid-turn, and offers nothing to a closed one', () => {
  assert.equal(messageMode(session({ status: 'ready' })), 'ask');
  assert.equal(messageMode(session({ status: 'running' })), 'queue');
  assert.equal(messageMode(session({ status: 'closed' })), undefined);
});


test('a recorded turn offers Cancel before and after Send, and Detach follows the store\'s refusal', () => {
  const capture = JSON.parse(readFileSync(new URL('./fixtures/unsent-local-cancellation.json', import.meta.url), 'utf8'));
  const refusal = 'session has unsettled delivery turn and cannot be closed';
  const project = (activeTurn?: NativeTurnRecord, closeRefusal?: string) => sessionSummary(capture.session, {
    assignments: [], attempts: [], artifacts: [], activeTurn, ...(closeRefusal ? { closeRefusal } : {}),
  });
  const sent = project({ ...capture.activeTurn, sendStartedAt: '2026-11-23T00:00:00.000Z' }, refusal);
  for (const [label, summary] of [['before Send', project(capture.activeTurn, refusal)], ['after Send', sent]] as const) {
    assert.equal(sessionActionAvailability(summary, '').cancel, true, `${label}, its turn can be cancelled`);
    assert.equal(sessionActionAvailability(summary, '').detach, false, `${label}, the store would refuse a close`);
    assert.equal(summary.detachRefusal, refusal, `${label}, the panel carries the store's reason`);
  }
  assert.equal(sessionActionAvailability(project(), '').cancel, false, 'an idle session has no turn to cancel');
  assert.equal(sessionActionAvailability(project(), '').detach, true, 'an idle session the store would close');
  assert.equal(sessionActionAvailability(project(undefined, 'session has queued work q and cannot be closed'), '')
    .detach, false, 'an idle session with queued work offers no Detach');
});
