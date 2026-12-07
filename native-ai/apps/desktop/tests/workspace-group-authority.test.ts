import assert from 'node:assert/strict';
import test from 'node:test';
import type { CoordinatorDatabase } from '@native-ai/coordinator';
import { everyOperation } from '@native-ai/shared';
import { assertWorkspaceBridgeToolAuthority } from '../main/coordinator/workspace-bridge-authority.ts';

test('Chat participation cannot authorize the file bridge through Work on its shared native binding', async () => {
  let accountGroupId = 'openai-chat';
  const database = {
    readWorkspace: async () => ({ workspaceId: 'workspace', rootPath: '/tmp', additionalRootPaths: [], displayName: 'Test',
      accountParticipation: [{ accountBindingId: 'browser', accountGroupId }] }),
    readTargets: async () => [{ entry: { providerId: 'openai', accountBindingId: 'browser', nativeModeId: 'work',
      surfaceId: 'work', modelId: 'model', effortIds: ['provider_default'], liveWorkspace: true,
      operations: everyOperation(() => ({ support: 'supported', evidence: 'policy_assessment' })),
      source: 'maintainer_experiment', confidence: 'high', timestamp: '2026-10-28T00:00:00.000Z' } }],
  } as unknown as CoordinatorDatabase;
  for (const tool of ['workspace_read', 'workspace_write']) {
    await assert.rejects(() => assertWorkspaceBridgeToolAuthority(database, 'workspace', 'browser', tool),
      /participat|taking part|operation/);
  }
  accountGroupId = 'openai-codex-work';
  await assert.doesNotReject(() => assertWorkspaceBridgeToolAuthority(database, 'workspace', 'browser', 'workspace_write'));
});
