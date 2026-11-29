/**
 * Tests: receiver-side table reconstruction and the "validate the code-length
 * set first, then rebuild the identical table" contract.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCodebook,
  buildCanonicalTable,
  canonicalOrder,
  CodecError,
  decodeBatch,
  encodeBatch,
  ESCAPE_KEY,
  tableFromHeader,
  type CodeTableEntry,
} from "../src/index.ts";
import { buildRawFrame, referenceCanonicalCodes } from "./helpers/frames.ts";

describe("receiver-side canonical reconstruction", () => {
  it("rebuilds identical codewords from (id, length) pairs alone", () => {
    const codebook = buildCodebook({
      methods: [
        { methodId: 100, frequency: 900 },
        { methodId: 200, frequency: 400 },
        { methodId: 300, frequency: 100 },
        { methodId: 400, frequency: 50 },
      ],
      escapeFrequency: 20,
      maxCodeLength: 4,
    });
    const headerEntries = codebook.symbols.map((symbol, index) => ({
      methodId: symbol.methodId,
      isEscape: symbol.isEscape,
      length: codebook.lengths[index]!,
    }));
    const { table } = tableFromHeader(4, headerEntries);
    for (const entry of codebook.table.entries) {
      const key = entry.isEscape ? ESCAPE_KEY : entry.methodId;
      assert.deepEqual(
        { length: table.byKey.get(key)!.length, code: table.byKey.get(key)!.code },
        { length: entry.length, code: entry.code },
      );
    }
  });

  it("ignores the order entries appeared in the header (canonical order is id-based)", () => {
    const entries = [
      // Header order is deliberately scrambled relative to canonical order
      // (length asc, id asc, escape last). Lengths are 1,2,3,3 -> Kraft == 1.
      { methodId: 900, isEscape: false, length: 3 },
      { methodId: 3, isEscape: false, length: 2 },
      { methodId: 0, isEscape: true, length: 3 },
      { methodId: 77, isEscape: false, length: 1 },
    ];
    // A frame whose header lists those entries in an arbitrary order with an
    // empty payload must decode identically to the canonical build.
    const frame = buildRawFrame({
      maxCodeLength: 3,
      entries,
      tokenCount: 0,
      payload: "",
    });
    const decoded = decodeBatch(frame);

    const reference = referenceCanonicalCodes(entries);
    for (const entry of decoded.table.entries) {
      const key = entry.isEscape ? "escape" : `method:${entry.methodId}`;
      assert.deepEqual(
        { length: entry.length, code: entry.code },
        reference.get(key),
        `symbol ${key}`,
      );
    }

    // And the decoder's table must equal one built from the canonical sort.
    const symbols = entries.map((entry) => ({
      methodId: entry.methodId,
      frequency: 1n,
      isEscape: entry.isEscape,
    }));
    const rebuilt = buildCanonicalTable(
      symbols,
      entries.map((entry) => entry.length),
      3,
    );
    for (const entry of rebuilt.entries) {
      const key = entry.isEscape ? ESCAPE_KEY : entry.methodId;
      assert.equal(decoded.table.byKey.get(key)!.code, entry.code);
    }
  });

  it("validates the code-length set before any payload is consumed", () => {
    // A frame with an invalid length set but a huge declared payload: the
    // error must be about the length set (reported at the header), proving the
    // payload was never examined.
    const frame = buildRawFrame({
      maxCodeLength: 3,
      entries: [
        { methodId: 1, isEscape: false, length: 1 },
        { methodId: 0, isEscape: true, length: 1 },
        { methodId: 2, isEscape: false, length: 3 }, // Kraft: 1/2+1/2+1/8 > 1
      ],
      tokenCount: 999_999,
      payload: "",
      payloadBitLength: 5_000_000,
    });
    assert.throws(
      () => decodeBatch(frame),
      (error: unknown) => {
        assert.ok(error instanceof CodecError);
        assert.equal(error.code, "CODE_LENGTH_SET_MISMATCH");
        assert.equal(error.bitPosition, 56); // entries start, before token count
        return true;
      },
    );
  });

  it("rejects an incomplete length set even when it is prefix-free", () => {
    // Lengths 2,2,2 over a 3-bit space: prefix-free but Kraft sum is 3/4.
    // Completeness is required so the code is optimal (no wasted capacity).
    const frame = buildRawFrame({
      maxCodeLength: 3,
      entries: [
        { methodId: 1, isEscape: false, length: 2 },
        { methodId: 2, isEscape: false, length: 2 },
        { methodId: 0, isEscape: true, length: 2 },
      ],
      tokenCount: 0,
      payload: "",
    });
    assert.throws(
      () => decodeBatch(frame),
      (error: unknown) => {
        assert.ok(error instanceof CodecError);
        assert.equal(error.code, "CODE_LENGTH_SET_MISMATCH");
        assert.match(error.message, /Kraft units 6 of 8/);
        return true;
      },
    );
  });

  it("decodes a frame produced with canonical codes even when table order differs from length order", () => {
    // High-frequency method 42 gets the shortest code; low-frequency method 1
    // is longer. Canonical order is (length, id), so method 1's *code* comes
    // after method 42's despite the id being smaller.
    const codebook = buildCodebook({
      methods: [
        { methodId: 42, frequency: 10_000 },
        { methodId: 1, frequency: 1 },
      ],
      escapeFrequency: 1,
      maxCodeLength: 2,
    });
    assert.deepEqual([...codebook.lengths], [1, 2, 2]);
    const entries: CodeTableEntry[] = codebook.table.entries;
    // Entries are in table order: 42 (len 1), 1 (len 2), escape (len 2).
    assert.deepEqual(
      entries.map((entry) => (entry.isEscape ? "ESC" : entry.methodId)),
      [42, 1, "ESC"],
    );
    assert.equal(entries[0]!.code, 0); // len 1 -> "0"
    assert.equal(entries[1]!.code, 0b10); // len 2, id 1 -> "10"
    assert.equal(entries[2]!.code, 0b11); // len 2, escape -> "11"

    const frame = encodeBatch(codebook, [{ methodId: 42 }, { methodId: 1 }]);
    const decoded = decodeBatch(frame.bytes);
    assert.deepEqual(decoded.methodIds, [42, 1]);
  });

  it("canonicalOrder never uses frequency, so frequencies need not be transmitted", () => {
    for (const L of [3, 4, 5]) {
      const codebook = buildCodebook({
        methods: [
          { methodId: 300, frequency: 5 },
          { methodId: 100, frequency: 5 },
          { methodId: 200, frequency: 5 },
        ],
        escapeFrequency: 5,
        maxCodeLength: L,
      });
      const withFakeWeights = codebook.symbols.map((symbol, index) => ({
        ...symbol,
        frequency: BigInt(10 ** 9 * (index + 1)),
      }));
      const order1 = canonicalOrder(codebook.symbols, codebook.lengths);
      const order2 = canonicalOrder(withFakeWeights, codebook.lengths);
      assert.deepEqual(order1, order2, `L=${L}: canonical order depends on frequency`);
    }
  });
});
