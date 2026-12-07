import assert from 'node:assert/strict';
import test from 'node:test';

import type { ArtifactRef } from '@native-ai/shared';

import { routingConstraintSummaries } from '../src/routing/input-constraints.ts';

// The planner names a file by its path; an artifact id names it nowhere else in the brief.
test('router constraint summaries name each required operation, pin and required file by its path, and no data scope',
  () => {
    const brief: ArtifactRef = {
      artifactId: 'artifact:user:brief', workspaceId: 'workspace:one', relativePath: 'brief.md',
      revisionHash: 'a'.repeat(64), readiness: 'ready', provenance: 'user_supplied', accessMethod: 'controller',
      sourceTimestamp: '2026-09-20T00:00:00.000Z',
    };
    assert.deepEqual(routingConstraintSummaries({
      requiredOps: ['workspace_write'], pinProviders: ['openai'], pinSessionIds: ['session:one'],
      requiredArtifactIds: [brief.artifactId],
    }, [brief], []), ['required operation: workspace_write', 'pinned provider: openai', 'pinned exact session: session:one',
      'required file: brief.md']);
  });

// The brief names a session by the step it ran, so a constraint naming one does too: a pinned session that ran the
// task's steps and a replaced one by the latest, and a session pinned from outside the task, which ran none, by its id.
test('router constraint summaries name a pinned or excluded session as the brief names it', () => {
  const ran = (label: string, sessionId: string) => ({ label, assignmentId: `assignment:${label}`, sessionId, artifactIds: [] });
  assert.deepEqual(routingConstraintSummaries({
    pinSessionIds: ['session:one', 'session:outside'], excludeSessionIds: ['session:two'],
  }, [], [ran('step-1', 'session:one'), ran('step-2', 'session:two'), ran('step-3', 'session:one')]), [
    'pinned exact session: step-3', 'pinned exact session: session:outside', 'excluded replaced session: step-2',
  ]);
});
