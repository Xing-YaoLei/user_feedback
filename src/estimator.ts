/**
 * Clock relation estimator.
 *
 * Model (per peer generation):  remote(t) = rate * local(t) + offset
 * with rate in [minRate, maxRate], offset in [minOffset, maxOffset], both
 * bounded exact rationals supplied by the caller, rate strictly positive.
 *
 * Each probe contributes two independent inequality constraints, one per leg.
 * Because the link only guarantees non-negative delay, the two legs are never
 * assumed symmetric; the feasible set is the caller's rectangle intersected
 * with every leg half-plane. Everything is exact rational arithmetic, so
 * timestamps beyond Number.MAX_SAFE_INTEGER keep full precision and interval
 * endpoints are never rounded.
 */

import { ClockModelError } from "./errors.ts";
import {
  clipRegionByMany,
  EMPTY_REGION,
  linearExtremum,
  makeVertex,
  minQuotientOverRegion,
  normalizeRegion,
  planeValue,
  regionContains,
} from "./geometry.ts";
import type { HalfPlane, Region, RegionKind, Vertex } from "./geometry.ts";
import { normalizeProbe, parseBounds, probeHalfPlanes, probeOrderViolation } from "./probe.ts";
import type { Probe, ProbeInput, SchedulingBounds } from "./probe.ts";
import { Rational } from "./rational.ts";
import type { RationalInput } from "./rational.ts";

export type Leg = "request" | "reply";

export type BoundName = "minRate" | "maxRate" | "minOffset" | "maxOffset";

/**
 * A single constraint that can be pointed at from outside. Every feasible
 * region vertex reports the constraints that are tight there, so a caller can
 * reconstruct exactly why an interval endpoint sits where it does.
 */
export type ConstraintRef =
  | { readonly kind: "bound"; readonly name: BoundName }
  | { readonly kind: "probe"; readonly probeId: string; readonly leg: Leg };

export interface IntervalView {
  readonly min: string;
  readonly max: string;
  readonly minVertices: readonly VertexView[];
  readonly maxVertices: readonly VertexView[];
}

export interface VertexView {
  readonly rate: string;
  readonly offset: string;
  readonly tightConstraints: readonly ConstraintRef[];
}

export interface RegionView {
  readonly kind: RegionKind;
  readonly vertices: readonly VertexView[];
}

export interface ProbeView {
  readonly id: string;
  readonly localSend: string;
  readonly remoteReceive: string;
  readonly remoteSend: string;
  readonly localReceive: string;
  readonly fingerprint: string;
}

/**
 * Complete, exact, JSON-serialisable description of the current state.
 * Holds every active probe and the caller's bounds, so all reported intervals
 * can be recomputed independently — including after an old probe is removed,
 * where the widened uncertainty is reproduced by replaying the new snapshot.
 */
export interface Snapshot {
  readonly generation: string;
  readonly bounds: {
    readonly minRate: string;
    readonly maxRate: string;
    readonly minOffset: string;
    readonly maxOffset: string;
  };
  readonly activeProbes: readonly ProbeView[];
  readonly feasibleRegion: RegionView;
  readonly feasibleRateRange: IntervalView | null;
  readonly feasibleOffsetRange: IntervalView | null;
}

