import { Buffer } from 'node:buffer';
import { parseStrict } from '@native-ai/shared';

/**
 * Chrome's own limits on one native message, by its direction
 * (https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging): a message the host writes to Chrome
 * carries at most 1 MB, and one Chrome sends the host at most 64 MiB. The socket between the host and the app relays
 * the same messages and bounds each as its direction does: the app's request goes on to Chrome, and what the host
 * answers the app is what Chrome sent.
 */
export const NATIVE_MESSAGE_LIMITS = { toChrome: 1024 * 1024, fromChrome: 64 * 1024 * 1024 } as const;
/**
 * The most bytes one send_turn's payload (its text and attached files, as JSON) takes: a host→Chrome message is
 * bounded by Chrome, and the request's envelope keeps the rest.
 */
export const MAX_SEND_TURN_BYTES = NATIVE_MESSAGE_LIMITS.toChrome - 64 * 1024;
export type NativeMessageDirection = keyof typeof NATIVE_MESSAGE_LIMITS;

export class NativeMessageProtocolError extends Error {}

export function encodeNativeMessage(value: unknown, direction: NativeMessageDirection): Buffer {
  const limit = NATIVE_MESSAGE_LIMITS[direction];
  let body: Buffer;
  try {
    body = Buffer.from(JSON.stringify(value), 'utf8');
  } catch {
    throw new NativeMessageProtocolError('native message must be JSON serializable');
  }
  if (body.length > limit) {
    throw new NativeMessageProtocolError(
      `message of ${body.length} bytes exceeds the native-message limit of ${limit}`,
    );
  }
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

/**
 * Reads framed messages from a stream's chunks. Chunks are kept as they arrive and joined only once a whole header or
 * body is there, so a message of many chunks is copied once, not once per chunk.
 */
export class NativeMessageDecoder {
  private chunks: Buffer[] = [];
  private bufferedLength = 0;
  private expectedLength: number | undefined;
  private readonly limit: number;

  constructor(direction: NativeMessageDirection) {
    this.limit = NATIVE_MESSAGE_LIMITS[direction];
  }

  push(chunk: Uint8Array): unknown[] {
    if (chunk.byteLength === 0) return [];
    this.chunks.push(Buffer.from(chunk));
    this.bufferedLength += chunk.byteLength;
    const messages: unknown[] = [];

    while (true) {
      if (this.expectedLength === undefined) {
        if (this.bufferedLength < 4) break;
        this.expectedLength = this.take(4).readUInt32LE(0);
        if (this.expectedLength > this.limit) {
          throw new NativeMessageProtocolError(
            `announced message of ${this.expectedLength} bytes exceeds the native-message limit of ${this.limit}`,
          );
        }
      }

      if (this.bufferedLength < this.expectedLength) break;
      const body = this.take(this.expectedLength);
      this.expectedLength = undefined;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
        messages.push(structuredClone(parseStrict(text)));
      } catch {
        throw new NativeMessageProtocolError('native message body is not valid JSON');
      }
    }
    return messages;
  }

  finish(): void {
    if (this.expectedLength !== undefined || this.bufferedLength > 0) {
      throw new NativeMessageProtocolError('truncated native message at end of input');
    }
  }

  /** The next `length` bytes held, which the caller has checked are there; the rest stay held. */
  private take(length: number): Buffer {
    const held = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.bufferedLength);
    const rest = held.subarray(length);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.bufferedLength -= length;
    return held.subarray(0, length);
  }
}
