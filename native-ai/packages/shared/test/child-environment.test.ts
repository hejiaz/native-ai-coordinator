import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { minimalChildEnvironment, shellWord } from '../src/index.ts';

test('minimalChildEnvironment forwards only safe inherited keys and valid explicit entries', () => {
  const result = minimalChildEnvironment(
    { PATH: '/usr/bin', SECRET_TOKEN: 'do-not-forward', HOME: '/home/user' },
    { NATIVE_AI_EXPLICIT: 'allowed' },
  );
  assert.deepEqual(result, {
    PATH: '/usr/bin',
    HOME: '/home/user',
    NATIVE_AI_EXPLICIT: 'allowed',
  });
  // A credential-bearing inherited key outside the allowlist must be dropped.
  assert.equal('SECRET_TOKEN' in result, false);
});

test('minimalChildEnvironment rejects an explicit key that violates the identifier pattern', () => {
  for (const badKey of ['1BAD', 'has-dash', 'has space']) {
    assert.throws(
      () => minimalChildEnvironment({}, { [badKey]: 'value' }),
      /explicit child environment entry is invalid/,
      `expected key "${badKey}" to be rejected`,
    );
  }
});

test('minimalChildEnvironment rejects an explicit entry whose value is undefined', () => {
  assert.throws(
    () => minimalChildEnvironment({}, { VALID_KEY: undefined }),
    /explicit child environment entry is invalid/,
  );
});

test('minimalChildEnvironment rejects an explicit value containing a null byte', () => {
  assert.throws(
    () => minimalChildEnvironment({}, { VALID_KEY: 'safe\0injected' }),
    /explicit child environment entry is invalid/,
  );
});

test('shellWord gives the shell back exactly the value, quoting it only when the shell would change it', () => {
  for (const plain of ['/usr/local/bin/claude', '/opt/a_b-c.d/x@1:2%3+4=5']) assert.equal(shellWord(plain), plain);
  const values = [
    '/Users/o\'n/My Tools/claude', '', ' ', 'a b', '$(id)', '`id`', '$HOME', '~', '*', 'a;b', 'a\nb', '\'\'',
    'back\\slash', '"quoted"', '!history', 'tab\there', '#comment', 'a&b|c>d<e', '{x,y}',
  ];
  for (const value of values) {
    assert.match(shellWord(value), /^'/, JSON.stringify(value));
    const echoed = execFileSync('/bin/sh', ['-c', `printf '%s' ${shellWord(value)}`], { encoding: 'utf8' });
    assert.equal(echoed, value, JSON.stringify(value));
  }
});
