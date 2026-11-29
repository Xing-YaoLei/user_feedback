/**
 * Independent brute-force reference for the optimal length vector.
 *
 * Enumerates every non-decreasing length vector over `[1, L]` for `n` symbols,
 * keeps the complete (Kraft-equal) ones, and picks the minimum cost with the
 * lexicographic tie-break. Exponential, so only used for small n (n <= 8).
 *
 * This deliberately shares no code with `src/lengths.ts`: it walks the length
 * vector directly instead of using the leaf-accounting DP, so a bug in the
 * DP's recurrence or pruning shows up as a disagreement.
 */

export interface BruteForceResult {
  lengths: number[];
  cost: bigint;
}

export function bruteForceOptimal(
  frequencies: readonly bigint[],
  maxCodeLength: number,
): BruteForceResult | null {
  const n = frequencies.length;
  if (n === 0) return null;
  if (n === 1) return { lengths: [1], cost: frequencies[0]! };

  let best: BruteForceResult | null = null;
  const lengths = new Array<number>(n).fill(1);

  const consider = (): void => {
    // Kraft equality with exact integer arithmetic: sum 2^(L-len) == 2^L.
    let units = 0;
    const capacity = 2 ** maxCodeLength;
    for (const length of lengths) units += capacity / 2 ** length;
    if (units !== capacity) return;
    let cost = 0n;
    for (let i = 0; i < n; i++) cost += frequencies[i]! * BigInt(lengths[i]!);
    if (
      best === null ||
      cost < best.cost ||
      (cost === best.cost && lexLess(lengths, best.lengths))
    ) {
      best = { lengths: lengths.slice(), cost };
    }
  };

  // Enumerate non-decreasing vectors: lengths[i] in [lengths[i-1], L].
  const recurse = (index: number, minimum: number): void => {
    if (index === n) {
      consider();
      return;
    }
    // Pruning: remaining capacity must still be reachable.
    for (let length = minimum; length <= maxCodeLength; length++) {
      lengths[index] = length;
      recurse(index + 1, length);
    }
  };
  recurse(0, 1);

  return best;
}

function lexLess(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return a.length < b.length;
}

/**
 * Enumerate *all* complete non-decreasing length vectors, for tests that want
 * to inspect the tie set explicitly.
 */
export function allFeasibleLengthVectors(
  symbolCount: number,
  maxCodeLength: number,
): number[][] {
  const out: number[][] = [];
  const lengths = new Array<number>(symbolCount).fill(1);
  const capacity = 2 ** maxCodeLength;
  const recurse = (index: number, minimum: number): void => {
    if (index === symbolCount) {
      let units = 0;
      for (const length of lengths) units += capacity / 2 ** length;
      if (units === capacity) out.push(lengths.slice());
      return;
    }
    for (let length = minimum; length <= maxCodeLength; length++) {
      lengths[index] = length;
      recurse(index + 1, length);
    }
  };
  recurse(0, 1);
  return out;
}

/**
 * Minimum cost over *every* assignment of lengths (any order, not only
 * non-decreasing) among complete codes. Used to validate the exchange argument
 * that the optimum can always be taken non-decreasing. Exponential in
 * `symbolCount`, so only for n <= 5.
 */
export function bruteForceMinCostAnyOrder(
  frequencies: readonly bigint[],
  maxCodeLength: number,
): bigint | null {
  const n = frequencies.length;
  if (n === 0) return null;
  if (n === 1) return frequencies[0]!;
  const capacity = 2 ** maxCodeLength;
  let best: bigint | null = null;
  const lengths = new Array<number>(n).fill(1);

  const recurse = (index: number): void => {
    if (index === n) {
      let units = 0;
      for (const length of lengths) units += capacity / 2 ** length;
      if (units !== capacity) return;
      let cost = 0n;
      for (let i = 0; i < n; i++) cost += frequencies[i]! * BigInt(lengths[i]!);
      if (best === null || cost < best) best = cost;
      return;
    }
    for (let length = 1; length <= maxCodeLength; length++) {
      lengths[index] = length;
      recurse(index + 1);
    }
  };
  recurse(0);
  return best;
}

/**
 * Independent reference using *length multiplicities* instead of leaf
 * accounting: enumerate every count vector `(c_1, ..., c_L)` with
 * `sum c_l == n` and `sum c_l * 2^(L-l) == 2^L`, then assign the shortest
 * lengths to the largest weights (rearrangement inequality). Returns the
 * minimum cost and the lexicographically smallest non-decreasing vector.
 *
 * This runs in O(compositions(L, n)) and works for n up to 32, so it
 * cross-checks the production DP on alphabets far larger than the
 * vector-enumeration brute force can handle.
 */
export function multiplicityOptimal(
  frequenciesDescending: readonly bigint[],
  maxCodeLength: number,
): { lengths: number[]; cost: bigint } | null {
  const n = frequenciesDescending.length;
  if (n === 0) return null;
  if (n === 1) return { lengths: [1], cost: frequenciesDescending[0]! };
  const L = maxCodeLength;
  const capacity = 2 ** L;
  const counts = new Array<number>(L + 1).fill(0);
  let best: { lengths: number[]; cost: bigint } | null = null;

  const evaluate = (): void => {
    // Build the non-decreasing vector from counts and compute the cost.
    const lengths: number[] = [];
    let cost = 0n;
    let index = 0;
    for (let length = 1; length <= L; length++) {
      for (let k = 0; k < counts[length]!; k++) {
        lengths.push(length);
        cost += frequenciesDescending[index]! * BigInt(length);
        index += 1;
      }
    }
    if (
      best === null ||
      cost < best.cost ||
      (cost === best.cost && lexLess(lengths, best.lengths))
    ) {
      best = { lengths, cost };
    }
  };

  // Enumerate counts with exact Kraft equality after all lengths are decided.
  const recurse = (length: number, symbolsLeft: number, unitsLeft: number): void => {
    if (length > L) {
      if (symbolsLeft === 0 && unitsLeft === 0) evaluate();
      return;
    }
    const unit = 2 ** (L - length);
    const maxCount = Math.min(symbolsLeft, Math.floor(unitsLeft / unit));
    for (let count = 0; count <= maxCount; count++) {
      counts[length] = count;
      recurse(length + 1, symbolsLeft - count, unitsLeft - count * unit);
    }
    counts[length] = 0;
  };
  recurse(1, n, capacity);
  return best;
}
