import assert from 'node:assert/strict';
import test from 'node:test';

import { resourceWindowKind } from '../src/index.ts';

test('a resource window kind follows its reported duration; an unreported or unusual duration is other', () => {
  assert.equal(resourceWindowKind({ durationMinutes: 300 }), '5h');
  assert.equal(resourceWindowKind({ durationMinutes: 1_440 }), 'daily');
  assert.equal(resourceWindowKind({ durationMinutes: 10_080 }), 'weekly');
  assert.equal(resourceWindowKind({ durationMinutes: 90 }), 'other');
  assert.equal(resourceWindowKind({ durationMinutes: null }), 'other');
  assert.equal(resourceWindowKind({}), 'other');
});
