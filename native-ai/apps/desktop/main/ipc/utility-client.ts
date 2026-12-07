import type { UtilityProcess } from 'electron';
import { v } from '@native-ai/shared';
import type {
  AnyCommandEnvelope,
  AnyDesktopEventEnvelope,
  AnyReadEnvelope,
  CommandEnvelope,
  CommandName,
  CommandResults,
  ReadEnvelope,
  ReadName,
  ReadResults,
} from '../../shared/contracts.ts';
import { ANOTHER_BUILD_DATABASE, RuntimeUnavailable } from '../../shared/contracts/runtime.ts';
import { validateEventEnvelope } from '../../shared/schema.ts';
import type {
  DesktopInternalKind,
  DesktopInternalRequest,
  DesktopInternalRequestFor,
  DesktopInternalResults,
  PrivilegedUtilityFacade,
} from '../coordinator/internal-contracts.ts';
import { validateUtilityResponse } from './utility-protocol.ts';

interface UtilityRequest {
  id: number;
  kind: 'command' | 'read' | 'internal';
  value: AnyCommandEnvelope | AnyReadEnvelope | DesktopInternalRequest;
}
interface UtilityEvent { kind: 'event'; value: unknown }

export interface UtilityServiceFacade extends PrivilegedUtilityFacade {
  /** Why the coordinator runtime cannot serve requests (failed bootstrap or exited process), if it cannot. */
  unavailable(): string | undefined;
}

export function createUtilityServiceFacade(child: UtilityProcess): UtilityServiceFacade {
  let nextId = 0;
  let unavailable: string | undefined;
  const pending = new Map<number, {
    kind: UtilityRequest['kind']; operation: string;
    resolve: (value: unknown) => void; reject: (error: Error) => void;
  }>();
  const subscribers = new Set<(event: AnyDesktopEventEnvelope) => void>();
  child.on('message', (untrusted: unknown) => {
    if (isEvent(untrusted)) {
      try {
        const event = validateEventEnvelope(untrusted.value);
        for (const subscriber of subscribers) subscriber(event);
      } catch {
        // Malformed utility events never reach the renderer.
      }
      return;
    }
    if (v.is(RuntimeUnavailable, untrusted)) {
      // Requests already in flight still receive the worker's own failure response.
      const detail = untrusted.detail.slice(0, 512) || 'coordinator runtime is unavailable';
      unavailable ??= untrusted.reason === 'incompatible_database' ? `${ANOTHER_BUILD_DATABASE} ${detail}` : detail;
      return;
    }
    if (!untrusted || typeof untrusted !== 'object' || !Number.isSafeInteger((untrusted as { id?: unknown }).id)) return;
    const id = (untrusted as { id: number }).id;
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    try {
      const response = validateUtilityResponse(untrusted, waiter);
      if (response.ok) waiter.resolve(response.value);
      else waiter.reject(new Error(response.error));
    } catch (error) {
      waiter.reject(error instanceof Error ? error : new Error('malformed coordinator utility response'));
    }
  });
  child.once('exit', () => {
    unavailable = 'coordinator utility process exited';
    for (const waiter of pending.values()) waiter.reject(new Error('coordinator utility process exited'));
    pending.clear();
  });
  const invoke = (kind: UtilityRequest['kind'], value: UtilityRequest['value']): Promise<unknown> => {
    // An exited process silently drops messages, so a request must never be left waiting on it.
    if (unavailable) return Promise.reject(new Error(unavailable));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const operation = kind === 'command'
        ? (value as AnyCommandEnvelope).command
        : kind === 'read'
          ? (value as AnyReadEnvelope).read
          : (value as DesktopInternalRequest).kind;
      pending.set(id, { kind, operation, resolve, reject });
      try {
        child.postMessage({ id, kind, value } satisfies UtilityRequest);
      } catch (error) {
        pending.delete(id);
        reject(error instanceof Error ? error : new Error('coordinator utility request could not be sent'));
      }
    });
  };
  const command = <K extends CommandName>(value: CommandEnvelope<K>): Promise<CommandResults[K]> =>
    invoke('command', value) as Promise<CommandResults[K]>;
  const read = <K extends ReadName>(value: ReadEnvelope<K>): Promise<ReadResults[K]> =>
    invoke('read', value) as Promise<ReadResults[K]>;
  const internal = <K extends DesktopInternalKind>(
    value: DesktopInternalRequestFor<K>,
  ): Promise<DesktopInternalResults[K]> => invoke('internal', value) as Promise<DesktopInternalResults[K]>;
  return {
    command,
    read,
    internal,
    unavailable: () => unavailable,
    subscribe: (listener) => {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
  };
}

/** What the utility posts when its runtime cannot start: a database the coordinator refused carries that reason. */
export function runtimeUnavailable(error: unknown): RuntimeUnavailable {
  const detail = error instanceof Error ? error.message : String(error);
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ERR_INCOMPATIBLE_DATABASE'
    ? { kind: 'runtime_unavailable', detail, reason: 'incompatible_database' }
    : { kind: 'runtime_unavailable', detail };
}

function isEvent(value: unknown): value is UtilityEvent {
  return typeof value === 'object' && value !== null &&
    (value as UtilityEvent).kind === 'event' && Object.hasOwn(value, 'value');
}
