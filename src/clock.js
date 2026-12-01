/**
 * Controllable clock adapter.
 *
 * The broker never reads the wall clock directly: it receives a `now()`
 * function (or any object with one). Production code can leave the default
 * (`Date.now`); tests pass a {@link ManualClock} and advance time deterministically
 * to exercise lease expiry without real waiting.
 */

/**
 * A manual millisecond clock.
 *
 * @example
 * const clock = new ManualClock(0);
 * const broker = new MessageBroker({ now: clock.now });
 * // ...claim with leaseMs: 1000...
 * clock.advance(1000); // lease expires exactly here
 * broker.reapExpired();
 */
export class ManualClock {
  /** @param {number} [start=0] Initial clock value in epoch milliseconds. */
  constructor(start = 0) {
    if (!Number.isFinite(start)) {
      throw new TypeError('ManualClock start must be a finite number of milliseconds');
    }
    /** @type {number} */
    this._value = start;
  }

  /** Current time in epoch milliseconds. Bound as an arrow property so it can
   * be passed directly as `now: clock.now`. */
  now = () => this._value;

  /**
   * Advance the clock by `ms` milliseconds (may be negative).
   * @param {number} ms
   * @returns {number} The new clock value.
   */
  advance(ms) {
    if (!Number.isFinite(ms)) {
      throw new TypeError('advance(ms) requires a finite number');
    }
    this._value += ms;
    return this._value;
  }

  /**
   * Set the clock to an absolute value.
   * @param {number} value
   * @returns {number} The new clock value.
   */
  set(value) {
    if (!Number.isFinite(value)) {
      throw new TypeError('set(value) requires a finite number');
    }
    this._value = value;
    return this._value;
  }
}
