import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import { digest, rand128Hex, record, sha256, text, timestamp, v } from '@native-ai/shared';

import {
  PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH, PAIRING_CODE_PATTERN, REMOTE_DEVICE_COOKIE, REMOTE_MAX_DEVICES,
} from '../../shared/contracts/remote.ts';

const DEVICE_ID_PATTERN = /^device-[0-9a-f]{32}$/u;

/** Only a SHA-256 digest of each device secret is persisted; the secret lives in the device cookie. */
export const RemoteDevice = record({
  deviceId: v.pipe(text(), v.regex(DEVICE_ID_PATTERN, 'must be a device id')),
  label: text(64),
  tokenHash: digest(),
  pairedAt: timestamp(),
});
export type RemoteDeviceRecord = v.InferOutput<typeof RemoteDevice>;

export interface RemoteDeviceStore {
  devices(): readonly RemoteDeviceRecord[];
  /** False, storing nothing, when the pairing listener was replaced before the device could be saved. */
  addDevice(record: RemoteDeviceRecord): Promise<boolean>;
  now?(): number;
}

export type PairingOutcome =
  | { status: 'paired'; deviceId: string; cookieValue: string; csrfToken: string }
  | { status: 'invalid' }
  | { status: 'device_limit' }
  | { status: 'rate_limited' };

export interface AuthenticatedDevice {
  deviceId: string;
  csrfToken: string;
}

export interface RemoteDeviceAuthority {
  issuePairingCode(): { pairingCode: string; expiresAt: string };
  cancelPairingCode(): void;
  pair(code: unknown, label: unknown): Promise<PairingOutcome>;
  authenticate(cookieHeader: string | undefined): AuthenticatedDevice | undefined;
}

export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const PAIRING_WINDOW_MS = 60_000;
export const PAIRING_ATTEMPTS_PER_WINDOW = 5;
export const PAIRING_FAILURES_PER_CODE = 5;
const DEVICE_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function isLoopbackAddress(address: string | undefined): boolean {
  return address !== undefined && LOOPBACK_ADDRESSES.has(address);
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(sha256(left), 'hex');
  const b = Buffer.from(sha256(right), 'hex');
  return timingSafeEqual(a, b) && left.length === right.length;
}

/** The CSRF token is bound to one device secret, so it is useless without that device's cookie. */
export function csrfTokenFor(deviceSecret: string): string {
  return createHmac('sha256', deviceSecret).update('native-ai-remote-csrf').digest('base64url');
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  let found: string | undefined;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    if (found !== undefined) return undefined; // An ambiguous duplicate cookie fails closed.
    found = part.slice(separator + 1).trim();
  }
  return found;
}

export function deviceCookieHeader(cookieValue: string): string {
  return `${REMOTE_DEVICE_COOKIE}=${cookieValue}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${180 * 24 * 60 * 60}`;
}

export function createRemoteDeviceAuthority(store: RemoteDeviceStore): RemoteDeviceAuthority {
  const now = store.now ?? Date.now;
  let outstanding: { codeHash: string; expiresAt: number; failures: number } | undefined;
  let attempts: number[] = [];

  const parseDeviceCookie = (cookieHeader: string | undefined): { deviceId: string; secret: string } | undefined => {
    const value = readCookie(cookieHeader, REMOTE_DEVICE_COOKIE);
    if (!value) return undefined;
    const separator = value.indexOf('.');
    const deviceId = value.slice(0, separator);
    const secret = value.slice(separator + 1);
    if (separator < 0 || !DEVICE_ID_PATTERN.test(deviceId) || !DEVICE_SECRET_PATTERN.test(secret)) return undefined;
    return { deviceId, secret };
  };

  return Object.freeze({
    issuePairingCode() {
      let pairingCode = '';
      for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
        pairingCode += PAIRING_CODE_ALPHABET[randomInt(PAIRING_CODE_ALPHABET.length)];
      }
      const expiresAt = now() + PAIRING_CODE_TTL_MS;
      outstanding = { codeHash: sha256(pairingCode), expiresAt, failures: 0 };
      return { pairingCode, expiresAt: new Date(expiresAt).toISOString() };
    },
    cancelPairingCode() { outstanding = undefined; },
    async pair(code: unknown, label: unknown): Promise<PairingOutcome> {
      const at = now();
      attempts = attempts.filter((time) => at - time < PAIRING_WINDOW_MS);
      if (attempts.length >= PAIRING_ATTEMPTS_PER_WINDOW) return { status: 'rate_limited' };
      attempts.push(at);
      const current = outstanding;
      if (!current || at > current.expiresAt) {
        outstanding = undefined;
        return { status: 'invalid' };
      }
      const normalized = typeof code === 'string' ? code.trim().toUpperCase() : '';
      if (!PAIRING_CODE_PATTERN.test(normalized) || !constantTimeEqual(sha256(normalized), current.codeHash)) {
        current.failures += 1;
        if (current.failures >= PAIRING_FAILURES_PER_CODE) outstanding = undefined;
        return { status: 'invalid' };
      }
      // A full device list refuses without spending the code, so it still works once the owner revokes a device.
      if (store.devices().length >= REMOTE_MAX_DEVICES) return { status: 'device_limit' };
      outstanding = undefined;
      const deviceId = `device-${rand128Hex()}`;
      const secret = randomBytes(32).toString('base64url');
      const added = await store.addDevice({
        deviceId,
        label: deviceLabel(label),
        tokenHash: sha256(secret),
        pairedAt: new Date(at).toISOString(),
      });
      if (!added) return { status: 'invalid' };
      return { status: 'paired', deviceId, cookieValue: `${deviceId}.${secret}`, csrfToken: csrfTokenFor(secret) };
    },
    authenticate(cookieHeader: string | undefined): AuthenticatedDevice | undefined {
      const parsed = parseDeviceCookie(cookieHeader);
      if (!parsed) return undefined;
      const record = store.devices().find(({ deviceId }) => deviceId === parsed.deviceId);
      if (!record || !constantTimeEqual(sha256(parsed.secret), record.tokenHash)) return undefined;
      return { deviceId: record.deviceId, csrfToken: csrfTokenFor(parsed.secret) };
    },
  });
}

function deviceLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 64) : '';
  return label || 'Paired device';
}
