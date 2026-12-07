import { exactly, int, oneOf, parse, record, text, v, variant } from '@native-ai/shared';
import { COMMAND_RESULTS } from '../../shared/contracts/commands.ts';
import { READ_RESULTS } from '../../shared/contracts/reads.ts';
import { MAX_IPC_MESSAGE_BYTES, validateCommandEnvelope, validateReadEnvelope } from '../../shared/schema.ts';
import {
  assertUtilityCommand,
  assertUtilityRead,
  DesktopInternalRequest,
  INTERNAL_RESULTS,
  type UtilityCommandEnvelope,
  type UtilityReadEnvelope,
} from '../coordinator/internal-contracts.ts';

export type ValidatedUtilityRequest =
  | { id: number; kind: 'command'; value: UtilityCommandEnvelope }
  | { id: number; kind: 'read'; value: UtilityReadEnvelope }
  | { id: number; kind: 'internal'; value: DesktopInternalRequest };

const UtilityRequest = record({ id: int(1), kind: oneOf(['command', 'read', 'internal']), value: v.unknown() });
const UtilityResponse = variant('ok', [
  record({ id: int(1), ok: exactly(true), value: v.unknown() }),
  record({ id: int(1), ok: exactly(false), error: text() }),
]);

export function validateUtilityRequest(value: unknown): ValidatedUtilityRequest {
  assertStructured(value, 'utility request', { maxBytes: MAX_IPC_MESSAGE_BYTES, name: 'IPC message' });
  const { id, kind, value: payload } = parse(UtilityRequest, value, 'utility request');
  if (kind === 'command') {
    const command = validateCommandEnvelope(payload);
    assertUtilityCommand(command);
    return { id, kind, value: command };
  }
  if (kind === 'read') {
    const read = validateReadEnvelope(payload);
    assertUtilityRead(read);
    return { id, kind, value: read };
  }
  return { id, kind, value: parse(DesktopInternalRequest, payload, 'internal request') };
}

export function validateUtilityResponse(
  value: unknown,
  expected: { kind: ValidatedUtilityRequest['kind']; operation: string },
): { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string } {
  // A coordinator reply carries what providers returned (a task read holds every reply whole), so its size is not
  // bounded here.
  assertStructured(value, 'utility response');
  const response = parse(UtilityResponse, value, 'utility response');
  if (!response.ok) return response;
  const schemas: Record<string, v.GenericSchema> = expected.kind === 'internal' ? INTERNAL_RESULTS
    : expected.kind === 'command' ? COMMAND_RESULTS : READ_RESULTS;
  const schema = Object.hasOwn(schemas, expected.operation) ? schemas[expected.operation] : undefined;
  if (!schema) throw new TypeError('utility response operation is unknown');
  return { ...response, value: parse(schema, response.value, `${expected.operation} result`) };
}

function assertStructured(value: unknown, label: string, limit?: { maxBytes: number; name: string }): void {
  let encoded: string | undefined;
  try { encoded = JSON.stringify(value); } catch { throw new TypeError(`${label} must be serializable`); }
  if (encoded === undefined) throw new TypeError(`${label} must be serializable`);
  if (limit && Buffer.byteLength(encoded, 'utf8') > limit.maxBytes) {
    throw new TypeError(`${label} exceeds the ${limit.name} limit`);
  }
  const visit = (item: unknown, depth: number): void => {
    if (depth > 32) throw new TypeError(`${label} is too deeply nested`);
    if (item === null || ['string', 'number', 'boolean'].includes(typeof item)) return;
    if (Array.isArray(item)) { for (const child of item) visit(child, depth + 1); return; }
    if (typeof item !== 'object') throw new TypeError(`${label} contains a non-JSON value`);
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${label} must contain plain objects`);
    for (const child of Object.values(item as Record<string, unknown>)) visit(child, depth + 1);
  };
  visit(value, 0);
}