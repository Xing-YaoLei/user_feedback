/**
 * Cluster orchestration.
 *
 * The caller is the authority for two things replicas cannot decide alone:
 *   - the roster of *active* replicas, and
 *   - explicit retirement notices.
 *
 * An active-but-temporarily-disconnected replica stays on the roster; it is
 * simply unreachable. That is deliberate: it must keep blocking history
 * reclamation, because a live replica might still replay the corresponding
 * additions and retractions.
 */
import { Replica } from "./replica.ts";
import type { Checkpoint, ReclaimResult } from "./replica.ts";
import type { Op } from "./ops.ts";
import type { InterestId, ReplicaId, SeqRange, SubscriptionId } from "./types.ts";
import { rangesCover } from "./types.ts";
import type { ReplicaSummary } from "./summary.ts";
import { coverageOf } from "./summary.ts";

export interface Delivery {
  readonly from: ReplicaId;
  readonly to: ReplicaId;
  readonly ops: readonly Op[];
}

export interface GcReport {
  /** Per-origin watermark that every active replica has acknowledged. */
  readonly safe: Map<ReplicaId, number>;
  /** Per-replica reclamation result. */
  readonly results: Map<ReplicaId, ReclaimResult>;
}

export class Cluster {
  private readonly replicas = new Map<ReplicaId, Replica>();
  private readonly active = new Set<ReplicaId>();
  private readonly mailboxes = new Map<ReplicaId, Op[]>();
  private readonly retirementNotices = new Map<ReplicaId, number>();

  constructor(initialRoster: readonly ReplicaId[] = []) {
    for (const id of initialRoster) this.register(id);
  }

  /** Create (or fetch) a replica and place it on the active roster. */
  register(replicaId: ReplicaId): Replica {
    let r = this.replicas.get(replicaId);
    if (!r) {
      r = new Replica({ replicaId });
      // A replica created after its identity was retired must itself start
      // with that retirement in force (e.g. a crash-restarted node).
      const hw = this.retirementNotices.get(replicaId);
      if (hw !== undefined) r.retireIdentity(replicaId, hw);
      this.replicas.set(replicaId, r);
    }
    // Retired identities are never re-activated by a later roster refresh.
    if (!this.retirementNotices.has(replicaId)) this.active.add(replicaId);
    if (!this.mailboxes.has(replicaId)) this.mailboxes.set(replicaId, []);
    return r;
  }

  /** Attach an externally constructed replica (e.g. restored from a checkpoint). */
  attach(replica: Replica): Replica {
    this.replicas.set(replica.replicaId, replica);
    if (!this.retirementNotices.has(replica.replicaId)) this.active.add(replica.replicaId);
    if (!this.mailboxes.has(replica.replicaId)) this.mailboxes.set(replica.replicaId, []);
    return replica;
  }

  get(replicaId: ReplicaId): Replica {
    const r = this.replicas.get(replicaId);
    if (!r) throw new Error(`unknown replica ${replicaId}`);
    return r;
  }

  /** Authoritative active roster. */
  roster(): ReplicaId[] {
    return [...this.active].sort();
  }

  isActive(replicaId: ReplicaId): boolean {
    return this.active.has(replicaId);
  }

  known(): ReplicaId[] {
    return [...this.replicas.keys()].sort();
  }

  /**
   * Explicit retirement. The caller declares `replicaId` gone for good; its
   * final high-water mark is frozen and every known replica learns the identity
   * is dead. A retired identity no longer blocks reclamation.
   */
  retire(replicaId: ReplicaId): number {
    const r = this.replicas.get(replicaId);
    if (!r) throw new Error(`unknown replica ${replicaId}`);
    const highWater = r.localHighWater();
    this.active.delete(replicaId);
    this.retirementNotices.set(
      replicaId,
      Math.max(highWater, this.retirementNotices.get(replicaId) ?? 0),
    );
    for (const other of this.replicas.values()) {
      if (other.replicaId === replicaId) continue;
      other.retireIdentity(replicaId, highWater);
    }
    this.mailboxes.delete(replicaId);
    return highWater;
  }

  /**
   * Record a retirement for an identity without requiring a live replica
   * object, and propagate it to every known replica. Used when the caller
   * knows about a death this node never directly observed.
   */
  rememberRetirement(replicaId: ReplicaId, highWater: number): void {
    const frozen = Math.max(highWater, this.retirementNotices.get(replicaId) ?? 0);
    this.retirementNotices.set(replicaId, frozen);
    this.active.delete(replicaId);
    for (const other of this.replicas.values()) {
      if (other.replicaId === replicaId) continue;
      other.retireIdentity(replicaId, frozen);
    }
  }

