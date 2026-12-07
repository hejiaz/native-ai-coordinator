const REDACTION_MARKER = '[REDACTED]';

export interface LogSnapshot {
  value: string;
  truncated: boolean;
  changed: boolean;
}

/** Incrementally redacts exact sensitive values in decoded output before applying the durable UTF-8 byte bound. */
export class BoundedRedactedLog {
  private readonly maxBytes: number;
  private readonly sensitiveValues: readonly string[];
  private pending = '';
  private value = '';
  private valueBytes = 0;
  private truncated = false;
  private ended = false;

  constructor(maxBytes: number, sensitiveValues: readonly string[]) {
    this.maxBytes = maxBytes;
    this.sensitiveValues = [...new Set(sensitiveValues)].sort((left, right) => right.length - left.length);
  }

  write(text: string): LogSnapshot {
    if (this.ended) throw new Error('cannot append to a finished log');
    this.pending += text;
    return this.drain(false);
  }

  finish(): LogSnapshot {
    if (!this.ended) {
      this.ended = true;
      return this.drain(true);
    }
    return { value: this.value, truncated: this.truncated, changed: false };
  }

  private drain(final: boolean): LogSnapshot {
    const { safe, pending } = redactAvailable(this.pending, this.sensitiveValues, final);
    this.pending = pending;
    const previousValue = this.value;
    const previousTruncated = this.truncated;
    const remaining = Math.max(0, this.maxBytes - this.valueBytes);
    const appended = utf8Prefix(safe, remaining);
    this.value += appended;
    this.valueBytes += Buffer.byteLength(appended, 'utf8');
    if (Buffer.byteLength(safe, 'utf8') > Buffer.byteLength(appended, 'utf8')) this.truncated = true;
    return {
      value: this.value,
      truncated: this.truncated,
      changed: this.value !== previousValue || this.truncated !== previousTruncated,
    };
  }
}

function redactAvailable(
  input: string,
  sensitiveValues: readonly string[],
  final: boolean,
): { safe: string; pending: string } {
  if (sensitiveValues.length === 0) return { safe: input, pending: '' };
  let safe = '';
  let offset = 0;
  while (offset < input.length) {
    const remaining = input.slice(offset);
    if (!final && sensitiveValues.some((value) => value.length > remaining.length && value.startsWith(remaining))) {
      return { safe, pending: remaining };
    }
    const match = sensitiveValues.find((value) => input.startsWith(value, offset));
    if (match !== undefined) {
      safe += REDACTION_MARKER;
      offset += match.length;
      continue;
    }
    const codePoint = input.codePointAt(offset);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    safe += character;
    offset += character.length;
  }
  return { safe, pending: '' };
}

function utf8Prefix(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}
