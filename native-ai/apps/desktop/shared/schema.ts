import { exactly, parse, record, SchemaError, v } from '@native-ai/shared/browser';

import type { AnyCommandEnvelope, AnyDesktopEventEnvelope, AnyReadEnvelope } from './contracts.ts';
import { COMMAND_PAYLOADS } from './contracts/commands.ts';
import { EVENT_PAYLOADS } from './contracts/events.ts';
import { durableId, revision } from './contracts/fields.ts';
import { READ_PARAMS } from './contracts/reads.ts';

export const MAX_IPC_MESSAGE_BYTES = 256 * 1024;
const UTF8_ENCODER = new TextEncoder();

type Envelopes = ReadonlyMap<string, v.GenericSchema>;

/** One exact envelope schema per name, so the payload is checked against that name's own schema. */
function envelopes(
  payloads: Record<string, v.GenericSchema>,
  envelope: (name: string, payload: v.GenericSchema) => v.GenericSchema,
): Envelopes {
  return new Map(Object.entries(payloads).map(([name, payload]) => [name, envelope(name, payload)]));
}

const COMMANDS = envelopes(COMMAND_PAYLOADS, (command, payload) => record({
  requestId: durableId(), command: exactly(command), expectedRevision: revision(), payload,
}));
const READS = envelopes(READ_PARAMS, (read, params) => record({ requestId: durableId(), read: exactly(read), params }));
const EVENTS = envelopes(EVENT_PAYLOADS, (event, payload) => record({
  event: exactly(event), cursor: revision(), payload,
}));

function parseEnvelope(value: unknown, kind: 'command' | 'read' | 'event', schemas: Envelopes): unknown {
  assertMessageSize(value);
  const name = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[kind] : undefined;
  const schema = typeof name === 'string' ? schemas.get(name) : undefined;
  if (!schema) throw new SchemaError(`unsupported ${kind}: ${String(name)}`, `${kind}.${kind}`);
  return parse(schema, value, kind);
}

export function validateCommandEnvelope(value: unknown): AnyCommandEnvelope {
  return parseEnvelope(value, 'command', COMMANDS) as AnyCommandEnvelope;
}

export function validateReadEnvelope(value: unknown): AnyReadEnvelope {
  return parseEnvelope(value, 'read', READS) as AnyReadEnvelope;
}

export function validateEventEnvelope(value: unknown): AnyDesktopEventEnvelope {
  return parseEnvelope(value, 'event', EVENTS) as AnyDesktopEventEnvelope;
}

function assertMessageSize(value: unknown): void {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new SchemaError('IPC message must be JSON-serializable', 'message');
  }
  if (json === undefined) throw new SchemaError('IPC message must be a JSON value', 'message');
  if (UTF8_ENCODER.encode(json).byteLength > MAX_IPC_MESSAGE_BYTES) {
    throw new SchemaError(`IPC message exceeds ${MAX_IPC_MESSAGE_BYTES} byte limit`, 'message');
  }
}
