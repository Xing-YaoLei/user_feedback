/**
 * gzip compression support: mixed compressed/plain streams in both binary and
 * text transport, limit enforcement on compressed input and on inflated
 * output, corrupt payloads, and ordering across arbitrary chunk boundaries.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { GrpcWebResponseDecoder } from '../src/decoder.ts';
import {
  DecompressionError,
  LimitError,
  UnsupportedCompressionError,
} from '../src/errors.ts';
import { FLAG_COMPRESSED, FLAG_TRAILER, encodeFrame } from '../src/frame.ts';
import {
  attempt,
  collect,
  compressedMessage,
  errorOf,
  everyTwoWaySplit,
  fixedSize,
  frameBytes,
  gzip,
  messages,
  oneByteAtATime,
  randomSplits,
  toText,
  trailer,
} from './support/fixtures.ts';

const GZIP = { encoding: 'gzip' as const };

/** A well-formed mixed body: plain, compressed, plain, trailer. */
function mixedBody(): { body: Buffer; expected: string[] } {
  const body = frameBytes(
    ...messages('plain-one'),
    compressedMessage(gzip('compressed-two')),
    ...messages('plain-three'),
    trailer({ 'grpc-status': '0', 'grpc-message': 'ok' }),
  );
  return { body, expected: ['plain-one', 'compressed-two', 'plain-three'] };
}

test('a single gzip data frame is inflated back to the message', () => {
  const body = frameBytes(compressedMessage(gzip('hello gzip')), trailer({ 'grpc-status': '0' }));
  const { messages: decoded } = collect([body], GZIP);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]!.toString(), 'hello gzip');
});

test('an empty gzip message inflates to an empty payload', () => {
  const body = frameBytes(compressedMessage(gzip(Buffer.alloc(0))), trailer({ 'grpc-status': '0' }));
  const { messages: decoded } = collect([body], GZIP);
  assert.equal(decoded[0]!.length, 0);
});

test('compressed and plain data frames in one stream keep arrival order', () => {
  const { body, expected } = mixedBody();
  const { messages: decoded, trailer: t } = collect([body], GZIP);
  assert.deepEqual(decoded.map((m) => m.toString()), expected);
  assert.equal(t.status, 0);
});

test('a non-zero trailer after compressed messages is still delivered in order', () => {
  const body = frameBytes(
    compressedMessage(gzip('part')),
    ...messages('other'),
    trailer({ 'grpc-status': '5', 'grpc-message': 'gone' }),
  );
  const { messages: decoded, trailer: t } = collect([body], GZIP);
  assert.deepEqual(decoded.map((m) => m.toString()), ['part', 'other']);
  assert.equal(t.status, 5);
});

test('every two-way split of a mixed compressed body decodes identically', () => {
  const { body, expected } = mixedBody();
  for (const chunks of everyTwoWaySplit(body)) {
    const got = collect(chunks, GZIP).messages.map((m) => m.toString());
    assert.deepEqual(got, expected, `split at ${chunks[0]!.length}`);
  }
});

test('random chunkings of a mixed compressed body decode identically', () => {
  const { body, expected } = mixedBody();
  for (const chunks of randomSplits(body, 4242, 7)) {
    assert.deepEqual(collect(chunks, GZIP).messages.map((m) => m.toString()), expected);
  }
});

test('one-byte-at-a-time feeding still inflates each message', () => {
  const { body, expected } = mixedBody();
  const got = collect(oneByteAtATime(body), GZIP).messages.map((m) => m.toString());
  assert.deepEqual(got, expected);
});

test('gzip works over grpc-web-text (base64) transport, including segmented encoding', () => {
  const { body, expected } = mixedBody();
  const text = Buffer.from(toText(body, [3, 17, 40]), 'ascii');
  const got = collect([text], { ...GZIP, mode: 'text' }).messages.map((m) => m.toString());
  assert.deepEqual(got, expected);
});

test('gzip over text transport survives one-byte feeding', () => {
  const { body, expected } = mixedBody();
  const text = Buffer.from(toText(body), 'ascii');
  const got = collect(oneByteAtATime(text), { ...GZIP, mode: 'text' }).messages.map(
    (m) => m.toString(),
  );
  assert.deepEqual(got, expected);
});

