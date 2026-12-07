import type { FailureSent, FailureStage } from './protocol-contract.d.ts';

interface ObservedSettings {
  observedNativeModeId: string | null;
  observedModelId: string | null;
  observedEffortId: string | null;
}

/** A page as its page check read it: a new-chat page names no conversation. */
export interface PageIdentity extends ObservedSettings {
  providerOrigin: string;
  accountId: string;
  conversationLocator: string | null;
}

/**
 * The models an account read found, by the mode the page showed: the names its model menu offered, or why that menu
 * was not read, so a reader keeps what it knew of that mode.
 */
export type ModelsByMode = Record<string, string[] | { unread: string }>;

export interface AccountRead {
  accountId: string;
  models: ModelsByMode;
}

/** No account: the page shows it is signed out, and why. */
export interface SignedOutRead {
  accountId: null;
  reason: string;
}

/** The fields of each bridge operation's value that the app reads; it reads nothing of a value typed unknown. */
export interface BridgeResults {
  identify: { browserProfileId: string } & (AccountRead | SignedOutRead);
  discover: PageIdentity;
  prepare_turn: { nativeAttemptAnchor: string };
  /** `seen`: the page shows the turn taken (a keyed unit or a reply after its anchor) without its message. */
  observe: {
    state: 'sending' | 'running' | 'completed' | 'unknown'; responseId?: string; detail?: string; seen?: true;
  };
  collect: { text: string; exportedFile?: string; incomplete?: true };
  open_session: unknown;
  reopen: unknown;
  /** `seen`: the page showed the turn's own message before the submit answered. */
  send_turn: { seen?: true };
  release_hold: unknown;
  close_session: unknown;
}

export function checkBridgeResult<O extends keyof BridgeResults>(
  operation: O, value: unknown, label?: string,
): BridgeResults[O];

/** Where a failed answer stopped and whether it sent anything, the one field the app reads a failure by. */
export interface BridgeFailure {
  stage: FailureStage;
  sent: FailureSent;
  /** What a `model_gone` menu offered instead: the names it listed, by each mode they are offered in. */
  offeredModels?: Record<string, string[]>;
}

export function checkBridgeFailure(answer: unknown): BridgeFailure | undefined;
