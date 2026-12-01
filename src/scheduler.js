/**
 * Controllable timer / clock adapters.
 *
 * The queue module never calls the global clock or timer functions directly:
 * every deadline (the idle grace period, long-poll timeouts) is scheduled
 * through a {@link Scheduler}.
 *
 * - {@link RealScheduler} wraps `Date.now` / `setTimeout` / `clearTimeout` and
 *   is the default for production usage.
 * - {@link ManualScheduler} is a deterministic fake clock + timer queue used by
 *   tests (and by reviewer probes): time only moves when `advance(ms)` is
 *   called, and due timers fire in deadline order.
 *
 * @module temp-queue/scheduler
 */

import { InvalidOptionError } from './errors.js';

/**
 * Production scheduler backed by the real event loop.
 *
 * @implements {Scheduler}
 */
export class RealScheduler {
  /**
   * @param {object} [options]
   * @param {() => number} [options.now] Override the clock (e.g. a `ManualClock`
   *        `now` bound function) while keeping real timer delays.
   */
  constructor(options = {}) {
    if (options.now !== undefined && typeof options.now !== 'function') {
      throw new InvalidOptionError('now', options.now, 'a function returning milliseconds');
    }
    /** @type {() => number} */
    this._now = options.now ?? (() => Date.now());
  }

  /** @returns {number} Current time in epoch milliseconds. */
  now() {
    return this._now();
  }

  /**
   * Schedule `fn` after `delayMs` milliseconds.
   * @param {() => void} fn
   * @param {number} delayMs
   * @returns {ReturnType<typeof setTimeout>} Opaque timer handle.
   */
  setTimeout(fn, delayMs) {
    return globalThis.setTimeout(fn, delayMs);
  }

  /**
   * Cancel a previously scheduled timer.
   * @param {ReturnType<typeof setTimeout>|null|undefined} handle
   */
  clearTimeout(handle) {
    if (handle !== null && handle !== undefined) {
      globalThis.clearTimeout(handle);
    }
  }
}

/**
 * Deterministic manual scheduler and clock.
 *
 * Timers do NOT run on their own. `advance(ms)` moves the clock forward and
 * synchronously fires every timer whose deadline has been reached, ordered by
 * deadline (ties broken by scheduling order). A timer cancelled with
 * {@link ManualScheduler#clearTimeout} never fires.
 *
 * @example
 * const sched = new ManualScheduler(0);
 * sched.setTimeout(() => console.log('due'), 100);
 * sched.advance(99);  // nothing
 * sched.advance(1);   // logs 'due'
 */
export class ManualScheduler {
  /** @param {number} [start=0] Initial clock value in milliseconds. */
  constructor(start = 0) {
    if (!Number.isFinite(start)) {
      throw new InvalidOptionError('start', start, 'a finite number of milliseconds');
    }
    /** Current simulated time. */
    this.time = start;
    /** Monotonic handle id counter. */
    this._idSequence = 0;
    /** @type {ManualTimer[]} */
    this._timers = [];
  }

  /** @returns {number} The simulated current time. */
  now() {
    return this.time;
  }

  /**
   * Schedule a timer on the manual timeline.
   * @param {() => void} fn
   * @param {number} delayMs Non-negative finite delay.
   * @returns {ManualTimer} Timer handle (pass to `clearTimeout`).
   */
  setTimeout(fn, delayMs) {
    if (typeof fn !== 'function') {
      throw new InvalidOptionError('fn', fn, 'a function');
    }
    if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
      throw new InvalidOptionError('delayMs', delayMs, 'a non-negative finite number');
    }
    const handle = {
      id: ++this._idSequence,
      due: this.time + delayMs,
      fn,
      cancelled: false,
      fired: false,
    };
    this._timers.push(handle);
    return handle;
  }

  /**
   * Cancel a manual timer. Unknown / already finished handles are ignored.
   * @param {ManualTimer|object|null|undefined} handle
   */
  clearTimeout(handle) {
    if (!handle || typeof handle !== 'object') return;
    if ('cancelled' in handle) handle.cancelled = true;
  }

  /**
   * Move the clock forward by `ms` and fire all timers due at the new time.
   * @param {number} ms
   * @returns {number} The new clock value.
   */
  advance(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) {
      throw new InvalidOptionError('ms', ms, 'a finite number');
    }
    this.time += ms;
    this._fireDue();
    return this.time;
  }

  /**
   * Fire timers already due at the current time without moving the clock.
   * @returns {number} Number of timers fired.
   */
  runDue() {
    return this._fireDue();
  }

  /** Number of live (not cancelled / not fired) timers. */
  get pendingCount() {
    return this._timers.filter((t) => !t.cancelled && !t.fired).length;
  }

  /** The next deadline among live timers, or `null` when none. */
  get nextDue() {
    const live = this._timers.filter((t) => !t.cancelled && !t.fired);
    if (live.length === 0) return null;
    return live.reduce((min, t) => (t.due < min ? t.due : min), live[0].due);
  }

  /** @private Fire due timers in deadline / scheduling order, re-entrantly. */
  _fireDue() {
    let firedCount = 0;
    // Loop because a fired callback may schedule further timers that are already
    // due at the current simulated time (delay 0).
    for (;;) {
      let next = null;
      for (const timer of this._timers) {
        if (timer.cancelled || timer.fired) continue;
        if (timer.due > this.time) continue;
        if (
          next === null ||
          timer.due < next.due ||
          (timer.due === next.due && timer.id < next.id)
        ) {
          next = timer;
        }
      }
      if (next === null) break;
      next.fired = true;
      firedCount += 1;
      // Remove before invoking so a callback that inspects the scheduler sees
      // the timer as gone.
      this._timers = this._timers.filter((t) => t !== next);
      next.fn();
    }
    return firedCount;
  }
}

/**
 * @typedef {object} Scheduler
 * @property {() => number} now
 * @property {(fn: () => void, delayMs: number) => object} setTimeout
 * @property {(handle: object|null|undefined) => void} clearTimeout
 */
