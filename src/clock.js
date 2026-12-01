/**
 * Clock adapters.
 *
 * The broker never calls `Date.now()` directly: a clock is injected so that
 * lease deadlines can be driven deterministically in tests and demos.
 */

/** Wall-clock clock used by default in production. */
export class SystemClock {
  now() {
    return Date.now();
  }
}

/**
 * Manual clock for deterministic tests.
 *
 * ```js
 * const clock = new ManualClock(0);
 * clock.advance(1000); // move time forward by 1000 ms
 * ```
 */
export class ManualClock {
  /**
   * @param {number} [initial=0] initial timestamp in milliseconds
   */
  constructor(initial = 0) {
    this._now = initial;
  }

  now() {
    return this._now;
  }

  /** Set the absolute current time (ms since epoch). */
  set(value) {
    if (!Number.isFinite(value)) {
      throw new TypeError('ManualClock.set expects a finite number');
    }
    this._now = value;
    return this;
  }

  /** Advance the clock by `ms` milliseconds and return the new time. */
  advance(ms) {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new TypeError('ManualClock.advance expects a non-negative finite number');
    }
    this._now += ms;
    return this._now;
  }
}
