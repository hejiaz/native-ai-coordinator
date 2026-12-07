import assert from 'node:assert/strict';
import test from 'node:test';

import { createDefaultPolicy, validatePolicy } from '../src/policy.ts';

// The policy has no discussion or approach-streak settings; a policy that names one is rejected as an unknown field.
test('the policy has no discussion settings and no reconsider_after_same_issue', () => {
  const policy = createDefaultPolicy();
  assert.equal('max_deliberation_rounds' in policy.planning_defaults, false);
  assert.equal('max_deliberation_participants' in policy.planning_defaults, false);
  assert.equal('reconsider_after_same_issue' in policy.autonomy, false);
  assert.throws(() => validatePolicy({
    ...policy, planning_defaults: { ...policy.planning_defaults, max_deliberation_rounds: 3 },
  }), /max_deliberation_rounds/);
  assert.throws(() => validatePolicy({ ...policy, autonomy: { ...policy.autonomy, reconsider_after_same_issue: 1 } }),
    /reconsider_after_same_issue/);
});
