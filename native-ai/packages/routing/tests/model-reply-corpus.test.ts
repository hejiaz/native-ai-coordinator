import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePlannerDecision } from '../src/index.ts';
import { FINISH, ROUTER_REPLIES } from './model-reply-corpus.ts';

test('every router reply in the corpus parses to its decision or is refused with its reason', () => {
  for (const { name, reply, refused } of ROUTER_REPLIES) {
    if (refused) assert.throws(() => parsePlannerDecision(reply), refused, name);
    else assert.deepEqual(parsePlannerDecision(reply), FINISH, name);
  }
});
