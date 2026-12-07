import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeSessionRecord } from '@native-ai/shared';

import type { CoordinatorDatabase } from '../src/database.ts';
import { NativeSessionRuntime } from '../src/runtime/native-session-runtime.ts';
import type { CoordinatorProcessorState } from '../src/runtime/processor-base.ts';
import { TARGET, FakeClock, FakeEndpoint, SequentialIds, finishDecision } from './service-test-support.ts';

const AT = '2026-09-19T00:00:00.000Z';

test('session recovery rejects a workspace outside the durable session binding before endpoint resolution', async () => {
  const endpoint = new FakeEndpoint();
  let endpointResolutionCalls = 0;
  const runtime = new NativeSessionRuntime({
    database: {
      readWorkspace: async () => ({
        workspaceId: 'workspace', rootPath: '/unused', additionalRootPaths: [], displayName: 'Test',
        accountParticipation: [{ accountBindingId: 'fake-account', accountGroupId: 'account' }],
      }),
    } as unknown as CoordinatorDatabase,
    endpointResolver: {
      resolve: async () => { endpointResolutionCalls++; return endpoint; },
    },
    router: { decide: async () => finishDecision() },
    clock: new FakeClock(),
    ids: new SequentialIds(),
    instanceId: 'authority-guard',
    adapters: new Map(),
    subscribers: new Set(),
  } satisfies CoordinatorProcessorState);
  const session = {
    sessionId: 'session', controlRevision: 1, purpose: 'worker', requested: TARGET,
    nativeLocator: 'fake-session',
    observedModel: 'model', observedEffort: 'provider_default', evidence: 'control_observed',
    workspaceBindingIds: ['another-workspace'],
    state: 'ready', controllerInstanceId: 'controller', updatedAt: AT,
  } satisfies NativeSessionRecord;

  await assert.rejects(runtime.adapterFor(session, 'workspace'), /not bound to workspace/);
  assert.equal(endpointResolutionCalls, 0);
});
