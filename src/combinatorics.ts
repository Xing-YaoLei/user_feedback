/**
 * Deterministic combinatorial helpers.
 */

/**
 * Yields every subset of `items` of exactly size `k`, in lexicographic order of
 * positions. Yields nothing when `k` is negative or larger than the input.
 */
export function* combinations<T>(items: readonly T[], k: number): Generator<T[]> {
  if (k < 0 || k > items.length) return;
  if (k === 0) {
    yield [];
    return;
  }
  const n = items.length;
  const indices: number[] = [];
  for (let i = 0; i < k; i += 1) indices.push(i);
  while (true) {
    yield indices.map((index) => items[index]);
    let pivot = k - 1;
    while (pivot >= 0 && indices[pivot] === pivot + n - k) pivot -= 1;
    if (pivot < 0) return;
    indices[pivot] += 1;
    for (let j = pivot + 1; j < k; j += 1) indices[j] = indices[j - 1] + 1;
  }
}

/** Number of k-subsets of an n-set, as a JS number (0 when k is out of range). */
export function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let result = 1;
  const kk = Math.min(k, n - k);
  for (let i = 1; i <= kk; i += 1) result = (result * (n - kk + i)) / i;
  return Math.round(result);
}
