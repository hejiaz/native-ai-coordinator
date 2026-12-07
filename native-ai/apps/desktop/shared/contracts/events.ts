import { oneOf, record, v } from '@native-ai/shared/browser';

import { durableId, withIds, type Revision } from './fields.ts';

// Events are content-free wake-ups: each carries only the scope/identity a renderer needs to
// target its authoritative read. No status enum or duplicate revision travels on an event —
// the truth always comes from the read the event provokes, never from the event payload itself.
export const EVENT_PAYLOADS = {
  state_changed: record({
    scope: oneOf(['bootstrap', 'task', 'files', 'sessions', 'policy']),
    entityId: v.optional(durableId()),
  }),
  job_changed: withIds('jobId'),
  /**
   * Main's account detection began to read the browser pages, or ended a pass; its cursor is the detection's revision,
   * not the coordinator's.
   */
  detection_changed: record({}),
};

export type DesktopEventPayloads = { [K in keyof typeof EVENT_PAYLOADS]: v.InferOutput<(typeof EVENT_PAYLOADS)[K]> };

export type DesktopEventName = keyof DesktopEventPayloads;

export type DesktopEventEnvelope<K extends DesktopEventName = DesktopEventName> = K extends DesktopEventName ? {
  event: K;
  cursor: Revision;
  payload: DesktopEventPayloads[K];
} : never;

export type AnyDesktopEventEnvelope = {
  [K in DesktopEventName]: DesktopEventEnvelope<K>
}[DesktopEventName];
