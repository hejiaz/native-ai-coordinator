import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { CoordinatorDatabase, CoordinatorService } from '@native-ai/coordinator';
import type { SubscriptionResourceRecord } from '@native-ai/shared';

import { executeDesktopRead } from '../main/coordinator/reads.ts';
import { validateUtilityResponse } from '../main/ipc/utility-protocol.ts';
import { allowanceChecks } from '../renderer/allowance.ts';
import { createDesktopAppController, type DesktopAppState, type ViewProps } from '../renderer/controller.ts';
import type { AnyCommandEnvelope } from '../shared/contracts.ts';
import { emptyRead, fakeApi, sequentialIds } from './renderer-controller-support.ts';
import { importView } from './tsx-views.ts';

type View = (props: ViewProps & { onClose(): void }) => React.JSX.Element | null;
const { AllowanceSheet } = await importView<{ AllowanceSheet: View }>('../renderer/remote/phone-sheets.tsx');

function record(overrides: Partial<SubscriptionResourceRecord>): SubscriptionResourceRecord {
  return {
    resourceId: 'resource:one', providerId: 'openai', accountBindingId: 'account:one', quotaScopeId: 'account:one', quotaPoolId: 'pool:one',
    surfaceIds: ['openai/codex/gpt'], revision: 1, ordinaryUsageAllowed: true, planLabel: 'Plus',
    windows: [{ windowId: 'five-hour', usedPercent: 40, resetsAt: null }],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    state: 'fresh', observedAt: '2026-09-24T00:00:00.000Z', expiresAt: '2099-09-24T00:00:00.000Z',
    ...overrides,
  } as SubscriptionResourceRecord;
}

/** A cataloged surface; it reports its account's allowance unless `allowance` says otherwise. */
function entry(surfaceId: string, accountBindingId: string, effortIds: string[], {
  providerId = 'openai', allowance = 'supported',
}: { providerId?: string; allowance?: 'supported' | 'unsupported' | 'unknown' } = {}) {
  return {
    surfaceId, providerId, accountBindingId, nativeModeId: 'codex', modelId: 'gpt', effortIds,
    operations: { subscription_resources: { support: allowance, evidence: 'policy_assessment' } },
    source: 'maintainer_experiment', confidence: 'high', timestamp: '2026-09-24T00:00:00.000Z',
  };
}

async function readResources(records: SubscriptionResourceRecord[], entries: ReturnType<typeof entry>[]) {
  const database = {
    readWorkspace: async () => ({ workspaceId: 'workspace:1', accountParticipation: ['account:one', 'account:two'].map(accountBindingId => ({ accountBindingId, accountGroupId: 'account' })) }),
    readSubscriptionResourceSnapshot: async () => ({ revision: 3, records }),
    readTargets: async () => entries.map((offered) => ({ entry: offered })),
  } as unknown as CoordinatorDatabase;
  return await executeDesktopRead(
    { requestId: 'read:resources', read: 'subscription_resources', params: { workspaceId: 'workspace:1' } },
    {} as CoordinatorService, database,
    undefined as never, false, undefined as never,
  );
}

test('each allowance item names the exact target a no-turn refresh can use, for a phone with no targets', async () => {
  const result = await readResources([
    record({}),
    record({ resourceId: 'resource:two', accountBindingId: 'account:two', quotaScopeId: 'account:two', surfaceIds: ['openai/codex/two'], quotaPoolId: 'pool:two' }),
    record({ resourceId: 'resource:orphan', surfaceIds: ['openai/other/gpt'], quotaPoolId: 'pool:three' }),
  ], [
    entry('openai/codex/gpt', 'account:one', ['low', 'high']),
    // A different account's exact surface never belongs to this quota scope.
    entry('openai/codex/three', 'account:three', ['high']),
  ]);
  const byId = new Map(result.items.map((item) => [item.resourceId, item]));
  assert.equal(byId.get('resource:one')?.refreshTargetId, 'openai/codex/gpt#high',
    'the lowest exact target id on a covered surface is chosen deterministically');
  assert.equal(byId.get('resource:two')?.refreshTargetId, undefined, 'no target from another account');
  assert.equal(byId.get('resource:orphan')?.refreshTargetId, undefined, 'no target outside the observed surfaces');
  assert.doesNotThrow(() => validateUtilityResponse(
    { id: 1, ok: true, value: result }, { kind: 'read', operation: 'subscription_resources' },
  ));
});

