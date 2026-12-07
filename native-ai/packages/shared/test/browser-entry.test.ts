import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStrict, sha256 } from '@native-ai/shared';
import * as browserShared from '@native-ai/shared/browser';
import { parse, parseCatalogTargetId, SchemaError, TaskConstraints } from '@native-ai/shared/browser';

test('browser entry exposes schema helpers without the Node utility surface', () => {
  assert.deepEqual(parseCatalogTargetId('surface#high'), {
    surfaceId: 'surface',
    effortId: 'high',
  });
  assert.deepEqual(parse(TaskConstraints, {}, 'constraints'), {});
  assert.throws(() => parse(TaskConstraints, { unknown: true }, 'constraints'), SchemaError);
  assert.equal('sha256' in browserShared, false);
  assert.equal(sha256('node entry'), 'fe511952b21769f53c1ccae4ba0b9c351e2cf0fff3ddb364c7b8ebf20ae650e2');
});

test('reset countdown states the time left, or the timestamp once it is past or unknown', () => {
  const now = '2026-09-20T00:00:00.000Z';
  assert.equal(browserShared.resetCountdown('2026-09-22T04:00:00.000Z', now), 'in 2d 4h');
  assert.equal(browserShared.resetCountdown('2026-09-20T03:30:00.000Z', now), 'in 3h 30m');
  assert.equal(browserShared.resetCountdown('2026-09-20T00:04:01.000Z', now), 'in 5m');
  assert.equal(browserShared.resetCountdown('2026-09-19T23:00:00.000Z', now), 'at 2026-09-19T23:00:00.000Z');
  assert.equal(browserShared.resetCountdown(null, now), 'at unknown');
});

test('the browser entry exports the strict JSON parser of the Node entry', () => {
  assert.equal(browserShared.parseStrict, parseStrict);
  assert.deepEqual({ ...browserShared.parseStrict('{"a":[1]}') as object }, { a: [1] });
  assert.throws(() => browserShared.parseStrict('{"a":1,"a":2}'), browserShared.StrictJsonError);
});
