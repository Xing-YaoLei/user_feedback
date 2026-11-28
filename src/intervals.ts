import type { Interval } from "./types.js";

/**
 * An ordered set of inclusive, non-negative integer intervals.
 *
 * Intervals are kept sorted, disjoint, and coalesced: {1..2, 3..4} is stored as
 * {1..4}. Coalescing is essential — the delivery layer must be able to tell
 * "positions 1..N are continuously covered" apart from "position N is covered
 * but there are holes underneath it", and a naive maximum would conflate them.
 */
export class IntervalSet {
  #ranges: Interval[] = [];

  get count(): number {
    return this.#ranges.length;
  }

  get isEmpty(): boolean {
    return this.#ranges.length === 0;
  }

  /** Defensive copy of the underlying intervals, ordered ascending. */
  ranges(): Interval[] {
    return this.#ranges.map(({ from, to }) => ({ from, to }));
  }

  /**
   * Adds [from, to] and coalesces. Returns true when the union actually grew.
   * Throws on malformed input so that callers never silently accept garbage.
   */
  add(from: number, to: number): boolean {
    assertInterval(from, to);

    let mergedFrom = from;
    let mergedTo = to;
    let inserted = false;
    const next: Interval[] = [];

    for (const range of this.#ranges) {
      if (range.to + 1 < mergedFrom) {
        next.push(range);
        continue;
      }
      if (mergedTo + 1 < range.from) {
        if (!inserted) {
          next.push({ from: mergedFrom, to: mergedTo });
          inserted = true;
        }
        next.push(range);
        continue;
      }
      // Overlapping or adjacent: absorb into the interval being merged.
      mergedFrom = Math.min(mergedFrom, range.from);
      mergedTo = Math.max(mergedTo, range.to);
    }

    if (!inserted) {
      next.push({ from: mergedFrom, to: mergedTo });
    }

    const grew = !sameRanges(this.#ranges, next);
    if (grew) {
      this.#ranges = next;
    }
    return grew;
  }

  covers(position: number): boolean {
    return this.#rangeContaining(position) !== undefined;
  }

  /** Largest N such that 1..N is fully covered; 0 when position 1 is not covered. */
  prefixLength(): number {
    const first = this.#ranges[0];
    if (first === undefined || first.from > 1) {
      return 0;
    }
    return first.to;
  }

  /** First uncovered position at or above `position`, or `position` itself. */
  firstHoleAtOrAfter(position: number): number {
    for (const range of this.#ranges) {
      if (range.to < position) {
        continue;
      }
      if (range.from > position) {
        return position;
      }
      return range.to + 1;
    }
    return position;
  }

  /**
   * Uncovered gaps inside [1, upperBound], expressed as intervals.
   * Used to answer "what is this event still missing?" precisely.
   */
  gaps(upperBound: number): Interval[] {
    if (upperBound < 1) {
      return [];
    }
    const gaps: Interval[] = [];
    let cursor = 1;
    for (const range of this.#ranges) {
      if (range.from > upperBound) {
        break;
      }
      if (range.from > cursor) {
        gaps.push({ from: cursor, to: Math.min(range.from - 1, upperBound) });
      }
      cursor = Math.max(cursor, range.to + 1);
      if (cursor > upperBound) {
        return gaps;
      }
    }
    if (cursor <= upperBound) {
      gaps.push({ from: cursor, to: upperBound });
    }
    return gaps;
  }

  /** First covered position inside [from, to], or undefined. */
  firstInRange(from: number, to: number): number | undefined {
    if (to < from) {
      return undefined;
    }
    for (const range of this.#ranges) {
      if (range.to < from) {
        continue;
      }
      if (range.from > to) {
        return undefined;
      }
      return Math.max(range.from, from);
    }
    return undefined;
  }

  #rangeContaining(position: number): Interval | undefined {
    for (const range of this.#ranges) {
      if (position < range.from) {
        return undefined;
      }
      if (position <= range.to) {
        return range;
      }
    }
    return undefined;
  }
}

export function assertInterval(from: number, to: number): void {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) {
    throw new RangeError(`invalid interval [${String(from)}, ${String(to)}]`);
  }
}

function sameRanges(a: readonly Interval[], b: readonly Interval[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index]!;
    const right = b[index]!;
    if (left.from !== right.from || left.to !== right.to) {
      return false;
    }
  }
  return true;
}
