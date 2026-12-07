import assert from 'node:assert/strict';
import test from 'node:test';

import {
  anyText, bool, digest, durableId, exactly, int, jsonSchema, list, map, oneOf, parse, percent, record, SchemaError,
  text, texts, timestamp, v, variant,
} from '../src/schema.ts';

const Job = record({
  jobId: text(),
  state: oneOf(['queued', 'running']),
  attempts: int(1),
  startedAt: v.optional(timestamp()),
  args: v.array(record({ value: text(8) })),
});

test('a shape is its own type and its validation, and a valid value passes unchanged', () => {
  const value = { jobId: 'job-1', state: 'queued', attempts: 1, args: [{ value: '--fast' }] };
  const job: v.InferOutput<typeof Job> = parse(Job, value, 'job');
  assert.deepEqual(job, value);
});

test('each failure names its path in the app\'s wording', () => {
  const valid = { jobId: 'job-1', state: 'queued', attempts: 1, args: [] };
  for (const [change, message] of [
    [{ extra: 1 }, 'job.extra is not recognized'],
    [{ jobId: undefined }, 'job.jobId is required'],
    [{ jobId: ' ' }, 'job.jobId must be a non-empty string'],
    [{ jobId: 'a\0b' }, 'job.jobId must be a non-empty string'],
    [{ state: 'paused' }, 'job.state must be one of: queued, running'],
    [{ attempts: 0 }, 'job.attempts must be an integer of at least 1'],
    [{ attempts: 1.5 }, 'job.attempts must be an integer of at least 1'],
    [{ startedAt: 'yesterday' }, 'job.startedAt must be a timestamp'],
    [{ args: [{ value: 'much too long' }] }, 'job.args[0].value must be a non-empty string of at most 8 characters'],
    [{ args: [{}] }, 'job.args[0].value is required'],
  ] as const) {
    const value = Object.fromEntries(Object.entries({ ...valid, ...change }).filter(([, entry]) => entry !== undefined));
    assert.throws(() => parse(Job, value, 'job'), (error) => error instanceof SchemaError && error.message === message,
      message);
  }
  assert.throws(() => parse(Job, 5, 'job'), { message: 'job must be an object' });
});

test('lists, bounded numbers and variants report in the same wording', () => {
  const Reading = variant('state', [
    record({ state: v.literal('fresh'), used: percent(), ids: texts({ nonEmpty: true, unique: true }) }),
    record({ state: oneOf(['stale', 'unknown']), ids: texts() }),
  ]);
  assert.deepEqual(parse(Reading, { state: 'stale', ids: [] }, 'reading'), { state: 'stale', ids: [] });
  for (const [value, message] of [
    [{ state: 'fresh', used: 101, ids: ['a'] }, 'reading.used must be a number from 0 through 100'],
    [{ state: 'fresh', used: 1, ids: [] }, 'reading.ids must not be empty'],
    [{ state: 'fresh', used: 1, ids: ['a', 'a'] }, 'reading.ids must not repeat a value'],
    [{ state: 'fresh', ids: ['a'] }, 'reading.used is required'],
    [{ state: 'stale', ids: 'a' }, 'reading.ids must be an array'],
    [{ state: 'gone', ids: [] }, 'reading.state must be one of: fresh, stale, unknown'],
    [{ ids: [] }, 'reading.state is required'],
  ] as const) {
    assert.throws(() => parse(Reading, value, 'reading'), { message }, message);
  }
});

test('a record or variant is a plain object, never an array or another object kind', () => {
  const Options = record({ note: v.optional(text()) });
  const Choice = variant('kind', [record({ kind: exactly('a') }), record({ kind: exactly('b'), note: text() })]);
  assert.deepEqual(parse(Options, Object.assign(Object.create(null), { note: 'n' }), 'x'), { note: 'n' });
  assert.deepEqual(parse(Choice, { kind: 'b', note: 'n' }, 'x'), { kind: 'b', note: 'n' });
  for (const value of [[], new Date(0)]) {
    assert.throws(() => parse(Options, value, 'x'), { message: 'x must be an object' });
    assert.throws(() => parse(Choice, value, 'x'), { message: 'x must be an object' });
    assert.throws(() => parse(record({ options: Options }), { options: value }, 'x'),
      { message: 'x.options must be an object' });
  }
});

