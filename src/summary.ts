/**
 * Causal summary shared between replicas.
 *
 * A summary answers two questions for every *origin* replica it knows about:
 *   1. which sequence numbers are known through a contiguous prefix
 *      (`contiguousThrough`), and
 *   2. which sequence numbers above that prefix are known even though the
 *      history in between still has holes (`holes`).
 *
 * That distinction is what lets peers request precisely the history they are
 * missing instead of replaying everything.
 */
import type { OpId, ReplicaId, SeqRange } from "./types.ts";
import { normalizeRanges, rangesCover, subtractRanges, unionRanges } from "./types.ts";

export interface SourceSummary {
  readonly replicaId: ReplicaId;
  /** Highest n with every sequence number in 1..n incorporated. */
  readonly contiguousThrough: number;
  /** Known ranges strictly above `contiguousThrough` (holes in between). */
  readonly holes: readonly SeqRange[];
  /** Reclaimed watermark; collected history at or below it is forgotten. */
  readonly floor: number;
}

export interface ReplicaSummary {
  readonly replicaId: ReplicaId;
  readonly sources: readonly SourceSummary[];
  readonly retirements: readonly RetirementNotice[];
}

export interface RetirementNotice {
  readonly replicaId: ReplicaId;
  readonly highWater: number;
}

/** The sequence numbers a source summary claims to have incorporated. */
export function coverageOf(summary: SourceSummary): SeqRange[] {
  return unionRanges(
    summary.contiguousThrough > 0 ? [{ from: 1, to: summary.contiguousThrough }] : [],
    summary.holes,
  );
}

/** True when a (possibly missing) source summary already covers `seq`. */
export function summaryCovers(summary: SourceSummary | undefined, seq: number): boolean {
  if (!summary) return false;
  return rangesCover(coverageOf(summary), seq);
}

/** Ranges present in `have` but not covered by `covered`. */
export function missingRanges(
  have: readonly SeqRange[],
  covered: readonly SeqRange[],
): SeqRange[] {
  const base = normalizeRanges(have);
  const cover = normalizeRanges(covered);
  if (cover.length === 0) return base;
  return subtractRanges(base, cover);
}

/** Canonical, deterministic source list. Empty sources are omitted. */
export function makeSourceSummaries(
  entries: Iterable<{
    replicaId: ReplicaId;
    contiguousThrough: number;
    holes: readonly SeqRange[];
    floor: number;
  }>,
): SourceSummary[] {
  const out: SourceSummary[] = [];
  for (const e of entries) {
    if (e.contiguousThrough === 0 && e.holes.length === 0 && e.floor === 0) continue;
    out.push({
      replicaId: e.replicaId,
      contiguousThrough: e.contiguousThrough,
      holes: normalizeRanges(e.holes),
      floor: e.floor,
    });
  }
  out.sort((a, b) => (a.replicaId < b.replicaId ? -1 : a.replicaId > b.replicaId ? 1 : 0));
  return out;
}

/** Does a summary cover the given op identity? */
export function summaryCoversOp(summary: ReplicaSummary, id: OpId): boolean {
  return summaryCovers(
    summary.sources.find((s) => s.replicaId === id.replicaId),
    id.seq,
  );
}
