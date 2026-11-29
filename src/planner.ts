/**
 * Renewal batching core.
 *
 * Turns per-target-service session renewals (each with a generation, an
 * inclusive [open, close] send window and a batch size cap) into the fewest
 * possible adapter calls without expanding the plan tick by tick.
 *
 * Model
 * -----
 * A renewal unit is a session:
 *   id           stable session identity (same-deadline tiebreak: id)
 *   generation   monotonically increasing generation of the session
 *   window       inclusive [open, close] ticks in which renewal may be sent
 *   cancelled    a revoked session never enters a request
 *
 * A plan is an ordered list of batches. For every batch:
 *   - it belongs to one service
 *   - its send tick lies inside the intersection of every member's window
 *     (the "common send tick")
 *   - it holds at most `cap` members
 *   - the send tick is decided by the earliest deadline among its members
 *   - at that tick it fills sessions that are sendable there and have earlier
 *     deadlines first; equal deadlines order by id
 *
 * Why the fewest calls
 * --------------------
 * This is interval stabbing with capacity `cap`: every session must be covered
 * by one send tick, and one tick covers at most `cap` sessions of one service.
 * The greedy here is optimal:
 *   1. take the earliest-closing pending session as the batch driver;
 *   2. the batch tick is the driver's close (the latest possible tick that still
 *      covers it, which maximizes what can be batched together);
 *   3. of the sessions covering that tick, take the ones closing earliest, up to
 *      `cap` (they are the most constrained, so they should be covered now);
 *   4. repeat.
 * A standard exchange argument shows no solution uses fewer ticks, and a
 * randomized brute-force cross-check lives in test/optimality.test.ts.
 *
 * Candidate ticks are only session deadlines, so planning is independent of the
 * width of the windows: a window of [5, 10^9] costs the same as [5, 6]. There is
 * no per-tick loop, no wall clock and no timers; the caller injects the clock.
 */

export interface Session {
  /** Stable session identity. */
  id: string;
  /** Target service the batch is sent to. */
  service: string;
  /** Monotonic session generation; stale generations must not renew. */
  generation: number;
  /** Inclusive send window [open, close]. */
  open: number;
  close: number;
  /** Revoked sessions never enter a request. */
  cancelled?: boolean;
  /**
   * Renewal cycle of this session (0 for a fresh session, incremented when a
   * successful receipt's new window is rolled forward). Used only to keep
   * operation ids distinct across cycles; planning ignores it.
   */
  cycle?: number;
}

/** A session inside one service group; `service` comes from the group key. */
export type GroupedSession = Omit<Session, "service">;

export interface BatchPlanOptions {
  /** Maximum members per batch (per service). Must be a positive integer. */
  cap: number;
  /** Tick from which the preview is computed. Defaults to earliest open. */
  now?: number;
}

export interface BatchPlan {
  service: string;
  /** Send tick; lies inside the intersection of all member windows. */
  at: number;
  /** Window intersection [open, close] of this batch's members. */
  window: { open: number; close: number };
  members: Session[];
  /** Why this batch exists, human-readable and auditable. */
  basis: string;
}

export interface MissedSession {
  service: string;
  id: string;
  generation: number;
  close: number;
  /** "cancelled" or "window closed before preview tick". */
  reason: string;
}

export interface Preview {
  /** Sessions whose window was already missed at the preview tick. */
  missed: MissedSession[];
  /** Fewest-call plan for the currently unsent fixed set. */
  batches: BatchPlan[];
  /** Total adapter calls the plan needs. */
  calls: number;
}

