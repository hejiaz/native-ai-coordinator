import assert from 'node:assert/strict';
import test from 'node:test';

import type { DerivedTarget } from '@native-ai/policy';
import {
  everyOperation,
  requiredOperationsForWorkerDispatch,
  ROUTER_DISPATCH_OPERATIONS,
  type ResolvedTarget,
  type TaskRecord,
} from '@native-ai/shared';

import { buildRoutingEligibilityContext } from '../src/routing/eligibility-context.ts';
import { taskAuthority } from './canonical-fixtures.ts';
import { policy as basePolicy } from './database-test-support.ts';
import { AT } from './send-authority-support.ts';

test('a router turn and a worker dispatch that names no file input need the same operations', () => {
  assert.deepEqual(ROUTER_DISPATCH_OPERATIONS, ['attach', 'submit', 'observe', 'collect']);
  assert.deepEqual(requiredOperationsForWorkerDispatch(undefined, 'none'), [...ROUTER_DISPATCH_OPERATIONS]);
});

test('a worker dispatch that names file inputs also needs workspace read, before what the task requires', () => {
  assert.deepEqual(requiredOperationsForWorkerDispatch([], 'files'), [
    'attach', 'submit', 'observe', 'collect', 'workspace_read',
  ]);
  assert.deepEqual(requiredOperationsForWorkerDispatch(['workspace_write'], 'files'), [
    'attach', 'submit', 'observe', 'collect', 'workspace_read', 'workspace_write',
  ]);
});

test('dispatch operations retain explicit task requirements without duplicates', () => {
  assert.deepEqual(requiredOperationsForWorkerDispatch(['workspace_write', 'submit'], 'none'),
    ['attach', 'submit', 'observe', 'collect', 'workspace_write']);
});

const MODES = { chat: 'openai-chat', work: 'openai-codex-work' } as const;
function target(mode: keyof typeof MODES): ResolvedTarget {
  return { targetId: `openai/${mode}/model#provider_default`, surfaceId: `openai/${mode}/model`,
    key: { providerId: 'openai', accountBindingId: 'account', nativeModeId: mode, modelId: 'model', effortId: 'provider_default' } };
}

// Every worker dispatch is held to requiredOperationsForWorkerDispatch at its guard and its send, so a target that
// cannot attach is no option at all: offering it would only spend a planner turn on a refused step.
test('a worker target that cannot attach is not offered for new work', () => {
  const policy = basePolicy();
  policy.providers = { openai: { accounts: { account: { enabled: true, modes: Object.fromEntries(
    Object.keys(MODES).map((mode) => [mode, { enabled: true, models: {
      model: { enabled: true, efforts: { provider_default: true } },
    } }]),
  ) } } } };
  const targets: DerivedTarget[] = (['chat', 'work'] as const).map((mode) => ({ entry: {
    ...target(mode).key, surfaceId: target(mode).surfaceId, effortIds: ['provider_default'],
    operations: everyOperation(() => ({ support: 'supported', evidence: 'policy_assessment' })), planner: true,
    source: 'maintainer_experiment', confidence: 'high', timestamp: AT,
  } }));
  targets[1]!.entry.operations.attach = { support: 'unknown', evidence: 'policy_assessment' };
  const task: TaskRecord = { ...taskAuthority(4), taskId: 'task', workspaceId: 'workspace', goal: 'Draft it',
    instructionRevision: 1, policyRevision: 1, state: 'active', remainingTurnBudget: 4, createdAt: AT, updatedAt: AT,
    planningPreferences: { ...taskAuthority(4).planningPreferences, planner: target('chat').key } };

  const context = buildRoutingEligibilityContext({ task, policy, targets,
    workspace: { workspaceId: 'workspace', rootPath: '/tmp', additionalRootPaths: [], displayName: 'Workspace',
      accountParticipation: Object.values(MODES).map((accountGroupId) => ({ accountBindingId: 'account', accountGroupId })) },
    sessions: [], ownSessionIds: [], conversationHolders: [], resourceRecords: [], now: AT });

  assert.deepEqual(context.eligibleWorkerTargets.map(({ targetId }) => targetId), [target('chat').targetId]);
});
