import assert from 'node:assert/strict';
import test from 'node:test';

import { catalogTargetId, parse } from '@native-ai/shared';

import { TargetEvidence } from '../src/index.ts';

const key = { providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'chat', modelId: 'm', effortId: 'low' };
const offered = { targetId: catalogTargetId('surface:a', 'low'), surfaceId: 'surface:a', key };

test('target evidence is what a routing run recorded, including each unavailable option\'s identity', () => {
  for (const unavailable of [
    [],
    [{ targetId: 't', key, reason: 'its one native conversation is in use by another session', until: null }],
    [{ targetId: 't', key, reason: 'cooling down', until: '2026-10-13T00:00:00.000Z' }],
  ]) {
    const evidence = { offered: [offered], unavailable };
    assert.deepEqual(parse(TargetEvidence, evidence, 'targets'), evidence);
  }
  for (const [evidence, message] of [
    [null, 'targets must be an object'],
    [[], 'targets must be an object'],
    [{ offered: [offered] }, 'targets.unavailable is required'],
    [{ offered: [offered], unavailable: [], extra: 1 }, 'targets.extra is not recognized'],
    [{ offered: [{ ...offered, targetId: 'forged' }], unavailable: [] }, 'targets.offered[0].targetId must be'],
    [{ offered: [], unavailable: [{ targetId: 't', key, reason: ' ', until: null }] }, 'targets.unavailable[0].reason'],
    [{ offered: [], unavailable: [{ targetId: 't', key, reason: 'busy' }] }, 'targets.unavailable[0].until'],
    [{ offered: [], unavailable: [{ targetId: 't', reason: 'busy', until: null }] }, 'targets.unavailable[0].key'],
    [{ offered: [], unavailable: [{ targetId: 't', key: { providerId: 'openai' }, reason: 'busy', until: null }] },
      'targets.unavailable[0].key.accountBindingId'],
  ] as const) {
    assert.throws(() => parse(TargetEvidence, evidence, 'targets'),
      (error: Error) => error.message.startsWith(message), JSON.stringify(evidence));
  }
});
