import assert from 'node:assert/strict';
import test from 'node:test';

import { DESKTOP_VIEW_IDS } from '../renderer/navigation.ts';

test('desktop navigation exposes every required product view without a duplicate state model', () => {
  assert.deepEqual(DESKTOP_VIEW_IDS, [
    'get_started',
    'task',
    'accounts',
    'planner',
    'general',
    'phone',
    'data',
    'advanced',
  ]);
  assert.equal(new Set(DESKTOP_VIEW_IDS).size, DESKTOP_VIEW_IDS.length);
});
