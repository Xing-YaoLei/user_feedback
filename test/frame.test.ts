import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 as zlibCrc32 } from 'node:zlib';

import { ProtocolError } from '../src/errors.ts';
import {
  FRAME_CHECKSUM_LENGTH,
  FRAME_HEADER_LENGTH,
  FrameDecoder,
  FrameEncodeError,
  FrameFormat,
  FrameType,
  MAX_PAYLOAD_LENGTH,
  crc32,
  decodeFrameHeader,
  decodeFrames,
  encodeDataFrame,
  encodeEndFrame,
  encodeFormatSwitchFrame,
  encodeFrame,
  encodeFrameHeader,
  isFormatSwitchFrame,
} from '../src/frame.ts';

test('legacy encoding is unchanged and round-trips', () => {
  const frame = encodeFrame({
    type: FrameType.DATA,
    streamId: 7,
    payload: Uint8Array.of(1, 2, 3),
  });
  assert.equal(frame.byteLength, FRAME_HEADER_LENGTH + 3);
  const decoded = decodeFrames(frame);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].type, FrameType.DATA);
  assert.equal(decoded[0].streamId, 7);
  assert.deepEqual(decoded[0].payload, Uint8Array.of(1, 2, 3));
  assert.equal(decoded[0].format, FrameFormat.LEGACY);
});

test('crc32 matches zlib crc32', () => {
  const sample = Uint8Array.from({ length: 64 }, (_, i) => (i * 31 + 7) & 0xff);
  assert.equal(crc32(sample), zlibCrc32(sample));
  assert.equal(crc32(Uint8Array.of(1), Uint8Array.of(2, 3)), zlibCrc32(Uint8Array.of(1, 2, 3)));
});

test('format switch frame is encoded in the legacy format', () => {
  const switchFrame = encodeFormatSwitchFrame();
  assert.equal(switchFrame.byteLength, FRAME_HEADER_LENGTH);
  const header = decodeFrameHeader(switchFrame);
  assert.equal(header.type, FrameType.FORMAT_SWITCH);
  assert.equal(header.streamId, 0);
  assert.equal(header.payloadLength, 0);
  assert.equal(switchFrame.byteLength, FRAME_HEADER_LENGTH, 'must carry no CRC trailer');
  assert.throws(() => encodeFormatSwitchFrame(FrameFormat.CRC32), FrameEncodeError);
});

test('checksummed frame length counts payload only and carries a CRC over header and payload', () => {
  const payload = Uint8Array.of(9, 8, 7, 6, 5);
  const frame = encodeFrame({
    type: FrameType.DATA,
    streamId: 1,
    payload,
    format: FrameFormat.CRC32,
  });
  assert.equal(frame.byteLength, FRAME_HEADER_LENGTH + payload.byteLength + FRAME_CHECKSUM_LENGTH);
  const header = decodeFrameHeader(frame.subarray(0, FRAME_HEADER_LENGTH));
  assert.equal(header.payloadLength, payload.byteLength, 'length field excludes the CRC');
  const body = frame.subarray(0, FRAME_HEADER_LENGTH + payload.byteLength);
  const trailer = new DataView(frame.buffer, frame.byteOffset).getUint32(
    FRAME_HEADER_LENGTH + payload.byteLength,
    false,
  );
  assert.equal(trailer, crc32(body));
});

test('decoder only starts requiring checksums after a complete valid switch frame', () => {
  const switchFrame = encodeFormatSwitchFrame();
  const decoder = new FrameDecoder();
  assert.equal(decoder.usesChecksums, false);

  const head = switchFrame.slice(0, 5);
  assert.deepEqual(decoder.push(head), []);
  assert.equal(decoder.usesChecksums, false, 'partial switch frame must not switch the format');

  const tail = switchFrame.slice(5);
  const decoded = decoder.push(tail);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].type, FrameType.FORMAT_SWITCH);
  assert.equal(decoded[0].format, FrameFormat.LEGACY);
  assert.equal(decoder.usesChecksums, true);
});

