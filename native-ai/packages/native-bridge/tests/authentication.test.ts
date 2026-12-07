import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { parse } from '@native-ai/shared';
import { BridgeProtocolError } from '../src/errors.ts';
import {
  InstallationPrivateKey,
  InstallationPublicKey,
  acceptsChallengeAnswer,
  answerChallenge,
  createInstallationKey,
  installationPublicKey,
  newChallenge,
  validateBridgeHandlerResult,
  type ProviderBinding,
} from '../src/protocol.ts';

const validateInstallationPrivateKey = (raw: unknown) => parse(InstallationPrivateKey, raw, 'key', BridgeProtocolError);
const validateInstallationPublicKey = (raw: unknown) => parse(InstallationPublicKey, raw, 'key', BridgeProtocolError);

const binding: ProviderBinding = {
  surfaceKey: {
    providerId: 'anthropic', accountBindingId: 'account-binding-17', nativeModeId: 'cowork',
    modelId: 'provider_default', effortId: 'provider_default',
  },
  providerOrigin: 'https://claude.ai',
  browserProfileId: 'profile-work',
  accountId: 'account-17',
  conversationLocator: 'https://claude.ai/chat/conversation-42',
  sessionClaim: 'session:2718',
};

const key = createInstallationKey();

test('the installation key answers the challenge it was given, and that answer opens no other connection', () => {
  const challenge = newChallenge();
  const answer = answerChallenge(key.privateKey, challenge);

  assert.equal(acceptsChallengeAnswer(key.publicKey, challenge, answer), true);
  // Each connection gets a fresh challenge, so an answer replayed from another connection is refused.
  assert.equal(acceptsChallengeAnswer(key.publicKey, newChallenge(), answer), false);
});

test('an answer signed by any other key is refused', () => {
  const challenge = newChallenge();
  const other = createInstallationKey();
  assert.equal(acceptsChallengeAnswer(key.publicKey, challenge, answerChallenge(other.privateKey, challenge)), false);
});

test('a malformed answer is refused, never thrown', () => {
  const challenge = newChallenge();
  const answer = answerChallenge(key.privateKey, challenge);
  for (const malformed of ['', 'not base64!', answer.slice(0, -4), `${answer}AA`, 7, null, undefined, { answer }]) {
    assert.equal(acceptsChallengeAnswer(key.publicKey, challenge, malformed), false, JSON.stringify(malformed));
  }
});

const BASE64_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Other base64 spellings Node decodes to the bytes of `encoded`: a padded one unpadded or with its unused bits set, and
 * an unpadded one with stray padding or a stray last digit.
 */
function nonCanonical(encoded: string): string[] {
  const data = encoded.replace(/=+$/, '');
  const padding = encoded.slice(data.length);
  const lastDigit = BASE64_DIGITS.indexOf(data.at(-1)!) | (padding.length === 2 ? 0b1111 : 0b11);
  const spellings = padding
    ? [data, `${data.slice(0, -1)}${BASE64_DIGITS[lastDigit]}${padding}`]
    : [`${encoded}=`, `${encoded}A`];
  for (const spelling of spellings) assert.deepEqual(Buffer.from(spelling, 'base64'), Buffer.from(encoded, 'base64'));
  return spellings;
}

test('a key or an answer in any base64 but its canonical spelling is refused', () => {
  const challenge = newChallenge();
  const answer = answerChallenge(key.privateKey, challenge);
  for (const spelling of nonCanonical(key.publicKey)) {
    assert.throws(() => validateInstallationPublicKey(spelling), BridgeProtocolError, spelling);
    assert.equal(acceptsChallengeAnswer(spelling, challenge, answer), false, spelling);
  }
  for (const spelling of nonCanonical(answer)) {
    assert.equal(acceptsChallengeAnswer(key.publicKey, challenge, spelling), false, spelling);
  }
  for (const spelling of nonCanonical(key.privateKey)) {
    assert.throws(() => validateInstallationPrivateKey(spelling), BridgeProtocolError, spelling);
    assert.throws(() => answerChallenge(spelling, challenge), BridgeProtocolError, spelling);
  }
});

test('every connection gets its own unguessable challenge', () => {
  const challenges = new Set(Array.from({ length: 64 }, newChallenge));
  assert.equal(challenges.size, 64);
  for (const challenge of challenges) assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
});

test('the installation key is one Ed25519 pair whose public half is derived from its private half', () => {
  assert.equal(installationPublicKey(key.privateKey), key.publicKey);
  assert.equal(validateInstallationPrivateKey(key.privateKey), key.privateKey);
  assert.equal(validateInstallationPublicKey(key.publicKey), key.publicKey);
  assert.notEqual(createInstallationKey().privateKey, key.privateKey);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  for (const invalid of ['', 'not-base64', Buffer.from('not DER').toString('base64'), key.privateKey,
    rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), 7]) {
    assert.throws(() => validateInstallationPublicKey(invalid), BridgeProtocolError, JSON.stringify(invalid));
  }
  for (const invalid of ['', 'not-base64', key.publicKey,
    rsa.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), 7]) {
    assert.throws(() => validateInstallationPrivateKey(invalid), BridgeProtocolError, JSON.stringify(invalid));
  }
});

test('bridge handler results carry exactly the fields of their status', () => {
  assert.deepEqual(validateBridgeHandlerResult({ status: 'ok', value: { done: true } }), { status: 'ok', value: { done: true } });
  assert.throws(() => validateBridgeHandlerResult({ status: 'ok', value: 1, detail: 'x' }),
    /bridge handler result\.detail is not recognized/);
  assert.throws(() => validateBridgeHandlerResult({ status: 'unknown', detail: 'x', value: 1 }),
    /bridge handler result\.value is not recognized/);
});

test('an observed session is one exact tab with an optional conversation on the provider origin', () => {
  const session = { browserTargetId: 'tab:7', conversationLocator: 'https://claude.ai/chat/new-1' };
  assert.deepEqual(validateBridgeHandlerResult({ status: 'ok', value: 1, session }, binding.providerOrigin),
    { status: 'ok', value: 1, session });
  assert.deepEqual(validateBridgeHandlerResult({ status: 'ok', value: 1, session: { browserTargetId: 'tab:7' } },
    binding.providerOrigin), { status: 'ok', value: 1, session: { browserTargetId: 'tab:7' } });
  // A conversation URL is as long as the provider makes it.
  const long = { ...session, conversationLocator: `https://claude.ai/chat/${'c'.repeat(5_000)}` };
  assert.deepEqual(validateBridgeHandlerResult({ status: 'ok', value: 1, session: long }, binding.providerOrigin),
    { status: 'ok', value: 1, session: long });
  for (const bad of [
    { browserTargetId: 'window:7' },
    { conversationLocator: session.conversationLocator },
    { ...session, conversationLocator: 'https://evil.example/chat/new-1' },
    { ...session, conversationLocator: 'https://claude.ai/' },
    { ...session, extra: 'x' },
  ]) {
    assert.throws(() => validateBridgeHandlerResult({ status: 'ok', value: 1, session: bad }, binding.providerOrigin));
  }
  assert.throws(() => validateBridgeHandlerResult({ status: 'ok', value: 1, session }), /no expected origin/);
});
