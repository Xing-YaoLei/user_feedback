/**
 * Optimal length-limited prefix-code length assignment.
 *
 * Given symbols already sorted by table order (frequency desc, method id asc,
 * escape last among equal frequencies), and a maximum codeword length `L`,
 * compute codeword lengths that
 *
 *   1. are non-decreasing in table order;
 *   2. describe a *complete* prefix code (`sum 2^-len == 1`, Kraft equality) —
 *      with positive weights an optimal length-limited prefix code can always
 *      be made complete, since spare capacity lets some codeword shrink;
 *   3. minimise `sum frequency[i] * length[i]`;
 *   4. among cost-optimal vectors, are the lexicographically smallest.
 *
 * ## Why non-decreasing is enough
 *
 * If `frequency[i] >= frequency[j]` but `length[i] > length[j]`, swapping the
 * two lengths preserves the length multiset (hence feasibility) and cannot
 * increase the cost. Repeated swapping produces a non-decreasing optimal
 * assignment. The lexicographic minimum is likewise non-decreasing, since every
 * inversion is lexicographically improved by the swap.
 *
 * ## DP over free leaves
 *
 * Symbols are placed left to right. All unused leaves stay at one depth `d`:
 * initially one free leaf at depth 0 (the whole code space). Placing the next
 * codeword at length `l >= d` expands every free leaf down to depth `l`
 * (`2^(l-d)` leaves each) and consumes exactly one:
 *
 *     free' = free * 2^(l-d) - 1      (at depth l)
 *
 * A complete code finishes with `free' == 0` after the last symbol. Since
 * `free <= 2^d` and `L <= 8`, the DP state `(free, depth)` has at most a few
 * thousand entries; n <= 32 makes this trivially fast.
 *
 * The DP keeps the minimum cost per state and, on ties, the lexicographically
 * smallest length prefix. Because the future depends only on `(free, depth)`,
 * this is exact. If several *different* length vectors have the same total
 * cost, the lexicographic tie-break is applied consistently across states and
 * at the final selection.
 */

import { CodecError } from "./errors.ts";

/** A symbol in table order. */
export interface WeightedSymbol {
  /** Unsigned 32-bit method id, or 0 for the escape pseudo-symbol. */
  methodId: number;
  /** Strictly positive integer weight. */
  frequency: bigint;
  /** True for the escape pseudo-symbol. */
  isEscape: boolean;
}

export interface LengthAssignment {
  /** Codeword lengths in the same order as the input symbols. */
  lengths: number[];
  /** Exact minimal cost `sum frequency * length`. */
  cost: bigint;
}

export interface OptimalLengthOptions {
  /** Maximum codeword length, an integer in `[1, 8]`. */
  maxCodeLength: number;
}

/**
 * A complete binary prefix code with `n` codewords of maximum length `L`
 * exists iff `n <= 2^L` (`n >= 2`; `n == 1` is handled separately). This is the
 * capacity test that produces `INSUFFICIENT_CAPACITY`.
 */
export function isFeasible(symbolCount: number, maxCodeLength: number): boolean {
  if (!Number.isInteger(symbolCount) || symbolCount <= 0) return false;
  if (!Number.isInteger(maxCodeLength) || maxCodeLength < 1) return false;
  return symbolCount <= 2 ** maxCodeLength;
}

/** Lexicographic comparison of two numeric arrays (a shorter prefix wins). */
export function lexicographicallyLess(
  a: readonly number[],
  b: readonly number[],
): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return a.length < b.length;
}

interface PathState {
  free: number;
  depth: number;
  cost: bigint;
  lengths: number[];
}

function pow2(exponent: number): number {
  // exponent is in [0, 8] at every call site; exact.
  return 1 << exponent;
}

/**
 * Compute the optimal length vector for already-sorted symbols.
 *
 * @throws {CodecError} `EMPTY_METHOD_SET`, `INVALID_MAX_CODE_LENGTH`,
 *   `INVALID_FREQUENCY`, or `INSUFFICIENT_CAPACITY`.
 */
export function computeOptimalLengths(
  symbols: readonly WeightedSymbol[],
  options: OptimalLengthOptions,
): LengthAssignment {
  const n = symbols.length;
  if (n === 0) {
    throw new CodecError("EMPTY_METHOD_SET", 0, "at least one symbol is required");
  }

  const L = options.maxCodeLength;
  if (!Number.isInteger(L) || L < 1 || L > 8) {
    throw new CodecError(
      "INVALID_MAX_CODE_LENGTH",
      0,
      `max code length must be an integer in [1, 8], got ${String(L)}`,
    );
  }

  for (let i = 0; i < n; i++) {
    const frequency = symbols[i]!.frequency;
    if (frequency <= 0n) {
      throw new CodecError(
        "INVALID_FREQUENCY",
        0,
        `frequency of symbol ${i} must be positive`,
      );
    }
  }

  if (!isFeasible(n, L)) {
    throw new CodecError(
      "INSUFFICIENT_CAPACITY",
      0,
      `${n} symbols cannot be encoded with codeword length <= ${L} (capacity ${2 ** L})`,
    );
  }

  // A single symbol cannot satisfy Kraft equality without a zero-length code.
  // The codebook builder always includes escape, so n >= 2 in practice.
  if (n === 1) {
    return { lengths: [1], cost: symbols[0]!.frequency };
  }

  let states = new Map<string, PathState>();
  states.set("1|0", { free: 1, depth: 0, cost: 0n, lengths: [] });

  for (let i = 0; i < n; i++) {
    const weight = symbols[i]!.frequency;
    const next = new Map<string, PathState>();

    for (const state of states.values()) {
      const firstLength = Math.max(state.depth, 1);
      for (let length = firstLength; length <= L; length++) {
        const free = state.free * pow2(length - state.depth) - 1;
        if (free < 0) continue;
        if (i === n - 1) {
          // Complete code: all capacity must be consumed.
          if (free !== 0) continue;
        } else if (free === 0) {
          continue; // symbols remain but no leaves left
        }

        const cost = state.cost + weight * BigInt(length);
        const lengths = state.lengths.concat(length);
        const key = `${free}|${length}`;
        const existing = next.get(key);
        if (
          existing === undefined ||
          cost < existing.cost ||
          (cost === existing.cost && lexicographicallyLess(lengths, existing.lengths))
        ) {
          next.set(key, { free, depth: length, cost, lengths });
        }
      }
    }

    if (next.size === 0) {
      throw new CodecError(
        "INSUFFICIENT_CAPACITY",
        0,
        `no complete length assignment with max length ${L} fits ${n} symbols`,
      );
    }
    states = next;
  }

  let best: PathState | undefined;
  for (const state of states.values()) {
    if (state.free !== 0) continue;
    if (
      best === undefined ||
      state.cost < best.cost ||
      (state.cost === best.cost && lexicographicallyLess(state.lengths, best.lengths))
    ) {
      best = state;
    }
  }

  if (best === undefined) {
    // isFeasible guarantees a complete code exists; defensive only.
    throw new CodecError(
      "INSUFFICIENT_CAPACITY",
      0,
      "no complete codeword-length assignment exists",
    );
  }

  return { lengths: best.lengths, cost: best.cost };
}
