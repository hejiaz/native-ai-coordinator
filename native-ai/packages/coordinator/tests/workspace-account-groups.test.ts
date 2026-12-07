import assert from 'node:assert/strict';
import test from 'node:test';
import { everyOperation, ROUTER_DISPATCH_OPERATIONS, subscriptionAccountIdOf, type ResolvedTarget, type TaskRecord } from '@native-ai/shared';
import { type DerivedTarget } from '@native-ai/policy';
import { targetRejection, type TargetEligibilityInput } from '../src/authority/target-eligibility.ts';
import { buildRoutingEligibilityContext } from '../src/routing/eligibility-context.ts';
import { assignmentAuthority, taskAuthority, workerRequest } from './canonical-fixtures.ts';
import { policy as basePolicy } from './database-test-support.ts';
import { AT, openSendAuthority } from './send-authority-support.ts';
import { browserBinding, clientBinding } from './account-observer-support.ts';

const groups = { chat: 'openai-chat', work: 'openai-codex-work' } as const;
type Mode = keyof typeof groups;
const member = (mode: Mode, accountBindingId = 'account') => ({ accountBindingId, accountGroupId: groups[mode] });
function target(mode: Mode): ResolvedTarget {
  return { targetId: `openai/${mode}/model#provider_default`, surfaceId: `openai/${mode}/model`,
    key: { providerId: 'openai', accountBindingId: 'account', nativeModeId: mode, modelId: 'model', effortId: 'provider_default' } };
}
function policy() {
  const result = basePolicy();
  result.providers = { openai: { accounts: { account: { enabled: true, modes: Object.fromEntries(
    ['chat', 'work'].map(mode => [mode, { enabled: true, models: {
      model: { enabled: true, efforts: { provider_default: true } },
    } }]),
  ) } } } };
  result.router.planner = target('chat').key;
  return result;
}
const targets: DerivedTarget[] = (['chat', 'work'] as const).map(mode => ({ entry: {
  ...target(mode).key, surfaceId: target(mode).surfaceId, effortIds: ['provider_default'],
  operations: everyOperation(() => ({ support: 'supported', evidence: 'policy_assessment' })), planner: true,
  source: 'maintainer_experiment', confidence: 'high', timestamp: AT,
} }));
function task(planner: Mode): TaskRecord {
  return { ...taskAuthority(4), taskId: 'task', workspaceId: 'workspace', goal: 'Test independent products',
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 4, createdAt: AT, updatedAt: AT,
    planningPreferences: { ...taskAuthority(4).planningPreferences, planner: target(planner).key } };
}

for (const admitted of ['chat', 'work'] as const) {
  const denied = admitted === 'chat' ? 'work' : 'chat';
  test(`${admitted} participation admits only that product to worker and planner options on the shared browser binding`, () => {
    for (const planner of ['chat', 'work'] as const) {
      const context = buildRoutingEligibilityContext({ task: task(planner), policy: policy(), targets,
        workspace: { workspaceId: 'workspace', rootPath: '/tmp', additionalRootPaths: [], displayName: 'Workspace',
          accountParticipation: [member(admitted)] },
        sessions: [], ownSessionIds: [], conversationHolders: [], resourceRecords: [], now: AT });
      assert.deepEqual(context.eligibleWorkerTargets.map(t => t.key.nativeModeId), [admitted]);
      assert.deepEqual(context.routerEligible.map(t => t.key.nativeModeId), planner === admitted ? [admitted] : []);
    }
  });
  for (const role of ['worker', 'planner'] as const) {
    test(`${role} send authority refuses ${denied} when only ${admitted} participates`, () => {
      const input: Omit<TargetEligibilityInput, 'target'> = { targets, policy: policy(), accountParticipation: [member(admitted)],
        constraints: { requiredOps: role === 'planner' ? [...ROUTER_DISPATCH_OPERATIONS] : ['submit'] },
        excludedTargetIds: [], resourceRecords: [], allowance: task(admitted).planningPreferences.allowance, now: AT };
      assert.equal(targetRejection({ ...input, target: target(admitted) }), null);
      assert.match(targetRejection({ ...input, target: target(denied) }) ?? '', /participat/);
    });
  }
}

test('removing Chat queues cancellation only for Chat turns and preserves Work on the same browser binding', async t => {
  const configured = policy();
  configured.autonomy.max_parallel_native_turns = 8;
  const { database } = await openSendAuthority(t, { policy: configured, targets });
  const { revision } = await database.readWorkspaceParticipation('workspace');
  const both = await database.setWorkspaceAccountParticipation('workspace', [member('chat'), member('work')], revision, AT);
  for (const mode of ['chat', 'work'] as const) {
    const sessionId = `product-${mode}`;
    await database.putSession('workspace', { sessionId, controlRevision: 1, purpose: 'worker', requested: target(mode),
      nativeLocator: sessionId, observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
      workspaceBindingIds: ['workspace'], state: 'ready', controllerInstanceId: 'controller', updatedAt: AT });
    await database.putAssignment({ ...assignmentAuthority(mode), assignmentId: mode, taskId: 'task', sessionId,
      objective: mode, instructionRevision: 1, deliveryFingerprint: mode, state: 'queued', createdAt: AT, updatedAt: AT });
    await database.reserveDispatch({ attempt: { attemptId: mode, taskId: 'task', sessionId,
      request: workerRequest({ attemptId: mode, taskId: 'task', assignmentId: mode, instructionRevision: 1, objective: mode }),
      transport: 'fake', capacityPoolId: `openai-${mode}`, policyRevision: 1, deliveryFingerprint: mode,
      state: { delivery: 'prepared', turn: 'not_started', artifact: 'not_expected' }, preparedAt: AT, updatedAt: AT,
      resultArtifactIds: [] }, queueItem: { queueItemId: `send-${mode}`, taskId: 'task', kind: 'send', urgency: 1, availableAt: AT,
        leaseOwner: null, leaseExpiresAt: null, state: 'ready', payload: { attemptId: mode }, createdAt: AT, updatedAt: AT } });
  }
  const changed = await database.setWorkspaceAccountParticipationAndRequestCancellations(
    'workspace', [member('work')], both.revision, AT);
  assert.deepEqual(changed.cancellationResults, [{ sessionId: 'product-chat', status: 'queued' }]);
  assert.equal((await database.readAttempt('chat'))?.cancellation?.status, 'requested');
  assert.equal((await database.readAttempt('work'))?.cancellation, undefined);
});

test('linking the browser and Codex subscription never auto-enables another product or binding in an existing workspace', async t => {
  const { database } = await openSendAuthority(t);
  const browser = browserBinding(), client = clientBinding();
  await database.saveAccountBinding(browser);
  await database.saveAccountBinding(client);
  const { revision } = await database.readWorkspaceParticipation('workspace');
  const selected = await database.setWorkspaceAccountParticipation('workspace', [member('chat', browser.bindingId)], revision, AT);
  const accountBindingIds = [browser.bindingId, client.bindingId].toSorted();
  await database.saveSubscriptionAccount({ providerId: 'openai', accountBindingIds,
    subscriptionAccountId: subscriptionAccountIdOf('openai', accountBindingIds) });
  assert.deepEqual(await database.readWorkspaceParticipation('workspace'), {
    revision: selected.revision, accountParticipation: [member('chat', browser.bindingId)],
  });
  assert.deepEqual((await database.readWorkspace('workspace'))?.accountParticipation, [member('chat', browser.bindingId)]);
});
