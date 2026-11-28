/**
 * Injectable time source + timer scheduler.
 *
 * The kernel never reads the wall clock directly; every deadline is
 * expressed against a Scheduler so tests can drive time deterministically.
 */
export interface Scheduler {
  /** Current time, in arbitrary but monotonically increasing units. */
  now(): number;
  /**
   * Arrange for `callback` to run at time `at` (or as soon as possible
   * after it). Returns a function that cancels the pending callback.
   */
  schedule(at: number, callback: () => void): () => void;
}

/** Wall-clock scheduler backed by Date.now() and setTimeout(). */
export class RealScheduler implements Scheduler {
  now(): number {
    return Date.now();
  }

  schedule(at: number, callback: () => void): () => void {
    const delay = Math.max(0, at - Date.now());
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  }
}

interface ManualEntry {
  id: number;
  at: number;
  callback: () => void;
}

/**
 * Deterministic scheduler for tests: time only moves when advanceTo() is
 * called. Due callbacks fire synchronously, in (time, registration) order;
 * callbacks may schedule further timers, which are picked up in the same
 * advance if already due.
 */
export class ManualScheduler implements Scheduler {
  private current = 0;
  private nextId = 1;
  private readonly queue = new Set<ManualEntry>();

  now(): number {
    return this.current;
  }

  schedule(at: number, callback: () => void): () => void {
    if (at <= this.current) {
      // Already due: fire synchronously, nothing left to cancel.
      callback();
      return () => {};
    }
    const entry: ManualEntry = { id: this.nextId++, at, callback };
    this.queue.add(entry);
    return () => {
      this.queue.delete(entry);
    };
  }

  /** Move the clock forward, firing every timer that becomes due. */
  advanceTo(time: number): void {
    if (time < this.current) {
      throw new Error('ManualScheduler: time cannot move backwards');
    }
    this.current = time;
    for (;;) {
      let next: ManualEntry | undefined;
      for (const entry of this.queue) {
        if (entry.at > this.current) continue;
        if (
          next === undefined ||
          entry.at < next.at ||
          (entry.at === next.at && entry.id < next.id)
        ) {
          next = entry;
        }
      }
      if (next === undefined) return;
      this.queue.delete(next);
      next.callback();
    }
  }

  get pendingTimerCount(): number {
    return this.queue.size;
  }
}
