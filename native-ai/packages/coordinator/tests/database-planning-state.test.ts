import { openCoordinatorDatabase, offerTargets, asTargets } from './target-support.ts';
import { targets } from './service-test-support.ts';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { SubscriptionResourceRecord } from '@native-ai/shared';
import { RevisionConflictError } from '../src/index.ts';

test('current schema persists revisioned subscription resources and advances one snapshot generation', async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'native-ai-resource-db-'));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));
  const database = await openCoordinatorDatabase({ userDataDir });
  t.after(() => database.close());
  offerTargets(database, asTargets([{ ...targets()[0]!.entry, providerId: 'openai', accountBindingId: 'account:one',
    nativeModeId: 'coding_agent', surfaceId: 'surface:codex' }]));
  assert.equal(await database.subscriptionResourceRevision(), 0);
  const record: SubscriptionResourceRecord = {
    resourceId: 'resource:openai', providerId: 'openai', accountBindingId: 'account:one',
    quotaScopeId: 'account:one', quotaPoolId: 'openai-codex-work', surfaceIds: ['surface:codex'], revision: 1,
    state: 'fresh', ordinaryUsageAllowed: true,
    planLabel: 'plus', windows: [
      { windowId: 'primary', usedPercent: 42, resetsAt: '2026-09-20T05:00:00.000Z', durationMinutes: 300,
        anchor: { usedPercent: 12, observedAt: '2026-09-19T23:00:00.000Z' } },
      { windowId: 'secondary', usedPercent: null, resetsAt: null, durationMinutes: null },
    ],
    source: 'native_control_protocol', confidence: 'reported', interactionImpact: 'out_of_band',
    observedAt: '2026-09-20T00:00:00.000Z', expiresAt: '2026-09-20T00:05:00.000Z',
  };
  const { surfaceIds: _covered, ...evidence } = record;
  assert.deepEqual(await database.saveSubscriptionResource(evidence, 0), record);
  assert.deepEqual(await database.listSubscriptionResources(), [record]);
  assert.equal(await database.subscriptionResourceRevision(), 1);
  await assert.rejects(() => database.saveSubscriptionResource({ ...evidence, revision: 2 }, 0), RevisionConflictError);
  assert.equal(await database.subscriptionResourceRevision(), 1, 'failed writes cannot advance the snapshot');
  await assert.rejects(() => database.saveSubscriptionResource({ ...evidence, revision: 3 }, 1),
    /subscription resource revision conflict/, 'a write must carry exactly the next revision');
  await database.saveSubscriptionResource({ ...evidence, revision: 2, state: 'stale' }, 1);
  assert.equal(await database.subscriptionResourceRevision(), 2);
  const primary = record.windows[0]!;
  for (const [window, message] of [
    [{ ...primary, durationMinutes: 0 }, /windows\[0\]\.durationMinutes must be an integer of at least 1/],
    [{ ...primary, anchor: { usedPercent: 101, observedAt: primary.anchor!.observedAt } }, /windows\[0\]\.anchor\.usedPercent must be a number from 0 through 100/],
    [{ ...primary, anchor: { usedPercent: 12, observedAt: 'yesterday' } }, /windows\[0\]\.anchor\.observedAt must be a timestamp/],
    [{ ...primary, anchor: { ...primary.anchor!, source: 'guess' } }, /windows\[0\]\.anchor\.source is not recognized/],
  ] as const) {
    await assert.rejects(() => database.saveSubscriptionResource({ ...evidence, revision: 3, windows: [window as SubscriptionResourceRecord['windows'][number]] }, 2), message);
  }
  assert.equal(await database.subscriptionResourceRevision(), 2);
});
