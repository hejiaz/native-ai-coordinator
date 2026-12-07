import { int, oneOf, record, text, texts, timestamp, v } from '../schema.ts';
import { ResolvedTarget } from './target.ts';

export const IDENTITY_EVIDENCE = ['native_reported', 'control_observed', 'unknown'] as const;
export type IdentityEvidence = (typeof IDENTITY_EVIDENCE)[number];

/** A session's own lifecycle. Which turn holds it is its turns' to say (the one-active-turn lease on turn records). */
export const NATIVE_SESSION_STATES = ['ready', 'disconnected', 'closed'] as const;
export type NativeSessionState = (typeof NATIVE_SESSION_STATES)[number];
/** What a session is doing as shown: its own lifecycle state, or running while a turn holds its lease. */
export const NATIVE_SESSION_STATUSES = [...NATIVE_SESSION_STATES, 'running'] as const;
export type NativeSessionStatus = (typeof NATIVE_SESSION_STATUSES)[number];

/** The status of `session`, whose lease `activeTurn` holds, if any turn does. */
export function nativeSessionStatus(
  session: { state: NativeSessionState },
  activeTurn: object | undefined,
): NativeSessionStatus {
  return activeTurn ? 'running' : session.state;
}

const nullableText = () => v.nullable(text());

/** What a native surface shows of a session; a value it does not show is null. */
export const SessionIdentity = record({
  observed: record({
    accountAlias: nullableText(), nativeModeId: nullableText(), modelId: nullableText(), effortId: nullableText(),
  }),
  nativeLocator: nullableText(),
  /** The version the native client reported of itself; absent when it reported none. Never an error's text. */
  nativeVersion: v.optional(text()),
  evidence: oneOf(IDENTITY_EVIDENCE),
});
export type SessionIdentity = v.InferOutput<typeof SessionIdentity>;

export const NativeSession = v.pipe(
  record({
    sessionId: text(),
    /** Monotonic control-plane revision. */
    controlRevision: int(1),
    purpose: oneOf(['router', 'worker']),
    /** The one task a router session plans for; each task has its own router chat. */
    routerTaskId: v.optional(text()),
    /** Exact catalog identity; targetId and surfaceId are opaque outside policy/catalog resolution. */
    requested: ResolvedTarget,
    /** The session's one native identity: its conversation URL in a browser, its thread id in an official client. */
    nativeLocator: nullableText(),
    observedAccountAlias: v.optional(nullableText()),
    /** The identity's version, as the latest identification reported it. */
    nativeVersion: v.optional(text()),
    observedModel: nullableText(),
    observedEffort: nullableText(),
    evidence: oneOf(IDENTITY_EVIDENCE),
    /** Native permission mode the latest turn was launched with, as the adapter reported it; absent when unknown. */
    permissionMode: v.optional(text()),
    // A native session binds exactly one workspace and never gains a second, so a session holding one workspace's
    // data cannot be reused for another workspace's task.
    workspaceBindingIds: v.pipe(texts(), v.check((ids) => ids.length === 1, 'must bind exactly one workspace')),
    /** Pins every continuation of this native session to one assignment checkout. */
    worktreeId: v.optional(text()),
    worktreeBaseCommit: v.optional(text()),
    state: oneOf(NATIVE_SESSION_STATES),
    controllerInstanceId: nullableText(),
    updatedAt: timestamp(),
  }),
  v.forward(v.check((session) => session.routerTaskId === undefined || session.purpose === 'router',
    'is named only by a router session'), ['routerTaskId']),
  v.forward(v.check((session) => (session.worktreeId === undefined) === (session.worktreeBaseCommit === undefined),
    'must be present together with worktreeId'), ['worktreeBaseCommit']),
);
export type NativeSessionRecord = v.InferOutput<typeof NativeSession>;

/** A native session can take its next turn only while connected and open, whether or not a turn holds it now. */
export function isNativeSessionUsable(state: NativeSessionStatus): boolean {
  return state === 'ready' || state === 'running';
}