export interface AddProbeAccepted {
  readonly ok: true;
  readonly generation: string;
  /**
   * "added"     — accepted under a fresh id (may or may not tighten).
   * "unchanged" — same id and identical content; state was not touched.
   */
  readonly status: "added" | "unchanged";
  readonly changed: boolean;
  readonly duplicateContentOf: readonly string[];
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

export interface AddProbeRejected {
  readonly ok: false;
  readonly generation: string;
  readonly status: "rejected";
  readonly code: string;
  readonly reason: string;
  /** Constraints that together cannot hold, when the rejection is geometric. */
  readonly conflictingConstraints: readonly ConstraintRef[];
  /** Unchanged state, included so the caller can verify nothing was mutated. */
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

export type AddProbeResult = AddProbeAccepted | AddProbeRejected;

export interface RemoveProbeResult {
  readonly ok: true;
  readonly generation: string;
  readonly status: "removed" | "not-found";
  readonly probeId: string;
  readonly changed: boolean;
  /** Region in force before the removal; null when the probe was not present. */
  readonly previousRegion: RegionView | null;
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

export interface RemoteRangeResult {
  readonly ok: true;
  readonly generation: string;
  readonly localInstant: string;
  readonly remoteMin: string;
  readonly remoteMax: string;
  /** Constraints tight at any vertex attaining the minimum. */
  readonly minConstraints: readonly ConstraintRef[];
  /** Constraints tight at any vertex attaining the maximum. */
  readonly maxConstraints: readonly ConstraintRef[];
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

export interface DeadlineResult {
  readonly ok: true;
  readonly generation: string;
  readonly remoteDeadline: string;
  readonly localNow: string;
  /** Latest integer local instant safe under every feasible clock relation. */
  readonly latestSafeLocalInstant: string;
  /** Exact real-valued supremum of the same quantity, before flooring. */
  readonly latestSafeLocalReal: string;
  readonly expired: boolean;
  readonly guarantee: "safe-under-all-feasible-clock-relations";
  /** Constraints tight at any vertex attaining the minimum quotient. */
  readonly bindingConstraints: readonly ConstraintRef[];
  readonly bindingVertices: readonly VertexView[];
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

export interface QueryFailure {
  readonly ok: false;
  readonly generation: string;
  readonly code: "NO_FEASIBLE_RELATION";
  readonly reason: string;
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

/** Exact half-plane coefficients: a*rate + b*offset <= c. */
export interface HalfPlaneView {
  readonly a: string;
  readonly b: string;
  readonly c: string;
  readonly expression: string;
}

export interface ConstraintDescription {
  readonly ref: ConstraintRef;
  readonly halfPlane: HalfPlaneView;
}

export interface FeasibleRanges {
  readonly generation: string;
  readonly rate: IntervalView | null;
  readonly offset: IntervalView | null;
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

export interface NewGenerationResult {
  readonly generation: string;
  readonly previousGeneration: string;
  readonly previousSnapshot: Snapshot;
  readonly bounds: Snapshot["bounds"];
  readonly region: RegionView;
  readonly snapshot: Snapshot;
}

export interface EstimatorOptions {
  readonly generation: string;
  readonly minRate: RationalInput;
  readonly maxRate: RationalInput;
  readonly minOffset: RationalInput;
  readonly maxOffset: RationalInput;
}

interface ConstraintRecord {
  readonly ref: ConstraintRef;
  readonly halfPlane: HalfPlane;
}

function rationalText(value: Rational): string {
  return value.toString();
}

function constraintKey(ref: ConstraintRef): string {
  return ref.kind === "bound" ? `bound:${ref.name}` : `probe:${ref.probeId}:${ref.leg}`;
}

function compareConstraintRefs(left: ConstraintRef, right: ConstraintRef): number {
  const leftRank = left.kind === "bound" ? 0 : 1;
  const rightRank = right.kind === "bound" ? 0 : 1;
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (left.kind === "bound" && right.kind === "bound") {
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
  }
  if (left.kind === "probe" && right.kind === "probe") {
    if (left.probeId !== right.probeId) return left.probeId < right.probeId ? -1 : 1;
    // Request leg reads before the reply leg of the same probe.
    const legRank: Record<Leg, number> = { request: 0, reply: 1 };
    return legRank[left.leg] - legRank[right.leg];
  }
  return 0;
}

function bindingRefsFor(vertex: Vertex, records: readonly ConstraintRecord[]): ConstraintRef[] {
  const refs: ConstraintRef[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (planeValue(record.halfPlane, vertex).isZero()) {
      const key = constraintKey(record.ref);
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(record.ref);
      }
    }
  }
  // Canonical order so reported constraints never depend on insertion order.
  return refs.sort(compareConstraintRefs);
}

/** Union of the constraints tight at every vertex in `vertices`. */
function bindingRefsForAny(vertices: readonly Vertex[], records: readonly ConstraintRecord[]): ConstraintRef[] {
  const refs: ConstraintRef[] = [];
  const seen = new Set<string>();
  for (const vertex of vertices) {
    for (const ref of bindingRefsFor(vertex, records)) {
      const key = constraintKey(ref);
      if (!seen.has(key)) {
        seen.add(key);
        refs.push(ref);
      }
    }
  }
  return refs.sort(compareConstraintRefs);
}

function vertexView(vertex: Vertex, records: readonly ConstraintRecord[]): VertexView {
  return {
    rate: rationalText(vertex.rate),
    offset: rationalText(vertex.offset),
    tightConstraints: bindingRefsFor(vertex, records),
  };
}

function regionView(region: Region, records: readonly ConstraintRecord[]): RegionView {
  return {
    kind: region.kind,
    vertices: region.vertices.map((vertex) => vertexView(vertex, records)),
  };
}

function verticesView(vertices: readonly Vertex[], records: readonly ConstraintRecord[]): VertexView[] {
  return vertices.map((vertex) => vertexView(vertex, records));
}

function probeView(probe: Probe): ProbeView {
  return {
    id: probe.id,
    localSend: rationalText(probe.localSend),
    remoteReceive: rationalText(probe.remoteReceive),
    remoteSend: rationalText(probe.remoteSend),
    localReceive: rationalText(probe.localReceive),
    fingerprint: probe.fingerprint,
  };
}

function boundsView(bounds: SchedulingBounds): Snapshot["bounds"] {
  return {
    minRate: rationalText(bounds.minRate),
    maxRate: rationalText(bounds.maxRate),
    minOffset: rationalText(bounds.minOffset),
    maxOffset: rationalText(bounds.maxOffset),
  };
}

function baseHalfPlanes(bounds: SchedulingBounds): ConstraintRecord[] {
  const zero = Rational.ZERO;
  const one = Rational.ONE;
  const negOne = Rational.ONE.neg();
  return [
    { ref: { kind: "bound", name: "minRate" }, halfPlane: { a: negOne, b: zero, c: bounds.minRate.neg() } },
    { ref: { kind: "bound", name: "maxRate" }, halfPlane: { a: one, b: zero, c: bounds.maxRate } },
    { ref: { kind: "bound", name: "minOffset" }, halfPlane: { a: zero, b: negOne, c: bounds.minOffset.neg() } },
    { ref: { kind: "bound", name: "maxOffset" }, halfPlane: { a: zero, b: one, c: bounds.maxOffset } },
  ];
}

function baseRectangle(bounds: SchedulingBounds): Region {
  return normalizeRegion([
    makeVertex(bounds.minRate, bounds.minOffset),
    makeVertex(bounds.maxRate, bounds.minOffset),
    makeVertex(bounds.maxRate, bounds.maxOffset),
    makeVertex(bounds.minRate, bounds.maxOffset),
  ]);
}

function regionFrom(bounds: SchedulingBounds, records: readonly ConstraintRecord[]): Region {
  return clipRegionByMany(baseRectangle(bounds), records.map((record) => record.halfPlane));
}

function sameRegion(left: Region, right: Region): boolean {
  if (left.kind !== right.kind) return false;
  if (left.vertices.length !== right.vertices.length) return false;
  for (let index = 0; index < left.vertices.length; index += 1) {
    const a = left.vertices[index];
    const b = right.vertices[index];
    if (!a.rate.eq(b.rate) || !a.offset.eq(b.offset)) return false;
  }
  return true;
}

/**
 * Deletion-filter search for an irreducible infeasible subset of probe
 * constraints, with the caller's bounds always retained. Because the state
 * before adding was feasible, any such subset necessarily involves a
 * constraint from the rejected probe. Returns constraint keys.
 */
function minimalInfeasibleProbeConstraints(
  bounds: SchedulingBounds,
  probeConstraints: readonly ConstraintRecord[],
): string[] {
  let current = [...probeConstraints];
  let index = 0;
  while (index < current.length) {
    const trial = current.filter((_, candidate) => candidate !== index);
    if (trial.length > 0 && regionFrom(bounds, trial).kind === "empty") {
      current = trial;
    } else {
      index += 1;
    }
  }
  return current.map((record) => constraintKey(record.ref));
}

/**
 * Bounds that on their own already make a half-plane unsatisfiable.
 *
 * The minimum of a*rate + b*offset over the caller's rectangle is attained at
 * a corner; if that minimum already exceeds the right-hand side, then this
 * single constraint can never hold inside the bounds, and the tight bound
 * keys at the minimising corner explain which bound is binding.
 */
function boundViolationsFor(halfPlane: HalfPlane, bounds: SchedulingBounds): ConstraintRef[] {
  const rectangle = baseRectangle(bounds);
  const extremum = linearExtremum(rectangle, halfPlane.a, halfPlane.b);
  if (extremum === null || extremum.min.lte(halfPlane.c)) return [];

  const boundRecords = baseHalfPlanes(bounds);
  return bindingRefsForAny(extremum.minVertices, boundRecords);
}

/**
 * Stateful estimator for one peer generation. Every mutating method either
 * commits atomically or leaves the previous state completely untouched.
 */
export class ClockEstimator {
  #generation: string;
  #bounds: SchedulingBounds;
  #probes = new Map<string, Probe>();
  #records: ConstraintRecord[] = [];
  #region: Region = EMPTY_REGION;

