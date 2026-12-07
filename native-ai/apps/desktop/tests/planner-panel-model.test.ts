import assert from 'node:assert/strict';
import test from 'node:test';

import type { ReadResults } from '../shared/contracts.ts';
import { plannerPlan } from '../renderer/views/task/planner-panel-model.ts';

type Planning = ReadResults['task']['planning'];
type Frontier = NonNullable<Planning['frontier']>;
type LatestDecision = NonNullable<Planning['latestDecision']>;

const FRONTIER = {
  actions: [], reconsiderWhen: ['attempt_terminal:attempt:one', 'task_stopped'],
} as unknown as Frontier;
const DECISION = {
  kind: 'send', reconsiderWhen: ['instruction_revision_changed'],
} as unknown as LatestDecision;

function planning(fields: Partial<Planning>): Planning {
  return { frontier: undefined, latestDecision: undefined, ...fields } as unknown as Planning;
}

test('the planner panel explains the plan by the executable frontier when one exists', () => {
  assert.deepEqual(plannerPlan(planning({ frontier: FRONTIER })), {
    looksAgain: 'A turn ends or you stop the task.',
    triggers: ['attempt_terminal:attempt:one', 'task_stopped'],
  });
});

test('a present frontier takes precedence over a latest decision, never a superseded one', () => {
  assert.equal(plannerPlan(planning({ frontier: FRONTIER, latestDecision: DECISION })).looksAgain,
    'A turn ends or you stop the task.');
});

test('with no frontier the planner panel explains the latest decision', () => {
  assert.deepEqual(plannerPlan(planning({ latestDecision: DECISION })), {
    looksAgain: 'You change the instructions.', triggers: ['instruction_revision_changed'],
  });
});

test('with neither, the planner panel has nothing to explain, and a trigger it has no words for says nothing', () => {
  assert.deepEqual(plannerPlan(planning({})), { triggers: [] });
  const unknown = { ...DECISION, reconsiderWhen: ['someday:soon'] } as unknown as LatestDecision;
  assert.deepEqual(plannerPlan(planning({ latestDecision: unknown })), { triggers: ['someday:soon'] });
});
