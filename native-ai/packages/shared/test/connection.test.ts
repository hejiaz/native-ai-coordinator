import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AccountBinding, AccountObservation, bindingIdOf, listedModels, offeredModels, parse, sha256,
} from '../src/index.ts';

const at = '2026-10-13T00:00:00.000Z';
const browserIdentity =
  { method: 'browser', providerId: 'openai', browserProfileId: 'profile-1', accountId: 'a@b.c' } as const;
const clientIdentity = { method: 'official_client', providerId: 'openai', accountId: 'a@b.c' } as const;
const browser = { ...browserIdentity, bindingId: bindingIdOf(browserIdentity), createdAt: at };
const client = {
  ...clientIdentity, bindingId: bindingIdOf(clientIdentity), createdAt: at,
  executable: { path: '/usr/local/bin/codex', sha256: 'a'.repeat(64) },
};

test('a browser binding id is derived from its provider, browser profile and account', () => {
  assert.equal(bindingIdOf(browserIdentity), `account:${sha256('openai\0profile-1\0a@b.c').slice(0, 32)}`);
  assert.notEqual(bindingIdOf({ ...browserIdentity, browserProfileId: 'profile-2' }), bindingIdOf(browserIdentity));
  assert.notEqual(bindingIdOf({ ...browserIdentity, accountId: 'other' }), bindingIdOf(browserIdentity));
});

test('an official client keeps one binding per provider and reported account, whatever its executable', () => {
  assert.equal(bindingIdOf(clientIdentity), `official_client:${sha256('openai\0a@b.c').slice(0, 32)}`);
  assert.equal(parse(AccountBinding, { ...client, executable: { path: '/opt/codex', sha256: 'b'.repeat(64) } },
    'binding').bindingId, bindingIdOf(clientIdentity));
  assert.notEqual(bindingIdOf({ ...clientIdentity, accountId: 'other' }), bindingIdOf(clientIdentity));
  assert.notEqual(bindingIdOf({ ...clientIdentity, providerId: 'anthropic' }), bindingIdOf(clientIdentity));
  assert.notEqual(bindingIdOf(clientIdentity), bindingIdOf(browserIdentity), 'a client and a browser never share one');
});

test('each binding method carries exactly its own fields', () => {
  assert.deepEqual(parse(AccountBinding, browser, 'binding'), browser);
  assert.deepEqual(parse(AccountBinding, client, 'binding'), client);
  assert.throws(() => parse(AccountBinding, { ...browser, executable: client.executable }, 'binding'),
    { message: 'binding.executable is not recognized' });
  assert.throws(() => parse(AccountBinding, { ...client, browserProfileId: 'profile-1' }, 'binding'),
    { message: 'binding.browserProfileId is not recognized' });
  const { executable: _executable, ...noExecutable } = client;
  assert.throws(() => parse(AccountBinding, noExecutable, 'binding'), { message: 'binding.executable is required' });
  assert.throws(() => parse(AccountBinding, { ...client, executable: { path: 'codex', sha256: 'a'.repeat(64) } },
    'binding'), { message: 'binding.executable.path must be an absolute path' });
  assert.throws(() => parse(AccountBinding, { ...browser, method: 'api' }, 'binding'),
    { message: 'binding.method must be one of: browser, official_client' });
});

test('a binding id that its identity does not derive is refused', () => {
  assert.throws(() => parse(AccountBinding, { ...browser, bindingId: 'account:chosen' }, 'binding'),
    { message: 'binding.bindingId must be the id its identity derives' });
  assert.throws(() => parse(AccountBinding, { ...client, accountId: 'other' }, 'binding'),
    { message: 'binding.bindingId must be the id its identity derives' });
});

test('an observation gives a reason exactly when the account is not signed in', () => {
  const signedIn = {
    bindingId: client.bindingId, observedAt: at, state: 'signed_in', billing: 'subscription',
    models: { coding_agent: [{ model: 'gpt-5.5', efforts: ['low', 'high'] }] },
  };
  assert.deepEqual(parse(AccountObservation, signedIn, 'observation'), signedIn);
  assert.throws(() => parse(AccountObservation, { ...signedIn, reason: 'fine' }, 'observation'),
    { message: 'observation.reason must be present exactly when the account is not signed in' });
  for (const state of ['signed_out', 'unreachable']) {
    assert.equal(parse(AccountObservation, { ...signedIn, state, reason: 'why' }, 'observation').reason, 'why');
    assert.throws(() => parse(AccountObservation, { ...signedIn, state }, 'observation'),
      { message: 'observation.reason must be present exactly when the account is not signed in' });
  }
});

test('an observation names its billing and models by the schema', () => {
  const observation = { bindingId: browser.bindingId, observedAt: at, state: 'signed_in', models: {} };
  assert.deepEqual(parse(AccountObservation, observation, 'observation'), observation);
  assert.throws(() => parse(AccountObservation, { ...observation, billing: 'free' }, 'observation'),
    { message: 'observation.billing must be one of: subscription, api, unknown' });
  assert.throws(() => parse(AccountObservation, { ...observation, models: { chat: [{ model: 'A' }, { model: 'A' }] } },
    'observation'), { message: 'observation.models.chat must not repeat a model' });
  const repeatedEffort = { chat: [{ model: 'A', efforts: ['x', 'x'] }] };
  assert.throws(() => parse(AccountObservation, { ...observation, models: repeatedEffort }, 'observation'),
    { message: 'observation.models.chat[0].efforts must not repeat a value' });
});

test('an observation keeps a mode whose models were not read, saying why, and offers none in it', () => {
  const models = { chat: { unread: 'the model menu did not open' }, work: [{ model: 'GPT-5.6 Sol' }] };
  const observation = { bindingId: browser.bindingId, observedAt: at, state: 'signed_in', models };
  assert.deepEqual(parse(AccountObservation, observation, 'observation').models, models);
  assert.throws(() => parse(AccountObservation, { ...observation, models: { chat: { unread: '' } } }, 'observation'),
    /observation\.models\.chat/);
  assert.deepEqual(offeredModels(models, 'chat'), []);
  assert.deepEqual(offeredModels(models, 'work'), [{ model: 'GPT-5.6 Sol' }]);
  assert.deepEqual(offeredModels(models, 'research'), []);
  assert.deepEqual(['chat', 'work', 'research'].map((mode) => listedModels({ ...models, work: [] }, mode)),
    [undefined, [], undefined], 'an empty list is read; an unread or unanswered mode lists nothing');
});