function cmpDeadlineThenId(a: Session, b: Session): number {
  if (a.close !== b.close) return a.close - b.close;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function windowIntersection(members: Session[]): { open: number; close: number } {
  let open = -Infinity;
  let close = Infinity;
  for (const m of members) {
    if (m.open > open) open = m.open;
    if (m.close < close) close = m.close;
  }
  return { open, close };
}

function groupByService(sessions: Session[]): Map<string, Session[]> {
  const groups = new Map<string, Session[]>();
  for (const s of sessions) {
    const list = groups.get(s.service);
    if (list) list.push(s);
    else groups.set(s.service, [s]);
  }
  return groups;
}

function validateOptions(options: BatchPlanOptions): void {
  const { cap, now } = options;
  if (!Number.isInteger(cap) || cap < 1) {
    throw new RangeError(`cap must be a positive integer, got ${cap}`);
  }
  if (now !== undefined && !Number.isInteger(now)) {
    throw new RangeError(`now must be an integer tick, got ${now}`);
  }
}

/** Minimal binary min-heap of sessions ordered by (close, id). */
class SessionHeap {
  #items: Session[] = [];
  readonly #cmp: (a: Session, b: Session) => number;

  constructor(cmp: (a: Session, b: Session) => number) {
    this.#cmp = cmp;
  }

  get size(): number {
    return this.#items.length;
  }

  peek(): Session | undefined {
    return this.#items[0];
  }

  push(s: Session): void {
    const a = this.#items;
    a.push(s);
    let i = a.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.#cmp(a[i]!, a[parent]!) >= 0) break;
      [a[i], a[parent]] = [a[parent]!, a[i]!];
      i = parent;
    }
  }

  pop(): Session | undefined {
    const a = this.#items;
    if (a.length === 0) return undefined;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length === 0) return top;
    a[0] = last;
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let best = i;
      if (l < a.length && this.#cmp(a[l]!, a[best]!) < 0) best = l;
      if (r < a.length && this.#cmp(a[r]!, a[best]!) < 0) best = r;
      if (best === i) break;
      [a[i], a[best]] = [a[best]!, a[i]!];
      i = best;
    }
    return top;
  }
}

/**
 * Plan one service group. `now` is the preview tick; sessions closing before it
 * are excluded by the caller and reported as missed.
 *
 * Implementation note: no tick in any window is ever enumerated. Two heaps keep
 * the plan O(n log n):
 *   - `allPool`   every pending session by (close, id) — its head is the next
 *                 driver and fixes the batch tick at the smallest remaining
 *                 deadline;
 *   - `readyPool` sessions already sendable at the current batch tick, by
 *                 (close, id) — the fill order.
 * A pointer over sessions sorted by `open` moves sessions into `readyPool` as
 * the batch tick grows. Consumed sessions are lazily ignored.
 */
function planService(group: Session[], cap: number, now: number): BatchPlan[] {
  const service = group[0]!.service;
  const allPool = new SessionHeap(cmpDeadlineThenId);
  for (const s of group) allPool.push(s);
  // Sessions by open tick, to admit newly-sendable members as the tick advances.
  const byOpen = [...group].sort((a, b) => {
    if (a.open !== b.open) return a.open - b.open;
    return cmpDeadlineThenId(a, b);
  });
  let openPointer = 0;
  const readyPool = new SessionHeap(cmpDeadlineThenId);
  const placed = new Set<string>();
  const batches: BatchPlan[] = [];

  const advanceOpenPointer = (at: number): void => {
    while (openPointer < byOpen.length && byOpen[openPointer]!.open <= at) {
      readyPool.push(byOpen[openPointer]!);
      openPointer++;
    }
  };

  while (true) {
    // 1. Driver: earliest deadline still pending (drop lazily consumed heads).
    while (allPool.peek() && placed.has(allPool.peek()!.id)) allPool.pop();
    const driver = allPool.peek();
    if (!driver) break;
    // 2. Tick at the driver's close: latest tick that still covers it.
    const at = driver.close;
    advanceOpenPointer(at);
    // 3. Fill at that tick: earliest deadline (then id) first, up to cap.
    const filled: Session[] = [];
    while (filled.length < cap) {
      const next = readyPool.pop();
      if (!next) break;
      filled.push(next);
    }
    if (filled.length === 0) {
      throw new Error(`internal invariant violated: no eligible member for ${service}`);
    }
    const eligibleCount = filled.length + readyPool.size;
    const window = windowIntersection(filled);
    if (window.open > window.close) {
      throw new Error(
        `internal invariant violated: empty intersection for ${service} at=${at}`,
      );
    }
    const readyAtPreview = filled.filter((s) => s.open <= now).length;
    const basis =
      `tick ${at} = close of earliest-deadline session ${driver.id} (close=${driver.close}); ` +
      `eligible-at-${at}=${eligibleCount}, already-sendable-at-preview-${now}=${readyAtPreview}, ` +
      `filled=${filled.length}/${cap}; ` +
      `window-intersection=[${window.open},${window.close}] (max open / min close)`;
    batches.push({ service, at, window, members: filled, basis });
    for (const s of filled) placed.add(s.id);
  }
  return batches;
}

