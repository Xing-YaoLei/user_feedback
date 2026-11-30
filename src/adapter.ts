/**
 * Caller-side adapter.
 *
 * Replicas themselves never guess who is alive. The caller supplies, and keeps
 * consistent:
 *   - the authoritative list of *active* replicas (including ones that are
 *   fully reachable, and ones temporarily disconnected but not retired), and
 *   - explicit retirement notices carrying the retired identity's final
 *     high-water mark.
 *
 * This module turns those two facts into cluster operations: registering
 * members, retiring identities exactly once, scheduling pairwise increment
 * exchange, and gating garbage collection on the same roster.
 */
import type { Cluster } from "./cluster.ts";
import type { GcReport } from "./cluster.ts";
import type { ReplicaId } from "./types.ts";
import type { Op } from "./ops.ts";

export interface RetirementNoticeRecord {
  readonly replicaId: ReplicaId;
  /** Highest sequence the retired identity could have emitted. */
  readonly highWater: number;
}

export interface MembershipAdapter {
  /** Active replicas. Disconnected-but-active replicas must remain listed. */
  activeReplicas(): readonly ReplicaId[];
  /** Explicit, monotone retirement notices known to the caller. */
  retirements(): readonly RetirementNoticeRecord[];
}

/** A plain, caller-mutated membership view (used by tests and the demo). */
export class StaticMembership implements MembershipAdapter {
  private activeList: ReplicaId[];
  private readonly retired: RetirementNoticeRecord[] = [];

  constructor(active: readonly ReplicaId[]) {
    this.activeList = [...active];
  }

  activeReplicas(): readonly ReplicaId[] {
    return [...this.activeList];
  }

  retirements(): readonly RetirementNoticeRecord[] {
    return [...this.retired];
  }

  activate(replicaId: ReplicaId): void {
    if (!this.activeList.includes(replicaId)) this.activeList.push(replicaId);
  }

  deactivate(replicaId: ReplicaId): void {
    this.activeList = this.activeList.filter((id) => id !== replicaId);
  }

  /** Explicit retirement: removes from the active list and records the notice. */
  retire(replicaId: ReplicaId, highWater: number): void {
    this.deactivate(replicaId);
    const previous = this.retired.find((r) => r.replicaId === replicaId);
    if (previous) {
      previous.highWater = Math.max(previous.highWater, highWater);
    } else {
      this.retired.push({ replicaId, highWater });
    }
  }
}

/** Register any newly active replicas and apply explicit retirements. */
export function reconcileMembership(cluster: Cluster, adapter: MembershipAdapter): void {
  for (const replicaId of adapter.activeReplicas()) {
    cluster.register(replicaId);
  }
  for (const notice of adapter.retirements()) {
    const recorded = cluster.retirements().get(notice.replicaId);
    // Already at or beyond this high-water mark: nothing to do.
    if (recorded !== undefined && recorded >= notice.highWater) continue;
    if (!cluster.known().includes(notice.replicaId)) {
      // The caller reports an identity this node never saw; remember it so its
      // messages stay invalid, without inventing a replica.
      cluster.registerRetiredIdentity(notice.replicaId, notice.highWater);
      continue;
    }
    if (cluster.isActive(notice.replicaId)) {
      cluster.retire(notice.replicaId);
    } else {
      cluster.rememberRetirement(notice.replicaId, notice.highWater);
    }
  }
}

/**
 * Compute, from summaries alone, which increments are needed between active
 * replicas. Returns one delivery per (sender, recipient) pair that has
 * something to send.
 */
export function planSync(
  cluster: Cluster,
  adapter: MembershipAdapter,
): { from: ReplicaId; to: ReplicaId; ops: Op[] }[] {
  const active = adapter.activeReplicas();
  const plan: { from: ReplicaId; to: ReplicaId; ops: Op[] }[] = [];
  for (const from of active) {
    for (const to of active) {
      if (from === to) continue;
      const ops = cluster.computeIncrement(from, to).ops;
      if (ops.length > 0) plan.push({ from, to, ops });
    }
  }
  return plan;
}

/** Apply a planned sync in memory; returns how many operations were sent. */
export function applyPlan(cluster: Cluster, plan: readonly { from: ReplicaId; to: ReplicaId; ops: Op[] }[]): number {
  let sent = 0;
  for (const delivery of plan) {
    cluster.get(delivery.to).importIncrement(delivery.ops);
    sent += delivery.ops.length;
  }
  return sent;
}

/**
 * Run a full sync among active replicas until no increment is needed, then
 * advance garbage collection using the same authoritative roster.
 */
export function syncAndCollect(
  cluster: Cluster,
  adapter: MembershipAdapter,
  maxRounds = 16,
): { rounds: number; sent: number; gc: GcReport } {
  for (let round = 0; round < maxRounds; round++) {
    const plan = planSync(cluster, adapter);
    if (plan.length === 0) {
      return { rounds: round, sent: 0, gc: cluster.collectGarbage() };
    }
    applyPlan(cluster, plan);
  }
  return { rounds: maxRounds, sent: 0, gc: cluster.collectGarbage() };
}
