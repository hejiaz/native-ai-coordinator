export const BRIDGE_OPERATIONS: readonly [
  'identify',
  'discover',
  'open_session',
  'prepare_turn',
  'send_turn',
  'observe',
  'collect',
  'reopen',
  'release_hold',
  'close_session',
];

export class OutcomeError extends Error {}
export const FAILURE_STAGES: readonly [
  'locate', 'actionable', 'obstructed:auth', 'obstructed:unknown', 'press_no_effect', 'page_mismatch', 'auth',
  'model_gone', 'no_page_answer',
];
export type FailureStage = typeof FAILURE_STAGES[number];
export function isFailureStage(value: unknown): value is FailureStage;
export class StageError extends Error {
  constructor(stage: FailureStage, message: string, options?: ErrorOptions);
  readonly stage: FailureStage;
}
export function stageOfError(error: unknown): FailureStage | undefined;
/**
 * Whether a failed operation sent anything: false where it provably sent nothing, true where a reading found the turn's
 * own message, 'unknown' otherwise.
 */
export type FailureSent = false | true | 'unknown';
export function isFailureSent(value: unknown): value is FailureSent;
export const SESSION_TAB_LOST: string;
export const TURN_NOT_SENT: string;
export const SESSION_BUSY: string;
export const TURN_NOT_COMPLETED: string;
export const TURN_FAILED: string;
export const USAGE_LIMIT_REACHED: string;
export const ANOTHER_ACCOUNT: string;
export const NO_ACCOUNT: string;
export const FIELD_PATTERN: RegExp;
export function validOfferedModelName(name: unknown): name is string;
export function isOfferedModelNames(names: unknown): names is string[];
export function isOfferedModelsByMode(value: unknown): value is Record<string, string[]>;
export function offeredModelId(name: string): string;
export function offeredModelIds(names: Iterable<string>): Map<string, string>;
export const MAX_TEXT_LENGTH: number;
export const MAX_TEXT_START_LENGTH: number;
export const MAX_DETAIL_LENGTH: number;
export function isBridgeField(value: unknown): value is string;
export function isProviderNamedField(value: unknown): value is string;
export function isIdentityText(value: unknown): value is string;
export function isUrlText(value: unknown): value is string;
export function isExactHttpsOrigin(value: unknown): value is string;
export function isConversationOn(value: unknown, providerOrigin: string): value is string;
export function isPageText(value: unknown, max?: number): value is string;
export function isDetail(value: unknown): value is string;
export function asDetail(reason: string): string;
export function outcomeDetail(outcome: string, why: unknown): string;

export const BRIDGE_PAYLOAD_FIELDS: Readonly<Record<
  typeof BRIDGE_OPERATIONS[number],
  readonly string[]
>>;

/** The payload of `operation`, as the extension's service worker checks it (see BridgePayloads in protocol.d.ts). */
/** Refuses, by an Error naming why, attached files a send cannot carry. */
export function validateTurnAttachments(raw: unknown): { name: string; text: string }[];
export const MAX_TURN_ATTACHMENTS: number;
export function validateOperationPayload(
  operation: typeof BRIDGE_OPERATIONS[number], raw: unknown,
): Record<string, unknown>;

export const HOST_RESPONSE_TIMEOUT_MS: number;
export const SEND_DEADLINE_MS: number;

/** The answer to a request no page step made: the worker's, the host's or the client's (see protocol-contract.js). */
export function failedClosed(request: unknown, detail: string, sendMayHaveGone?: boolean): {
  requestId: string; status: 'unknown'; detail: string; stage: 'no_page_answer'; sent: FailureSent;
};
