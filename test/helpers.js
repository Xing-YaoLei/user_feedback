/**
 * A minimal deterministic clock for tests. Timers fire only when the
 * test advances time, so timeout behaviour never depends on wall time.
 */
export class FakeClock {
  constructor() {
    this._now = 0;
    this._nextId = 1;
    this._timers = [];
  }

  /** Current virtual time in milliseconds. */
  get now() {
    return this._now;
  }

  /** Adapter for `new TreeLock({ setTimeout })`. */
  setTimeout(callback, delay) {
    const id = this._nextId++;
    this._timers.push({ id, due: this._now + delay, callback });
    return id;
  }

  /** Adapter for `new TreeLock({ clearTimeout })`. */
  clearTimeout(handle) {
    this._timers = this._timers.filter((timer) => timer.id !== handle);
  }

  /** Number of armed timers. */
  get timerCount() {
    return this._timers.length;
  }

  /**
   * Advance virtual time, firing due timers in due order (ties broken by
   * creation order, matching typical timer semantics).
   */
  advance(ms) {
    const target = this._now + ms;
    while (true) {
      const due = this._timers
        .filter((timer) => timer.due <= target)
        .sort((a, b) => a.due - b.due || a.id - b.id)[0];
      if (due === undefined) {
        break;
      }
      this._timers = this._timers.filter((timer) => timer.id !== due.id);
      this._now = due.due;
      due.callback();
    }
    this._now = target;
  }
}

/** Let pending promise callbacks (microtasks) run. */
export function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}