test('identity encoding rejects a compressed data frame at the header', () => {
  const body = frameBytes(compressedMessage(gzip('x')), trailer({ 'grpc-status': '0' }));
  const err = errorOf(attempt([body]));
  assert.ok(err instanceof UnsupportedCompressionError);
  assert.equal(err.code, 'UNSUPPORTED_COMPRESSION');
});

test('an explicit identity encoding rejects a compressed data frame', () => {
  const body = frameBytes(compressedMessage(gzip('x')), trailer({ 'grpc-status': '0' }));
  const err = errorOf(attempt([body], { encoding: 'identity' }));
  assert.equal(err.code, 'UNSUPPORTED_COMPRESSION');
});

test('a compressed trailer frame (0x81) is rejected even under gzip', () => {
  const body = encodeFrame(FLAG_TRAILER | FLAG_COMPRESSED, gzip('grpc-status: 0'));
  const err = errorOf(attempt([body], GZIP));
  assert.ok(err instanceof UnsupportedCompressionError);
  assert.equal(err.code, 'UNSUPPORTED_COMPRESSION');
});

test('an inflated payload over maxMessageSize fails with MESSAGE_TOO_LARGE', () => {
  // The compressed frame is tiny but inflates well past the message limit.
  const inflated = Buffer.alloc(2048, 0x5a);
  const body = frameBytes(compressedMessage(gzip(inflated)), trailer({ 'grpc-status': '0' }));
  const err = errorOf(attempt([body], { ...GZIP, maxMessageSize: 1024 }));
  assert.ok(err instanceof LimitError);
  assert.equal(err.code, 'MESSAGE_TOO_LARGE');
});

test('an inflated payload exactly at maxMessageSize is accepted', () => {
  const inflated = Buffer.alloc(1024, 0x5a);
  const body = frameBytes(compressedMessage(gzip(inflated)), trailer({ 'grpc-status': '0' }));
  const { messages: decoded } = collect([body], { ...GZIP, maxMessageSize: 1024 });
  assert.equal(decoded[0]!.length, 1024);
});

test('an oversized inflated message fails early and prior messages remain available', () => {
  // First message completes; the second inflates past the limit.  The caller
  // must keep the first message and never see a partial second one.
  const first = 'already-done';
  const bomb = Buffer.alloc(4096, 0x62);
  const body = frameBytes(
    ...messages(first),
    compressedMessage(gzip(bomb)),
    ...messages('never-reached'),
    trailer({ 'grpc-status': '0' }),
  );

  const decoder = new GrpcWebResponseDecoder({ ...GZIP, maxMessageSize: 512 });
  const got: Buffer[] = [];
  let thrown: unknown;
  try {
    for (const chunk of fixedSize(3)(body)) {
      decoder.write(chunk);
      for (let item = decoder.next(); item !== null; item = decoder.next()) {
        got.push(item.data);
      }
    }
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof LimitError, 'the oversized inflation must surface');
  assert.equal((thrown as LimitError).code, 'MESSAGE_TOO_LARGE');
  assert.deepEqual(got.map((m) => m.toString()), [first]);
});

test('the compressed (wire) frame length is still capped by maxMessageSize', () => {
  // Header declares a compressed payload larger than the limit; the failure
  // happens when the header is read, before the payload is buffered.
  const header = Buffer.alloc(5);
  header[0] = FLAG_COMPRESSED;
  header.writeUInt32BE(500, 1);
  const err = errorOf(attempt([header], { ...GZIP, maxMessageSize: 499 }));
  assert.ok(err instanceof LimitError);
  assert.equal(err.code, 'MESSAGE_TOO_LARGE');
});

