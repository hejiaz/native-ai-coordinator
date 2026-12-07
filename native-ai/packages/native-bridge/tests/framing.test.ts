import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  NativeMessageDecoder,
  NativeMessageProtocolError,
  encodeNativeMessage,
} from '../src/framing.ts';

test('native messages use a four-byte little-endian length prefix', () => {
  const frame = encodeNativeMessage({ hello: 'world' }, 'toChrome');

  assert.equal(frame.readUInt32LE(0), frame.length - 4);
  assert.deepEqual(JSON.parse(frame.subarray(4).toString('utf8')), { hello: 'world' });
});

test('decoder accepts fragmented and coalesced native-message frames', () => {
  const first = encodeNativeMessage({ id: 1 }, 'fromChrome');
  const second = encodeNativeMessage({ id: 2 }, 'fromChrome');
  const decoder = new NativeMessageDecoder('fromChrome');

  assert.deepEqual(decoder.push(first.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(Buffer.concat([first.subarray(3), second])), [{ id: 1 }, { id: 2 }]);
  decoder.finish();
});

// Chrome's own limits, direction by direction
// (https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging): a message the host writes to Chrome
// carries at most 1 MB, and one Chrome sends the host at most 64 MiB.
const TO_CHROME = 1024 * 1024;
const FROM_CHROME = 64 * 1024 * 1024;
const announced = (bytes: number) => {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(bytes);
  return header;
};

test('a message written to Chrome is refused past Chrome\'s 1 MB, encoded or announced', () => {
  assert.throws(() => encodeNativeMessage({ value: 'x'.repeat(TO_CHROME) }, 'toChrome'),
    /exceeds the native-message limit/);
  assert.throws(() => new NativeMessageDecoder('toChrome').push(announced(TO_CHROME + 1)),
    NativeMessageProtocolError);
});

test('a message from Chrome is carried up to Chrome\'s 64 MiB, and refused past it before its body is read', () => {
  const large = { value: 'x'.repeat(2 * TO_CHROME) };
  const frame = encodeNativeMessage(large, 'fromChrome');
  assert.deepEqual(new NativeMessageDecoder('fromChrome').push(frame), [large]);
  assert.deepEqual(new NativeMessageDecoder('fromChrome').push(announced(FROM_CHROME)), []);
  assert.throws(() => new NativeMessageDecoder('fromChrome').push(announced(FROM_CHROME + 1)),
    NativeMessageProtocolError);
});

test('decoder reports truncated and malformed JSON frames', () => {
  const truncated = new NativeMessageDecoder('fromChrome');
  truncated.push(Buffer.from([4, 0, 0, 0, 123]));
  assert.throws(() => truncated.finish(), /truncated native message/);

  const malformedBody = Buffer.from('{no');
  const malformed = Buffer.alloc(4 + malformedBody.length);
  malformed.writeUInt32LE(malformedBody.length);
  malformedBody.copy(malformed, 4);
  assert.throws(() => new NativeMessageDecoder('fromChrome').push(malformed), /valid JSON/);
});

test('decoder rejects duplicate JSON keys at the native trust boundary', () => {
  const body = Buffer.from('{"operation":"observe","operation":"cancel"}');
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32LE(body.length);
  body.copy(frame, 4);

  assert.throws(() => new NativeMessageDecoder('fromChrome').push(frame), /valid JSON/);
});

test('decoder rejects lossy invalid UTF-8 before JSON validation', () => {
  const body = Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  assert.throws(() => new NativeMessageDecoder('fromChrome').push(frame), NativeMessageProtocolError);
});