  /** Record a retirement notice for an identity this node never replicated. */
  registerRetiredIdentity(replicaId: ReplicaId, highWater: number): void {
    const frozen = Math.max(highWater, this.retirementNotices.get(replicaId) ?? 0);
    this.retirementNotices.set(replicaId, frozen);
    for (const replica of this.replicas.values()) {
      replica.retireIdentity(replicaId, frozen);
    }
  }

  /** Retirement notices in force. */
  retirements(): Map<ReplicaId, number> {
    return new Map(this.retirementNotices);
  }

  /**
   * A retired replica returns under a brand-new identity, bootstrapped from a
   * full checkpoint of `checkpointSource`. Its old identity stays invalid as
   * far as everyone else is concerned.
   */
  reviveFromCheckpoint(newReplicaId: ReplicaId, checkpointSource: ReplicaId): Replica {
    const source = this.replicas.get(checkpointSource);
    if (!source) throw new Error(`unknown checkpoint source ${checkpointSource}`);
    const checkpoint = source.checkpoint();
    const replica = Replica.fromCheckpoint(checkpoint, newReplicaId);
    for (const [id, highWater] of this.retirementNotices) {
      replica.retireIdentity(id, highWater);
    }
    return this.attach(replica);
  }

  /** Compute the increment `from` must send `to` (from `to`'s summary). */
  computeIncrement(from: ReplicaId, to: ReplicaId): { delivery: Delivery; ops: Op[] } {
    const ops = this.get(from).exportIncrement(this.get(to).summary());
    return { delivery: { from, to, ops }, ops };
  }

  /** Queue an increment for the recipient without delivering it. */
  stage(from: ReplicaId, to: ReplicaId, ops?: readonly Op[]): Delivery {
    const picked = ops ?? this.computeIncrement(from, to).ops;
    const delivery: Delivery = { from, to, ops: picked };
    const queue = this.mailboxes.get(to) ?? [];
    this.mailboxes.set(to, [...queue, ...picked]);
    return delivery;
  }

  /** Queue one increment in both directions. */
  stageBoth(a: ReplicaId, b: ReplicaId): { toB: Delivery; toA: Delivery } {
    return { toB: this.stage(a, b), toA: this.stage(b, a) };
  }

  /** Deliver everything queued for a replica, in order. */
  deliver(replicaId: ReplicaId): Op[] {
    const queue = this.mailboxes.get(replicaId) ?? [];
    if (queue.length === 0) return [];
    this.mailboxes.set(replicaId, []);
    this.get(replicaId).importIncrement(queue);
    return queue;
  }

  /** Deliver the queued messages at the given indexes; keep the rest queued. */
  deliverSelected(replicaId: ReplicaId, indexes: readonly number[]): Op[] {
    const queue = this.mailboxes.get(replicaId) ?? [];
    const chosen: Op[] = [];
    const rest: Op[] = [];
    queue.forEach((op, i) => (indexes.includes(i) ? chosen : rest).push(op));
    this.mailboxes.set(replicaId, rest);
    this.get(replicaId).importIncrement(chosen);
    return chosen;
  }

  /** Reorder a mailbox without delivering it. */
  reorderMailbox(replicaId: ReplicaId, permutation: readonly number[]): void {
    const queue = this.mailboxes.get(replicaId) ?? [];
    if (permutation.length !== queue.length) {
      throw new Error("permutation must cover the whole mailbox");
    }
    this.mailboxes.set(
      replicaId,
      permutation.map((i) => {
        if (i < 0 || i >= queue.length) throw new Error(`bad permutation index ${i}`);
        return queue[i];
      }),
    );
  }

  /** Duplicate a queued message (simulates a repeated delivery). */
  duplicateMailboxEntry(replicaId: ReplicaId, index: number): void {
    const queue = this.mailboxes.get(replicaId) ?? [];
    const op = queue[index];
    if (!op) throw new Error(`no queued message at ${index}`);
    this.mailboxes.set(replicaId, [...queue, op]);
  }

  mailbox(replicaId: ReplicaId): Op[] {
    return [...(this.mailboxes.get(replicaId) ?? [])];
  }

  /** Reliable two-way sync: alternates until neither side has anything new. */
  exchange(a: ReplicaId, b: ReplicaId, maxRounds = 16): void {
    for (let round = 0; round < maxRounds; round++) {
      const toB = this.computeIncrement(a, b).ops;
      const toA = this.computeIncrement(b, a).ops;
      if (toB.length === 0 && toA.length === 0) return;
      this.get(b).importIncrement(toB);
      this.get(a).importIncrement(toA);
    }
  }

  /** Apply retirement notices currently in force to a freshly attached replica. */
  applyRetirementNotices(replicaId: ReplicaId): void {
    const replica = this.get(replicaId);
    for (const [id, highWater] of this.retirementNotices) {
      replica.retireIdentity(id, highWater);
    }
  }

