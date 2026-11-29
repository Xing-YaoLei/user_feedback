/**
 * Fenwick (binary indexed) tree over per-slot declared weights.
 *
 * Every weighted draw is `O(log n)`: the router asks for one integer below the
 * total weight, then descends the tree to locate the owning slot by cumulative
 * weight. No endpoint list is scanned, so the cost of a selection does not
 * grow with the number of endpoints.
 *
 * A slot's weight can be set to zero (removed endpoint) or queried for its
 * prefix sum (needed to exclude one endpoint from the second draw) in
 * `O(log n)` as well.
 */
export class WeightIndex {
  private weights: number[] = [];
  private tree: number[] = [];
  private capacity = 0;

  totalWeight = 0;

  constructor(initialCapacity = 4) {
    this.growTo(Math.max(1, initialCapacity));
  }

  /** Sets a slot's weight and returns its previous weight. */
  setWeight(index: number, weight: number): number {
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
      throw new RangeError(
        `slot index must be a non-negative integer, received ${String(index)}`,
      );
    }
    if (typeof weight !== "number" || !Number.isSafeInteger(weight) || weight < 0) {
      throw new RangeError(
        `slot weight must be a non-negative integer, received ${String(weight)}`,
      );
    }
    this.ensureCapacity(index + 1);
    const previous = this.weights[index]!;
    const delta = weight - previous;
    this.weights[index] = weight;
    this.totalWeight += delta;
    let node = index + 1;
    while (node <= this.capacity) {
      this.tree[node] = this.tree[node]! + delta;
      node += node & -node;
    }
    return previous;
  }

  weightOf(index: number): number {
    return this.weights[index] ?? 0;
  }

  /** Sum of weights in slots `[0, index)`. */
  prefix(index: number): number {
    let sum = 0;
    let node = Math.min(index, this.capacity);
    while (node > 0) {
      sum += this.tree[node]!;
      node -= node & -node;
    }
    return sum;
  }

  /** Returns the 0-based slot owning the cumulative position `target`. */
  find(target: number): number {
    if (!(target >= 0) || target >= this.totalWeight) {
      throw new RangeError(
        `cumulative target ${String(target)} is outside [0, ${this.totalWeight})`,
      );
    }
    let node = 0;
    let remaining = target + 1;
    let step = 1;
    while (step * 2 <= this.capacity) step *= 2;
    for (; step > 0; step >>= 1) {
      const next = node + step;
      if (next <= this.capacity && this.tree[next]! < remaining) {
        node = next;
        remaining -= this.tree[next]!;
      }
    }
    // `node` is the largest 1-based prefix strictly below the target, which is
    // exactly the 0-based index of the owning slot.
    return node;
  }

  private ensureCapacity(minimum: number): void {
    if (minimum <= this.capacity) return;
    let next = Math.max(4, this.capacity);
    while (next < minimum) next *= 2;
    this.growTo(next);
  }

  private growTo(nextCapacity: number): void {
    const previous = this.weights.slice();
    while (previous.length < nextCapacity) previous.push(0);
    this.weights = previous;
    this.capacity = nextCapacity;
    this.tree = new Array<number>(nextCapacity + 1).fill(0);
    for (let index = 0; index < previous.length; index += 1) {
      const weight = previous[index]!;
      if (weight === 0) continue;
      let node = index + 1;
      while (node <= this.capacity) {
        this.tree[node] = this.tree[node]! + weight;
        node += node & -node;
      }
    }
    // `totalWeight` is preserved: the new slots are all zero.
  }
}
