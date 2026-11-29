/**
 * Tests: the computed weighted cost is the *actual* payload size, and no
 * feasible length vector within `L` beats it for the same token stream.
 *
 * This closes the loop between the optimisation objective and the bytes on the
 * wire: a code that round-trips but wastes bits fails here.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCodebook,
  computeOptimalLengths,
  encodeBatch,
  ESCAPE_KEY,
  type Codebook,
  type StreamToken,
  type WeightedSymbol,
} from "../src/index.ts";
import { bruteForceOptimal } from "./helpers/bruteforce.ts";
import { Rng } from "./helpers/rng.ts";

/** Tokens reproducing each symbol exactly `frequency` times. */
function tokensForFrequencies(
  codebook: Codebook,
  unknownFrequencies: bigint[],
): StreamToken[] {
  const tokens: StreamToken[] = [];
  for (const symbol of codebook.symbols) {
    if (symbol.isEscape) continue;
    for (let i = 0n; i < symbol.frequency; i++) tokens.push({ methodId: symbol.methodId });
  }
  const escape = codebook.table.byKey.get(ESCAPE_KEY)!;
  void escape;
  for (const [index, frequency] of unknownFrequencies.entries()) {
    for (let i = 0n; i < frequency; i++) tokens.push({ methodId: 0xf0000000 + index });
  }
  return tokens;
}

describe("end-to-end optimality", () => {
  it("payload bit length equals cost plus 32 raw bits per escape occurrence", () => {
    // The weighted cost counts each escape occurrence once at its codeword
    // length. An actual unknown method additionally carries 32 raw id bits,
    // so the exact payload size is cost + 32 * (escape occurrences).
    const cases: Array<{ methods: Array<[number, number]>; escape: number; L: number }> = [
      { methods: [[1, 800], [2, 200], [3, 50]], escape: 10, L: 5 },
      { methods: [[10, 7], [20, 3]], escape: 1, L: 2 },
      { methods: [[1, 1]], escape: 1, L: 1 },
      { methods: Array.from({ length: 31 }, (_, i) => [i + 1, (i + 1) * 13] as [number, number]), escape: 17, L: 5 },
    ];
    for (const { methods, escape, L } of cases) {
      const codebook = buildCodebook({
        methods: methods.map(([methodId, frequency]) => ({ methodId, frequency })),
        escapeFrequency: escape,
        maxCodeLength: L,
      });
      const tokens = tokensForFrequencies(codebook, [BigInt(escape)]);
      const frame = encodeBatch(codebook, tokens);
      assert.equal(
        frame.payloadBitLength,
        Number(codebook.cost) + 32 * escape,
        `methods=${methods.length} L=${L}`,
      );
      assert.equal(
        frame.payloadBitLength,
        codebook.lengths.reduce(
          (sum, length, index) => sum + length * Number(codebook.symbols[index]!.frequency),
          0,
        ) + 32 * escape,
      );
    }
  });

  it("unknown methods cost exactly escapeLength + 32 bits each", () => {
    const codebook = buildCodebook({
      methods: [
        { methodId: 1, frequency: 100 },
        { methodId: 2, frequency: 50 },
        { methodId: 3, frequency: 25 },
      ],
      escapeFrequency: 3,
      maxCodeLength: 4,
    });
    const escapeLength = codebook.table.byKey.get(ESCAPE_KEY)!.length;

    const unknownOnly: StreamToken[] = Array.from({ length: 9 }, (_, i) => ({
      methodId: 0x10000000 + i,
    }));
    assert.equal(encodeBatch(codebook, unknownOnly).payloadBitLength, 9 * (escapeLength + 32));

    // Mixed: known ids contribute their codeword lengths only.
    const mixed: StreamToken[] = [
      { methodId: 1 },
      { methodId: 0x20000001 },
      { methodId: 2 },
      { methodId: 0x20000002 },
      { methodId: 3 },
    ];
    const expected =
      codebook.table.byKey.get(1)!.length +
      codebook.table.byKey.get(2)!.length +
      codebook.table.byKey.get(3)!.length +
      2 * (escapeLength + 32);
    assert.equal(encodeBatch(codebook, mixed).payloadBitLength, expected);
  });

  it("no feasible length vector within L is cheaper than the chosen one (100 seeded codebooks)", () => {
    const rng = new Rng(0x1234567);
    let checked = 0;
    for (let trial = 0; trial < 100; trial++) {
      const methodCount = rng.int(1, 5);
      const L = rng.int(2, 6);
      if (methodCount + 1 > 2 ** L) continue;
      const methods: Array<{ methodId: number; frequency: bigint }> = [];
      const idsUsed = new Set<number>();
      for (let i = 0; i < methodCount; i++) {
        let id = rng.int(1, 1000);
        while (idsUsed.has(id)) id = rng.int(1, 1000);
        idsUsed.add(id);
        methods.push({ methodId: id, frequency: rng.big(1n, 1000n) });
      }
      const escapeFrequency = rng.big(1n, 1000n);
      const codebook = buildCodebook({
        methods,
        escapeFrequency,
        maxCodeLength: L,
      });

      // Reconstruct the sorted weight vector and ask brute force for the true
      // optimum (non-decreasing vectors, which suffices by exchange).
      const sorted: WeightedSymbol[] = codebook.symbols;
      const frequencies = sorted.map((symbol) => symbol.frequency);
      const reference = bruteForceOptimal(frequencies, L);
      assert.ok(reference !== null, `trial ${trial}: brute force found nothing`);
      assert.deepEqual(
        [...codebook.lengths],
        reference.lengths,
        `trial ${trial} n=${frequencies.length} L=${L} weights=${frequencies.map(String).join(",")}`,
      );
      assert.equal(codebook.cost, reference.cost, `trial ${trial} cost`);
      checked += 1;
    }
    assert.ok(checked >= 40, `expected many cases, got ${checked}`);
  });

  it("computeOptimalLengths result is what buildCodebook uses (no drift)", () => {
    const methods = [
      { methodId: 5, frequency: 400 },
      { methodId: 6, frequency: 300 },
      { methodId: 7, frequency: 200 },
      { methodId: 8, frequency: 100 },
    ];
    const codebook = buildCodebook({ methods, escapeFrequency: 25, maxCodeLength: 4 });
    const recomputed = computeOptimalLengths(codebook.symbols, { maxCodeLength: 4 });
    assert.deepEqual([...codebook.lengths], recomputed.lengths);
    assert.equal(codebook.cost, recomputed.cost);
  });
});