test('splitting the switch frame and merging with two new frames matches frame-by-frame input', () => {
  const switchFrame = encodeFormatSwitchFrame();
  const first = encodeDataFrame(1, Uint8Array.of(10, 20), FrameFormat.CRC32);
  const second = encodeEndFrame(1, FrameFormat.CRC32);

  const split = new FrameDecoder();
  const splitHead = switchFrame.slice(0, 5);
  const splitTail = switchFrame.slice(5);
  const merged = concat(splitTail, first, second);
  assert.deepEqual(split.push(splitHead), []);
  const splitResult = split.push(merged);

  const stepwise = new FrameDecoder();
  const switchStepwise = stepwise.push(encodeFormatSwitchFrame())[0];
  const stepwiseResult = [switchStepwise, stepwise.push(first)[0], stepwise.push(second)[0]];

  assert.equal(splitResult.length, 3);
  assert.deepEqual(splitResult, stepwiseResult);
  assert.deepEqual(
    splitResult.map((frame) => frame.type),
    [FrameType.FORMAT_SWITCH, FrameType.DATA, FrameType.END],
  );
  assert.deepEqual(splitResult[1].payload, Uint8Array.of(10, 20));
  assert.equal(splitResult[2].payload.byteLength, 0);
  assert.equal(splitResult[1].format, FrameFormat.CRC32);
  assert.equal(splitResult[2].format, FrameFormat.CRC32);
});

test('a checksummed frame is withheld until its checksum has arrived', () => {
  const frame = encodeDataFrame(3, Uint8Array.of(42, 43), FrameFormat.CRC32);
  const decoder = new FrameDecoder();
  decoder.push(encodeFormatSwitchFrame());

  assert.equal(frame.byteLength, FRAME_HEADER_LENGTH + 2 + FRAME_CHECKSUM_LENGTH);
  assert.deepEqual(decoder.push(frame.slice(0, frame.byteLength - 1)), []);
  const frames = decoder.push(frame.slice(frame.byteLength - 1));
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].payload, Uint8Array.of(42, 43));
});

test('a corrupted checksum raises ProtocolError and returns no frame', () => {
  const decoder = new FrameDecoder();
  decoder.push(encodeFormatSwitchFrame());

  const good = encodeDataFrame(5, Uint8Array.of(1, 2, 3, 4), FrameFormat.CRC32);
  const bad = good.slice();
  bad[bad.byteLength - 1] ^= 0x01;

  assert.throws(() => decoder.push(bad), ProtocolError);
  assert.equal(decoder.bufferedBytes, bad.byteLength, 'failing frame is not consumed');
});

test('a corrupted payload raises ProtocolError even when the declared checksum is untouched', () => {
  const decoder = new FrameDecoder();
  decoder.push(encodeFormatSwitchFrame());

  const good = encodeDataFrame(5, Uint8Array.of(0xaa, 0xbb), FrameFormat.CRC32);
  const bad = good.slice();
  bad[FRAME_HEADER_LENGTH] ^= 0xff;
  assert.throws(() => decoder.push(bad), ProtocolError);
});

test('length limit is enforced once the header is readable, before the body arrives', () => {
  const decoder = new FrameDecoder();
  const oversized = encodeFrameHeader({
    type: FrameType.DATA,
    flags: 0,
    streamId: 1,
    payloadLength: MAX_PAYLOAD_LENGTH + 1,
  });
  assert.throws(() => decoder.push(oversized), ProtocolError);
});

test('length limit still applies in checksummed mode', () => {
  const decoder = new FrameDecoder();
  decoder.push(encodeFormatSwitchFrame());
  const oversized = encodeFrameHeader({
    type: FrameType.DATA,
    flags: 0,
    streamId: 1,
    payloadLength: MAX_PAYLOAD_LENGTH + 1,
  });
  assert.throws(() => decoder.push(oversized), ProtocolError);
});

test('format switch is rejected once already switched', () => {
  const decoder = new FrameDecoder();
  decoder.push(encodeFormatSwitchFrame());
  assert.throws(() => decoder.push(encodeFormatSwitchFrame()), ProtocolError);
});

test('format switch frame must use stream 0 and carry no payload', () => {
  const decoder = new FrameDecoder();
  const wrongStream = encodeFrame({
    type: FrameType.FORMAT_SWITCH,
    streamId: 4,
  });
  assert.throws(() => decoder.push(wrongStream), ProtocolError);

  const fresh = new FrameDecoder();
  const withPayload = encodeFrame({
    type: FrameType.FORMAT_SWITCH,
    streamId: 0,
    payload: Uint8Array.of(1),
  });
  assert.throws(() => fresh.push(withPayload), ProtocolError);
});

test('isFormatSwitchFrame recognises only the switch control frame', () => {
  const decoder = new FrameDecoder();
  const [switchFrame] = decoder.push(encodeFormatSwitchFrame());
  assert.equal(isFormatSwitchFrame(switchFrame), true);
  const [dataFrame] = new FrameDecoder().push(encodeDataFrame(1, Uint8Array.of(1)));
  assert.equal(isFormatSwitchFrame(dataFrame), false);
});

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
