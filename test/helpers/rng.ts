/**
 * Deterministic pseudo-random generator for property tests.
 * A 32-bit xorshift: reproducible across runs and platforms.
 */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }

  nextUint32(): number {
    let x = this.state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.state = x;
    return x;
  }

  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    return min + (this.nextUint32() % (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.nextUint32() % items.length]!;
  }

  /** Uniform bigint in [1, max]. */
  big(min: bigint, max: bigint): bigint {
    const span = max - min + 1n;
    return min + (BigInt(this.nextUint32()) % span);
  }
}
