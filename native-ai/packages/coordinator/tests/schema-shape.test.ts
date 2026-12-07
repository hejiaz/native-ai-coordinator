import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { createCoordinatorSchema } from '../src/storage/schema.ts';
import { stepDeliveryFingerprint } from '../src/routing/action.ts';

// The schema has no discussion table, and a delivery fingerprint carries only its decision, action and target.
test('the schema has no discussion table and a delivery fingerprint names no return address', () => {
  const database = new DatabaseSync(':memory:');
  createCoordinatorSchema(database);
  const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
    .map(({ name }) => String(name));
  database.close();
  assert.ok(tables.includes('tasks'));
  assert.equal(tables.includes('deliberations'), false);
  const fingerprint = JSON.parse(stepDeliveryFingerprint({ decisionId: 'decision', actionId: 'step-1' }, undefined));
  assert.deepEqual(Object.keys(fingerprint), ['decisionId', 'actionId', 'target']);
});
