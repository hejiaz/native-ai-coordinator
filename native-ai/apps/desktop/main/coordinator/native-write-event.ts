import type { EventRecord } from '@native-ai/shared';
import type { NativeWriteRecord } from '@native-ai/workspace';

/**
 * Convert one authenticated native file mutation into an independently deduplicated durable event. It is handled when
 * recorded: the bridge takes a mutation only from a turn that still runs, and that turn's outcome wakes the planner.
 */
export function nativeWriteEvent(taskId: string, record: NativeWriteRecord): EventRecord {
  const identity = `${record.readiness === 'ready' ? 'native-publish' : 'native-write'}:${record.writeId}`;
  return {
    eventId: identity,
    taskId,
    source: 'native',
    correlationId: identity,
    type: record.readiness === 'ready' ? 'native_file_published' : 'native_file_write',
    payload: record,
    receivedAt: record.ts,
    handledAt: record.ts,
  };
}
