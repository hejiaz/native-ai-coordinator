import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defineAdapterCapabilities, manifestCapacityPoolId, type SubscriptionResourceObservation } from '@native-ai/endpoint';
import { createDefaultPolicy, enableDeclaredSet, SEED_MODEL_NOTES } from '@native-ai/policy';
import { catalogTargetId, subscriptionAccountIdOf, type ResolvedTarget } from '@native-ai/shared';
import { CoordinatorService, persistSubscriptionResourceObservation } from '../src/index.ts';
import { deriveTargets } from '@native-ai/endpoint/targets';
import { offerTargets, openCoordinatorDatabase } from './target-support.ts';
import { browserBinding, clientBinding } from './account-observer-support.ts';
import { askUserDecision, FakeEndpoint, ManualClock, SequentialIds } from './service-test-support.ts';

const AT = '2026-10-29T00:00:00.000Z';

/** This fixture performs only an adapter-local allowance read; any inference send would be a regression. */
class CodexAllowance extends FakeEndpoint {
  override readonly target: ResolvedTarget;
  override readonly capacityPoolId: string;
  readonly resourceObservationImpact = 'out_of_band' as const;
  observations = 0;
  constructor(target: ResolvedTarget) {
    super();
    this.target = target;
    this.capacityPoolId = manifestCapacityPoolId(target.key.providerId, target.key.nativeModeId)!;
  }
  override capabilities() {
    return defineAdapterCapabilities({ subscription_resources: { support: 'supported', evidence: 'maintainer_experiment' } });
  }
  async observeResources() {
    this.observations++;
    const value: SubscriptionResourceObservation = {
      providerId: 'openai', accountBindingId: this.target.key.accountBindingId, quotaPoolId: 'openai-codex-work',
      state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'Synthetic subscription',
      windows: [{ windowId: 'usage', usedPercent: 20, resetsAt: '2026-10-29T04:00:00.000Z' }],
      source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
      observedAt: AT, expiresAt: '2026-10-29T00:05:00.000Z',
    };
    return { status: 'supported' as const, value };
  }
}

test('stale Work-observed shared quota refreshes through participating Codex before any planner or worker turn', async t => {
  const root = await mkdtemp(join(tmpdir(), 'native-ai-shared-quota-preplan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, 'workspace');
  await mkdir(workspaceDir);
  const database = await openCoordinatorDatabase({ userDataDir: join(root, 'state') });
  t.after(() => database.close());
  const browser = browserBinding('Synthetic browser', AT), client = clientBinding('synthetic@example.test', AT);
  for (const binding of [browser, client]) await database.saveAccountBinding(binding);
  const browserObservation = await database.saveAccountObservation({ bindingId: browser.bindingId, observedAt: AT, state: 'signed_in',
    models: { work: [{ model: 'Pro' }] } });
  const clientObservation = await database.saveAccountObservation({ bindingId: client.bindingId, observedAt: AT, state: 'signed_in',
    billing: 'subscription', models: { coding_agent: [{ model: 'gpt-5.5', efforts: ['high'] }] } });
  const members = [browser.bindingId, client.bindingId].toSorted();
  const quotaScopeId = subscriptionAccountIdOf('openai', members);
  await database.saveSubscriptionAccount({ subscriptionAccountId: quotaScopeId, providerId: 'openai', accountBindingIds: members });
  const offered = structuredClone([
    ...deriveTargets(browser, browserObservation, { modelNotes: SEED_MODEL_NOTES }),
    ...deriveTargets(client, clientObservation, { modelNotes: SEED_MODEL_NOTES }),
  ]);
  // Synthetic adapter support isolates routing, without claiming a live client capability.
  for (const { entry } of offered) if (entry.accountBindingId === client.bindingId) {
    entry.operations.subscription_resources = { support: 'supported', evidence: 'maintainer_experiment' };
  }
  offerTargets(database, offered);
  const entries = offered.map(({ entry }) => entry);
  const work = entries.find(entry => entry.nativeModeId === 'work' && entry.modelId !== 'provider_default')!;
  const codex = entries.find(entry => entry.nativeModeId === 'coding_agent' && entry.modelId !== 'provider_default')!;
  assert.ok(work && codex);
  assert.notEqual(work.operations.subscription_resources?.support, 'supported');
  assert.equal(codex.operations.subscription_resources?.support, 'supported');
  const key = { providerId: 'openai', accountBindingId: client.bindingId, nativeModeId: 'coding_agent',
    modelId: codex.modelId, effortId: codex.effortIds[0]! };
  const target = { key, surfaceId: codex.surfaceId, targetId: catalogTargetId(codex.surfaceId, key.effortId) };
  const enabled = enableDeclaredSet(createDefaultPolicy(), 'openai', [key]);
  const policy = { ...enabled, router: { ...enabled.router, planner: key } };
  await database.savePolicy(policy, 0, AT);
  const stale = await persistSubscriptionResourceObservation(database, {
    providerId: 'openai', accountBindingId: browser.bindingId, quotaPoolId: 'openai-codex-work',
    state: 'stale', ordinaryUsageAllowed: null, planLabel: null, windows: [],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: '2026-10-28T00:00:00.000Z', expiresAt: '2026-10-28T00:05:00.000Z',
  }, 0);
  assert.equal(stale.quotaScopeId, quotaScopeId);
  assert.ok(stale.surfaceIds.includes(codex.surfaceId), 'the canonical stored scope covers Codex before routing');
  const endpoint = new CodexAllowance(target), clock = new ManualClock();
  clock.advanceTo(AT);
  let plannerCalls = 0;
  const service = new CoordinatorService({ database,
    endpointResolver: { resolve: async resolved => { assert.deepEqual(resolved, target); return endpoint; } },
    router: { decide: async () => { plannerCalls++; return askUserDecision('Continue?'); } },
    clock, ids: new SequentialIds(), instanceId: 'shared-quota-preplan',
  });
  await service.start();
  const events: Array<{ type: string; taskId?: string }> = [];
  t.after(service.subscribe(event => events.push(event)));
  await service.addWorkspace({ workspaceId: 'workspace', rootPath: workspaceDir, displayName: 'Test',
    accountParticipation: [{ accountBindingId: client.bindingId, accountGroupId: 'openai-codex-work' }] });
  const task = await service.createTask({ workspaceId: 'workspace', goal: 'Refresh before planning', agentFolder: '.' });
  await service.runUntilIdle({ maxOperations: 1 });
  assert.equal(endpoint.observations, 1, `refresh must use the covered participating target before planning; planner calls: ${plannerCalls}`);
  assert.equal(plannerCalls, 0);
  assert.equal(endpoint.submissions, 0);
  assert.equal((await database.readTask(task.taskId))?.remainingTurnBudget, task.remainingTurnBudget);
  const records = await database.listSubscriptionResources();
  assert.equal(records.length, 1, 'refresh updates the same shared allowance');
  assert.equal(records[0]!.resourceId, stale.resourceId);
  assert.equal(records[0]!.accountBindingId, client.bindingId);
  assert.equal(records[0]!.state, 'fresh');
  // The pool is every task's: the refresh says it read one, as a turn's reading does, so a window re-reads the pools.
  assert.ok(events.some(({ type, taskId }) => type === 'subscription_resource_observed' && taskId === task.taskId),
    JSON.stringify(events.map(({ type }) => type)));
});
