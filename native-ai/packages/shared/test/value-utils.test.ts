import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canonicalJson, deepFreeze, groupBy, hasExpectedKeys, isRecord, sameStringRecord, sameStringSet, sentence,
} from '../src/index.ts';

test('sentence ends a text with one full stop, keeping an ending it already has', () => {
  assert.deepEqual(['it is out', 'It is out.', 'Is it out?', 'It is out!'].map(sentence),
    ['it is out.', 'It is out.', 'Is it out?', 'It is out!']);
});

test('isRecord accepts only non-null non-array objects', () => {
  assert.equal(isRecord({ value: 1 }), true);
  assert.equal(isRecord(Object.create(null)), true);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord('value'), false);
});

test('sameStringSet ignores order but preserves multiplicity and rejects non-string arrays', () => {
  assert.equal(sameStringSet(['b', 'a'], ['a', 'b']), true);
  assert.equal(sameStringSet(['a', 'a'], ['a']), false);
  assert.equal(sameStringSet(['a', 'b'], ['a', 'a']), false);
  assert.equal(sameStringSet(['a', 1], ['a', '1']), false);
  assert.equal(sameStringSet(null, []), false);
});

test('sameStringRecord compares keys and values independent of insertion order', () => {
  assert.equal(sameStringRecord({ first: '1', second: '2' }, { second: '2', first: '1' }), true);
  assert.equal(sameStringRecord({ first: '1' }, { first: '2' }), false);
  assert.equal(sameStringRecord({ first: '1' }, { first: '1', second: '2' }), false);
});

test('hasExpectedKeys distinguishes allowed and required fields', () => {
  assert.equal(hasExpectedKeys({ required: 1 }, ['required', 'optional'], ['required']), true);
  assert.equal(hasExpectedKeys({ required: 1, optional: 2 }, ['required', 'optional'], ['required']), true);
  assert.equal(hasExpectedKeys({ optional: 2 }, ['required', 'optional'], ['required']), false);
  assert.equal(hasExpectedKeys({ required: 1, extra: 2 }, ['required', 'optional'], ['required']), false);
  assert.equal(hasExpectedKeys({ required: 1 }, ['required']), true);
});

test('canonicalJson sorts object keys recursively while preserving array order', () => {
  assert.equal(
    canonicalJson({ z: [{ b: 2, a: 1 }], a: true }),
    '{"a":true,"z":[{"a":1,"b":2}]}',
  );
});

test('canonicalJson leaves out a property whose value is undefined, as JSON does', () => {
  assert.equal(canonicalJson({ b: undefined, a: [{ d: undefined, c: 1 }] }), '{"a":[{"c":1}]}');
  assert.throws(() => canonicalJson(undefined), /not JSON-serializable/);
});

test('deepFreeze freezes nested values in place and tolerates primitives', () => {
  const value = deepFreeze({ a: { b: [1, { c: 2 }] } });
  assert.ok(Object.isFrozen(value.a.b[1]));
  assert.equal(deepFreeze(3), 3);
});

test('groupBy keeps each key in first-seen order with its values in input order, null included', () => {
  const grouped = groupBy(['b1', 'a1', 'b2', 'x', 'a2'], (value) => value === 'x' ? null : value[0]!);
  assert.deepEqual([...grouped], [['b', ['b1', 'b2']], ['a', ['a1', 'a2']], [null, ['x']]]);
  assert.deepEqual(groupBy([], String), new Map());
});
