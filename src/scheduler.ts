/**
 * Per-actor turn scheduler.
 *
 * Invariants enforced here:
 *  1. At any instant at most one segment of an actor holds state access.
 *  2. While the holder is suspended, only descendants of the suspended
 *     outbound call(s) on the SAME call chain may enter; every other chain
 *     queues and observes fully committed turns only.
 *  3. A resuming original holder is scheduled ahead of foreign waiters.
 *  4. Cancellation removes queued waiters of the cancelled chain before entry.
 *
 * The scheduler is transport- and persistence-agnostic: it only knows
 * segments, call nodes and an ancestry predicate supplied by the runtime.
 */

import type { ActorId, CallId, ChainId } from './types.ts';

/** One live turn: exclusive state access for a segment between two await points. */
export class Turn {
  readonly actorId: ActorId;
  readonly segmentId: string;
  readonly seq: number;
  readonly chainId: ChainId;
  readonly callId: CallId;

  constructor(
    actorId: ActorId,
    segmentId: string,
    seq: number,
    chainId: ChainId,
    callId: CallId,
  ) {
    this.actorId = actorId;
    this.segmentId = segmentId;
    this.seq = seq;
    this.chainId = chainId;
    this.callId = callId;
  }
}

/**
 * A continuous execution fragment of one actor on one chain. A segment spans
 * several turns: every awaited actor call commits one turn and, on reply,
 * the scheduler grants the segment another turn.
 */
export interface Segment {
  readonly id: string;
  readonly actorId: ActorId;
  readonly chainId: ChainId;
  readonly callId: CallId;
  readonly parentCallId: CallId | null;
  readonly generation: number;
  /** True once the chain this segment belongs to has been cancelled. */
  isCancelled(): boolean;
}

/** Registry node describing one logical call on a chain. */
export interface CallNode {
  callId: CallId;
  chainId: ChainId;
  parentCallId: CallId | null;
  target: ActorId;
  aborted: boolean;
}

interface Waiter {
  segment: Segment;
  /** When true the waiter is a suspended original holder resuming. */
  priority: boolean;
  grant: (turn: Turn) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

export interface Suspension {
  segmentId: string;
  chainId: ChainId;
  /** Outbound call the holder is waiting on. */
  downstreamCallId: CallId;
}

export class ActorCellScheduler {
  /** Segment currently holding state access, or null when the actor is idle. */
  private holder: Segment | null = null;
  /** Suspended original holders (the holder releases the lock while waiting). */
  private readonly suspensions = new Map<string, Suspension>();
  private readonly waiters: Waiter[] = [];
  private turnCounter = 0;
  queuedRejections = 0;
  readonly actorId: ActorId;
  readonly generation: number;

  constructor(actorId: ActorId, generation: number) {
    this.actorId = actorId;
    this.generation = generation;
  }

  get isIdle(): boolean {
    return this.holder === null && this.suspensions.size === 0 && this.waiters.length === 0;
  }

  get currentTurnSeq(): number {
    return this.turnCounter;
  }

  /** True if an acquire() for this segment would have to queue. */
  wouldQueue(
    segment: Segment,
    isDescendant: (s: Segment, suspension: Suspension) => boolean,
  ): { queues: boolean; reentrant: boolean } {
    if (this.holder !== null) return { queues: true, reentrant: false };
    if (this.suspensions.size === 0) return { queues: false, reentrant: false };
    const reentrant = [...this.suspensions.values()].some((s) =>
      isDescendant(segment, s),
    );
    return { queues: !reentrant, reentrant };
  }

  /**
   * Acquire a turn.
   * - A descendant of a suspended outbound call on the same chain may re-enter
   *   immediately when no one else holds the lock.
   * - A suspended original holder resumes with priority over foreign chains.
   * - Everything else joins the FIFO queue.
   */
  async acquire(
    segment: Segment,
    isDescendant: (s: Segment, suspension: Suspension) => boolean,
  ): Promise<Turn> {
    const reentrant =
      this.holder === null &&
      [...this.suspensions.values()].some((s) => isDescendant(segment, s));

    if (this.holder === null && (this.suspensions.size === 0 || reentrant)) {
      return this.grant(segment);
    }

    return new Promise<Turn>((resolve, reject) => {
      this.waiters.push({
        segment,
        priority: false,
        grant: resolve,
        reject,
        settled: false,
      });
    });
  }