  constructor(options: EstimatorOptions) {
    validateGeneration(options.generation);
    this.#bounds = parseBounds(options);
    this.#generation = options.generation;
    this.#recompute();
  }

  get generation(): string {
    return this.#generation;
  }

  get bounds(): SchedulingBounds {
    return this.#bounds;
  }

  get probeCount(): number {
    return this.#probes.size;
  }

  hasProbe(id: string): boolean {
    return this.#probes.has(id);
  }

  #recompute(): void {
    this.#records = [];
    for (const probe of this.#probes.values()) {
      const [request, reply] = probeHalfPlanes(probe);
      this.#records.push(
        { ref: { kind: "probe", probeId: probe.id, leg: "request" }, halfPlane: request },
        { ref: { kind: "probe", probeId: probe.id, leg: "reply" }, halfPlane: reply },
      );
    }
    this.#region = regionFrom(this.#bounds, this.#records);
  }

  #allRecords(): ConstraintRecord[] {
    return [...baseHalfPlanes(this.#bounds), ...this.#records];
  }

  #snapshot(): Snapshot {
    const allRecords = this.#allRecords();
    const rateRange = linearExtremum(this.#region, Rational.ONE, Rational.ZERO);
    const offsetRange = linearExtremum(this.#region, Rational.ZERO, Rational.ONE);
    return {
      generation: this.#generation,
      bounds: boundsView(this.#bounds),
      // Canonical id order: snapshots are byte-identical regardless of add order.
      activeProbes: [...this.#probes.values()]
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
        .map(probeView),
      feasibleRegion: regionView(this.#region, allRecords),
      feasibleRateRange:
        rateRange === null
          ? null
          : {
              min: rationalText(rateRange.min),
              max: rationalText(rateRange.max),
              minVertices: verticesView(rateRange.minVertices, allRecords),
              maxVertices: verticesView(rateRange.maxVertices, allRecords),
            },
      feasibleOffsetRange:
        offsetRange === null
          ? null
          : {
              min: rationalText(offsetRange.min),
              max: rationalText(offsetRange.max),
              minVertices: verticesView(offsetRange.minVertices, allRecords),
              maxVertices: verticesView(offsetRange.maxVertices, allRecords),
            },
    };
  }

  #rejection(
    code: string,
    reason: string,
    conflictingConstraints: readonly ConstraintRef[] = [],
  ): AddProbeRejected {
    const allRecords = this.#allRecords();
    return {
      ok: false,
      generation: this.#generation,
      status: "rejected",
      code,
      reason,
      conflictingConstraints: [...conflictingConstraints].sort(compareConstraintRefs),
      region: regionView(this.#region, allRecords),
      snapshot: this.#snapshot(),
    };
  }

  addProbe(input: ProbeInput): AddProbeResult {
    let probe: Probe;
    try {
      probe = normalizeProbe(input);
    } catch (error) {
      if (error instanceof ClockModelError) return this.#rejection(error.code, error.message);
      throw error;
    }

    const existing = this.#probes.get(probe.id);
    if (existing !== undefined) {
      if (existing.fingerprint === probe.fingerprint) {
        return {
          ok: true,
          generation: this.#generation,
          status: "unchanged",
          changed: false,
          duplicateContentOf: [probe.id],
          region: this.regionView(),
          snapshot: this.#snapshot(),
        };
      }
      return this.#rejection(
        "PROBE_ID_CONFLICT",
        `probe id ${JSON.stringify(probe.id)} already exists with different content; remove it first or use a new id`,
        [{ kind: "probe", probeId: probe.id, leg: "request" }, { kind: "probe", probeId: probe.id, leg: "reply" }],
      );
    }

    const orderViolation = probeOrderViolation(probe);
    if (orderViolation !== null) {
      return this.#rejection(
        "ORDER_VIOLATION",
        `probe ${JSON.stringify(probe.id)}: ${orderViolation}`,
        [{ kind: "probe", probeId: probe.id, leg: "request" }, { kind: "probe", probeId: probe.id, leg: "reply" }],
      );
    }

    const [request, reply] = probeHalfPlanes(probe);
    const newRecords: ConstraintRecord[] = [
      { ref: { kind: "probe", probeId: probe.id, leg: "request" }, halfPlane: request },
      { ref: { kind: "probe", probeId: probe.id, leg: "reply" }, halfPlane: reply },
    ];

    const candidate = clipRegionByMany(this.#region, newRecords.map((record) => record.halfPlane));
    if (candidate.kind === "empty") {
      const conflictingKeys = new Set<string>(
        minimalInfeasibleProbeConstraints(this.#bounds, [...this.#records, ...newRecords]),
      );
      for (const record of newRecords) {
        const violations = boundViolationsFor(record.halfPlane, this.#bounds);
        if (violations.length > 0) {
          for (const violation of violations) conflictingKeys.add(constraintKey(violation));
          conflictingKeys.add(constraintKey(record.ref));
        }
      }
      return this.#rejection(
        "INFEASIBLE_PROBE",
        `probe ${JSON.stringify(probe.id)} contradicts the current feasible clock relations ` +
          `(the constraints listed cannot hold together)`,
        [...conflictingKeys].map(parseConstraintKey),
      );
    }

    const duplicateContentOf = [...this.#probes.values()]
      .filter((other) => other.fingerprint === probe.fingerprint)
      .map((other) => other.id);
    const changed = !sameRegion(candidate, this.#region);

    this.#probes.set(probe.id, probe);
    this.#records.push(...newRecords);
    this.#region = candidate;

    return {
      ok: true,
      generation: this.#generation,
      status: "added",
      changed,
      duplicateContentOf,
      region: this.regionView(),
      snapshot: this.#snapshot(),
    };
  }

  removeProbe(id: string): RemoveProbeResult {
    const existing = this.#probes.get(id);
    if (existing === undefined) {
      return {
        ok: true,
        generation: this.#generation,
        status: "not-found",
        probeId: id,
        changed: false,
        previousRegion: null,
        region: this.regionView(),
        snapshot: this.#snapshot(),
      };
    }

    const previousRegion = this.#region;
    const previousRecords = this.#allRecords();
    this.#probes.delete(id);
    this.#recompute();

    return {
      ok: true,
      generation: this.#generation,
      status: "removed",
      probeId: id,
      changed: !sameRegion(previousRegion, this.#region),
      previousRegion: regionView(previousRegion, previousRecords),
      region: this.regionView(),
      snapshot: this.#snapshot(),
    };
  }

  /**
   * Model a new peer generation from scratch: all probes of the previous
   * generation are discarded and the relation is re-estimated.
   * Bounds default to those in force for the previous generation.
   */
  startGeneration(
    generation: string,
    boundsInput?: Omit<EstimatorOptions, "generation">,
  ): NewGenerationResult {
    validateGeneration(generation);
    const previousGeneration = this.#generation;
    const previousSnapshot = this.#snapshot();
    const bounds =
      boundsInput === undefined
        ? this.#bounds
        : parseBounds({
            minRate: boundsInput.minRate,
            maxRate: boundsInput.maxRate,
            minOffset: boundsInput.minOffset,
            maxOffset: boundsInput.maxOffset,
          });

    this.#generation = generation;
    this.#bounds = bounds;
    this.#probes.clear();
    this.#recompute();

    return {
      generation: this.#generation,
      previousGeneration,
      previousSnapshot,
      bounds: boundsView(this.#bounds),
      region: this.regionView(),
      snapshot: this.#snapshot(),
    };
  }

  /**
   * Exact inclusive remote time range for a given local instant over every
   * feasible (rate, offset). Both endpoints are exact rationals in lowest terms.
   */
  queryRemoteRange(localInstant: RationalInput): RemoteRangeResult | QueryFailure {
    const local = Rational.from(localInstant, "localInstant");
    if (this.#region.kind === "empty") return this.#noFeasibleRelation();

    const extremum = linearExtremum(this.#region, local, Rational.ONE);
    if (extremum === null) return this.#noFeasibleRelation();
    const allRecords = this.#allRecords();

    return {
      ok: true,
      generation: this.#generation,
      localInstant: rationalText(local),
      remoteMin: rationalText(extremum.min),
      remoteMax: rationalText(extremum.max),
      minConstraints: bindingRefsForAny(extremum.minVertices, allRecords),
      maxConstraints: bindingRefsForAny(extremum.maxVertices, allRecords),
      region: this.regionView(),
      snapshot: this.#snapshot(),
    };
  }

  /**
   * Latest integer local instant guaranteed at or before `remoteDeadline` under
   * EVERY feasible clock relation.
   *
   * At a vertex v the requirement is rate_v * T + offset_v <= D, so
   * T <= (D - offset_v) / rate_v. With all rates positive this is monotone,
   * hence the exact supremum over the region is min_v (D - offset_v) / rate_v
   * (attained at a vertex of the convex region). The latest safe integer is
   * its floor. A point estimate is never returned in place of this bound.
   *
   * Valued at the latest safe integer itself the remote reading is still <= D
   * for every feasible relation; one tick later it need not be.
   */
  queryLatestSafeLocal(remoteDeadline: RationalInput, localNow: RationalInput): DeadlineResult | QueryFailure {
    const deadline = Rational.from(remoteDeadline, "remoteDeadline");
    const now = Rational.from(localNow, "localNow");
    if (this.#region.kind === "empty") return this.#noFeasibleRelation();

    const extremum = minQuotientOverRegion(this.#region, deadline);
    if (extremum === null) return this.#noFeasibleRelation();
    const allRecords = this.#allRecords();

    const latestReal = extremum.min;
    const latestInteger = latestReal.floor();
    const expired = new Rational(latestInteger, 1n).lt(now);

    return {
      ok: true,
      generation: this.#generation,
      remoteDeadline: rationalText(deadline),
      localNow: rationalText(now),
      latestSafeLocalInstant: latestInteger.toString(),
      latestSafeLocalReal: rationalText(latestReal),
      expired,
      guarantee: "safe-under-all-feasible-clock-relations",
      bindingConstraints: bindingRefsForAny(extremum.minVertices, allRecords),
      bindingVertices: verticesView(extremum.minVertices, allRecords),
      region: this.regionView(),
      snapshot: this.#snapshot(),
    };
  }

  getSnapshot(): Snapshot {
    return this.#snapshot();
  }

  getRegionView(): RegionView {
    return this.regionView();
  }

  /**
   * Exact feasible rate and offset ranges, with the vertices that attain them.
   * Both are conservative: they are the projection of the full feasible region,
   * not an independent estimate of each parameter.
   */
  getFeasibleRanges(): FeasibleRanges {
    const allRecords = this.#allRecords();
    const rateRange = linearExtremum(this.#region, Rational.ONE, Rational.ZERO);
    const offsetRange = linearExtremum(this.#region, Rational.ZERO, Rational.ONE);
    return {
      generation: this.#generation,
      rate:
        rateRange === null
          ? null
          : {
              min: rationalText(rateRange.min),
              max: rationalText(rateRange.max),
              minVertices: verticesView(rateRange.minVertices, allRecords),
              maxVertices: verticesView(rateRange.maxVertices, allRecords),
            },
      offset:
        offsetRange === null
          ? null
          : {
              min: rationalText(offsetRange.min),
              max: rationalText(offsetRange.max),
              minVertices: verticesView(offsetRange.minVertices, allRecords),
              maxVertices: verticesView(offsetRange.maxVertices, allRecords),
            },
      region: this.regionView(),
      snapshot: this.#snapshot(),
    };
  }

  /**
   * Every constraint currently in force, with its exact coefficients, in a
   * stable order. Together with the reported vertices this lets the caller
   * recompute any reported interval from first principles.
   */
  describeConstraints(): readonly ConstraintDescription[] {
    return this.#allRecords()
      .map((record) => ({ ref: record.ref, halfPlane: halfPlaneView(record.halfPlane) }))
      .sort((left, right) => compareConstraintRefs(left.ref, right.ref));
  }

  /** Exact description of a single active constraint, or null if absent. */
  describeConstraint(ref: ConstraintRef): ConstraintDescription | null {
    const key = constraintKey(ref);
    for (const record of this.#allRecords()) {
      if (constraintKey(record.ref) === key) {
        return { ref: record.ref, halfPlane: halfPlaneView(record.halfPlane) };
      }
    }
    return null;
  }

  /**
   * Whether `relation` is consistent with every constraint currently in force.
   * Purely a membership test; it never changes state.
   */
  relationIsFeasible(rate: RationalInput, offset: RationalInput): boolean {
    const r = Rational.from(rate, "rate");
    const o = Rational.from(offset, "offset");
    return regionContains(this.#region, makeVertex(r, o));
  }

  private regionView(): RegionView {
    return regionView(this.#region, this.#allRecords());
  }

  #noFeasibleRelation(): QueryFailure {
    return {
      ok: false,
      generation: this.#generation,
      code: "NO_FEASIBLE_RELATION",
      reason: "no clock relation satisfies the current constraints",
      region: this.regionView(),
      snapshot: this.#snapshot(),
    };
  }
}

function halfPlaneView(halfPlane: HalfPlane): HalfPlaneView {
  return {
    a: halfPlane.a.toString(),
    b: halfPlane.b.toString(),
    c: halfPlane.c.toString(),
    expression: `${halfPlane.a.toString()}*rate + ${halfPlane.b.toString()}*offset <= ${halfPlane.c.toString()}`,
  };
}

function parseConstraintKey(key: string): ConstraintRef {
  if (key.startsWith("bound:")) {
    return { kind: "bound", name: key.slice("bound:".length) as BoundName };
  }
  const rest = key.slice("probe:".length);
  const split = rest.lastIndexOf(":");
  return {
    kind: "probe",
    probeId: rest.slice(0, split),
    leg: rest.slice(split + 1) as Leg,
  };
}

function validateGeneration(generation: string): void {
  if (typeof generation !== "string" || generation.length === 0) {
    throw new ClockModelError("MALFORMED_GENERATION", "generation must be a non-empty string");
  }
}

export function createClockEstimator(options: EstimatorOptions): ClockEstimator {
  return new ClockEstimator(options);
}

export function constraintRefKeyOf(ref: ConstraintRef): string {
  return constraintKey(ref);
}

function regionViewsEqual(left: RegionView, right: RegionView): boolean {
  if (left.kind !== right.kind) return false;
  if (left.vertices.length !== right.vertices.length) return false;
  for (let index = 0; index < left.vertices.length; index += 1) {
    const a = left.vertices[index];
    const b = right.vertices[index];
    if (a.rate !== b.rate || a.offset !== b.offset) return false;
  }
  return true;
}

/**
 * Rebuild an estimator purely from a returned Snapshot: the caller's bounds
 * plus the list of active probes. The recomputed region must equal the
 * snapshot's recorded feasible region; any mismatch is reported rather than
 * silently accepted.
 *
 * This is what makes the reported intervals independently recomputable. After
 * removing an old probe the current snapshot no longer carries it, and
 * replaying that snapshot reproduces exactly the widened uncertainty that
 * removal caused.
 */
export function estimatorFromSnapshot(snapshot: Snapshot): ClockEstimator {
  const estimator = new ClockEstimator({
    generation: snapshot.generation,
    minRate: snapshot.bounds.minRate,
    maxRate: snapshot.bounds.maxRate,
    minOffset: snapshot.bounds.minOffset,
    maxOffset: snapshot.bounds.maxOffset,
  });

  for (const probe of snapshot.activeProbes) {
    const result = estimator.addProbe({
      id: probe.id,
      localSend: probe.localSend,
      remoteReceive: probe.remoteReceive,
      remoteSend: probe.remoteSend,
      localReceive: probe.localReceive,
    });
    if (!result.ok) {
      throw new ClockModelError(
        "SNAPSHOT_REPLAY_FAILED",
        `replaying probe ${JSON.stringify(probe.id)} failed: ${result.reason}`,
      );
    }
  }

  if (!regionViewsEqual(estimator.getRegionView(), snapshot.feasibleRegion)) {
    throw new ClockModelError(
      "SNAPSHOT_MISMATCH",
      "recomputed region does not match the snapshot's recorded feasible region",
    );
  }
  return estimator;
}