test('a quota record on surfaces that cannot report allowance offers no refresh; an account\'s check target is one '
  + 'that can', async () => {
  // A pool recorded on a browser surface whose page cannot report the allowance itself.
  const quota = record({
    resourceId: 'resource:quota', accountBindingId: 'account:one', quotaScopeId: 'account:one', quotaPoolId: 'pool:chat',
    surfaceIds: ['openai/chat/gpt'],
  });
  const result = await readResources([quota], [
    entry('openai/chat/gpt', 'account:one', ['provider_default'], { allowance: 'unsupported' }),
    entry('openai/chat/other', 'account:one', ['provider_default'], { allowance: 'unknown' }),
    entry('openai/codex/gpt', 'account:one', ['high', 'low']),
  ]);
  assert.equal(result.items[0]?.refreshTargetId, undefined, 'the backend would refuse a refresh of that surface');
  assert.deepEqual(result.accountChecks, [{
    targetId: 'openai/codex/gpt#high', displayName: 'openai codex', providerId: 'openai',
    accountBindingId: 'account:one', nativeModeId: 'codex', modelId: 'gpt', effortId: 'high', observedModel: null,
    observedEffort: null, accountGroup: { id: 'account', label: 'Account' },
  }], 'the account is checked on its lowest surface that reports allowance');
  assert.doesNotThrow(() => validateUtilityResponse(
    { id: 1, ok: true, value: result }, { kind: 'read', operation: 'subscription_resources' },
  ));
  const app = new Proxy({}, { get: () => () => undefined }) as ViewProps['app'];
  const state = { busy: false, subscriptionResources: result } as DesktopAppState;
  const html = renderToStaticMarkup(React.createElement(AllowanceSheet, { app, state, onClose: () => undefined }));
  assert.equal(html.match(/Check now<\/button>/g)?.length, 1,
    'the phone: only the account check, since nothing can refresh the quota-error pool');
  assert.match(html, /Uses no model turn/);
  assert.deepEqual(allowanceChecks(result), ['openai/codex/gpt#high'], 'the desktop\'s Check all: the same, once');
});

test('an account with no record has a check target, once, from its own surfaces in this workspace', async () => {
  const result = await readResources([record({})], [
    // Covered by account:one's record, so that pool refreshes instead.
    entry('openai/codex/gpt', 'account:one', ['high']),
    entry('anthropic/code/opus', 'account:two', ['max', 'high'], { providerId: 'anthropic' }),
    entry('anthropic/chat/opus', 'account:two', ['high'], { providerId: 'anthropic', allowance: 'unsupported' }),
    entry('openai/codex/outside', 'account:outside', ['high']),
  ]);
  assert.deepEqual(result.accountChecks.map(({ targetId, accountBindingId }) => [accountBindingId, targetId]),
    [['account:two', 'anthropic/code/opus#high']]);
  assert.equal(result.items[0]?.refreshTargetId, 'openai/codex/gpt#high');
});