test('compressed input is still bounded by maxUnparsedBytes while dribbled', () => {
  // Incompressible bytes keep the *wire* frame large: with a small unparsed
  // buffer, trickling the compressed payload must trip the buffer limit even
  // though the message limit is generous enough for both wire and output.
  const inflated = Buffer.alloc(4096);
  for (let i = 0; i < inflated.length; i++) inflated[i] = (i * 31 + 7) & 0xff;
  const packed = gzip(inflated);
  assert.ok(packed.length > 256, 'the incompressible payload must stay large on the wire');
  const body = frameBytes(compressedMessage(packed), trailer({ 'grpc-status': '0' }));
  const err = errorOf(
    attempt(oneByteAtATime(body), {
      ...GZIP,
      maxMessageSize: 16 * 1024,
      maxUnparsedBytes: 64,
    }),
  );
  assert.equal(err.code, 'BUFFER_LIMIT_EXCEEDED');
});

test('a gzip bomb is stopped by the output cap instead of materializing in memory', () => {
  // 1 MiB of zeros compresses to roughly a KiB; ask for a tiny message limit.
  const bomb = Buffer.alloc(1024 * 1024, 0);
  const packed = gzip(bomb);
  assert.ok(packed.length < 4096, 'the bomb must be small on the wire');
  const body = frameBytes(compressedMessage(packed), trailer({ 'grpc-status': '0' }));
  const err = errorOf(attempt([body], { ...GZIP, maxMessageSize: 1024 }));
  assert.equal(err.code, 'MESSAGE_TOO_LARGE');
});

test('a corrupt gzip payload is a DecompressionError, not a generic failure', () => {
  const bogus = Buffer.from('this is definitely not a gzip member');
  const body = frameBytes(compressedMessage(bogus), trailer({ 'grpc-status': '0' }));
  const err = errorOf(attempt([body], GZIP));
  assert.ok(err instanceof DecompressionError);
  assert.equal(err.code, 'DECOMPRESSION_FAILED');
  assert.ok(err instanceof Error);
});

test('a truncated gzip payload is a DecompressionError', () => {
  const packed = gzip('cut me in half');
  const truncated = packed.subarray(0, packed.length - 4);
  const body = frameBytes(compressedMessage(truncated), trailer({ 'grpc-status': '0' }));
  const err = errorOf(attempt([body], GZIP));
  assert.ok(err instanceof DecompressionError);
  assert.equal(err.code, 'DECOMPRESSION_FAILED');
});

test('a decompression failure leaves earlier completed messages intact', () => {
  const body = frameBytes(
    ...messages('good'),
    compressedMessage(Buffer.from('not gzip')),
    trailer({ 'grpc-status': '0' }),
  );
  const decoder = new GrpcWebResponseDecoder(GZIP);
  decoder.write(body);
  const first = decoder.next();
  assert.equal(first!.data.toString(), 'good');
  assert.throws(
    () => decoder.next(),
    (e: unknown) => e instanceof DecompressionError && (e as DecompressionError).code === 'DECOMPRESSION_FAILED',
  );
});

test('concatenated gzip members inflate as one message', () => {
  const member = Buffer.concat([gzip('aaa'), gzip('bbb')]);
  const body = frameBytes(compressedMessage(member), trailer({ 'grpc-status': '0' }));
  const { messages: decoded } = collect([body], GZIP);
  assert.equal(decoded[0]!.toString(), 'aaabbb');
});

test('parseGrpcEncoding accepts identity and gzip and rejects the rest', async () => {
  const { parseGrpcEncoding } = await import('../src/compression.ts');
  assert.equal(parseGrpcEncoding(undefined), 'identity');
  assert.equal(parseGrpcEncoding('identity'), 'identity');
  assert.equal(parseGrpcEncoding('gzip'), 'gzip');
  assert.equal(parseGrpcEncoding('GZIP'), 'gzip');
  assert.equal(parseGrpcEncoding('gzip; foo=bar'), 'gzip');
  assert.throws(() => parseGrpcEncoding('br'), UnsupportedCompressionError);
  assert.throws(() => parseGrpcEncoding('deflate'), UnsupportedCompressionError);
});

test('decoder exposes the negotiated encoding', () => {
  assert.equal(new GrpcWebResponseDecoder().encoding, 'identity');
  assert.equal(new GrpcWebResponseDecoder({ encoding: 'gzip' }).encoding, 'gzip');
});
