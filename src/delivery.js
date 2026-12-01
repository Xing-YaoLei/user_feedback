/**
 * Callback delivery adapters.
 *
 * The queue manager routes its generation-scoped callbacks — publish
 * receipts/confirmations, unsubscribe acknowledgements and the reclamation
 * hook — through a {@link Delivery} adapter instead of invoking them inline
 * at the moment a state transition happens.
 *
 * This gives callers (and deterministic tests) a single control point for
 * callback timing:
 *
 * - {@link MicrotaskDelivery} (default): each callback runs on a microtask, so
 *   a rebuild accepted from the closed-result promise chain is observed first.
 * - {@link ImmediateDelivery}: callbacks run synchronously when posted.
 * - {@link ManualDelivery}: callbacks are queued and only run when `flush()`
 *   is called. Tests use it to hold the old generation's callbacks across a
 *   same-name rebuild and assert the exact delivery order.
 *
 * Every delivered callback record carries its `name` and `generation`; the
 * callback work itself closes over the old instance and can never mutate a
 * newer generation.
 *
 * @module temp-queue/delivery
 */

/**
 * Delivery adapter contract.
 *
 * @typedef {object} Delivery
 * @property {(task: () => void) => (number|void)} schedule Queue a task for
 *   later (or immediate) execution.
 */

/** Delivers each task on a microtask (default production behavior). */
export class MicrotaskDelivery {
  /** @param {() => void} task */
  schedule(task) {
    queueMicrotask(task);
    return 0;
  }
}

/** Delivers each task synchronously inside `schedule`. */
export class ImmediateDelivery {
  /** @param {() => void} task */
  schedule(task) {
    task();
    return 0;
  }
}

/**
 * Manual FIFO delivery queue. Tasks accumulate until {@link ManualDelivery#flush}
 * is called; `flush` keeps draining tasks added while flushing.
 *
 * @example
 * const delivery = new ManualDelivery();
 * manager = new QueueManager({ delivery });
 * // ...old instance closes, its reclaim callback is queued...
 * const rebuilt = manager.createQueue('jobs'); // rebuild accepted first
 * delivery.flush();                          // old callbacks now run
 */
export class ManualDelivery {
  constructor() {
    /** @type {Array<() => void>} */
    this._tasks = [];
  }

  /** @param {() => void} task */
  schedule(task) {
    this._tasks.push(task);
    return this._tasks.length;
  }

  /** Number of queued tasks not yet delivered. */
  get pending() {
    return this._tasks.length;
  }

  /**
   * Run all queued tasks in FIFO order, including tasks appended while
   * flushing. A throwing task is reported by the router's guarded wrapper,
   * so this normally never throws.
   * @returns {number} Number of tasks executed.
   */
  flush() {
    let executed = 0;
    while (this._tasks.length > 0) {
      const task = this._tasks.shift();
      executed += 1;
      task();
    }
    return executed;
  }

  /** Drop all queued tasks without running them. */
  clear() {
    this._tasks.length = 0;
  }
}