test('each allowance item names the targets it covers, and each account check its target, as seat identities',
  async () => {
    const result = await readResources([record({})], [
      entry('openai/codex/gpt', 'account:one', ['low', 'high'], { allowance: 'unsupported' }),
      entry('openai/codex/three', 'account:three', ['high']),
      entry('anthropic/code/opus', 'account:two', ['high'], { providerId: 'anthropic' }),
    ]);
    const seat = (targetId: string, providerId: string, accountBindingId: string, nativeModeId: string,
      modelId: string, effortId: string) => ({
      targetId, displayName: `${providerId} ${nativeModeId}`, providerId, accountBindingId, nativeModeId, modelId,
      effortId, observedModel: null, observedEffort: null, accountGroup: { id: 'account', label: 'Account' },
    });
    assert.deepEqual(result.items[0]?.targets, [
      seat('openai/codex/gpt#high', 'openai', 'account:one', 'codex', 'gpt', 'high'),
      seat('openai/codex/gpt#low', 'openai', 'account:one', 'codex', 'gpt', 'low'),
    ], 'a pool names every target of its own account on its observed surfaces, whether or not they report it');
    assert.deepEqual(result.accountChecks,
      [seat('anthropic/code/opus#high', 'anthropic', 'account:two', 'codex', 'gpt', 'high')]);
    assert.doesNotThrow(() => validateUtilityResponse(
      { id: 1, ok: true, value: result }, { kind: 'read', operation: 'subscription_resources' },
    ));
  });

test('each allowance pool names only its own account\'s targets on its observed surfaces', async () => {
  const result = await readResources([
    record({}),
    record({ resourceId: 'resource:two', accountBindingId: 'account:two', quotaScopeId: 'account:two', surfaceIds: ['openai/codex/two'], quotaPoolId: 'pool:two' }),
  ], [
    entry('openai/codex/gpt', 'account:one', ['high']),
    entry('openai/codex/two', 'account:two', ['low']),
    // The same provider and account on a surface the pool never observed.
    entry('openai/chat/gpt', 'account:one', ['provider_default']),
  ]);
  assert.deepEqual(result.items.map(({ resourceId, targets }) =>
    [resourceId, targets.map(({ targetId }) => targetId)]), [
    ['resource:one', ['openai/codex/gpt#high']],
    ['resource:two', ['openai/codex/two#low']],
  ]);
});

test('connection status names each account by its manifest connection and each target as one seat identity',
  async () => {
    const binding = {
      method: 'official_client', providerId: 'openai', accountId: 'owner@example.com', bindingId: 'account:one',
      createdAt: '2026-09-24T00:00:00.000Z', executable: { path: '/opt/bin/codex', sha256: 'a'.repeat(64) },
    };
    const database = {
      readTargets: async () => [{ entry: entry('openai/codex/gpt', 'account:one', ['high']) }],
      readPolicy: async () => undefined,
      listSubscriptionAccounts: async () => [],
      listAccountBindings: async () => [binding],
      readAccountObservation: async () => null,
    } as unknown as CoordinatorDatabase;
    const status = await executeDesktopRead(
      { requestId: 'read:connections', read: 'connection_status', params: {} },
      {} as CoordinatorService, database,
      undefined as never, false, undefined as never,
    );
    assert.equal(status.connections[0]?.label, 'OpenAI Codex client');
    const [target] = status.targets;
    assert.deepEqual(target?.identity, {
      targetId: 'openai/codex/gpt#high', displayName: 'openai codex', providerId: 'openai',
      accountBindingId: 'account:one', nativeModeId: 'codex', modelId: 'gpt', effortId: 'high', observedModel: null,
      observedEffort: null, accountGroup: { id: 'account', label: 'Account' },
    });
    assert.equal(target?.surfaceId, 'openai/codex/gpt');
    assert.equal(Object.hasOwn(target!, 'providerId'), false, 'the target keeps no second copy of its identity');
    assert.doesNotThrow(() => validateUtilityResponse(
      { id: 1, ok: true, value: status }, { kind: 'read', operation: 'connection_status' },
    ));
  });

