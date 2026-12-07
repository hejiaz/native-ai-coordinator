import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { deepFreeze, exactly, isRecord, parse, record, v } from '@native-ai/shared';
import {
  FAILURE_STAGES, MAX_DETAIL_LENGTH, MAX_TEXT_LENGTH, isBridgeField, isConversationOn, isDetail, isFailureSent,
  isFailureStage, isIdentityText, isOfferedModelsByMode, isPageText, isProviderNamedField, isUrlText,
  type FailureSent, type FailureStage,
} from '@native-ai/native-bridge/protocol-contract';
import { BridgeProtocolError } from './errors.ts';

export type {
  BridgeGrant, BridgeOperation, BridgeOperationPayload, BridgeRequest, BridgeSession, BridgeSurfaceKey,
  ProviderBinding,
} from '@native-ai/native-bridge/protocol';
export type JsonPrimitive = null | boolean | number | string;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type BridgeHandlerResult =
  | { status: 'ok'; value: JsonValue; session?: BridgeObservedSession }
  | {
    status: 'unsupported' | 'unknown'; detail: string; stage?: FailureStage; sent?: FailureSent;
    offeredModels?: Record<string, string[]>;
  };

/** The tab an operation ran in and the conversation it observed there (absent on a new-chat page). */
export interface BridgeObservedSession {
  browserTargetId: string;
  conversationLocator?: string;
}

/** The installation's one bridge key: the app keeps the private half; host.json holds only the public half. */
export interface InstallationKeyPair {
  /** PKCS#8 DER, base64. */
  privateKey: string;
  /** SPKI DER, base64. */
  publicKey: string;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** What an answer signs: the connection's challenge, under a label no other signature of this key uses. */
const signedChallenge = (challenge: string) => Buffer.from(`native-ai-coordinator bridge connection\0${challenge}`);

/** A schema for one of the protocol contract's field rules, the same predicate the extension applies. */
const contractRule = (holds: (value: unknown) => boolean, message: string) =>
  () => v.pipe(v.string(message), v.check((value: string) => holds(value), message));
/** A failed answer's stage and sent flag (see checkBridgeFailure), by the protocol contract's own predicates. */
const failureStage = () => v.custom<FailureStage>(isFailureStage, `must be one of: ${FAILURE_STAGES.join(', ')}`);
const failureSent = () => v.custom<FailureSent>(isFailureSent, 'must be false, true or unknown');
const offeredModelsByMode = () => v.custom<Record<string, string[]>>(isOfferedModelsByMode,
  'must be, by mode, the distinct names one model menu offered');
export const bridgeField = contractRule(isBridgeField, 'must be 1 to 256 of: letters, digits, and . _ : @ / -');
export const providerNamedField = contractRule(isProviderNamedField, 'must be letters, digits, and . _ : @ / -');
export const identityText = contractRule(isIdentityText, 'must be one trimmed line');
export const urlText = contractRule(isUrlText, 'must be one trimmed line');
export const pageText = contractRule(isPageText, `must be 1 to ${MAX_TEXT_LENGTH} characters`);
export const detailText = contractRule(isDetail, `must be 1 to ${MAX_DETAIL_LENGTH} characters`);
const ON_ORIGIN = 'must be an exact path on the provider origin';

const ObservedSession = record({
  browserTargetId: v.pipe(bridgeField(), v.check((value) => /^tab:(0|[1-9][0-9]*)$/.test(value) &&
    Number.isSafeInteger(Number(value.slice(4))), 'must name an explicit tab target')),
  conversationLocator: v.optional(urlText()),
});

const isJson = (value: unknown): value is JsonValue =>
  value === null || typeof value === 'string' || typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  (Array.isArray(value) ? value.every(isJson) : isRecord(value) && Object.values(value).every(isJson));
const json = () => v.custom<JsonValue>(isJson, 'must contain only JSON values');

const HandlerResult = v.variant('status', [
  record({ status: exactly('ok'), value: json(), session: v.optional(v.unknown()) }),
  record({
    status: v.picklist(['unsupported', 'unknown'], 'must be one of: ok, unsupported, unknown'), detail: detailText(),
    stage: v.optional(failureStage()), sent: v.optional(failureSent()),
    offeredModels: v.optional(offeredModelsByMode()),
  }),
], 'must be an object');

const base64Key = (type: 'pkcs8' | 'spki') => v.pipe(
  v.string('must be a base64 Ed25519 key'),
  v.check((value) => ed25519Key(value, type) !== undefined, 'must be a base64 Ed25519 key'),
);
/** The installation key's private half, as the app keeps it in its protected credential store. */
export const InstallationPrivateKey = base64Key('pkcs8');
/** The installation key's public half, as host.json holds it. */
export const InstallationPublicKey = base64Key('spki');

export function createInstallationKey(): InstallationKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

export function installationPublicKey(privateKey: string): string {
  return createPublicKey(privateKeyObject(privateKey)).export({ format: 'der', type: 'spki' }).toString('base64');
}

/** A fresh challenge for one connection: 256 random bits, so no answer to an earlier one can be reused. */
export function newChallenge(): string {
  return randomBytes(32).toString('base64url');
}

export function answerChallenge(privateKey: string, challenge: string): string {
  return sign(null, signedChallenge(challenge), privateKeyObject(privateKey)).toString('base64');
}

/** Whether `answer` is the installation key's signature of exactly this connection's challenge. */
export function acceptsChallengeAnswer(publicKey: string, challenge: string, answer: unknown): boolean {
  const key = ed25519Key(publicKey, 'spki');
  const signature = base64Bytes(answer);
  if (key === undefined || signature === undefined) return false;
  return verify(null, signedChallenge(challenge), key, signature);
}

export function validateObservedSession(raw: unknown, providerOrigin: string): BridgeObservedSession {
  const session = parse(ObservedSession, raw, 'observed session', BridgeProtocolError);
  if (session.conversationLocator !== undefined && !isConversationOn(session.conversationLocator, providerOrigin)) {
    throw new BridgeProtocolError(`observed session.conversationLocator ${ON_ORIGIN}`);
  }
  return deepFreeze(session);
}

export function validateBridgeHandlerResult(raw: unknown, providerOrigin?: string): BridgeHandlerResult {
  const result = parse(HandlerResult, raw, 'bridge handler result', BridgeProtocolError);
  if (result.status !== 'ok') return result;
  const { session, ...ok } = result;
  if (session === undefined) return ok;
  if (providerOrigin === undefined) throw new BridgeProtocolError('bridge handler session has no expected origin');
  return { ...ok, session: validateObservedSession(session, providerOrigin) };
}

function privateKeyObject(encoded: string) {
  const key = ed25519Key(encoded, 'pkcs8');
  if (key === undefined) throw new BridgeProtocolError('installation private key must be a base64 Ed25519 key');
  return key;
}

/** The Ed25519 key `encoded` names in DER of `type`, or undefined for anything else. */
function ed25519Key(encoded: unknown, type: 'pkcs8' | 'spki') {
  const bytes = base64Bytes(encoded);
  if (bytes === undefined) return undefined;
  try {
    const key = type === 'pkcs8'
      ? createPrivateKey({ key: bytes, format: 'der', type })
      : createPublicKey({ key: bytes, format: 'der', type });
    return key.asymmetricKeyType === 'ed25519' ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The bytes `encoded` names in canonical base64, or undefined for anything else. */
function base64Bytes(encoded: unknown): Buffer | undefined {
  if (typeof encoded !== 'string' || !BASE64.test(encoded)) return undefined;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.toString('base64') === encoded ? bytes : undefined;
}
