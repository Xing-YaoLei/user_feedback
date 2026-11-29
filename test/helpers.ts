import type { RandomSource } from "../src/random.ts";

/**
 * A random source that records every bound it was asked for and answers with
 * a fixed function of (call index, bound). Tests use it to make draws
 * deterministic without needing to predict mulberry32 output.
 */
export class RecordingRandomSource implements RandomSource {
  readonly calls: Array<{ bound: number; value: number }> = [];
  private readonly picker: (callIndex: number, bound: number) => number;

  constructor(picker: (callIndex: number, bound: number) => number) {
    this.picker = picker;
  }

  nextInt(bound: number): number {
    const callIndex = this.calls.length;
    const value = this.picker(callIndex, bound);
    if (!Number.isSafeInteger(value) || value < 0 || value >= bound) {
      throw new RangeError(`picker returned ${value} for bound ${bound}`);
    }
    this.calls.push({ bound, value });
    return value;
  }
}

/** A source that answers each draw from a fixed queue of values. */
export class QueueRandomSource implements RandomSource {
  readonly calls: Array<{ bound: number; value: number }> = [];
  private readonly queue: number[];

  constructor(values: readonly number[]) {
    this.queue = [...values];
  }

  nextInt(bound: number): number {
    const value = this.queue.shift();
    if (value === undefined) {
      throw new Error(`queue exhausted while drawing below ${bound}`);
    }
    if (!Number.isSafeInteger(value) || value < 0 || value >= bound) {
      throw new RangeError(`queued value ${value} is outside [0, ${bound})`);
    }
    this.calls.push({ bound, value });
    return value;
  }
}

/** A source where every answer is a fixed fraction of the bound. */
export function fractionalRandom(fraction: number): RecordingRandomSource {
  return new RecordingRandomSource((_index, bound) =>
    Math.min(Math.floor(fraction * bound), bound - 1),
  );
}

/** A source that always returns the same value, clamped below `bound`. */
export function constantRandom(value: number): RecordingRandomSource {
  return new RecordingRandomSource((_index, bound) =>
    Math.min(value, bound - 1),
  );
}