test('a map is a plain object whose every key and value is checked, and keeps every key it was given', () => {
  const Flags = record({ flags: map(text(), bool()) });
  const inherited = parse(Flags, JSON.parse('{"flags":{"__proto__":true,"constructor":false}}'), 'x').flags;
  assert.deepEqual(Object.entries(inherited), [['__proto__', true], ['constructor', false]]);
  const Nested = map(text(), record({ on: bool() }));
  assert.throws(() => parse(Nested, { a: {} }, 'x'), { message: 'x.a.on is required' });
  assert.throws(() => parse(map(text(), Nested), { a: { 'b c': { on: 1 } } }, 'x'),
    { message: 'x.a["b c"].on must be a boolean' });
  assert.deepEqual(parse(Flags, { flags: { fast: true, 'a.b': false } }, 'x'), { flags: { fast: true, 'a.b': false } });
  for (const [flags, message] of [
    [[], 'x.flags must be an object'],
    [new Date(0), 'x.flags must be an object'],
    [{ fast: 'yes' }, 'x.flags.fast must be a boolean'],
    [{ 'a.b': 1 }, 'x.flags["a.b"] must be a boolean'],
    [{ ' ': true }, 'x.flags[" "] key must be a non-empty string'],
    [JSON.parse('{"__proto__":1}'), 'x.flags.__proto__ must be a boolean'],
    [{ nested: { fast: true } }, 'x.flags.nested must be a boolean'],
  ] as const) {
    assert.throws(() => parse(Flags, { flags }, 'x'), { message }, message);
  }
});
test('a record\'s JSON Schema is derived from the same definition that checks it', () => {
  const Input = record({
    path: text(),
    content: anyText(),
    cursor: v.optional(int(0), 0),
    limit: v.optional(int(1, 200)),
    mode: v.optional(oneOf(['create', 'replace'])),
    args: list(text(), { maxItems: 64 }),
    revision: v.pipe(digest(), v.description('exact revision to publish')),
    flags: record({ fast: bool() }),
  });
  assert.deepEqual(jsonSchema(Input), {
    type: 'object',
    properties: {
      path: { type: 'string' },
      content: { type: 'string' },
      cursor: { type: 'integer', minimum: 0, default: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      mode: { type: 'string', enum: ['create', 'replace'] },
      args: { type: 'array', items: { type: 'string' }, maxItems: 64 },
      revision: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'exact revision to publish' },
      flags: {
        type: 'object', properties: { fast: { type: 'boolean' } }, required: ['fast'], additionalProperties: false,
      },
    },
    required: ['path', 'content', 'args', 'revision', 'flags'],
    additionalProperties: false,
  });
  assert.deepEqual(jsonSchema(record({ note: v.optional(text()) })),
    { type: 'object', properties: { note: { type: 'string' } }, additionalProperties: false });
  assert.throws(() => jsonSchema(map(text(), text())), /no JSON Schema for custom/);
});

test('a durable id is a letter or digit, then letters, digits and ._:- up to 128 in all, and advertises that', () => {
  for (const value of ['a', 'artifact:launch-plan_v2.md', 'x'.repeat(128)]) assert.ok(v.is(durableId(), value), value);
  for (const value of ['', '-a', 'a b', 'a/b', 'x'.repeat(129), 'é']) assert.ok(!v.is(durableId(), value), value);
  assert.throws(() => parse(durableId(), 'x'.repeat(129), 'id'), /^SchemaError: id must be a durable identifier$/);
  assert.deepEqual(jsonSchema(durableId()), { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' });
});

test('a durable id bounded by its caller keeps the alphabet and holds the id to that length', () => {
  for (const max of [64, 200]) {
    assert.ok(v.is(durableId(max), 'x'.repeat(max)), `${max}`);
    for (const value of ['x'.repeat(max + 1), '-a', 'a b']) assert.ok(!v.is(durableId(max), value), value);
  }
  assert.deepEqual(jsonSchema(durableId(64)), { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$' });
});
