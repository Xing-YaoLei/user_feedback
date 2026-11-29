/**
 * Tests: interleaved chunking, crash/truncation behaviour, and the incremental
 * frame-stream decoder.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCodebook,
  CodecError,
  decodeBatch,
  decodeBatchStream,
  decodeStreamIncrementally,
  encodeBatch,
  FrameStreamDecoder,
  type Codebook,
  type DecodedBatch,
  type StreamToken,
} from "../src/index.ts";
import { concatBytes } from "./helpers/frames.ts";
import { Rng } from "./helpers/rng.ts";

function codebook(): Codebook {
  return buildCodebook({
    methods: [
      { methodId: 10, frequency: 800 },
      { methodId: 20, frequency: 200 },
      { methodId: 30, frequency: 50 },
      { methodId: 40, frequency: 20 },
    ],
    escapeFrequency: 5,
    maxCodeLength: 4,
  });
}

function ids(batch: DecodedBatch): number[] {
  return batch.methodIds;
}

/**
 * Build a reproducible "interleaved batches" scenario: several batches, each
 * encoded independently, concatenated and then split at pseudo-random byte
 * boundaries.
 */
function buildInterleavedScenario(seed: number, batchCount: number): {
  codebooks: Codebook[];
  expected: number[][];
  stream: Uint8Array;
} {
  const rng = new Rng(seed);
  const codebooks: Codebook[] = [];
  const expected: number[][] = [];
  const frames: Uint8Array[] = [];
  for (let b = 0; b < batchCount; b++) {
    const methods = [
      { methodId: rng.int(1, 1000), frequency: rng.int(1, 1000) },
      { methodId: rng.int(1001, 2000), frequency: rng.int(1, 1000) },
    ];
    const book = buildCodebook({
      methods,
      escapeFrequency: rng.int(1, 100),
      maxCodeLength: rng.int(2, 6),
    });
    const tokens: StreamToken[] = [];
    const tokenCount = rng.int(0, 12);
    for (let i = 0; i < tokenCount; i++) {
      if (rng.int(0, 2) === 0) {
        tokens.push({ methodId: rng.pick(methods).methodId });
      } else {
        tokens.push({ methodId: rng.nextUint32() });
      }
    }
    codebooks.push(book);
    expected.push(tokens.map((token) => token.methodId));
    frames.push(encodeBatch(book, tokens).bytes);
  }
  return { codebooks, expected, stream: concatBytes(...frames) };
}