/**
 * Preview the plan for the currently unsent fixed set.
 *
 * Order of reporting follows the requirement: missed windows are flagged first;
 * only then is the fewest-call plan computed over the remaining fixed set.
 */
export function previewBatches(sessions: Session[], options: BatchPlanOptions): Preview {
  validateOptions(options);
  for (const s of sessions) {
    if (!Number.isInteger(s.open) || !Number.isInteger(s.close)) {
      throw new RangeError(
        `session ${s.id} has non-integer window [${s.open},${s.close}]`,
      );
    }
  }
  const minOpen = sessions.reduce<number | null>(
    (acc, s) => (acc === null || s.open < acc ? s.open : acc),
    null,
  );
  const now = options.now ?? minOpen ?? 0;

  const missed: MissedSession[] = [];
  for (const s of sessions) {
    if (s.cancelled) {
      missed.push({
        service: s.service,
        id: s.id,
        generation: s.generation,
        close: s.close,
        reason: "cancelled",
      });
    } else if (s.open > s.close) {
      missed.push({
        service: s.service,
        id: s.id,
        generation: s.generation,
        close: s.close,
        reason: "empty window",
      });
    } else if (s.close < now) {
      missed.push({
        service: s.service,
        id: s.id,
        generation: s.generation,
        close: s.close,
        reason: "window closed before preview tick",
      });
    }
  }

  const live = sessions.filter(
    (s) => !s.cancelled && s.open <= s.close && s.close >= now,
  );
  const batches: BatchPlan[] = [];
  for (const [service, group] of groupByService(live)) {
    const groupBatches = planService(
      group.map((s) => ({ ...s, service })),
      options.cap,
      now,
    );
    batches.push(...groupBatches);
  }

  // Batches may share a tick; sort by (at, service, first id) for determinism.
  batches.sort((a, b) => {
    if (a.at !== b.at) return a.at - b.at;
    if (a.service !== b.service) return a.service < b.service ? -1 : 1;
    const aFirst = a.members[0]?.id ?? "";
    const bFirst = b.members[0]?.id ?? "";
    return aFirst < bFirst ? -1 : aFirst > bFirst ? 1 : 0;
  });

  return { missed, batches, calls: batches.length };
}

/**
 * Same as {@link previewBatches} but takes sessions already grouped by target
 * service (`{ service: [{id, generation, open, close}] }`), matching the input
 * shape where callers keep one queue per service.
 */
export function previewServiceGroups(
  groups: Record<string, readonly GroupedSession[]>,
  options: BatchPlanOptions,
): Preview {
  const sessions: Session[] = [];
  for (const [service, list] of Object.entries(groups)) {
    for (const s of list) sessions.push({ ...s, service });
  }
  return previewBatches(sessions, options);
}

/** Intersection of the user's worked example: A=[1,4], B=[3,6] -> [3,4]. */
export function workedExampleIntersection(): { open: number; close: number } {
  return windowIntersection([
    { id: "A", service: "svc", generation: 1, open: 1, close: 4 },
    { id: "B", service: "svc", generation: 1, open: 3, close: 6 },
  ]);
}

export const internals = {
  windowIntersection,
  cmpDeadlineThenId,
  groupByService,
  planService,
};
