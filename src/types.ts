import type { RandomSource } from "./random.ts";

/**
 * Static configuration of a router instance.
 *
 * - `random` decides both weighted draws; injecting it keeps tests and demos
 *   fully deterministic.
 * - `decayConstant` is the time constant `tau` of the latency-peak decay. It
 *   uses the same unit as every `now` value passed to the router.
 * - `baselineLatency` is the positive peak floor for endpoints whose spec
 *   does not override it. The floor stops a freshly added endpoint from
 *   looking free and absorbing all traffic before it has any evidence.
 */
export interface RouterOptions {
  random: RandomSource;
  decayConstant: number;
  baselineLatency?: number;
}

/** Registration input for one endpoint instance. */
export interface EndpointSpec {
  /** Stable logical name (hostname, replica name, ...). */
  id: string;
  /** Positive integer weight used by the weighted draws. */
  weight: number;
  /** Restart counter supplied by the caller; identifies this process run. */
  generation: number;
  /** Optional override of the router-level `baselineLatency`. */
  baselineLatency?: number;
}

/**
 * Issued on every successful selection. It records exactly which endpoint
 * registration owns the occupancy, so a late report can never be applied to a
 * newer instance that reused the same endpoint id.
 */
export interface AttemptToken {
  readonly attemptId: number;
  readonly endpointId: string;
  readonly generation: number;
  readonly instanceSeq: number;
  readonly issuedAt: number;
}

/**
 * Input to `settle`. A `failure` means the adapter really exited: it releases
 * occupancy and records no latency sample. A `success` carries the observed
 * latency plus the real completion timestamp, which is the instant used for
 * decay — not the (possibly much later) report arrival time.
 */
export interface AttemptOutcome {
  status: "success" | "failure";
  latency?: number;
  completedAt?: number;
}

export type AttemptState = "inflight" | "cancelling" | "ended";

/** Only reachable settle rejection: the owning registration is gone. */
export type AttemptRejectReason = "stale-instance";

export type CancelRejectReason = "already-cancelled";

/**
 * The decaying-max state of one endpoint, pinned at `checkpointAt`.
 *
 * The peak value of the endpoint at any time `t` is exactly:
 *
 *     peak(t) = max(baseline, sampleMax * exp(-(t - checkpointAt) / tau))
 *
 * `sampleMax` is the largest accepted sample contribution, already decayed to
 * `checkpointAt`. All samples decay by the same factor, so this single scalar
 * replays the whole history exactly, including samples reported late.
 */
export interface PeakDetail {
  /** The peak evaluated at `time`. */
  readonly value: number;
  readonly baseline: number;
  readonly sampleMax: number;
  readonly checkpointAt: number;
  readonly decayConstant: number;
  /** The instant this detail was evaluated at. */
  readonly time: number;
}

/**
 * One drawn candidate, frozen at the selection snapshot:
 *
 *     score = peak.value * (inflight + 1) / weight
 *
 * `drawIndex` is 0 or 1 for the two weighted draws, or `null` when the router
 * selected the sole endpoint directly and never touched the random source.
 * `position` is the resolved cumulative weight position inside the frozen
 * snapshot, which lets an auditor recompute which draw produced the candidate.
 */
export interface CandidateScore {
  readonly endpointId: string;
  readonly generation: number;
  readonly instanceSeq: number;
  readonly weight: number;
  readonly weightStart: number;
  readonly inflight: number;
  readonly peak: PeakDetail;
  readonly score: number;
  readonly drawIndex: 0 | 1 | null;
  readonly position: number;
}

/**
 * The integer draw that produced a candidate.
 *
 * - Draw 0 has bound `totalWeight`.
 * - Draw 1 has bound `totalWeight - weight(candidate0)`, and is mapped into a
 *   snapshot in which candidate 0's weight is excluded. The two candidates are
 *   therefore always distinct, with no redraw loop.
 */
export interface DrawRecord {
  readonly drawIndex: 0 | 1;
  readonly bound: number;
  readonly value: number;
  /** Cumulative position the draw resolved to in the full snapshot. */
  readonly position: number;
}

export type SelectionReason =
  | "only-endpoint"
  | "lower-score"
  | "lower-endpoint-id";

/**
 * Complete audit record of one decision. Replaying it needs only the public
 * formulas: `peak.value` decays exponentially from its checkpoint, the score
 * is `peak.value * (inflight + 1) / weight`, and the winner is the lower score,
 * then the lower `endpointId`.
 */
export interface SelectionDecision {
  readonly selectionId: number;
  readonly at: number;
  readonly totalWeight: number;
  readonly draws: readonly DrawRecord[];
  readonly candidates: readonly CandidateScore[];
  readonly selectedIndex: number;
  readonly selected: CandidateScore;
  readonly reason: SelectionReason;
  readonly token: AttemptToken;
  readonly inflightAfter: number;
}

export interface SampleRecord {
  readonly latency: number;
  readonly completedAt: number;
  readonly reportedAt: number;
  /** The sample's contribution, already decayed to its report time. */
  readonly valueAtReport: number;
}

export interface SettleResult {
  /** Whether this call ended the attempt's occupancy booking. */
  readonly accepted: boolean;
  readonly state: AttemptState;
  readonly released: boolean;
  readonly sampleRecorded: boolean;
  readonly wasCancelled: boolean;
  readonly reason?: AttemptRejectReason;
  /** True when the owning registration no longer exists. */
  readonly stale: boolean;
}

export interface CancelResult {
  readonly cancelled: boolean;
  readonly state: AttemptState;
  readonly reason?: CancelRejectReason;
}

/**
 * Read-only projection of one active endpoint registration.
 *
 * The stored `sampleMax`/`checkpointAt` anchor is raw state; `peakAt(detail,
 * t)` evaluates the peak at any `t`. `now` and `peak` in this view answer the
 * same questions at the time the view was requested.
 */
export interface EndpointView {
  readonly id: string;
  readonly generation: number;
  readonly instanceSeq: number;
  readonly weight: number;
  readonly inflight: number;
  readonly baselineLatency: number;
  readonly acceptedSampleCount: number;
  readonly sampleMax: number;
  readonly checkpointAt: number;
  readonly lastSample: SampleRecord | null;
  /** The time this view was taken at. */
  readonly now: number;
  /** The decayed peak of this endpoint at `now`. */
  readonly peak: PeakDetail;
}

/** An endpoint's decayed peak and score evaluated at a given time. */
export interface EndpointStatus {
  readonly id: string;
  readonly generation: number;
  readonly instanceSeq: number;
  readonly at: number;
  readonly weight: number;
  readonly inflight: number;
  readonly peak: PeakDetail;
  readonly score: number;
}

export interface AttemptStatus {
  readonly attemptId: number;
  readonly endpointId: string;
  readonly generation: number;
  readonly instanceSeq: number;
  readonly issuedAt: number;
  readonly state: AttemptState;
  /** False when the owning registration was removed or replaced. */
  readonly instanceActive: boolean;
}
