import { map, parse, parseStrict, v } from '@native-ai/shared';

export type StoredRow = Record<string, unknown> & { payload_json: string };

export function parseStoredJson(payloadJson: string): unknown {
  return plainJson(parseStrict(payloadJson));
}

function plainJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plainJson(child)]));
  }
  return value;
}

const PlainObject = map(v.string(), v.unknown());

export const plainObject = (value: unknown, label: string): Record<string, unknown> => parse(PlainObject, value, label);

export function storedObject(payloadJson: string, label: string): Record<string, unknown> {
  return plainObject(parseStoredJson(payloadJson), `persisted ${label} payload`);
}
