import assert from 'node:assert/strict';
import test from 'node:test';

import { createDefaultPolicy, taskPlanningPreferencesFromPolicy } from '@native-ai/policy/policy';

import { isDraftChanged } from '../renderer/views/task/plan-dialog-model.ts';

const base = taskPlanningPreferencesFromPolicy(createDefaultPolicy());

test('isDraftChanged is false when the draft equals the persisted preferences', () => {
  assert.equal(isDraftChanged(base, structuredClone(base)), false);
});

test('isDraftChanged is true when any field of the draft differs from the persisted preferences', () => {
  const numberEdit = structuredClone(base);
  numberEdit.maxConcurrentWorkers = base.maxConcurrentWorkers + 1;
  assert.equal(isDraftChanged(numberEdit, base), true);

  const listEdit = structuredClone(base);
  listEdit.preferredTargetIds = ['target:preferred'];
  assert.equal(isDraftChanged(listEdit, base), true);

  const nestedEdit = structuredClone(base);
  nestedEdit.allowance.reservePercent = base.allowance.reservePercent + 1;
  assert.equal(isDraftChanged(nestedEdit, base), true);
});
