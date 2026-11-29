/**
 * Public domain types: record identity, topology and query results.
 */

/**
 * Record identity. The four-tuple (stage, partition, generation, offset)
 * uniquely identifies one registered record.
 *
 * - stage:      pipeline stage name (source / intermediate / sink)
 * - partition:  partition number inside that stage
 * - generation: epoch/generation of the stage; offsets may be reused after a
 *               generation switch but never collide because the generation is
 *               part of the identity
 * - offset:     monotonically increasing, gap-free offset inside one
 *               (stage, partition, generation) stream
 */
export interface RecordId {
  stage: string;
  partition: number;
  generation: number;
  offset: number;
}

export type StageKind = "source" | "intermediate" | "sink";

export interface StageSpec {
  name: string;
  kind: StageKind;
}

/**
 * Declarative stage topology. `edges` pairs an input stage with an output
 * stage; registration of successors is validated against this DAG.
 */
export interface Topology {
  stages: StageSpec[];
  edges: Array<{ from: string; to: string }>;
}

export interface LineageStoreOptions {
  /**
   * Maximum number of simultaneously live (not yet complete) records.
   * New registration beyond this fails with BackpressureError; seals and
   * confirmations release capacity. `undefined` means unbounded.
   */
  capacity?: number;
}

/** A half-open discrete offset interval [start, end). */
export interface OffsetInterval {
  start: number;
  end: number;
}

/**
 * Terminal report for one (sink, partition, generation).
 * - confirmedFrontier: continuous confirmed prefix length (next unconfirmed offset)
 * - intervals:         every confirmed interval, including holes after the frontier
 */
export interface SinkReport {
  stage: string;
  partition: number;
  generation: number;
  maxOffset: number;
  confirmedFrontier: number;
  intervals: OffsetInterval[];
}

/** Why a source position is currently blocked from being committed. */
export type BlockReason =
  | "unsealed" // the record itself has not been sealed yet
  | "unregistered" // the successor declaration is missing (seal not seen)
  | "unconfirmed" // a reachable terminal output has not been confirmed
  | "filtered" // terminal of a filtered (zero-successor sealed) branch — never a blocker, kept for debugging
  | "cycle";

export interface Blocker {
  record: RecordId;
  reason: BlockReason;
}

export interface SourcePositionExplanation {
  source: string;
  partition: number;
  generation: number;
  offset: number;
  /** "committed" | "committable" | "blocked" | "not-registered" | "evicted" | "complete-pending-prefix" */
  state: string;
  commitFrontier: number;
  blockers: Blocker[];
}

/**
 * Impact query: which downstream terminal deliveries are affected by replaying
 * a corrected offset interval of one source partition generation, and which
 * source positions the recomputation additionally depends on.
 */
export interface SourceImpactQuery {
  /** Source stage name (must be a `source` stage in the topology). */
  source: string;
  partition: number;
  generation: number;
  /** Half-open requested offset interval [start, end). */
  offsets: OffsetRange;
}

/** Half-open discrete offset interval [start, end). */
export interface OffsetRange {
  start: number;
  end: number;
}

/**
 * Why part of the lineage could not be expanded.
 *
 * - `unsealed`:         the record is not sealed yet, so more successors may
 *                       still be declared and downstream terminals can be missing
 * - `compacted`:        the lineage fact was evicted by compaction; only the
 *                       per-SPG summary remains, so terminal identities are gone
 * - `missing`:          a referenced position is absent even though no summary
 *                       covers it (state inconsistency / lost fact)
 * - `not-registered`:   the requested offset was never registered
 */
export type ImpactGapReason = "unsealed" | "compacted" | "missing" | "not-registered";

/** One evidence gap that makes the reported impact an under-approximation. */
export interface ImpactGap {
  /** Position whose expansion stopped; for edge gaps this is the owner record. */
  record: RecordId;
  reason: ImpactGapReason;
  /** Neighbour that could not be expanded, when the gap is about one edge. */
  neighbor?: RecordId;
  /** Human-readable explanation. */
  detail: string;
}

/**
 * Per requested offset resolution:
 *
 * - `expanded`:      every recorded descendant was walked without a gap
 * - `filtered`:      sealed with zero successors — proven to produce no output
 * - `incomplete`:    walked, but at least one branch was unsealed or missing
 * - `compacted`:     the record itself was evicted; only "it was complete" is known
 * - `not-registered`:the offset has never been registered for this SPG
 * - `missing`:       the record is absent without a compaction summary covering it
 */
export type ImpactPositionStatus =
  | "expanded"
  | "filtered"
  | "incomplete"
  | "compacted"
  | "not-registered"
  | "missing";

/** Resolution of one requested source offset. */
export interface ImpactPositionResult {
  position: RecordId;
  status: ImpactPositionStatus;
}

/**
 * Result of a source impact query.
 *
 * `terminals`, `dependencies` and `filtered` are de-duplicated: a position
 * reached through several split/merge paths is listed once. `gaps` carries the
 * evidence gaps; `complete` is true only when there are none, i.e. the listed
 * scope is exact rather than an under-approximation.
 */
export interface SourceImpactResult {
  query: SourceImpactQuery;
  /** Distinct sink positions the requested inputs can reach. */
  terminals: RecordId[];
  /**
   * Source positions outside the requested interval whose values the
   * recomputation of the affected outputs also needs (fan-in co-inputs,
   * traced back through intermediate stages).
   */
  dependencies: RecordId[];
  /** Positions proven to produce no output (sealed with zero successors). */
  filtered: RecordId[];
  /** Per-offset resolution, in request order. */
  positions: ImpactPositionResult[];
  /** Evidence gaps, de-duplicated. */
  gaps: ImpactGap[];
  /** True iff every requested position could be fully expanded with no gap. */
  complete: boolean;
}

export interface CompactStats {
  evictedRecords: number;
  remainingRecords: number;
  spgSummaries: number;
}

export interface StoreStats {
  liveRecords: number;
  totalRecords: number;
  completeRecords: number;
  spgCount: number;
}

/** Stringify a record identity into a stable map key. */
export function recordKey(id: RecordId): string {
  return `${id.stage}#${id.partition}#${id.generation}#${id.offset}`;
}

/** Key of the continuous stream (stage-partition-generation) a record belongs to. */
export function spgKeyOf(id: Pick<RecordId, "stage" | "partition" | "generation">): string {
  return `${id.stage}#${id.partition}#${id.generation}`;
}

export function sameRecord(a: RecordId, b: RecordId): boolean {
  return (
    a.stage === b.stage &&
    a.partition === b.partition &&
    a.generation === b.generation &&
    a.offset === b.offset
  );
}
