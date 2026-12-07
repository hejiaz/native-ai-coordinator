import assert from 'node:assert/strict';
import test from 'node:test';

import type { ResolvedTarget } from '@native-ai/shared';
import { selectRouterTarget } from '../src/routing/planner-target.ts';

const target = (id: string): ResolvedTarget => ({
  targetId: `surface:${id}#high`, surfaceId: `surface:${id}`,
  key: {
    providerId: `provider:${id}`, accountBindingId: `account:${id}`, nativeModeId: 'chat', modelId: 'model',
    effortId: 'high',
  },
});
const exhausted = (unavailable: ResolvedTarget) => [{ targetId: unavailable.targetId }];

test('the router target is the current chat target while it has usage, else the first that has it', () => {
  const [first, current] = ['a-first', 'b-current'].map(target) as [ResolvedTarget, ResolvedTarget];
  const eligible = [first, current];

  assert.equal(selectRouterTarget(eligible, [], current.targetId)?.targetId, current.targetId,
    'the current chat stays while it has usage, so it keeps its context');
  assert.equal(selectRouterTarget(eligible, [], null)?.targetId, first.targetId);
  assert.equal(selectRouterTarget(eligible, exhausted(current), current.targetId)?.targetId, first.targetId,
    'a current chat without usage gives way to the first target that has it');
  assert.equal(selectRouterTarget([current], exhausted(current), null), undefined,
    'no router has usage, so none is picked');
});
