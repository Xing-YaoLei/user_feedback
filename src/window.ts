/**
 * Event-time window schedule.
 *
 * A subscription starts with one base matching window `T`. The caller may later
 * register additional windows that take effect at a chosen *event time*
 * (`effectiveFrom`). The window that governs an A event is the one in effect at
 * that A's own `time`:
 *
 *   windowAt(t) = window of the registered change with the greatest
 *                 effectiveFrom <= t (ties broken by registration order),
 *                 or the base window when no change qualifies.
 *
 * Because the switch point is an *event time*, A events that were already
 * received but not yet finalised can sit on either side of it: an earlier A
 * keeps the old window and a later A gets the new one. They still compete for
 * the same B in the canonical (time, id) order.
 *
 * The schedule only records rules; the engine is responsible for enforcing the
 * contract that a new effective point lies strictly beyond the current global
 * watermark.
 */

/** Resolves the matching window that applies at a given event time. */
export type WindowResolver = (eventTime: number) => number;

/** One registered window change, kept in registration order. */
export interface WindowChange {
  /** Event time from which this window applies. */
  readonly effectiveFrom: number;
  /** Matching window T for As whose time is >= effectiveFrom. */
  readonly windowMs: number;
  /** Monotonic registration sequence, used to break equal-effectiveFrom ties. */
  readonly sequence: number;
}

export class WindowSchedule {
  private readonly baseWindowMs: number;
  private readonly entries: WindowChange[] = [];
  private nextSequence = 0;
  /** Maximum width ever in effect; drives the conservative reclamation horizon. */
  private widest: number;

  constructor(baseWindowMs: number) {
    if (typeof baseWindowMs !== 'number' || !Number.isFinite(baseWindowMs) || baseWindowMs < 0) {
      throw new Error('WindowSchedule: base window must be a finite number >= 0');
    }
    this.baseWindowMs = baseWindowMs;
    this.widest = baseWindowMs;
  }

  /** The window that applies before any registered change. */
  get base(): number {
    return this.baseWindowMs;
  }

  /**
   * Widest window ever registered (including the base). Reclamation must keep
   * anything a live A with the widest window could still reach, so this is the
   * safe width to subtract from progress.
   */
  get maxWindowMs(): number {
    return this.widest;
  }

  /**
   * Record a change. Validation of the effective point against progress is the
   * engine's job; this method just registers the rule.
   */
  register(effectiveFrom: number, windowMs: number): WindowChange {
    const change: WindowChange = {
      effectiveFrom,
      windowMs,
      sequence: this.nextSequence,
    };
    this.nextSequence += 1;
    this.entries.push(change);
    if (windowMs > this.widest) this.widest = windowMs;
    return change;
  }

  /** Window in effect at `time` (the greatest effectiveFrom not after it). */
  windowAt(time: number): number {
    let effective = this.baseWindowMs;
    let bestFrom = Number.NEGATIVE_INFINITY;
    let bestSequence = -1;
    for (const entry of this.entries) {
      if (entry.effectiveFrom > time) continue;
      if (
        entry.effectiveFrom > bestFrom ||
        (entry.effectiveFrom === bestFrom && entry.sequence > bestSequence)
      ) {
        bestFrom = entry.effectiveFrom;
        bestSequence = entry.sequence;
        effective = entry.windowMs;
      }
    }
    return effective;
  }

  /** Fresh copy of all registered changes, in registration order. */
  changes(): WindowChange[] {
    return this.entries.map((entry) => ({ ...entry }));
  }
}
