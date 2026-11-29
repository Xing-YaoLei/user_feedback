/**
 * Tests: length-vector optimality against an independent brute-force search.
 *
 * Every test here checks the *actual objective* (max length respected, Kraft
 * complete, minimum weighted cost, lexicographic tie-break) — not merely that
 * encoding round-trips.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  computeOptimalLengths,
  isFeasible,
  lexicographicallyLess,
  type WeightedSymbol,
} from "../src/lengths.ts";
import {
  allFeasibleLengthVectors,
  bruteForceMinCostAnyOrder,
  bruteForceOptimal,
  multiplicityOptimal,
} from "./helpers/bruteforce.ts";
import { Rng } from "./helpers/rng.ts";

function symbol(id: number, frequency: bigint, isEscape = false): WeightedSymbol {
  return { methodId: id, frequency, isEscape };
}

function sortedByFrequencyDesc(symbols: WeightedSymbol[]): WeightedSymbol[] {
  return symbols.slice().sort((a, b) => {
    if (a.frequency !== b.frequency) return a.frequency > b.frequency ? -1 : 1;
    if (a.isEscape !== b.isEscape) return a.isEscape ? 1 : -1;
    return a.methodId - b.methodId;
  });
}

function kraftUnits(lengths: readonly number[], maxCodeLength: number): number {
  return lengths.reduce((sum, length) => sum + 2 ** (maxCodeLength - length), 0);
}

describe("length vector: exhaustive small cases", () => {
  it("matches brute force for every 2..8 symbol set with equal frequencies, L = 1..8", () => {
    for (let n = 2; n <= 8; n++) {
      for (let L = 1; L <= 8; L++) {
        if (n > 2 ** L) continue;
        const frequencies = new Array<bigint>(n).fill(1n);
        const symbols = frequencies.map((f, i) => symbol(i + 1, f));
        const expected = bruteForceOptimal(frequencies, L)!;
        const actual = computeOptimalLengths(sortedByFrequencyDesc(symbols), {
          maxCodeLength: L,
        });
        assert.deepEqual(
          actual.lengths,
          expected.lengths,
          `n=${n} L=${L} lengths`,
        );
        assert.equal(actual.cost, expected.cost, `n=${n} L=${L} cost`);
      }
    }
  });

  it("matches brute force for all Fibonacci-like weight sequences, n <= 8", () => {
    // Fibonacci weights stress the optimum hard: they are the canonical worst
    // case for length limiting (Huffman depths grow without bound).
    let a = 1n;
    let b = 1n;
    const fib: bigint[] = [];
    for (let i = 0; i < 8; i++) {
      fib.push(a);
      [a, b] = [b, a + b];
    }
    for (let n = 2; n <= 8; n++) {
      for (let L = 3; L <= 8; L++) {
        if (n > 2 ** L) continue;
        const frequencies = fib.slice(0, n).reverse(); // descending
        const symbols = frequencies.map((f, i) => symbol(i + 1, f));
        const expected = bruteForceOptimal(frequencies, L)!;
        const actual = computeOptimalLengths(sortedByFrequencyDesc(symbols), {
          maxCodeLength: L,
        });
        assert.deepEqual(actual.lengths, expected.lengths, `fib n=${n} L=${L}`);
        assert.equal(actual.cost, expected.cost, `fib n=${n} L=${L} cost`);
      }
    }
  });

  it("matches brute force for random weight vectors (400 seeded cases)", () => {
    const rng = new Rng(0x1234abcd);
    let checked = 0;
    for (let trial = 0; trial < 400; trial++) {
      const n = rng.int(2, 8);
      const L = rng.int(1, 8);
      if (n > 2 ** L) continue;
      const raw: bigint[] = [];
      for (let i = 0; i < n; i++) raw.push(rng.big(1n, 10_000n));
      raw.sort((x, y) => (x > y ? -1 : x < y ? 1 : 0));
      const symbols = raw.map((f, i) => symbol(i + 1, f));
      const expected = bruteForceOptimal(raw, L);
      if (expected === null) continue;
      const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
      assert.deepEqual(
        actual.lengths,
        expected.lengths,
        `trial ${trial} n=${n} L=${L} weights=${raw.map(String).join(",")}`,
      );
      assert.equal(actual.cost, expected.cost, `trial ${trial} cost`);
      checked += 1;
    }
    assert.ok(checked > 100, `expected many checked cases, got ${checked}`);
  });

  it("matches brute force with bigint frequencies above 2^53", () => {
    const frequencies = [2n ** 60n + 3n, 2n ** 59n + 1n, 7n, 3n, 1n];
    for (let L = 3; L <= 8; L++) {
      const symbols = frequencies.map((f, i) => symbol(i + 1, f));
      const expected = bruteForceOptimal(frequencies, L)!;
      const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
      assert.deepEqual(actual.lengths, expected.lengths, `L=${L}`);
      assert.equal(actual.cost, expected.cost, `L=${L} cost`);
    }
  });

  it("non-decreasing restriction loses nothing: matches min over ALL length orders", () => {
    // The theory says an optimal assignment can be sorted by weight. Verify on
    // every assignment (any order) for small n, which would catch a case where
    // the non-decreasing restriction were too strong.
    const rng = new Rng(0xabcdef01);
    let checked = 0;
    for (let trial = 0; trial < 120; trial++) {
      const n = rng.int(2, 5);
      const L = rng.int(2, 5);
      if (n > 2 ** L) continue;
      const raw: bigint[] = [];
      for (let i = 0; i < n; i++) raw.push(rng.big(1n, 500n));
      raw.sort((x, y) => (x > y ? -1 : x < y ? 1 : 0));
      const symbols = raw.map((f, i) => symbol(i + 1, f));
      const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
      const globalMin = bruteForceMinCostAnyOrder(raw, L);
      assert.ok(globalMin !== null);
      assert.equal(
        actual.cost,
        globalMin,
        `trial ${trial} n=${n} L=${L} weights=${raw.map(String).join(",")}`,
      );
      checked += 1;
    }
    assert.ok(checked > 40, `expected many checked cases, got ${checked}`);
  });
});

describe("length vector: structural invariants", () => {
  it("always produces a non-decreasing, Kraft-complete vector within L", () => {
    const rng = new Rng(0xfeedface);
    for (let trial = 0; trial < 300; trial++) {
      const n = rng.int(1, 32);
      const L = rng.int(1, 8);
      if (!isFeasible(n, L)) continue;
      const frequencies: bigint[] = [];
      for (let i = 0; i < n; i++) frequencies.push(rng.big(1n, 1n << 30n));
      frequencies.sort((x, y) => (x > y ? -1 : x < y ? 1 : 0));
      const symbols = frequencies.map((f, i) => symbol(i + 1, f));
      const { lengths, cost } = computeOptimalLengths(symbols, {
        maxCodeLength: L,
      });

      assert.equal(lengths.length, n);
      for (let i = 0; i < n; i++) {
        assert.ok(
          Number.isInteger(lengths[i]) && lengths[i]! >= 1 && lengths[i]! <= L,
          `trial ${trial}: length ${lengths[i]} out of [1, ${L}]`,
        );
        if (i > 0) {
          assert.ok(
            lengths[i]! >= lengths[i - 1]!,
            `trial ${trial}: lengths not non-decreasing at ${i}`,
          );
        }
      }
      if (n === 1) {
        // Documented degenerate case: one symbol, one bit, Kraft sum 1/2.
        assert.deepEqual(lengths, [1]);
        assert.equal(cost, frequencies[0]);
        continue;
      }
      assert.equal(
        kraftUnits(lengths, L),
        2 ** L,
        `trial ${trial}: Kraft sum not exactly 1`,
      );
      let expectedCost = 0n;
      for (let i = 0; i < n; i++) expectedCost += frequencies[i]! * BigInt(lengths[i]!);
      assert.equal(cost, expectedCost, `trial ${trial}: cost mismatch`);
    }
  });

  it("lexicographic tie-break agrees with exhaustive scan of the tie set", () => {
    // For a handful of weight vectors, find all feasible vectors, take those
    // of minimal cost, and require the DP result to be the lexicographic min.
    const cases: Array<{ frequencies: bigint[]; L: number }> = [
      { frequencies: [1n, 1n, 1n, 1n], L: 2 },
      { frequencies: [1n, 1n, 1n, 1n], L: 3 },
      { frequencies: [1n, 1n, 1n, 1n, 1n, 1n], L: 3 },
      { frequencies: [2n, 2n, 1n, 1n], L: 3 },
      { frequencies: [5n, 5n, 5n, 5n, 5n], L: 3 },
      { frequencies: [1n, 1n, 1n, 1n, 1n, 1n, 1n, 1n], L: 3 },
      { frequencies: [3n, 3n, 3n, 3n, 3n, 3n], L: 4 },
      { frequencies: [1n, 1n, 1n, 1n], L: 4 },
    ];
    for (const { frequencies, L } of cases) {
      const all = allFeasibleLengthVectors(frequencies.length, L);
      assert.ok(all.length > 0, `no feasible vectors for n=${frequencies.length} L=${L}`);
      let bestCost: bigint | null = null;
      let bestVector: number[] | null = null;
      for (const vector of all) {
        let cost = 0n;
        for (let i = 0; i < vector.length; i++) {
          cost += frequencies[i]! * BigInt(vector[i]!);
        }
        if (
          bestCost === null ||
          cost < bestCost ||
          (cost === bestCost && lexicographicallyLess(vector, bestVector!))
        ) {
          bestCost = cost;
          bestVector = vector.slice();
        }
      }
      const symbols = frequencies.map((f, i) => symbol(i + 1, f));
      const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
      assert.deepEqual(
        actual.lengths,
        bestVector,
        `weights=${frequencies.map(String).join(",")} L=${L}`,
      );
      assert.equal(actual.cost, bestCost);
    }
  });

  it("selects the lexicographic minimum among genuine multiple minimisers", () => {
    // Search for weight vectors whose feasible set has more than one minimum
    // cost vector, so the tie-break is actually exercised (not vacuous).
    const rng = new Rng(0x71337);
    let tieCases = 0;
    for (let trial = 0; trial < 400; trial++) {
      const n = rng.int(3, 6);
      const L = rng.int(2, 4);
      if (n > 2 ** L) continue;
      const frequencies: bigint[] = [];
      for (let i = 0; i < n; i++) frequencies.push(BigInt(rng.int(1, 6)));
      frequencies.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
      const all = allFeasibleLengthVectors(n, L);
      const costs = all.map((vector) => {
        let cost = 0n;
        for (let i = 0; i < n; i++) cost += frequencies[i]! * BigInt(vector[i]!);
        return cost;
      });
      const minCost = costs.reduce((min, cost) => (cost < min ? cost : min), costs[0]!);
      const minimisers = all.filter((_, index) => costs[index] === minCost);
      if (minimisers.length < 2) continue;
      tieCases += 1;

      let lexMin = minimisers[0]!;
      for (const vector of minimisers) {
        if (lexicographicallyLess(vector, lexMin)) lexMin = vector;
      }
      const symbols = frequencies.map((f, i) => symbol(i + 1, f));
      const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
      assert.deepEqual(
        actual.lengths,
        lexMin,
        `weights=${frequencies.map(String).join(",")} L=${L} ` +
          `minimisers=${JSON.stringify(minimisers)}`,
      );
      assert.equal(actual.cost, minCost);
    }
    assert.ok(tieCases > 5, `expected several genuine tie cases, got ${tieCases}`);
  });

  it("does not confuse cost with a greedy/shortest-first assignment", () => {
    // Weights 8,4,2,2,1,1,1,1: an unconstrained Huffman code has depth 5.
    // With L=3 the optimum is lengths [2,2,3,3,3,3,3,3]? Verify by brute force
    // and assert the DP agrees; this catches "sum of lengths" heuristics.
    const frequencies = [8n, 4n, 2n, 2n, 1n, 1n, 1n, 1n];
    const L = 3;
    const expected = bruteForceOptimal(frequencies, L)!;
    const symbols = frequencies.map((f, i) => symbol(i + 1, f));
    const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
    assert.deepEqual(actual.lengths, expected.lengths);
    // Independently sum the cost.
    let cost = 0n;
    for (let i = 0; i < frequencies.length; i++) {
      cost += frequencies[i]! * BigInt(expected.lengths[i]!);
    }
    assert.equal(actual.cost, cost);
  });

  it("reports INSUFFICIENT_CAPACITY when n > 2^L and succeeds at n == 2^L", () => {
    for (let L = 1; L <= 8; L++) {
      const atCapacity = 2 ** L;
      const symbols = new Array<WeightedSymbol>(atCapacity)
        .fill(symbol(1, 1n))
        .map((_, i) => symbol(i + 1, 1n));
      const result = computeOptimalLengths(symbols, { maxCodeLength: L });
      assert.deepEqual(result.lengths, new Array<number>(atCapacity).fill(L));

      if (atCapacity < 32) {
        const tooMany = symbols.concat([symbol(999, 1n)]);
        assert.throws(
          () => computeOptimalLengths(tooMany, { maxCodeLength: L }),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /INSUFFICIENT_CAPACITY/);
            return true;
          },
        );
      }
    }
  });

  it("isFeasible matches the n <= 2^L rule", () => {
    for (let L = 1; L <= 8; L++) {
      for (let n = 1; n <= 33; n++) {
        assert.equal(isFeasible(n, L), n > 0 && n <= 2 ** L, `n=${n} L=${L}`);
      }
    }
    assert.equal(isFeasible(0, 8), false);
    assert.equal(isFeasible(3, 0), false);
    assert.equal(isFeasible(3, 1.5), false);
  });

  it("rejects invalid max code length and non-positive frequencies", () => {
    const symbols = [symbol(1, 1n), symbol(2, 1n)];
    for (const L of [0, 9, -1, 2.5, Number.NaN]) {
      assert.throws(
        () => computeOptimalLengths(symbols, { maxCodeLength: L }),
        /INVALID_MAX_CODE_LENGTH/,
      );
    }
    assert.throws(
      () => computeOptimalLengths([symbol(1, 0n), symbol(2, 1n)], { maxCodeLength: 4 }),
      /INVALID_FREQUENCY/,
    );
    assert.throws(() => computeOptimalLengths([], { maxCodeLength: 4 }), /EMPTY_METHOD_SET/);
  });
});

describe("length vector: large alphabets cross-checked by multiplicity enumeration", () => {
  it("agrees with the count-vector reference for every n and L (n <= 32)", () => {
    // Exhaustive across the whole feasible parameter box with varied weights.
    const weightPatterns: Array<(n: number) => bigint[]> = [
      (n) => new Array<bigint>(n).fill(1n),
      (n) => Array.from({ length: n }, (_, i) => BigInt(n - i)),
      (n) => Array.from({ length: n }, (_, i) => BigInt(2 ** Math.min(i, 30))),
      (n) =>
        Array.from({ length: n }, (_, i) => BigInt(((i * 37 + 11) % 97) + 1)).sort((a, b) =>
          a > b ? -1 : a < b ? 1 : 0,
        ),
      (n) => {
        const out: bigint[] = [];
        let a = 1n;
        let b = 1n;
        for (let i = 0; i < n; i++) {
          out.push(a);
          [a, b] = [b, a + b];
        }
        return out.reverse();
      },
    ];
    for (let L = 1; L <= 8; L++) {
      for (let n = 2; n <= Math.min(32, 2 ** L); n++) {
        for (const [patternIndex, pattern] of weightPatterns.entries()) {
          const raw = pattern(n);
          const frequencies = raw.slice().sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
          const symbols = frequencies.map((f, i) => symbol(i + 1, f));
          const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
          const reference = multiplicityOptimal(frequencies, L);
          assert.ok(reference !== null, `L=${L} n=${n} pattern=${patternIndex}`);
          assert.deepEqual(
            actual.lengths,
            reference.lengths,
            `L=${L} n=${n} pattern=${patternIndex} ${frequencies.map(String).join(",")}`,
          );
          assert.equal(actual.cost, reference.cost, `L=${L} n=${n} pattern=${patternIndex}`);
        }
      }
    }
  });

  it("agrees with the multiplicity reference on 250 random full-size alphabets", () => {
    const rng = new Rng(0x9e3779b9);
    let checked = 0;
    for (let trial = 0; trial < 250; trial++) {
      const n = rng.int(2, 32);
      const L = rng.int(1, 8);
      if (n > 2 ** L) continue;
      const frequencies: bigint[] = [];
      for (let i = 0; i < n; i++) frequencies.push(rng.big(1n, 1n << 40n));
      frequencies.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
      const symbols = frequencies.map((f, i) => symbol(i + 1, f));
      const actual = computeOptimalLengths(symbols, { maxCodeLength: L });
      const reference = multiplicityOptimal(frequencies, L)!;
      assert.deepEqual(actual.lengths, reference.lengths, `trial ${trial} n=${n} L=${L}`);
      assert.equal(actual.cost, reference.cost, `trial ${trial} n=${n} L=${L}`);
      checked += 1;
    }
    assert.ok(checked > 100, `expected many checked cases, got ${checked}`);
  });
});