test('connection status says when each account was last checked, and that one never checked was not', async () => {
  const binding = (bindingId: string) => ({
    method: 'browser', providerId: 'anthropic', accountId: `${bindingId}@example.com`, bindingId,
    browserProfileId: 'profile-1', createdAt: '2026-09-24T00:00:00.000Z',
  });
  const database = {
    readTargets: async () => [],
    readPolicy: async () => undefined,
      listSubscriptionAccounts: async () => [],
    listAccountBindings: async () => [binding('account:checked'), binding('account:new')],
    readAccountObservation: async (bindingId: string) => bindingId === 'account:checked' ? {
      bindingId, observedAt: '2026-10-15T08:59:00.000Z', state: 'signed_out', reason: 'signed out', models: {},
    } : null,
  } as unknown as CoordinatorDatabase;
  const status = await executeDesktopRead(
    { requestId: 'read:checked', read: 'connection_status', params: {} },
    {} as CoordinatorService, database,
    undefined as never, false, undefined as never,
  );
  assert.deepEqual(status.connections.map(({ connectionId, checkedAt }) => [connectionId, checkedAt]), [
    ['account:checked', '2026-10-15T08:59:00.000Z'], ['account:new', null],
  ]);
});

test('an allowance read with no saved account offers no refresh target', async () => {
  const database = {
    readWorkspace: async () => ({ workspaceId: 'workspace:1', accountParticipation: [{ accountBindingId: 'account:one', accountGroupId: 'account' }] }),
    readSubscriptionResourceSnapshot: async () => ({ revision: 3, records: [record({})] }),
    readTargets: async () => [],
  } as unknown as CoordinatorDatabase;
  const result = await executeDesktopRead(
    { requestId: 'read:resources', read: 'subscription_resources', params: { workspaceId: 'workspace:1' } },
    {} as CoordinatorService, database,
    undefined as never, false, undefined as never,
  );
  assert.equal(result.items[0]?.refreshTargetId, undefined);
});

test('the phone refresh sends refresh_subscription_resource for the server-resolved target and re-reads the allowance', async () => {
  const commands: AnyCommandEnvelope[] = [];
  let resourceReads = 0;
  const api = fakeApi(async (request) => {
    commands.push(request);
    return { acceptedRevision: 5, detail: 'Subscription allowance refreshed without a model turn.' };
  }, async (request) => {
    if (request.read === 'bootstrap') return {
      revision: 1, workspaceId: 'workspace:1',
      workspaces: [{ workspaceId: 'workspace:1', displayName: 'Project' }], tasks: [],
    };
    if (request.read === 'subscription_resources') {
      resourceReads += 1;
      return {
        revision: 4, workspaceId: 'workspace:1',
        items: [{
          resourceId: 'resource:one', providerId: 'openai', accountBindingId: 'account:one', quotaScopeId: 'account:one', quotaPoolId: 'pool:one',
          surfaceIds: ['openai/codex/gpt'], state: 'fresh', ordinaryUsageAllowed: true, planLabel: 'Plus',
          remainingPercent: 60, spent: false, source: 'native_control_protocol', confidence: 'reported',
          observedAt: '2026-09-24T00:00:00.000Z', refreshTargetId: 'openai/codex/gpt#high',
        }],
      };
    }
    return emptyRead(request);
  });
  const controller = createDesktopAppController(api, sequentialIds(), 'remote');
  await controller.start();
  const item = controller.getState().subscriptionResources?.items[0];
  assert.equal(item?.refreshTargetId, 'openai/codex/gpt#high');
  const readsBefore = resourceReads;
  await controller.refreshSubscriptionResource(item!.refreshTargetId!);
  assert.equal(controller.getState().error, undefined);
  const refresh = commands.find(({ command }) => command === 'refresh_subscription_resource');
  assert.deepEqual(
    { expectedRevision: refresh?.expectedRevision, payload: refresh?.payload },
    { expectedRevision: 4, payload: { workspaceId: 'workspace:1', targetId: 'openai/codex/gpt#high' } },
  );
  assert.equal(resourceReads, readsBefore + 1, 'the allowance is re-read after the refresh');
  assert.equal(controller.getState().notice, 'Subscription allowance refreshed without a model turn.');
});