  /**
   * Garbage collection safe-point.
   *
   * For each origin the watermark is the minimum contiguous coverage across
   * *every active replica*. An active but disconnected replica reports a low
   * coverage and holds reclamation back — exactly the required behaviour. A
   * retired identity does not block; its frozen high-water caps the watermark.
   */
  collectGarbage(): GcReport {
    const safe = new Map<ReplicaId, number>();
    const roster = [...this.active];
    const origins = new Set<ReplicaId>();
    for (const r of this.replicas.values()) {
      for (const s of r.summary().sources) origins.add(s.replicaId);
    }

    for (const origin of origins) {
      let watermark = Number.POSITIVE_INFINITY;
      for (const member of roster) {
        watermark = Math.min(watermark, this.replicas.get(member)!.contiguousFor(origin));
      }
      const retiredHw = this.retirementNotices.get(origin);
      if (retiredHw !== undefined) watermark = Math.min(watermark, retiredHw);
      if (!Number.isFinite(watermark) || watermark <= 0) continue;
      safe.set(origin, watermark);
    }

    const results = new Map<ReplicaId, ReclaimResult>();
    for (const [id, replica] of this.replicas) {
      if (!this.active.has(id)) continue;
      results.set(id, replica.reclaimTo(safe));
    }
    return { safe, results };
  }

  /** Per-origin missing ranges for a replica (diagnostics). */
  missingOf(replicaId: ReplicaId): Map<ReplicaId, SeqRange[]> {
    return this.get(replicaId).missing();
  }

  /** Summary the given replica would advertise. */
  summaryOf(replicaId: ReplicaId): ReplicaSummary {
    return this.get(replicaId).summary();
  }

  /**
   * Topics selected by a replica's view: explicit add-token topics plus the
   * single resolved topic of every subscription binding. A subscription can
   * contribute at most one topic here however often it was rebound.
   */
  selectedTopicsOf(replicaId: ReplicaId): InterestId[] {
    return this.get(replicaId).selectedTopics();
  }

  /** Topic a replica's view selects for a subscription (undefined if unbound). */
  topicOf(replicaId: ReplicaId, subscription: SubscriptionId): InterestId | undefined {
    return this.get(replicaId).topicOf(subscription);
  }

  /**
   * True when a plain increment from `from` would leave `to` unable to catch
   * up, because `to` is behind a reclaimed floor. The caller must bootstrap
   * `to` from a checkpoint instead.
   */
  needsCheckpoint(from: ReplicaId, to: ReplicaId): boolean {
    return this.get(from).requiresCheckpoint(this.get(to).summary());
  }

  /**
   * Safety assertion: reclamation must never have dropped history that any
   * active replica still needs. Returns the offending (origin, seq) pairs.
   * Given the roster-based watermark this should always be empty.
   */
  unsuppliableHistory(): { from: ReplicaId; to: ReplicaId; origin: ReplicaId; seq: number }[] {
    const offenders: { from: ReplicaId; to: ReplicaId; origin: ReplicaId; seq: number }[] = [];
    for (const from of this.active) {
      const sender = this.replicas.get(from)!;
      for (const to of this.active) {
        if (from === to) continue;
        const peer = this.replicas.get(to)!;
        for (const [origin, src] of sender.summary().sources.map((s) => [s.replicaId, s] as const)) {
          if (src.floor === 0) continue;
          const peerSrc = peer.sourceSummary(origin);
          const covered = peerSrc ? coverageOf(peerSrc) : [];
          for (let seq = 1; seq <= src.floor; seq++) {
            if (!rangesCover(covered, seq)) offenders.push({ from, to, origin, seq });
          }
        }
      }
    }
    return offenders;
  }
}

export function createCluster(roster: readonly ReplicaId[]): Cluster {
  return new Cluster(roster);
}

/** Convenience: are two replicas' visible sets identical? */
export function converged(roster: readonly ReplicaId[], replicas: Cluster): boolean {
  const ids = roster.filter((id) => replicas.isActive(id));
  if (ids.length === 0) return true;
  const first = replicas.get(ids[0]).interests().join("\u0000");
  return ids.every((id) => replicas.get(id).interests().join("\u0000") === first);
}

/**
 * Convenience: do every listed replica's *selected* views agree, including
 * subscription bindings (not just add tokens)?
 */
export function selectedConverged(
  roster: readonly ReplicaId[],
  replicas: Cluster,
): boolean {
  const ids = roster.filter((id) => replicas.isActive(id));
  if (ids.length === 0) return true;
  const first = replicas.get(ids[0]).selectedTopics().join("\u0000");
  return ids.every((id) => replicas.get(id).selectedTopics().join("\u0000") === first);
}