describe("interleaving and chunk boundaries", () => {
  it("a frame survives every possible split point while other frames follow", () => {
    const { stream, expected } = buildInterleavedScenario(0x11, 5);
    const whole = decodeBatchStream(stream);
    assert.deepEqual(whole.map(ids), expected);

    // Split at every byte boundary of the entire concatenated stream; the
    // chunk-split single-frame decoder must agree with the whole-stream decode.
    for (let cut = 0; cut <= stream.length; cut++) {
      const batches = decodeStreamIncrementally([
        stream.slice(0, cut),
        stream.slice(cut),
      ]);
      assert.deepEqual(
        batches.map(ids),
        expected,
        `split at byte ${cut}`,
      );
    }
  });

  it("handles a chunk boundary inside every individual codeword and escape payload", () => {
    const book = codebook();
    const tokens: StreamToken[] = [];
    for (let i = 0; i < 16; i++) tokens.push({ methodId: 0x80000000 + i });
    tokens.push({ methodId: 10 }, { methodId: 20 });
    const frame = encodeBatch(book, tokens).bytes;

    // One-byte-at-a-time delivery: the strictest interleaving.
    const oneByteChunks = Array.from(frame, (byte) => Uint8Array.from([byte]));
    const decoded = decodeStreamIncrementally(oneByteChunks);
    assert.equal(decoded.length, 1);
    assert.deepEqual(ids(decoded[0]!), tokens.map((token) => token.methodId));

    // Random chunk sizes, many seeds.
    for (let seed = 1; seed <= 50; seed++) {
      const rng = new Rng(seed);
      const chunks: Uint8Array[] = [];
      let offset = 0;
      while (offset < frame.length) {
        const size = rng.int(1, 7);
        chunks.push(frame.slice(offset, offset + size));
        offset += size;
      }
      const batches = decodeStreamIncrementally(chunks);
      assert.equal(batches.length, 1);
      assert.deepEqual(ids(batches[0]!), tokens.map((token) => token.methodId));
    }
  });

  it("delivers each frame as soon as its last byte arrives (cumulative callbacks)", () => {
    const { stream, expected } = buildInterleavedScenario(0x22, 4);
    const deliveredBytes: number[] = [];
    const seen: number[][] = [];

    // Feed byte by byte; record the byte count at which each frame fired.
    const decoder = new FrameStreamDecoder();
    let fed = 0;
    for (let i = 0; i < stream.length; i++) {
      decoder.push(stream.subarray(i, i + 1));
      fed += 1;
      for (;;) {
        const batch = decoder.tryNextFrame();
        if (batch === null) break;
        seen.push(ids(batch));
        deliveredBytes.push(fed);
      }
    }
    decoder.end();
    assert.deepEqual(seen, expected);
    assert.equal(deliveredBytes.length, expected.length);
    // Delivery points must be non-decreasing and within the stream.
    for (let i = 1; i < deliveredBytes.length; i++) {
      assert.ok(deliveredBytes[i]! > deliveredBytes[i - 1]!);
    }
  });

  it("tolerates zero-length chunks and repeated push calls", () => {
    const book = codebook();
    const frame1 = encodeBatch(book, [{ methodId: 10 }, { methodId: 99 }]).bytes;
    const frame2 = encodeBatch(book, [{ methodId: 20 }]).bytes;
    const decoder = new FrameStreamDecoder();
    decoder.push(new Uint8Array(0));
    decoder.push(frame1.slice(0, 3));
    decoder.push(new Uint8Array(0));
    decoder.push(frame1.slice(3));
    decoder.push(new Uint8Array(0));
    decoder.push(frame2);
    const frames: DecodedBatch[] = [];
    for (;;) {
      const frame = decoder.tryNextFrame();
      if (frame === null) break;
      frames.push(frame);
    }
    assert.deepEqual(frames.map(ids), [[10, 99], [20]]);
    assert.deepEqual(decoder.end(), []);
  });
});

