import { isNativeSessionUsable } from '@native-ai/shared/browser';

import type { DesktopAppState } from './controller.ts';

type Session = NonNullable<DesktopAppState['task']>['sessions'][number];

export interface SessionActionAvailability {
  ask: boolean;
  queue: boolean;
  replace: boolean;
  revalidate: boolean;
  detach: boolean;
  cancel: boolean;
}

/**
 * Intrinsic availability of each exact-session action, independent of the global `busy` flag.
 * The view disables a button when `busy || !availability.<action>`; keeping the intrinsic
 * predicate here lets it be pinned without a React harness. Ask/queue/replace require a
 * non-empty continuation; Ask and queue each make a next turn, so they also need a target that takes one; replace
 * additionally requires at least one collected artifact so a checkpoint can be formed.
 */
export function sessionActionAvailability(session: Session, continuation: string): SessionActionAvailability {
  const hasText = continuation.trim().length > 0;
  const hasArtifacts = session.assignments.some(({ artifacts }) => artifacts.length > 0);
  const nextTurn = session.nextTurnSupport === 'supported';
  return {
    ask: nextTurn && session.status === 'ready' && hasText,
    queue: nextTurn && isNativeSessionUsable(session.status) && hasText,
    replace: session.replacementSupported && hasText && hasArtifacts,
    revalidate: session.revalidateSupport === 'supported',
    // Detach is offered where the store would close the session: none holding a turn (which is cancelled instead) or
    // with work queued for it.
    detach: session.status !== 'closed' && !session.detachRefusal,
    cancel: Boolean(session.currentTurnId),
  };
}

/**
 * How a seat's message box sends: a question to a ready session, else queued for the next turn of one mid-turn;
 * nothing for a session that can take neither, as one whose target takes no next turn.
 */
export function messageMode(session: Session): 'ask' | 'queue' | undefined {
  const can = sessionActionAvailability(session, 'message');
  return can.ask ? 'ask' : can.queue ? 'queue' : undefined;
}

/** Exact artifact IDs, in assignment order, that a replacement checkpoint would carry forward. */
export function replacementArtifactIds(session: Session): string[] {
  return session.assignments.flatMap(({ artifacts }) => artifacts.map(({ artifactId }) => artifactId));
}

/**
 * Read-only exact identity as JSON, for copying out of the app: one snake_case key per identity value, in fixed order.
 * Unobserved values stay null; the app build is the native client version the session observed, when it reported one.
 */
export function exactIdentityJson(session: Session): string | undefined {
  const exact = session.exactIdentity;
  if (!exact) return undefined;
  const { identity } = session;
  return JSON.stringify({
    provider: identity.providerId,
    surface: identity.nativeModeId,
    account_binding_id: identity.accountBindingId,
    profile_id: exact.profileId,
    session_id: session.sessionId,
    conversation_id: exact.conversationId,
    target_id: identity.targetId,
    transport: exact.transport,
    app_build: session.nativeVersion ?? null,
    controller_instance_id: exact.controllerInstanceId,
  }, null, 2);
}
