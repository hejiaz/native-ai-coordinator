import assert from 'node:assert/strict';
import test from 'node:test';

import { parse, Task, TaskConstraints, TaskPlanningPreferences } from '../src/index.ts';

const validateTaskPlanningPreferencesContract = (value: unknown) =>
  parse(TaskPlanningPreferences, value, 'preferences');
const validateTaskConstraintsContract = (value: unknown) => parse(TaskConstraints, value, 'constraints');

const preferences = () => ({
  planner: null,
  maxConcurrentWorkers: 2,
  preferredTargetIds: ['surface:preferred#high'],
  excludedTargetIds: [],
  maxNativeTurns: 8,
  allowance: { unknownBehavior: 'allow_with_local_budget', reservePercent: 10 },
});

test('a paused task says why it is paused, and only a paused task carries a pause reason', () => {
  const task = {
    taskId: 'task', workspaceId: 'workspace', controlRevision: 1, goal: 'Goal', instructionRevision: 1,
    policyRevision: 0, state: 'paused', pauseReason: 'you paused it', remainingTurnBudget: 8,
    agentFolder: '.', planningPreferences: preferences(), planningPreferenceRevision: 1,
    createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z',
  };
  const { pauseReason: _, ...running } = { ...task, state: 'active' };
  assert.deepEqual(parse(Task, task, 'task'), task);
  assert.deepEqual(parse(Task, running, 'task'), running);
  assert.throws(() => parse(Task, { ...running, state: 'paused' }, 'task'), /pauseReason/);
  assert.throws(() => parse(Task, { ...task, pauseReason: ' ' }, 'task'), /pauseReason/);
  for (const state of ['active', 'stopped', 'completed']) {
    assert.throws(() => parse(Task, { ...task, state }, 'task'), /pauseReason/, state);
  }
  const ownerPaused = { ...task, ownerPaused: true };
  assert.deepEqual(parse(Task, ownerPaused, 'task'), ownerPaused, 'the owner\'s own Pause is marked with its reason');
  assert.throws(() => parse(Task, { ...running, ownerPaused: true }, 'task'), /ownerPaused/,
    'only a paused task is the owner\'s pause');
  assert.throws(() => parse(Task, { ...task, ownerPaused: false }, 'task'), /ownerPaused/);
});

test('a task is active, paused, stopped or completed: no writer fails a task, so the record holds no failed state', () => {
  const task = {
    taskId: 'task', workspaceId: 'workspace', controlRevision: 1, goal: 'Goal', instructionRevision: 1,
    policyRevision: 0, state: 'completed', remainingTurnBudget: 8,
    agentFolder: '.', planningPreferences: preferences(), planningPreferenceRevision: 1,
    createdAt: '2026-10-14T00:00:00.000Z', updatedAt: '2026-10-14T00:00:00.000Z',
  };
  assert.deepEqual(parse(Task, task, 'task'), task);
  assert.throws(() => parse(Task, { ...task, state: 'failed' }, 'task'), /state/);
});

test('task planning preferences have one bounded exact contract', () => {
  assert.deepEqual(validateTaskPlanningPreferencesContract(preferences()), preferences());
  assert.throws(
    () => validateTaskPlanningPreferencesContract({ ...preferences(), maxConcurrentWorkers: 33 }),
    /maxConcurrentWorkers/,
  );
  assert.throws(
    () => validateTaskPlanningPreferencesContract({
      ...preferences(), preferredTargetIds: ['duplicate', 'duplicate'],
    }),
    /preferredTargetIds/,
  );
  assert.throws(
    () => validateTaskPlanningPreferencesContract({ ...preferences(), unrecognized: true }),
    /unrecognized/,
  );
});

test('a task\'s planner is none or one exact target identity, with no automatic choice', () => {
  const chosen = {
    ...preferences(),
    planner: {
      providerId: 'openai', accountBindingId: 'account:one', nativeModeId: 'chat', modelId: 'gpt', effortId: 'high',
    },
  };
  assert.deepEqual(validateTaskPlanningPreferencesContract(chosen), chosen);
  assert.throws(
    () => validateTaskPlanningPreferencesContract({ ...chosen, planner: { providerId: 'openai' } }),
    /accountBindingId/,
  );
  assert.throws(
    () => validateTaskPlanningPreferencesContract({
      ...chosen, planner: { selection: { mode: 'auto' }, fallback: 'pause_and_report' },
    }),
    /planner/,
  );
});

test('task constraints share bounded arrays and name no data scope', () => {
  const constraints = { requiredOps: ['create', 'submit'], pinProviders: ['openai'], pinSessionIds: ['session:one'] };
  assert.deepEqual(validateTaskConstraintsContract(constraints), constraints);
  assert.throws(
    () => validateTaskConstraintsContract({ requiredOps: ['invented-operation'] }),
    /requiredOps/,
  );
  assert.throws(
    () => validateTaskConstraintsContract({ pinProviders: ['openai', 'openai'] }),
    /pinProviders/,
  );
  assert.throws(
    () => validateTaskConstraintsContract({ requiredDataScopes: [{ scope: 'files' }] }),
    /requiredDataScopes is not recognized/,
  );
});
