import { randomBytes } from "node:crypto";

/**
 * A random source that can produce a uniform integer in `[0, bound)`.
 *
 * The router only asks for integer bounds, so weighted sampling stays exact
 * for positive integer weights: draw one integer from the snapshot's total
 * weight, then locate the owning slot by cumulative weight.
 */
export interface RandomSource {
  /**
   * @param bound a positive safe integer.
   * @returns a uniform integer `v` with `0 <= v < bound`.
   */
  nextInt(bound: number): number;
}

export const MAX_RANDOM_BOUND = Number.MAX_SAFE_INTEGER;
const TWO_POW_32 = 0x1_0000_0000;
const TWO_POW_53 = 2 ** 53;

export function assertRandomBound(bound: number): number {
  if (
    typeof bound !== "number" ||
    !Number.isSafeInteger(bound) ||
    bound < 1 ||
    bound > MAX_RANDOM_BOUND
  ) {
    throw new RangeError(
      `random bound must be a positive safe integer, received ${String(bound)}`,
    );
  }
  return bound;
}

/**
 * Cryptographically strong source backed by `node:crypto`.
 *
 * Both draw paths use rejection sampling, so the result stays uniform for
 * every bound instead of skewing toward the low remainder.
 */
export class CryptoRandomSource implements RandomSource {
  nextInt(bound: number): number {
    assertRandomBound(bound);
    if (bound <= TWO_POW_32) {
      const limit = Math.floor(TWO_POW_32 / bound) * bound;
      for (;;) {
        const word = readUint32BE();
        if (word < limit) return word % bound;
      }
    }
    const limit = Math.floor(TWO_POW_53 / bound) * bound;
    for (;;) {
      const value = readUint53();
      if (value < limit) return value % bound;
    }
  }
}

function readUint32BE(): number {
  const bytes = randomBytes(4);
  return (
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>>
    0
  );
}

function readUint53(): number {
  const bytes = randomBytes(8);
  const high =
    ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>>
    0;
  const low =
    ((bytes[4]! << 24) | (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!) >>>
    0;
  // 21 bits from the high word + 32 bits from the low word = 53 bits.
  return (high >>> 11) * TWO_POW_32 + low;
}

/**
 * Deterministic source for tests, demos and reproducible runs.
 *
 * Not cryptographically strong; never use it to protect secrets. The same
 * seed always yields the same integer stream, and a scripted sequence can be
 * installed to exercise exact draw outcomes.
 */
export class SeededRandomSource implements RandomSource {
  private state: number;

  constructor(seed: number | bigint | string = 0x9e37_79b9) {
    this.state = normaliseSeed(seed);
  }

  nextInt(bound: number): number {
    assertRandomBound(bound);
    if (bound <= TWO_POW_32) {
      const limit = Math.floor(TWO_POW_32 / bound) * bound;
      for (;;) {
        const word = this.nextUint32();
        if (word < limit) return word % bound;
      }
    }
    const limit = Math.floor(TWO_POW_53 / bound) * bound;
    for (;;) {
      const value =
        (this.nextUint32() >>> 11) * TWO_POW_32 + this.nextUint32();
      if (value < limit) return value % bound;
    }
  }

  private nextUint32(): number {
    // mulberry32
    this.state = (this.state + 0x6d2b_79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
}

function normaliseSeed(seed: number | bigint | string): number {
  if (typeof seed === "bigint") {
    return Number(seed & 0xffff_ffffn) >>> 0 || 0x9e37_79b9;
  }
  if (typeof seed === "number") {
    if (!Number.isFinite(seed)) throw new RangeError("seed must be finite");
    return (seed >>> 0) || 0x9e37_79b9;
  }
  let hash = 0x811c_9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x0100_0193);
  }
  return hash >>> 0 || 0x9e37_79b9;
}

/** Convenience factory for a seeded, reproducible source. */
export function createSeededRandomSource(
  seed: number | bigint | string = 0x9e37_79b9,
): RandomSource {
  return new SeededRandomSource(seed);
}

/**
 * Scripted source: returns exactly the values the caller supplied for each
 * bound, which lets tests pin both draws of a selection. It validates that
 * the requested values stay inside the requested bounds and that the script is
 * consumed in order.
 */
export class ScriptedRandomSource implements RandomSource {
  private readonly script: number[];
  private readonly used: Array<{ bound: number; value: number }> = [];

  constructor(values: readonly number[]) {
    this.script = [...values];
  }

  nextInt(bound: number): number {
    assertRandomBound(bound);
    const value = this.script.shift();
    if (value === undefined) {
      throw new Error(
        `scripted random source exhausted: no value left for bound ${bound}`,
      );
    }
    if (!Number.isSafeInteger(value) || value < 0 || value >= bound) {
      throw new RangeError(
        `scripted value ${value} is outside [0, ${bound})`,
      );
    }
    this.used.push({ bound, value });
    return value;
  }

  /** Draws consumed so far, in order. */
  get history(): ReadonlyArray<{ bound: number; value: number }> {
    return this.used;
  }
}
