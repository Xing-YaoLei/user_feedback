/**
 * Tests: round-tripping, escape handling, framing, chunk splitting and the
 * framing error paths (all with exact bit positions).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCodebook,
  CodecError,
  decodeBatch,
  decodeBatchStream,
  encodeBatch,
  ESCAPE_KEY,
  estimatePayloadBits,
  readBitsAt,
  tableFromHeader,
  type Codebook,
  type CodecErrorCode,
  type StreamToken,
} from "../src/index.ts";
import { concatBytes, LAYOUT, withBit, buildRawFrame } from "./helpers/frames.ts";
import { Rng } from "./helpers/rng.ts";

function sampleCodebook(): Codebook {
  return buildCodebook({
    methods: [
      { methodId: 0x01020304, frequency: 500 },
      { methodId: 0xdeadbeef, frequency: 120 },
      { methodId: 7, frequency: 30 },
    ],
    escapeFrequency: 7,
    maxCodeLength: 5,
  });
}

function expectCodecError(
  action: () => unknown,
  code: CodecErrorCode,
  expectedBitPosition?: number,
): CodecError {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof CodecError, `expected CodecError, got ${String(error)}`);
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
    if (expectedBitPosition !== undefined) {
      assert.equal(
        error.bitPosition,
        expectedBitPosition,
        `expected bit ${expectedBitPosition}, got ${error.bitPosition}: ${error.message}`,
      );
    }
    return error;
  }
  assert.fail(`expected CodecError ${code}, but nothing was thrown`);
}

describe("round trip", () => {
  it("encodes and decodes known and unknown methods exactly", () => {
    const codebook = sampleCodebook();
    const tokens: StreamToken[] = [
      { methodId: 0x01020304 },
      { methodId: 999_999 }, // unknown
      { methodId: 7 },
      { methodId: 0xffffffff }, // unknown, max id
      { methodId: 0xdeadbeef },
      { methodId: 0 }, // unknown, min-ish id not in table
    ];
    const frame = encodeBatch(codebook, tokens);
    assert.equal(frame.knownTokenCount, 3);
    assert.equal(frame.unknownTokenCount, 3);

    const decoded = decodeBatch(frame.bytes, { expectedCodebook: codebook });
    assert.deepEqual(
      decoded.methodIds,
      tokens.map((token) => token.methodId),
    );
    assert.deepEqual(decoded.unknownMask, [false, true, false, true, false, true]);
    assert.equal(decoded.knownTokenCount, 3);
    assert.equal(decoded.unknownTokenCount, 3);
    assert.equal(decoded.payloadBitLength, frame.payloadBitLength);
  });

  it("never confuses an unknown id with a known method, even with forceEscape", () => {
    const codebook = sampleCodebook();
    const tokens = codebook.symbols
      .filter((symbol) => !symbol.isEscape)
      .map((symbol) => ({ methodId: symbol.methodId }));

    // Normal encoding: all known, all decoded as known.
    const normal = decodeBatch(encodeBatch(codebook, tokens).bytes);
    assert.deepEqual(normal.unknownMask, tokens.map(() => false));

    // Force escape: everything goes through escape + 32-bit id and must be
    // decoded as "unknown" while preserving the ids exactly.
    const forced = encodeBatch(codebook, tokens, { forceEscape: true });
    assert.equal(forced.unknownTokenCount, tokens.length);
    const decoded = decodeBatch(forced.bytes, { expectedCodebook: codebook });
    assert.deepEqual(
      decoded.methodIds,
      tokens.map((token) => token.methodId),
    );
    assert.deepEqual(decoded.unknownMask, tokens.map(() => true));
  });

  it("round-trips an empty batch without residual bits", () => {
    const codebook = sampleCodebook();
    const frame = encodeBatch(codebook, []);
    assert.equal(frame.payloadBitLength, 0);
    const decoded = decodeBatch(frame.bytes);
    assert.deepEqual(decoded.methodIds, []);
    assert.equal(decoded.knownTokenCount, 0);
    assert.equal(decoded.unknownTokenCount, 0);
  });

  it("round-trips many random batches (300 seeded cases)", () => {
    const rng = new Rng(0x5eed);
    for (let trial = 0; trial < 300; trial++) {
      const methodCount = rng.int(1, 31);
      const L = rng.int(1, 8);
      if (methodCount + 1 > 2 ** L) continue;
      const methods: Array<{ methodId: number; frequency: number }> = [];
      const used = new Set<number>();
      for (let i = 0; i < methodCount; i++) {
        let id = rng.nextUint32();
        while (used.has(id)) id = rng.nextUint32();
        used.add(id);
        methods.push({ methodId: id, frequency: rng.int(1, 100_000) });
      }
      const codebook = buildCodebook({
        methods,
        escapeFrequency: rng.int(1, 100_000),
        maxCodeLength: L,
      });
      const tokenCount = rng.int(0, 50);
      const tokens: StreamToken[] = [];
      for (let i = 0; i < tokenCount; i++) {
        if (rng.int(0, 1) === 0 && methods.length > 0) {
          tokens.push({ methodId: rng.pick(methods).methodId });
        } else {
          tokens.push({ methodId: rng.nextUint32() });
        }
      }
      const frame = encodeBatch(codebook, tokens);
      const decoded = decodeBatch(frame.bytes, { expectedCodebook: codebook });
      assert.deepEqual(
        decoded.methodIds,
        tokens.map((token) => token.methodId),
        `trial ${trial}`,
      );
      for (let i = 0; i < tokens.length; i++) {
        const known = codebook.table.byKey.has(tokens[i]!.methodId);
        assert.equal(decoded.unknownMask[i], !known, `trial ${trial} token ${i} mask`);
      }
      assert.equal(
        frame.payloadBitLength,
        estimatePayloadBits(codebook, tokens),
        `trial ${trial} payload estimate`,
      );
    }
  });

  it("decodes a frame split at every byte boundary", () => {
    const codebook = sampleCodebook();
    const tokens: StreamToken[] = [
      { methodId: 0x01020304 },
      { methodId: 0xfffffffe },
      { methodId: 7 },
      { methodId: 0xdeadbeef },
      { methodId: 123456789 },
    ];
    const frame = encodeBatch(codebook, tokens);
    for (let cut = 0; cut <= frame.bytes.length; cut++) {
      const chunks = [frame.bytes.slice(0, cut), frame.bytes.slice(cut)].filter(
        (chunk) => chunk.length > 0,
      );
      const decoded = decodeBatch(chunks, { expectedCodebook: codebook });
      assert.deepEqual(
        decoded.methodIds,
        tokens.map((token) => token.methodId),
        `cut at byte ${cut}`,
      );
    }
  });

  it("decodes a frame split into arbitrary multi-chunk sequences", () => {
    const rng = new Rng(0xc0decafe);
    const codebook = sampleCodebook();
    const tokens: StreamToken[] = [];
    for (let i = 0; i < 20; i++) tokens.push({ methodId: rng.nextUint32() });
    const frame = encodeBatch(codebook, tokens);

    for (let trial = 0; trial < 100; trial++) {
      const chunks: Uint8Array[] = [];
      let offset = 0;
      while (offset < frame.bytes.length) {
        const size = rng.int(1, 5);
        chunks.push(frame.bytes.slice(offset, offset + size));
        offset += size;
      }
      const decoded = decodeBatch(chunks);
      assert.deepEqual(
        decoded.methodIds,
        tokens.map((token) => token.methodId),
        `trial ${trial}`,
      );
    }
  });

  it("decodes concatenated frames via decodeBatchStream", () => {
    const codebook = sampleCodebook();
    const first = encodeBatch(codebook, [{ methodId: 7 }, { methodId: 1 }]);
    const second = encodeBatch(codebook, [{ methodId: 0xdeadbeef }]);
    const third = encodeBatch(codebook, []);
    const joined = concatBytes(first.bytes, second.bytes, third.bytes);
    const batches = decodeBatchStream(joined);
    assert.equal(batches.length, 3);
    assert.deepEqual(batches[0]!.methodIds, [7, 1]);
    assert.deepEqual(batches[1]!.methodIds, [0xdeadbeef]);
    assert.deepEqual(batches[2]!.methodIds, []);
  });
});

describe("frame header", () => {
  it("carries L, symbol count, ids and lengths, and rebuilds the same table", () => {
    const codebook = sampleCodebook();
    const frame = encodeBatch(codebook, [{ methodId: 7 }]);
    const bytes = frame.bytes;

    assert.equal(readBitsAt(bytes, LAYOUT.magic.start, 32), 0x524d4331);
    assert.equal(readBitsAt(bytes, LAYOUT.version.start, 8), 1);
    assert.equal(readBitsAt(bytes, LAYOUT.maxCodeLength.start, 8), 5);
    assert.equal(readBitsAt(bytes, LAYOUT.symbolCount.start, 8), 4);

    const headerEntries = codebook.symbols.map((symbol, index) => ({
      methodId: readBitsAt(bytes, LAYOUT.entry(index).methodId.start, 32),
      isEscape: readBitsAt(bytes, LAYOUT.entry(index).flags.start, 8) === 1,
      length: readBitsAt(bytes, LAYOUT.entry(index).length.start, 4),
    }));
    assert.deepEqual(
      headerEntries.map((entry) => entry.length),
      codebook.lengths,
    );

    // Receiver-side rebuild from header metadata alone must reproduce codes.
    const { table } = tableFromHeader(5, headerEntries);
    for (const entry of codebook.table.entries) {
      const rebuilt = table.byKey.get(entry.isEscape ? ESCAPE_KEY : entry.methodId)!;
      assert.equal(rebuilt.code, entry.code);
      assert.equal(rebuilt.length, entry.length);
    }
  });

  it("rejects a frame whose declared table does not match an expected codebook", () => {
    const codebook = sampleCodebook();
    const other = buildCodebook({
      methods: [
        { methodId: 0x01020304, frequency: 500 },
        { methodId: 0xdeadbeef, frequency: 120 },
        { methodId: 7, frequency: 30 },
      ],
      escapeFrequency: 1000, // different weights -> different lengths
      maxCodeLength: 5,
    });
    const frame = encodeBatch(codebook, [{ methodId: 7 }]);
    expectCodecError(
      () => decodeBatch(frame.bytes, { expectedCodebook: other }),
      "CODE_LENGTH_SET_MISMATCH",
    );
  });
});

describe("framing errors", () => {
  const codebook = sampleCodebook();
  const good = encodeBatch(codebook, [{ methodId: 7 }, { methodId: 12345 }]).bytes;
  const symbolCount = codebook.symbols.length;

  it("rejects a bad magic with the magic's bit position", () => {
    expectCodecError(
      () => decodeBatch(withBit(good, 0, 1)),
      "BAD_MAGIC",
      0,
    );
  });

  it("rejects an unsupported version at the version field position", () => {
    const corrupted = Uint8Array.from(good);
    // version is bits 32..39; set it to 2.
    const bits = "00000010";
    for (let i = 0; i < 8; i++) {
      const position = LAYOUT.version.start + i;
      const mask = 1 << (7 - (position & 7));
      if (bits[i] === "1") corrupted[position >> 3]! |= mask;
      else corrupted[position >> 3]! &= ~mask & 0xff;
    }
    expectCodecError(() => decodeBatch(corrupted), "BAD_VERSION", LAYOUT.version.start);
  });

  it("rejects an out-of-range max code length", () => {
    const bad = buildRawFrame({
      maxCodeLength: 9,
      entries: [{ methodId: 1, isEscape: false, length: 1 }],
      tokenCount: 0,
      payload: "",
    });
    expectCodecError(() => decodeBatch(bad), "INVALID_CODE_LENGTH", LAYOUT.maxCodeLength.start);
  });

  it("rejects a symbol count outside [1, 32]", () => {
    const bad0 = buildRawFrame({
      maxCodeLength: 3,
      entries: [],
      symbolCount: 0,
      tokenCount: 0,
      payload: "",
    });
    expectCodecError(() => decodeBatch(bad0), "BAD_SYMBOL_COUNT", LAYOUT.symbolCount.start);

    const bad33 = buildRawFrame({
      maxCodeLength: 8,
      entries: Array.from({ length: 33 }, (_, i) => ({
        methodId: i + 1,
        isEscape: i === 32,
        length: 8,
      })),
      tokenCount: 0,
      payload: "",
    });
    expectCodecError(() => decodeBatch(bad33), "BAD_SYMBOL_COUNT", LAYOUT.symbolCount.start);
  });

  it("rejects reserved flag bits", () => {
    const bad = buildRawFrame({
      maxCodeLength: 2,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1, flags: 0b10 },
      ],
      tokenCount: 0,
      payload: "",
    });
    expectCodecError(
      () => decodeBatch(bad),
      "BAD_SYMBOL_FLAGS",
      LAYOUT.entry(1).flags.start,
    );
  });

  it("rejects duplicate method ids at the duplicate entry's id position", () => {
    const bad = buildRawFrame({
      maxCodeLength: 2,
      entries: [
        { methodId: 5, isEscape: false, length: 1 },
        { methodId: 5, isEscape: false, length: 2 },
        { methodId: 0, isEscape: true, length: 2 },
      ],
      tokenCount: 0,
      payload: "",
    });
    expectCodecError(
      () => decodeBatch(bad),
      "DUPLICATE_METHOD_ID",
      LAYOUT.entry(1).methodId.start,
    );
  });

  it("rejects a codeword length outside [1, L]", () => {
    const bad = buildRawFrame({
      maxCodeLength: 3,
      entries: [
        { methodId: 1, isEscape: false, length: 0 },
        { methodId: 0, isEscape: true, length: 3 },
      ],
      tokenCount: 0,
      payload: "",
    });
    expectCodecError(
      () => decodeBatch(bad),
      "INVALID_CODE_LENGTH",
      LAYOUT.entry(0).length.start,
    );
  });

  it("rejects an incomplete code-length set (Kraft sum != 1) before reading payload", () => {
    // Lengths 1 and 2 leave 1/4 of the code space unused.
    const bad = buildRawFrame({
      maxCodeLength: 3,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 2 },
      ],
      tokenCount: 0,
      payload: "",
    });
    const error = expectCodecError(
      () => decodeBatch(bad),
      "CODE_LENGTH_SET_MISMATCH",
      LAYOUT.entriesStart,
    );
    assert.match(error.message, /Kraft/);
  });

  it("rejects a code-length set that oversubscribes the code space", () => {
    const bad = buildRawFrame({
      maxCodeLength: 2,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 2, isEscape: false, length: 1 },
        { methodId: 3, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
      ],
      tokenCount: 0,
      payload: "",
    });
    expectCodecError(() => decodeBatch(bad), "CODE_LENGTH_SET_MISMATCH", LAYOUT.entriesStart);
  });

  it("rejects a table with no escape symbol", () => {
    const bad = buildRawFrame({
      maxCodeLength: 1,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 2, isEscape: false, length: 1 },
      ],
      tokenCount: 0,
      payload: "",
    });
    const error = expectCodecError(
      () => decodeBatch(bad),
      "CODE_LENGTH_SET_MISMATCH",
      LAYOUT.entriesStart,
    );
    assert.match(error.message, /escape/);
  });

  it("rejects a payload whose declared length exceeds the input", () => {
    const bad = buildRawFrame({
      maxCodeLength: 1,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
      ],
      tokenCount: 100,
      payload: "",
      payloadBitLength: 500,
    });
    expectCodecError(
      () => decodeBatch(bad),
      "TRUNCATED_BATCH",
      LAYOUT.payloadStart(2),
    );
  });

  it("rejects a payload length below the token count (impossible metadata)", () => {
    const bad = buildRawFrame({
      maxCodeLength: 2,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 2, isEscape: false, length: 2 },
        { methodId: 0, isEscape: true, length: 2 },
      ],
      tokenCount: 5,
      payload: "010",
      payloadBitLength: 3,
    });
    expectCodecError(
      () => decodeBatch(bad),
      "PAYLOAD_OVERFLOW",
      LAYOUT.payloadBitLength(3).start,
    );
  });

  it("rejects a payload length above the maximum possible (impossible metadata)", () => {
    const bad = buildRawFrame({
      maxCodeLength: 1,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
      ],
      tokenCount: 2,
      payload: "",
      payloadBitLength: 1000, // max is 2 * (1 + 32) = 66
    });
    expectCodecError(
      () => decodeBatch(bad),
      "PAYLOAD_OVERFLOW",
      LAYOUT.payloadBitLength(2).start,
    );
  });

  it("reports residual payload bits with the first unused bit position", () => {
    // Two symbols, length 1 each. One token consumes 1 bit; declare 2.
    const bad = buildRawFrame({
      maxCodeLength: 1,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
      ],
      tokenCount: 1,
      payload: "01",
    });
    const payloadStart = LAYOUT.payloadStart(2);
    const error = expectCodecError(() => decodeBatch(bad), "RESIDUAL_BITS", payloadStart + 1);
    assert.match(error.message, /1 declared bit/);
  });

  it("reports a truncated escape payload at the payload boundary", () => {
    // Escape codeword "1" + 32 id bits = 33 bits, but only 9 payload bits are
    // declared: the escape payload runs past the declared payload end.
    const bad = buildRawFrame({
      maxCodeLength: 1,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
      ],
      tokenCount: 1,
      payload: "1" + "10101010",
    });
    const payloadStart = LAYOUT.payloadStart(2);
    expectCodecError(() => decodeBatch(bad), "PAYLOAD_OVERFLOW", payloadStart + 9);
  });

  it("reports nonzero padding at the offending bit", () => {
    const bad = buildRawFrame({
      maxCodeLength: 1,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
      ],
      tokenCount: 1,
      payload: "0",
    });
    // Payload is 1 bit, so bits 1..7 of the final byte are padding. Flip bit 3
    // of the payload byte.
    const payloadStart = LAYOUT.payloadStart(2);
    const corrupted = withBit(bad, payloadStart + 2, 1);
    expectCodecError(() => decodeBatch(corrupted), "NONZERO_PADDING", payloadStart + 2);
  });

  it("reports trailing garbage after the frame", () => {
    const bad = concatBytes(good, Uint8Array.from([0x00]));
    const error = expectCodecError(() => decodeBatch(bad), "TRAILING_GARBAGE");
    assert.ok(error.bitPosition >= good.length * 8);
    assert.ok(error.bitPosition < bad.length * 8 + 8);
  });

  it("reports a truncated header at the first missing bit", () => {
    const truncated = good.slice(0, 6); // 48 bits: exactly through symbol count
    expectCodecError(() => decodeBatch(truncated), "TRUNCATED_HEADER", 48);
  });

  it("reports a truncated frame when token count is cut off", () => {
    const headerBits = LAYOUT.tokenCount(symbolCount).start;
    const truncated = good.slice(0, Math.floor(headerBits / 8));
    expectCodecError(() => decodeBatch(truncated), "TRUNCATED_HEADER", truncated.length * 8);
  });

  it("detects a token list that overruns its declared payload (PAYLOAD_OVERFLOW)", () => {
    // Two length-1 symbols, 3 declared tokens, but only 2 payload bits. The
    // declared payload length is internally possible for 3 tokens only if each
    // were... it is not: 3 tokens need >= 3 bits, so the length check fires.
    const bad = buildRawFrame({
      maxCodeLength: 1,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
      ],
      tokenCount: 3,
      payload: "01",
    });
    expectCodecError(
      () => decodeBatch(bad),
      "PAYLOAD_OVERFLOW",
      LAYOUT.payloadBitLength(2).start,
    );
  });

  it("detects a codeword that crosses the declared payload end at the boundary bit", () => {
    // Three symbols: lengths 1, 2, 2 (Kraft 1/2 + 1/4 + 1/4). Token 0 is the
    // length-1 codeword "0"; token 1 starts a length-2 codeword but only 1
    // payload bit remains, so it crosses the boundary. bytes: 8 atoms, declare
    // 3 tokens with 2 payload bits -- impossible metadata, so instead declare 2
    // tokens and 2 bits, and craft bits "0" + "1" (a prefix of "10"/"11").
    const bad = buildRawFrame({
      maxCodeLength: 2,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 2, isEscape: false, length: 2 },
        { methodId: 0, isEscape: true, length: 2 },
      ],
      tokenCount: 2,
      payload: "01",
      payloadBitLength: 2,
    });
    const payloadStart = LAYOUT.payloadStart(3);
    expectCodecError(() => decodeBatch(bad), "PAYLOAD_OVERFLOW", payloadStart + 2);
  });
});

describe("codec error surface", () => {
  it("CodecError exposes code, bitPosition and detail", () => {
    const error = new CodecError("BAD_MAGIC", 17, "boom");
    assert.equal(error.code, "BAD_MAGIC");
    assert.equal(error.bitPosition, 17);
    assert.equal(error.detail, "boom");
    assert.match(error.message, /BAD_MAGIC at bit 17: boom/);
    assert.ok(error instanceof Error);
  });
});