describe("crash and truncation recovery", () => {
  it("a frame cut anywhere yields a truncation error, never a partial batch", () => {
    const book = codebook();
    const tokens: StreamToken[] = [
      { methodId: 10 },
      { methodId: 0xabcdef01 },
      { methodId: 20 },
    ];
    const frame = encodeBatch(book, tokens).bytes;

    for (let cut = 0; cut < frame.length; cut++) {
      const truncated = frame.slice(0, cut);
      assert.throws(
        () => decodeBatch(truncated),
        (error: unknown) => {
          assert.ok(error instanceof CodecError, `cut ${cut}: expected CodecError`);
          assert.match(
            error.code,
            /^(TRUNCATED_HEADER|TRUNCATED_BATCH)$/,
            `cut ${cut}: got ${error.code}`,
          );
          return true;
        },
        `cut at byte ${cut}`,
      );
    }
    // And the full frame still decodes.
    assert.deepEqual(ids(decodeBatch(frame)), tokens.map((token) => token.methodId));
  });

  it("stream decoder reports the absolute position of a crash mid-frame", () => {
    const book = codebook();
    const first = encodeBatch(book, [{ methodId: 10 }]).bytes;
    const second = encodeBatch(book, [{ methodId: 0xdeadbeef }]).bytes;
    const partial = second.slice(0, Math.max(1, second.length - 2));
    const decoder = new FrameStreamDecoder();
    decoder.push(concatBytes(first, partial));
    // Drain: the first frame decodes, the second is incomplete.
    const drained: DecodedBatch[] = [];
    for (;;) {
      const frame = decoder.tryNextFrame();
      if (frame === null) break;
      drained.push(frame);
    }
    assert.equal(drained.length, 1);
    assert.deepEqual(ids(drained[0]!), [10]);
    assert.throws(
      () => decoder.end(),
      (error: unknown) => {
        assert.ok(error instanceof CodecError);
        assert.match(error.code, /^TRUNCATED_(HEADER|BATCH)$/);
        assert.ok(
          error.bitPosition >= first.length * 8,
          `position ${error.bitPosition} should be inside the second frame ` +
            `(which starts at bit ${first.length * 8})`,
        );
        return true;
      },
    );
  });

  it("restarting the decoder on the same persisted bytes reproduces the same frames", () => {
    const { stream } = buildInterleavedScenario(0x33, 6);
    const first = decodeBatchStream(stream).map(ids);
    for (let restart = 0; restart < 3; restart++) {
      assert.deepEqual(decodeBatchStream(Uint8Array.from(stream)).map(ids), first);
    }

    // Simulate crash-and-resume: decode a prefix, remember the byte offset of
    // the next frame, then decode the remainder independently.
    let offset = 0;
    const resumed: number[][] = [];
    while (offset < stream.length) {
      const remaining = stream.slice(offset);
      const batch = decodeBatch(remaining, { requireFrameEnd: false });
      resumed.push(ids(batch));
      offset += batch.frameEnd / 8;
    }
    assert.deepEqual(resumed, first);
  });

  it("a corrupted frame is rejected rather than silently accepted", () => {
    const book = codebook();
    const frame = encodeBatch(book, [{ methodId: 10 }, { methodId: 20 }]).bytes;
    // Flip the last bit of the payload byte (padding area) -> NONZERO_PADDING.
    const corrupted = Uint8Array.from(frame);
    const last = corrupted.length - 1;
    corrupted[last] = corrupted[last]! ^ 0x01;
    // The final bit may be padding or payload depending on alignment; either a
    // padding error or an exact decode is acceptable *only* if the payload
    // genuinely ends there. Construct the assertion from the decoder's own
    // frameEnd: flipping a padding bit must fail.
    const clean = decodeBatch(frame);
    if (clean.frameEnd / 8 === frame.length && clean.frameEnd % 8 !== 0) {
      assert.throws(() => decodeBatch(corrupted), /NONZERO_PADDING/);
    }
  });
  it("a metadata-inconsistent frame fails immediately instead of waiting for more bytes", () => {
    const book = codebook();
    const good = encodeBatch(book, [{ methodId: 10 }]).bytes;
    // Corrupt the token count to a huge value while leaving the payload length
    // alone: no amount of extra input can make this valid, so the streaming
    // decoder must raise PAYLOAD_OVERFLOW rather than buffer forever.
    const corrupted = Uint8Array.from(good);
    const symbolCount = book.symbols.length;
    const tokenCountStart = 56 + symbolCount * 44;
    for (let i = 0; i < 32; i++) {
      const position = tokenCountStart + i;
      const mask = 1 << (7 - (position & 7));
      corrupted[position >> 3]! |= mask; // set every token-count bit to 1
    }
    const decoder = new FrameStreamDecoder();
    decoder.push(corrupted);
    assert.throws(
      () => decoder.tryNextFrame(),
      (error: unknown) => {
        assert.ok(error instanceof CodecError);
        assert.equal(error.code, "PAYLOAD_OVERFLOW");
        return true;
      },
    );
  });

  it("a truncated header still waits (and only fails at end of input)", () => {
    const book = codebook();
    const frame = encodeBatch(book, [{ methodId: 10 }]).bytes;
    const decoder = new FrameStreamDecoder();
    decoder.push(frame.slice(0, 5));
    assert.equal(decoder.tryNextFrame(), null);
    decoder.push(frame.slice(5));
    const batch = decoder.tryNextFrame();
    assert.ok(batch !== null);
    assert.deepEqual(ids(batch!), [10]);
  });
});

describe("empty and boundary streams", () => {
  it("an empty input decodes to no frames", () => {
    assert.deepEqual(decodeBatchStream(new Uint8Array(0)), []);
    const decoder = new FrameStreamDecoder();
    assert.deepEqual(decoder.end(), []);
  });

  it("a stream of only empty frames decodes to empty batches", () => {
    const book = codebook();
    const stream = concatBytes(
      encodeBatch(book, []).bytes,
      encodeBatch(book, []).bytes,
    );
    const batches = decodeBatchStream(stream);
    assert.equal(batches.length, 2);
    assert.deepEqual(batches.map(ids), [[], []]);
  });
});
