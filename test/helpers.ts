/**
 * Shared test helpers: a deterministic in-memory message log plus convergence
 * utilities used across the property tests.
 */
import { Cluster, converged } from "../src/index.ts";
import type { Op, ReplicaId } from "../src/index.ts";

/** Deterministic PRNG (mulberry32) so failures reproduce. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(items: T[], rand: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Deliver the same operation stream to a replica but with randomized
 * duplication, reordering and occasional drops (retried until delivered).
 */
export function deliverFaulty(
  cluster: Cluster,
  to: ReplicaId,
  ops: readonly Op[],
  rand: () => number,
): void {
  const replica = cluster.get(to);
  let remaining = shuffle([...ops], rand);
  let guard = 0;
  while (remaining.length > 0) {
    if (guard++ > 1000) throw new Error(`could not deliver all ops to ${to}`);
    const next: Op[] = [];
    for (const op of remaining) {
      const roll = rand();
      if (roll < 0.15) {
        // Dropped this round; retry later.
        next.push(op);
        continue;
      }
      replica.apply(op);
      if (roll > 0.8) replica.apply(op); // duplicate delivery
    }
    remaining = next.length > 0 && rand() < 0.5 ? shuffle(next, rand) : next;
    // Always make progress: if nothing got through, retry without drops.
    if (remaining.length > 0 && next.length === remaining.length && guard > 50) {
      for (const op of remaining) replica.apply(op);
      remaining = [];
    }
  }
}

/** Assert every listed active replica has the same visible set. */
export function assertConverged(cluster: Cluster, ids: readonly ReplicaId[]): void {
  if (!converged(ids, cluster)) {
    const views = ids.map((id) => `${id}=[${cluster.get(id).interests().join(",")}]`);
    throw new Error(`replicas did not converge: ${views.join(" ")}`);
  }
}

/** Run a reliable all-pairs sync until quiet. */
export function syncAll(cluster: Cluster, ids: readonly ReplicaId[], rounds = 6): void {
  for (let i = 0; i < rounds; i++) {
    for (const a of ids) for (const b of ids) if (a !== b) cluster.exchange(a, b, 1);
  }
}
