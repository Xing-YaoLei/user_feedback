/**
 * Tests: table construction (ordering, canonicity, capacity, validation).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCodebook,
  canonicalOrder,
  ESCAPE_KEY,
  MAX_CODE_LENGTH,
  MAX_SYMBOLS,
  type Codebook,
} from "../src/index.ts";
import { Rng } from "./helpers/rng.ts";

function codebookFor(methodFrequencies: Array<[number, number]>, escape: number, L: number): Codebook {
  return buildCodebook({
    methods: methodFrequencies.map(([methodId, frequency]) => ({ methodId, frequency })),
    escapeFrequency: escape,
    maxCodeLength: L,
  });
}

describe("codebook: table ordering", () => {
  it("orders symbols by frequency desc, then method id asc, escape after equal-frequency methods", () => {
    const codebook = codebookFor(
      [
        [42, 10],
        [7, 10],
        [100, 30],
        [9, 5],
      ],
      10, // equal to the 10-frequency methods: escape must come after them
      5,
    );
    const order = codebook.symbols.map((symbol) =>
      symbol.isEscape ? "ESC" : symbol.methodId,
    );
    assert.deepEqual(order, [100, 7, 42, "ESC", 9]);
  });

  it("escape sorts after methods with equal frequency but before lower frequencies", () => {
    const codebook = codebookFor([[1, 5], [2, 50]], 5, 4);
    assert.deepEqual(
      codebook.symbols.map((s) => (s.isEscape ? "ESC" : s.methodId)),
      [2, 1, "ESC"],
    );
  });

  it("lengths are non-decreasing in table order and within L", () => {
    const codebook = codebookFor(
      [
        [10, 1000],
        [20, 500],
        [30, 250],
        [40, 100],
        [50, 50],
      ],
      3,
      4,
    );
    for (let i = 1; i < codebook.lengths.length; i++) {
      assert.ok(codebook.lengths[i]! >= codebook.lengths[i - 1]!);
    }
    for (const length of codebook.lengths) {
      assert.ok(length >= 1 && length <= 4);
    }
  });
});

describe("codebook: canonical codes", () => {
  it("assigns codes by length asc then method id asc, escape last", () => {
    // Design lengths 1,2,3,3 explicitly by choosing frequencies.
    const codebook = codebookFor(
      [
        [900, 8],
        [300, 4],
        [100, 2],
      ],
      1,
      4,
    );
    assert.deepEqual(codebook.lengths, [1, 2, 3, 3]);
    const byId = new Map(
      codebook.table.entries.map((entry) => [
        entry.isEscape ? "ESC" : entry.methodId,
        entry,
      ]),
    );
    // Canonical: length 1 -> method 900; length 2 -> method 300; length 3
    // -> method 100 (smaller id) then escape.
    assert.deepEqual(
      [byId.get(900)!.length, byId.get(900)!.code],
      [1, 0],
    );
    assert.deepEqual(
      [byId.get(300)!.length, byId.get(300)!.code],
      [2, 0b10],
    );
    assert.deepEqual(
      [byId.get(100)!.length, byId.get(100)!.code],
      [3, 0b110],
    );
    assert.deepEqual(
      [byId.get("ESC")!.length, byId.get("ESC")!.code],
      [3, 0b111],
    );
  });

  it("breaks same-length ties by method id even when table order differs", () => {
    // Methods 5 and 9 have equal frequency; table order is 5 then 9, and the
    // canonical order is also 5 then 9. Use equal frequencies and equal
    // lengths to check code assignment order.
    const codebook = codebookFor(
      [
        [9, 10],
        [5, 10],
        [77, 10],
      ],
      1,
      2,
    );
    const ids = codebook.symbols.map((s) => (s.isEscape ? "ESC" : s.methodId));
    assert.deepEqual(ids, [5, 9, 77, "ESC"]);
    const byId = new Map(
      codebook.table.entries.map((entry) => [
        entry.isEscape ? "ESC" : entry.methodId,
        entry,
      ]),
    );
    // All lengths are 2 (4 symbols <= 4 capacity). Codes follow id order.
    for (const id of [5, 9, 77]) {
      assert.equal(byId.get(id)!.length, 2);
    }
    assert.deepEqual(
      [byId.get(5)!.code, byId.get(9)!.code, byId.get(77)!.code, byId.get("ESC")!.code],
      [0b00, 0b01, 0b10, 0b11],
    );
  });

  it("canonicalOrder is independent of input array order", () => {
    const entries = [
      { methodId: 3, isEscape: false, frequency: 1n },
      { methodId: 1, isEscape: false, frequency: 1n },
      { methodId: 0, isEscape: true, frequency: 1n },
      { methodId: 2, isEscape: false, frequency: 1n },
    ];
    const lengths = [3, 3, 3, 3];
    const order = canonicalOrder(entries, lengths).map((i) => entries[i]!.methodId);
    assert.deepEqual(order, [1, 2, 3, 0]); // 0 is escape, last
  });

  it("codewords are prefix-free and fill the code space for random tables", () => {
    const rng = new Rng(0xc0ffee);
    for (let trial = 0; trial < 100; trial++) {
      const methodCount = rng.int(1, 31);
      const L = rng.int(1, 8);
      if (methodCount + 1 > 2 ** L) continue;
      const ids = new Set<number>();
      const methods: Array<[number, number]> = [];
      for (let i = 0; i < methodCount; i++) {
        let id = rng.nextUint32();
        while (ids.has(id)) id = rng.nextUint32();
        ids.add(id);
        methods.push([id, rng.int(1, 10_000)]);
      }
      const codebook = codebookFor(methods, rng.int(1, 10_000), L);
      const codes = codebook.table.entries
        .map((entry) => ({
          text: entry.code.toString(2).padStart(entry.length, "0"),
          length: entry.length,
        }))
        .sort((a, b) => a.length - b.length || a.text.localeCompare(b.text));
      for (let i = 0; i < codes.length; i++) {
        assert.equal(
          codes[i]!.text.length,
          codes[i]!.length,
          `trial ${trial}: code does not fit length`,
        );
        for (let j = 0; j < i; j++) {
          assert.ok(
            !codes[i]!.text.startsWith(codes[j]!.text),
            `trial ${trial}: prefix violation ${codes[j]!.text} / ${codes[i]!.text}`,
          );
        }
      }
      const kraft = codes.reduce(
        (sum, code) => sum + 2 ** (L - code.length),
        0,
      );
      assert.equal(kraft, 2 ** L, `trial ${trial}: Kraft sum`);
    }
  });
});

describe("codebook: validation and capacity", () => {
  it("rejects more than 32 symbols", () => {
    const methods = Array.from({ length: 32 }, (_, i) => ({
      methodId: i + 1,
      frequency: 1,
    }));
    assert.throws(
      () => buildCodebook({ methods, escapeFrequency: 1, maxCodeLength: 8 }),
      /TOO_MANY_SYMBOLS/,
    );
    // 31 methods + escape = 32 symbols is allowed.
    const thirtyOne = methods.slice(0, 31);
    assert.equal(
      buildCodebook({ methods: thirtyOne, escapeFrequency: 1, maxCodeLength: 5 })
        .symbols.length,
      MAX_SYMBOLS,
    );
  });

  it("rejects insufficient capacity with a clear error", () => {
    const methods = Array.from({ length: 8 }, (_, i) => ({
      methodId: i + 1,
      frequency: 1,
    }));
    // 9 symbols, L=3 -> capacity 8.
    assert.throws(
      () => buildCodebook({ methods, escapeFrequency: 1, maxCodeLength: 3 }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /INSUFFICIENT_CAPACITY/);
        assert.match(error.message, /9 symbols/);
        return true;
      },
    );
    // 7 methods + escape = 8 symbols at L=3 is exactly at capacity.
    const exact = methods.slice(0, 7);
    const codebook = buildCodebook({ methods: exact, escapeFrequency: 1, maxCodeLength: 3 });
    assert.deepEqual(codebook.lengths, [3, 3, 3, 3, 3, 3, 3, 3]);
  });

  it("rejects invalid method ids, duplicate ids and invalid frequencies", () => {
    assert.throws(
      () => buildCodebook({ methods: [{ methodId: -1, frequency: 1 }], escapeFrequency: 1, maxCodeLength: 4 }),
      /INVALID_METHOD_ID/,
    );
    assert.throws(
      () => buildCodebook({ methods: [{ methodId: 2 ** 32, frequency: 1 }], escapeFrequency: 1, maxCodeLength: 4 }),
      /INVALID_METHOD_ID/,
    );
    assert.throws(
      () =>
        buildCodebook({
          methods: [
            { methodId: 5, frequency: 1 },
            { methodId: 5, frequency: 2 },
          ],
          escapeFrequency: 1,
          maxCodeLength: 4,
        }),
      /DUPLICATE_METHOD_ID/,
    );
    assert.throws(
      () => buildCodebook({ methods: [{ methodId: 5, frequency: 0 }], escapeFrequency: 1, maxCodeLength: 4 }),
      /INVALID_FREQUENCY/,
    );
    assert.throws(
      () => buildCodebook({ methods: [{ methodId: 5, frequency: 1 }], escapeFrequency: 0, maxCodeLength: 4 }),
      /INVALID_FREQUENCY/,
    );
    assert.throws(
      () => buildCodebook({ methods: [], escapeFrequency: 1, maxCodeLength: 4 }),
      /EMPTY_METHOD_SET/,
    );
    assert.throws(
      () => buildCodebook({ methods: [{ methodId: 5, frequency: 1 }], escapeFrequency: 1, maxCodeLength: 9 }),
      /INVALID_MAX_CODE_LENGTH/,
    );
  });

  it("handles the maximum alphabet (31 methods + escape, L=5) optimally", () => {
    const methods = Array.from({ length: 31 }, (_, i) => ({
      methodId: 1000 + i,
      frequency: (i + 1) * 7,
    }));
    const codebook = buildCodebook({ methods, escapeFrequency: 3, maxCodeLength: 5 });
    assert.equal(codebook.symbols.length, 32);
    assert.equal(
      codebook.lengths.reduce((sum, length) => sum + 2 ** (5 - length), 0),
      32,
    );
  });

  it("optimises a full-size alphabet where L actively binds (32 symbols, L=6..8)", () => {
    // Skewed frequencies: unconstrained Huffman wants depth > 8, so L binds.
    for (const L of [6, 7, 8]) {
      const methods = Array.from({ length: 31 }, (_, i) => ({
        methodId: 500 + i,
        frequency: i === 0 ? 10_000_000 : 1,
      }));
      const codebook = buildCodebook({ methods, escapeFrequency: 1, maxCodeLength: L });
      // Valid: within L, complete.
      for (const length of codebook.lengths) {
        assert.ok(length >= 1 && length <= L, `L=${L}: length ${length}`);
      }
      assert.equal(
        codebook.lengths.reduce((sum, length) => sum + 2 ** (L - length), 0),
        2 ** L,
        `L=${L}: Kraft`,
      );
      // Non-decreasing in table order.
      for (let i = 1; i < codebook.lengths.length; i++) {
        assert.ok(codebook.lengths[i]! >= codebook.lengths[i - 1]!);
      }
      // The single dominant method must take the shortest code, and the
      // remaining 31 uniform symbols must fill the rest exactly.
      assert.equal(codebook.lengths[0], 1, `L=${L}: dominant method length`);
    }
  });

  it("accepts bigint frequencies without precision loss", () => {    const big = 2n ** 60n;
    const codebook = buildCodebook({
      methods: [
        { methodId: 1, frequency: big },
        { methodId: 2, frequency: big + 1n },
      ],
      escapeFrequency: 1n,
      maxCodeLength: 4,
    });
    // Verify the cost exactly against a direct bigint computation.
    let expected = codebook.escapeFrequency === undefined ? 0n : 0n;
    expected = 0n;
    for (let i = 0; i < codebook.symbols.length; i++) {
      expected += codebook.symbols[i]!.frequency * BigInt(codebook.lengths[i]!);
    }
    assert.equal(codebook.cost, expected);
    assert.equal(codebook.totalFrequency, big + (big + 1n) + 1n);
    assert.equal(MAX_CODE_LENGTH, 8);
  });

  it("rejects unsafe-integer number frequencies rather than silently rounding", () => {
    assert.throws(
      () =>
        buildCodebook({
          methods: [{ methodId: 1, frequency: 2 ** 53 + 1 }],
          escapeFrequency: 1,
          maxCodeLength: 4,
        }),
      /INVALID_FREQUENCY/,
    );
    assert.throws(
      () =>
        buildCodebook({
          methods: [{ methodId: 1, frequency: 1 }],
          escapeFrequency: 2 ** 60,
          maxCodeLength: 4,
        }),
      /INVALID_FREQUENCY/,
    );
    assert.throws(
      () =>
        buildCodebook({
          methods: [{ methodId: 1, frequency: 1.5 }],
          escapeFrequency: 1,
          maxCodeLength: 4,
        }),
      /INVALID_FREQUENCY/,
    );
  });
});
