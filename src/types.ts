/**
 * Core immutable identifiers and shared vocabulary for the replicated
 * interest set.
 *
 * Everything in this file is a value type: no behavior that depends on mutable
 * replica state lives here, so it can be shared freely between replicas.
 */

/** An interest is identified by an opaque, immutable string id. */
export type InterestId = string;

/** A replica is identified by an opaque, immutable string id. */
export type ReplicaId = string;

/**
 * A subscription is identified by an opaque, immutable string id.
 *
 * Unlike an interest, the *identity* of a subscription is stable: the topic it
 * points at may be rebound many times, in different regions, concurrently. A
 * single view always resolves a subscription to exactly one topic (see
 * `BindOp` and `Replica.topicOf`).
 */
export type SubscriptionId = string;

/**
 * Globally unique identity of a single *add* operation.
 *
 * `(replicaId, seq)` is the identity; `seq` is the monotonically increasing
 * per-replica sequence number assigned at the moment the add is accepted
 * locally. The pair never changes for the lifetime of the operation.
 */
export interface OpId {
  readonly replicaId: ReplicaId;
  readonly seq: number;
}

/** Serialize an OpId to the canonical string form used as a map key. */
export function opIdKey(id: OpId): string {
  return `${id.replicaId}#${id.seq}`;
}

/** Parse the canonical string form produced by {@link opIdKey}. */
export function parseOpIdKey(key: string): OpId {
  const hash = key.lastIndexOf("#");
  if (hash < 0) throw new Error(`malformed op id key: ${key}`);
  const seq = Number(key.slice(hash + 1));
  if (!Number.isInteger(seq) || seq < 0) {
    throw new Error(`malformed op id key: ${key}`);
  }
  return { replicaId: key.slice(0, hash), seq };
}

/** Total order over OpIds, used to keep summaries deterministic. */
export function compareOpId(a: OpId, b: OpId): number {
  const ra = a.replicaId;
  const rb = b.replicaId;
  if (ra < rb) return -1;
  if (ra > rb) return 1;
  return a.seq - b.seq;
}

/** An inclusive [from, to] range of per-replica sequence numbers. */
export interface SeqRange {
  readonly from: number;
  readonly to: number;
}

/** True when `seq` falls inside `range` (inclusive on both ends). */
export function rangeContains(range: SeqRange, seq: number): boolean {
  return seq >= range.from && seq <= range.to;
}

/**
 * Normalize a set of possibly-overlapping/adjacent ranges into a sorted,
 * disjoint, non-adjacent list. Ranges with `from > to` are dropped.
 */
export function normalizeRanges(ranges: readonly SeqRange[]): SeqRange[] {
  const sorted = [...ranges]
    .filter((r) => r.from <= r.to)
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const out: SeqRange[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.from <= last.to + 1) {
      if (r.to > last.to) out[out.length - 1] = { from: last.from, to: r.to };
    } else {
      out.push({ from: r.from, to: r.to });
    }
  }
  return out;
}

/** Merge `added` into `base` and return a normalized disjoint range list. */
export function unionRanges(
  base: readonly SeqRange[],
  added: readonly SeqRange[],
): SeqRange[] {
  return normalizeRanges([...base, ...added]);
}

/** Remove `removed` (inclusive) from `base`; result is normalized. */
export function subtractRanges(
  base: readonly SeqRange[],
  removed: readonly SeqRange[],
): SeqRange[] {
  let current = normalizeRanges(base);
  for (const cut of normalizeRanges(removed)) {
    const next: SeqRange[] = [];
    for (const r of current) {
      if (cut.to < r.from || cut.from > r.to) {
        next.push(r);
        continue;
      }
      if (cut.from > r.from) next.push({ from: r.from, to: cut.from - 1 });
      if (cut.to < r.to) next.push({ from: cut.to + 1, to: r.to });
    }
    current = normalizeRanges(next);
  }
  return current;
}

/** True when `seq` is covered by any range in `ranges`. */
export function rangesCover(ranges: readonly SeqRange[], seq: number): boolean {
  return ranges.some((r) => rangeContains(r, seq));
}

/** Sum of range lengths, i.e. the number of covered sequence numbers. */
export function rangesCount(ranges: readonly SeqRange[]): number {
  return ranges.reduce((n, r) => n + (r.to - r.from + 1), 0);
}
