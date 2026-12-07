import assert from 'node:assert/strict';
import test from 'node:test';

import { jsonObjects } from '../src/index.ts';

const plain = (values: unknown[]) => JSON.parse(JSON.stringify(values));

test('a reply yields each balanced top-level object, in order, among prose, fences and page labels', () => {
  const text = 'Here it is:\n```json\n{"a":"a } in a string"}\n```\njson\nCopy code\n{"b":{"c":[1,"}{\\""]}}\n' +
    'Done, see {sources} above.';
  const objects = jsonObjects(text);
  assert.deepEqual(plain(objects), [{ a: 'a } in a string' }, { b: { c: [1, '}{"'] } }]);
  assert.equal(Object.getPrototypeOf(objects[0]), null, 'each object is strictly parsed');
});

test('a balanced span that is not strict JSON is skipped with everything inside it', () => {
  for (const text of [
    'I will cover {OpenAI, Google} in two parts.',
    '{"entries":[],"entries":[]}',
    '{"trailing":true,}',
    '{"__proto__":{}}',
    'Note {see {"a":1} below}',
  ]) {
    assert.deepEqual(jsonObjects(text), [], text);
  }
  assert.deepEqual(plain(jsonObjects('The {entries} shape:\n{"entries":[]}\nI left out {speed}.')),
    [{ entries: [] }]);
});

test('a brace or a stray quote in prose hides no object after it', () => {
  assert.deepEqual(plain(jsonObjects('Write { to open an object, "like this.\n{"a":"b"} and {"c":2}')),
    [{ a: 'b' }, { c: 2 }]);
  assert.deepEqual(jsonObjects('{"a":'), []);
  assert.deepEqual(plain(jsonObjects('Reply "draft: {"a":1}')), [{ a: 1 }],
    'a quote outside every brace is prose, even on the line of the object');
});

test('an object of any size is yielded', () => {
  const answer = 'é'.repeat(300 * 1024);
  assert.deepEqual(plain(jsonObjects(`{"a":"${answer}"} {"b":1}`)), [{ a: answer }, { b: 1 }]);
});

test('scanning stays linear on a reply full of unclosed braces', () => {
  const started = performance.now();
  assert.deepEqual(plain(jsonObjects(`${'{'.repeat(200_000)}{"a":1}`)), [{ a: 1 }]);
  assert.ok(performance.now() - started < 2_000);
});