  /** Re-acquire after an awaited call returned; original holders go first. */
  async acquireResume(segment: Segment): Promise<Turn> {
    this.suspensions.delete(segment.id);
    if (this.holder === null) {
      return this.grant(segment);
    }
    return new Promise<Turn>((resolve, reject) => {
      this.waiters.unshift({
        segment,
        priority: true,
        grant: resolve,
        reject,
        settled: false,
      });
    });
  }

  /**
   * Release the held turn (commit/suspend/finish). The lock is handed to the
   * first eligible waiter: resuming holders first, then reentrant descendants,
   * then ordinary FIFO foreign chains.
   */
  release(
    isDescendant: (s: Segment, suspension: Suspension) => boolean,
  ): Turn | null {
    if (this.holder === null) return null;
    this.holder = null;
    return this.pump(isDescendant);
  }

  /** Register that a holder released its lock to wait on an outbound call. */
  suspend(segment: Segment, downstreamCallId: CallId): void {
    this.suspensions.set(segment.id, {
      segmentId: segment.id,
      chainId: segment.chainId,
      downstreamCallId,
    });
  }

  hasSuspension(segmentId: string): boolean {
    return this.suspensions.has(segmentId);
  }

  /**
   * Tear down a suspension on cancellation. Re-arms scheduling so a foreign
   * waiter that was blocked behind the now-dead chain can be granted.
   */
  cancelSuspension(segmentId: string): boolean {
    const existed = this.suspensions.delete(segmentId);
    if (existed) this.pump((s, susp) => this.defaultDescendantCheck(s, susp));
    return existed;
  }

  /**
   * Re-run waiter selection after the suspension set changed (used right after
   * {@link suspend}, since the lock was released in the same tick).
   */
  flush(isDescendant: (s: Segment, suspension: Suspension) => boolean): Turn | null {
    if (this.holder !== null) return null;
    return this.pump(isDescendant);
  }

  private defaultDescendantCheck(s: Segment, suspension: Suspension): boolean {
    return s.chainId === suspension.chainId;
  }

  /**
   * Reject and remove every queued waiter belonging to a cancelled chain.
   * Calls that never entered are therefore removed without ever starting a turn.
   */
  purgeCancelledWaiters(reason: string, makeError: (reason: string) => Error): number {
    const kept: Waiter[] = [];
    let removed = 0;
    for (const w of this.waiters) {
      if (w.segment.isCancelled()) {
        w.settled = true;
        w.reject(makeError(reason));
        removed += 1;
      } else {
        kept.push(w);
      }
    }
    this.waiters.length = 0;
    this.waiters.push(...kept);
    this.queuedRejections += removed;
    return removed;
  }

  /** Snapshot for tests / diagnostics. */
  debugState(): {
    holder: string | null;
    suspended: string[];
    queued: { segmentId: string; chainId: ChainId; priority: boolean }[];
  } {
    return {
      holder: this.holder ? this.holder.id : null,
      suspended: [...this.suspensions.keys()],
      queued: this.waiters.map((w) => ({
        segmentId: w.segment.id,
        chainId: w.segment.chainId,
        priority: w.priority,
      })),
    };
  }

  private grant(segment: Segment): Turn {
    this.turnCounter += 1;
    this.holder = segment;
    return new Turn(
      this.actorId,
      segment.id,
      this.turnCounter,
      segment.chainId,
      segment.callId,
    );
  }

  private pump(
    isDescendant: (s: Segment, suspension: Suspension) => boolean,
  ): Turn | null {
    while (this.waiters.length > 0) {
      const idx = this.pickNextWaiterIndex(isDescendant);
      if (idx < 0) return null;
      const [waiter] = this.waiters.splice(idx, 1);
      if (waiter.settled) continue;
      waiter.settled = true;
      const turn = this.grant(waiter.segment);
      waiter.grant(turn);
      return turn;
    }
    return null;
  }

  private pickNextWaiterIndex(
    isDescendant: (s: Segment, suspension: Suspension) => boolean,
  ): number {
    // 1. Resuming original holders always win.
    const priority = this.waiters.findIndex((w) => w.priority);
    if (priority >= 0) return priority;
    // 2. Reentrant descendants of an active suspension on the same chain.
    const descendant = this.waiters.findIndex((w) =>
      [...this.suspensions.values()].some((s) => isDescendant(w.segment, s)),
    );
    if (descendant >= 0) return descendant;
    // 3. With no suspension outstanding, the head of the FIFO queue may run.
    if (this.suspensions.size === 0) return 0;
    return -1;
  }
}
