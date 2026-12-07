// Shared planning-decision guard fixtures: two targets, one ready artifact, and a guard-valid parallel frontier.

import type { ArtifactRef, ResolvedTarget } from '@native-ai/shared';

import type { ExecutableAction, RouterInput } from '../src/index.ts';

export const TARGET_A: ResolvedTarget = {
  targetId: 'target:a', surfaceId: 'surface:a',
  key: {
    providerId: 'provider:a', accountBindingId: 'account:a', nativeModeId: 'work',
    modelId: 'model:a', effortId: 'high',
  },
};
export const TARGET_B: ResolvedTarget = {
  targetId: 'target:b', surfaceId: 'surface:b',
  key: {
    providerId: 'provider:b', accountBindingId: 'account:b', nativeModeId: 'cowork',
    modelId: 'model:b', effortId: 'high',
  },
};
/** The ready input artifact's revision. */
export const INPUT_HASH = 'f'.repeat(64);
export const ARTIFACT: ArtifactRef = {
  artifactId: 'artifact:input', workspaceId: 'workspace:one',
  relativePath: 'inputs/brief.md', revisionHash: INPUT_HASH, readiness: 'ready',
  sourceTimestamp: '2026-09-20T00:00:00.000Z', provenance: 'user_supplied', accessMethod: 'live',
};

export function routerInput(): RouterInput {
  return {
    workspaceId: 'workspace:one',
    instructions: [
      { revision: 1, text: 'Produce and independently review a design.' },
      { revision: 6, text: 'Use two independent approaches.' },
    ],
    eligible: [TARGET_A, TARGET_B],
    operationSupportByTarget: {
      'target:a': ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', 'workspace_write', 'workspace_read'],
      'target:b': ['create', 'attach', 'activate_idle_turn', 'submit', 'observe', 'collect', 'workspace_write', 'workspace_read'],
    },
    activeSessions: [
      { sessionId: 'session:a', target: TARGET_A, state: 'ready' },
      { sessionId: 'session:b', target: TARGET_B, state: 'ready' },
    ],
    steps: [],
    outcomeContext: [],
    artifacts: [ARTIFACT],
    capacityNow: { now: '2026-09-20T00:00:00.000Z' },
  };
}

/** Two independent steps, as the harness resolves a send of both. */
export function parallelDecision(): { actions: ExecutableAction[] } {
  return {
    actions: [
      {
        actionId: 'action:a', kind: 'create_assignment', targetId: 'target:a',
        objective: 'Develop the first approach.', artifactIds: ['artifact:input'],
        artifactRevisions: { 'artifact:input': INPUT_HASH },

      },
      {
        actionId: 'action:b', kind: 'create_assignment', targetId: 'target:b',
        objective: 'Develop an independent approach.', artifactIds: ['artifact:input'],
        artifactRevisions: { 'artifact:input': INPUT_HASH },

      },
    ],
  };
}
