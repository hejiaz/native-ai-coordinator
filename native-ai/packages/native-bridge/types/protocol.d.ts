import type { BRIDGE_OPERATIONS } from './protocol-contract.d.ts';

export type BridgeOperation = typeof BRIDGE_OPERATIONS[number];

/**
 * The exact surface of a provider package a request drives. The extension reads its mode, model and effort, which a page
 * shows; the rest of the key is the app's, and the extension ignores it.
 */
export interface BridgeSurfaceKey {
  providerId: string;
  accountBindingId: string;
  nativeModeId: string;
  modelId: string;
  effortId: string;
}

/** The exact target a request drives: one account's surface in one browser profile, across any number of chats. */
export interface BridgeGrant {
  surfaceKey: BridgeSurfaceKey;
  providerOrigin: string;
  browserProfileId: string;
  accountId: string;
}

/**
 * The session half of a binding: the app session's claim, which the extension resolves to the one tab that session
 * owns, and its conversation once the provider mints one. An app never names a tab.
 */
export interface BridgeSession {
  conversationLocator?: string;
  sessionClaim?: string;
}

export type ProviderBinding = BridgeGrant & BridgeSession;

/** What a reading of a turn carries from the app's turn record: where it began, how it begins, and when it was sent. */
interface TurnReading {
  attemptId: string;
  nativeAttemptAnchor: string;
  textStart: string;
  startedAtMs: number;
}

/** Each operation's payload, by the fields BRIDGE_PAYLOAD_FIELDS lists for it. */
export interface BridgePayloads {
  identify: Record<string, never>;
  discover: Record<string, never>;
  /** An open chooses its binding's settings (surfaceKey). */
  open_session: { mode: 'attach' | 'create' };
  prepare_turn: { attemptId: string };
  /**
   * `attachments`: the turn's input files, each the file name the page shows it by and the absolute path of the file
   * the app wrote for it, ending in that name (Chrome drops it from there).
   */
  send_turn: {
    attemptId: string; text: string; nativeAttemptAnchor: string; attachments?: { name: string; path: string }[];
  };
  /**
   * `reload`: the read is of the session's conversation loaded again, which may prove the turn unsent. `acknowledged`:
   * the app's record holds the turn shown sent, so a draft its page shows later never reads it unsent or presses it again.
   */
  observe: TurnReading & { reload?: true; acknowledged?: true };
  collect: TurnReading & { responseId?: string };
  reopen: Record<string, never>;
  release_hold: Record<string, never>;
  close_session: Record<string, never>;
}
export type BridgeOperationPayload = BridgePayloads[BridgeOperation];

type OperatingRequest = {
  [O in Exclude<BridgeOperation, 'identify'>]: {
    requestId: string;
    operation: O;
    binding: ProviderBinding;
    payload: BridgePayloads[O];
    /** The model names the account's latest check read from its model menu in the binding's mode. */
    offeredModelNames?: string[];
  };
}[Exclude<BridgeOperation, 'identify'>];

/**
 * One operation on one exact target, or an identify of whichever account is signed in at one provider origin, as
 * plain data: the extension's service worker checks it once, on arrival (validateBrowserRequest).
 */
export type BridgeRequest = OperatingRequest | {
  requestId: string; operation: 'identify'; binding: { providerOrigin: string }; payload: BridgePayloads['identify'];
};

export function validateRequestId(value: unknown): string;
/** A binding as the extension reads it: of the surface key, only the settings a page shows (SURFACE_KEY_FIELDS). */
export function validateBinding(input: unknown): Readonly<Omit<ProviderBinding, 'surfaceKey'> & {
  surfaceKey: Readonly<Pick<BridgeSurfaceKey, 'nativeModeId' | 'modelId' | 'effortId'>>;
}>;
export function validateOriginBinding(input: unknown): Readonly<{ providerOrigin: string }>;
export function conversationKey(value: string): string;
export function isAt(tab: { url?: string } | undefined, url: string): boolean;
export function originOf(url: unknown): string | undefined;
export function requireRecord(value: unknown, name: string): Record<string, unknown>;
export function rejectUnknownFields(record: object, allowed: ReadonlySet<string>, name: string): void;
