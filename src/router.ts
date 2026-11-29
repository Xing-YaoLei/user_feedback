import type {
  AttemptOutcome,
  AttemptStatus,
  AttemptToken,
  CancelResult,
  CandidateScore,
  DrawRecord,
  EndpointSpec,
  EndpointStatus,
  EndpointView,
  PeakDetail,
  RouterOptions,
  SampleRecord,
  SelectionDecision,
  SelectionReason,
  SettleResult,
} from "./types.ts";
import { RouterError } from "./errors.ts";
import {
  assertBaseline,
  assertEndpointId,
  assertFiniteNonNegative,
  assertGeneration,
  assertLatency,
  assertWeight,
} from "./validate.ts";
import { WeightIndex } from "./fenwick.ts";
import { MAX_RANDOM_BOUND } from "./random.ts";
import { compareScoreThenId, peakAt, scoreOf } from "./formulas.ts";

interface Registration {
  id: string;
  generation: number;
  instanceSeq: number;
  slot: number;
  weight: number;
  baselineLatency: number;
  /** The largest accepted sample contribution, decayed to `checkpointAt`. */
  sampleMax: number;
  /** Instant at which `sampleMax` is measured. */
  checkpointAt: number;
  inflight: number;
  acceptedSampleCount: number;
  lastSample: SampleRecord | null;
}

interface AttemptRecord {
  token: AttemptToken;
  registration: Registration;
  state: "inflight" | "cancelling";
}

const DEFAULT_BASELINE = 1;

/**
 * Weighted two-choice router over mesh endpoints.
 *
 * Invariants:
 *
 * 1. Each `select` draws at most two distinct endpoints from one weight
 *    snapshot, then scores both and picks one. Each draw is one Fenwick
 *    descent (`O(log n)`); no request enumerates the endpoints, and the second
 *    candidate is obtained by excluding the first draw's weight, never by
 *    retrying until a different endpoint appears.
 * 2. Scores are `peak * (inflight + 1) / weight`, where `peak` is the decaying
 *    maximum of the positive baseline and every accepted sample latency.
 *    Ties break on the lower endpoint id.
 * 3. A successful selection issues an attempt token and increments inflight.
 *    Cancelling only marks intent: occupancy is returned when the adapter's
 *    real exit is reported through `settle`.
 * 4. A token belongs to the exact registration object that issued it. Reports
 *    from a replaced or removed generation are rejected and can never modify
 *    the newer instance that reused the same endpoint id.
 * 5. Caller-supplied `now` values must be monotonic for state-changing calls;
 *    that is what makes the exponential decay forward-only and replayable.
 */
export class TwoChoiceRouter {
  private readonly random: RouterOptions["random"];
  private readonly decayConstant: number;
  private readonly defaultBaseline: number;

  private readonly registrations = new Map<string, Registration>();
  private readonly bySlot = new Map<number, Registration>();
  private readonly attempts = new Map<number, AttemptRecord>();
  private readonly weightIndex = new WeightIndex();
  private readonly freeSlots: number[] = [];

  private selectionCount = 0;
  private attemptCount = 0;
  private instanceCount = 0;
  private slotCounter = 0;
  private weightVersion = 0;
  private clock: number | null = null;
  private selecting = false;

  constructor(options: RouterOptions) {
    if (!options || typeof options !== "object") {
      throw new RouterError("invalid-config", "router options are required");
    }
    if (!options.random || typeof options.random.nextInt !== "function") {
      throw new RouterError(
        "invalid-config",
        "options.random must provide nextInt(bound)",
      );
    }
    if (
      typeof options.decayConstant !== "number" ||
      !Number.isFinite(options.decayConstant) ||
      options.decayConstant <= 0
    ) {
      throw new RouterError(
        "invalid-config",
        "options.decayConstant must be a finite positive number",
      );
    }
    this.random = options.random;
    this.decayConstant = options.decayConstant;
    this.defaultBaseline =
      options.baselineLatency === undefined
        ? DEFAULT_BASELINE
        : assertBaseline(options.baselineLatency);
  }

  // ------------------------------------------------------------- inspection

  /** Number of active endpoint registrations. */
  get endpointCount(): number {
    return this.registrations.size;
  }

  /** Sum of the active declared weights (the selection snapshot total). */
  get totalWeight(): number {
    return this.weightIndex.totalWeight;
  }

  /** Latest time observed by a state-changing call, or `null` if none. */
  get lastTime(): number | null {
    return this.clock;
  }

  /** Number of selections issued so far. */
  get selectionsIssued(): number {
    return this.selectionCount;
  }

  hasEndpoint(id: string): boolean {
    return this.registrations.has(assertEndpointId(id));
  }

  /** View of one active registration, or `null` if it is not present. */
  getEndpoint(id: string, now: number): EndpointView | null {
    this.assertQueryTime(now);
    const registration = this.registrations.get(assertEndpointId(id));
    return registration ? this.viewOf(registration, now) : null;
  }

  /**
   * All active endpoints with their decayed peak and score at `now`.
   * This is an operator view; the selection path never scans endpoints.
   */
  inspect(now: number): EndpointStatus[] {
    this.assertQueryTime(now);
    const statuses: EndpointStatus[] = [];
    for (const registration of this.registrations.values()) {
      statuses.push(this.statusOf(registration, now));
    }
    statuses.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return statuses;
  }

  /** State and ownership of one still-pending attempt. */
  getAttempt(attemptId: number): AttemptStatus {
    const attempt = this.attempts.get(attemptId);
    if (!attempt) {
      throw new RouterError(
        "unknown-attempt",
        `unknown or already settled attempt ${String(attemptId)}`,
        { attemptId },
      );
    }
    return {
      attemptId: attempt.token.attemptId,
      endpointId: attempt.token.endpointId,
      generation: attempt.token.generation,
      instanceSeq: attempt.token.instanceSeq,
      issuedAt: attempt.token.issuedAt,
      state: attempt.state,
      instanceActive:
        this.registrations.get(attempt.token.endpointId) ===
        attempt.registration,
    };
  }

  /** Every attempt still holding occupancy, ordered by attempt id. */
  pendingAttempts(): AttemptStatus[] {
    const statuses: AttemptStatus[] = [];
    for (const attempt of this.attempts.values()) {
      statuses.push(this.getAttempt(attempt.token.attemptId));
    }
    statuses.sort((a, b) => a.attemptId - b.attemptId);
    return statuses;
  }

  // -------------------------------------------------------------- endpoints

  /**
   * Register a new endpoint. Throws `duplicate-endpoint` if the id is already
   * active; use `upsertEndpoint` for restart semantics.
   */
  addEndpoint(spec: EndpointSpec, now: number): EndpointView {
    const at = this.observe(now);
    const id = assertEndpointId(spec?.id);
    if (this.registrations.has(id)) {
      throw new RouterError(
        "duplicate-endpoint",
        `endpoint ${id} is already registered`,
        { endpointId: id },
      );
    }
    return this.insert(spec, at);
  }

  /**
   * Register or replace an endpoint.
   *
   * Replacing keeps the id and slot but starts a fresh instance with a clean
   * decaying-max state. Attempts issued by the previous registration stay
   * accountable: they still must settle, and their reports are returned as
   * `stale-instance` instead of touching the new instance.
   */
  upsertEndpoint(spec: EndpointSpec, now: number): EndpointView {
    const at = this.observe(now);
    const id = assertEndpointId(spec?.id);
    const weight = assertWeight(spec?.weight);
    const generation = assertGeneration(spec?.generation);
    const baseline =
      spec.baselineLatency === undefined
        ? this.defaultBaseline
        : assertBaseline(spec.baselineLatency);

    const existing = this.registrations.get(id);
    if (!existing) {
      return this.insert(spec, at);
    }

    this.checkWeightRoom(weight - existing.weight);
    const registration = this.makeRegistration(
      id,
      generation,
      existing.slot,
      weight,
      baseline,
      at,
    );
    this.registrations.set(id, registration);
    this.bySlot.set(existing.slot, registration);
    this.setWeight(existing.slot, weight);
    return this.viewOf(registration, at);
  }

  /** Remove an endpoint and free its weight slot. Returns whether it existed. */
  removeEndpoint(id: string): boolean {
    const endpointId = assertEndpointId(id);
    const registration = this.registrations.get(endpointId);
    if (!registration) return false;
    this.registrations.delete(endpointId);
    this.bySlot.delete(registration.slot);
    this.setWeight(registration.slot, 0);
    this.freeSlots.push(registration.slot);
    return true;
  }

  /**
   * Change the declared weight of an active endpoint. The weight snapshot
   * changes immediately; inflight is untouched, so lowering a weight genuinely
   * suppresses a slow endpoint on the next selection.
   */
  setEndpointWeight(id: string, weight: number, now: number): EndpointView {
    const at = this.observe(now);
    const endpointId = assertEndpointId(id);
    const registration = this.registrations.get(endpointId);
    if (!registration) {
      throw new RouterError(
        "endpoint-not-found",
        `no active endpoint with id ${endpointId}`,
        { endpointId },
      );
    }
    const next = assertWeight(weight);
    this.checkWeightRoom(next - registration.weight);
    registration.weight = next;
    this.setWeight(registration.slot, next);
    return this.viewOf(registration, at);
  }

  // --------------------------------------------------------------- selection

  /**
   * Draw up to two distinct endpoints from the current weight snapshot and
   * return the lower-scored one.
   *
   * With exactly one endpoint no draw happens: it is selected directly
   * (`reason: "only-endpoint"`). Otherwise draw 0 picks one endpoint from
   * `totalWeight`, and draw 1 picks from `totalWeight - w0` in a snapshot with
   * draw 0's weight excluded, so the candidates are always different with no
   * retries.
   *
   * The returned record carries both candidates' peaks and scores, the raw
   * integer draws with their resolved positions, the winner, and the issued
   * token, so the choice can be recomputed from the formulas.
   */
  select(now: number): SelectionDecision {
    const at = this.observe(now);
    if (this.registrations.size === 0) {
      throw new RouterError(
        "no-endpoints",
        "no active endpoints to select from",
      );
    }
    if (this.selecting) {
      throw new RouterError(
        "internal-invariant",
        "select() is not re-entrant",
      );
    }
    this.selecting = true;
    try {
      return this.selectUnderLock(at);
    } finally {
      this.selecting = false;
    }
  }

  private selectUnderLock(at: number): SelectionDecision {
    if (this.registrations.size === 1) {
      const only = this.soleRegistration();
      const candidate = this.candidateOf(only, at, null, 0);
      return this.finalise(at, [], [candidate], 0, "only-endpoint", only);
    }

    const total = this.weightIndex.totalWeight;
    if (total > MAX_RANDOM_BOUND) {
      throw new RouterError(
        "weight-overflow",
        "declared weight total exceeds the sampler's maximum bound",
        { total },
      );
    }
    const version = this.weightVersion;

    // Draw 0 over the full snapshot.
    const value0 = this.drawInt(total, 0);
    const slot0 = this.weightIndex.find(value0);
    const first = this.requireSlot(slot0);
    const prefix0 = this.weightIndex.prefix(slot0);
    const length0 = first.weight;

    // Draw 1 over a snapshot with the first endpoint's weight excluded. The
    // bound shrinks by exactly `length0`, and every reduced position at or
    // after the first endpoint's start shifts up by `length0`, so the resolved
    // full position always lies outside the first endpoint's own range and
    // lands on a different slot. No retry loop is involved.
    const bound1 = total - length0;
    const value1 = this.drawInt(bound1, 1);
    const position1 = value1 < prefix0 ? value1 : value1 + length0;
    const second = this.requireSlot(this.weightIndex.find(position1));

    if (this.weightVersion !== version) {
      throw new RouterError(
        "internal-invariant",
        "weight snapshot changed while drawing candidates",
        { expectedVersion: version, actualVersion: this.weightVersion },
      );
    }

    const candidateA = this.candidateOf(first, at, 0, value0);
    const candidateB = this.candidateOf(second, at, 1, position1);

    // A tie in score is broken by the lower endpoint id, so `order < 0`
    // implies candidate A strictly wins. When a tie is broken by id the
    // reason says so, which matters for replaying the decision.
    const order = compareScoreThenId(candidateA, candidateB);
    const tied = candidateA.score === candidateB.score;
    const winnerIndex: 0 | 1 = order < 0 ? 0 : 1;
    const reason: SelectionReason = tied ? "lower-endpoint-id" : "lower-score";
    const winner = winnerIndex === 0 ? first : second;
    const draws: DrawRecord[] = [
      { drawIndex: 0, bound: total, value: value0, position: value0 },
      { drawIndex: 1, bound: bound1, value: value1, position: position1 },
    ];
    return this.finalise(
      at,
      draws,
      [candidateA, candidateB],
      winnerIndex,
      reason,
      winner,
    );
  }

  // ---------------------------------------------------------------- settling

  /**
   * Register a cancellation. Occupancy is NOT returned here: the attempt stays
   * `cancelling` until `settle` receives the adapter's real outcome.
   */
  cancel(token: AttemptToken): CancelResult {
    const attempt = this.requireAttempt(token);
    if (attempt.state === "cancelling") {
      return {
        cancelled: false,
        state: "cancelling",
        reason: "already-cancelled",
      };
    }
    attempt.state = "cancelling";
    return { cancelled: true, state: "cancelling" };
  }

  /**
   * Apply the adapter's real outcome and release occupancy.
   *
   * - Success records a sample decayed from its actual `completedAt`, so a
   *   late report contributes `latency * exp(-(now - completedAt)/tau)`
   *   rather than a fresh full penalty.
   * - Failure records nothing and only ends occupancy.
   * - A report whose registration has been replaced or removed is
   *   `stale-instance`: it is released, but no sample reaches the current
   *   endpoint that reused the id.
   */
  settle(token: AttemptToken, outcome: AttemptOutcome, now: number): SettleResult {
    const at = this.observe(now);
    const attempt = this.requireAttempt(token);
    if (!outcome || typeof outcome !== "object") {
      throw new RouterError(
        "invalid-outcome",
        "outcome object is required",
      );
    }

    let latency: number | undefined;
    let completedAt: number | undefined;
    if (outcome.status === "success") {
      latency = assertLatency(outcome.latency);
      completedAt = assertFiniteNonNegative(
        outcome.completedAt,
        "completedAt",
      );
      if (completedAt > at) {
        throw new RouterError(
          "invalid-completed-at",
          "completedAt cannot be later than the report time",
          { completedAt, now: at },
        );
      }
    } else if (outcome.status !== "failure") {
      throw new RouterError(
        "invalid-outcome",
        'outcome.status must be "success" or "failure"',
        { status: String(outcome.status) },
      );
    }

    const registration = attempt.registration;
    const stale =
      this.registrations.get(registration.id) !== registration;
    const wasCancelled = attempt.state === "cancelling";

    this.attempts.delete(attempt.token.attemptId);
    registration.inflight -= 1;

    if (stale) {
      return {
        accepted: true,
        state: "ended",
        released: true,
        sampleRecorded: false,
        wasCancelled,
        reason: "stale-instance",
        stale: true,
      };
    }

    if (latency !== undefined && completedAt !== undefined) {
      this.recordSample(registration, latency, completedAt, at);
    }
    return {
      accepted: true,
      state: "ended",
      released: true,
      sampleRecorded: latency !== undefined,
      wasCancelled,
      stale: false,
    };
  }

  // --------------------------------------------------------------- internals

  private insert(spec: EndpointSpec, at: number): EndpointView {
    const id = assertEndpointId(spec?.id);
    const weight = assertWeight(spec?.weight);
    const generation = assertGeneration(spec?.generation);
    const baseline =
      spec.baselineLatency === undefined
        ? this.defaultBaseline
        : assertBaseline(spec.baselineLatency);

    this.checkWeightRoom(weight);
    const slot = this.freeSlots.pop() ?? this.slotCounter++;
    const registration = this.makeRegistration(
      id,
      generation,
      slot,
      weight,
      baseline,
      at,
    );
    this.registrations.set(id, registration);
    this.bySlot.set(slot, registration);
    this.setWeight(slot, weight);
    return this.viewOf(registration, at);
  }

  private makeRegistration(
    id: string,
    generation: number,
    slot: number,
    weight: number,
    baselineLatency: number,
    at: number,
  ): Registration {
    this.instanceCount += 1;
    return {
      id,
      generation,
      instanceSeq: this.instanceCount,
      slot,
      weight,
      baselineLatency,
      sampleMax: 0,
      checkpointAt: at,
      inflight: 0,
      acceptedSampleCount: 0,
      lastSample: null,
    };
  }

  private setWeight(slot: number, weight: number): void {
    this.weightIndex.setWeight(slot, weight);
    this.weightVersion += 1;
  }

  /** Reject a weight change that would push the total out of sampler range. */
  private checkWeightRoom(delta: number): void {
    const next = this.weightIndex.totalWeight + delta;
    if (!Number.isSafeInteger(next) || next < 0 || next > MAX_RANDOM_BOUND) {
      throw new RouterError(
        "weight-overflow",
        "declared weight total would leave the sampler's supported range",
        { currentTotal: this.weightIndex.totalWeight, delta },
      );
    }
  }

  private soleRegistration(): Registration {
    for (const registration of this.registrations.values()) {
      return registration;
    }
    throw new RouterError(
      "no-endpoints",
      "no active endpoints to select from",
    );
  }

  private requireSlot(slot: number): Registration {
    const registration = this.bySlot.get(slot);
    if (!registration || registration.weight === 0) {
      throw new RouterError(
        "internal-invariant",
        `weight slot ${slot} has no owning endpoint`,
        { slot },
      );
    }
    return registration;
  }

  private drawInt(bound: number, drawIndex: 0 | 1): number {
    if (!Number.isSafeInteger(bound) || bound < 1 || bound > MAX_RANDOM_BOUND) {
      throw new RouterError(
        "invalid-random-draw",
        "draw bound outside the sampler's supported range",
        { bound, drawIndex },
      );
    }
    const value = this.random.nextInt(bound);
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value >= bound
    ) {
      throw new RouterError(
        "invalid-random-draw",
        "random source returned a value outside [0, bound)",
        { bound, value: String(value), drawIndex },
      );
    }
    return value;
  }

  /**
   * Freeze one candidate at the snapshot. `position` is the cumulative
   * position the candidate's draw resolved to in the frozen snapshot; the
   * candidate's `weightStart` is the sum of declared weights before it, so an
   * auditor can verify `weightStart <= position < weightStart + weight`.
   */
  private candidateOf(
    registration: Registration,
    at: number,
    drawIndex: 0 | 1 | null,
    position: number,
  ): CandidateScore {
    const weightStart = this.weightIndex.prefix(registration.slot);
    const peak = this.peakDetailOf(registration, at);
    return {
      endpointId: registration.id,
      generation: registration.generation,
      instanceSeq: registration.instanceSeq,
      weight: registration.weight,
      weightStart,
      inflight: registration.inflight,
      peak,
      score: scoreOf(peak.value, registration.inflight, registration.weight),
      drawIndex,
      position,
    };
  }

  private peakDetailOf(registration: Registration, at: number): PeakDetail {
    const detail: PeakDetail = {
      value: 0,
      baseline: registration.baselineLatency,
      sampleMax: registration.sampleMax,
      checkpointAt: registration.checkpointAt,
      decayConstant: this.decayConstant,
      time: at,
    };
    return { ...detail, value: peakAt(detail, at) };
  }

  private finalise(
    at: number,
    draws: readonly DrawRecord[],
    candidates: readonly CandidateScore[],
    selectedIndex: number,
    reason: SelectionReason,
    registration: Registration,
  ): SelectionDecision {
    const selected = candidates[selectedIndex] as CandidateScore;
    this.selectionCount += 1;
    this.attemptCount += 1;
    const token: AttemptToken = {
      attemptId: this.attemptCount,
      endpointId: registration.id,
      generation: registration.generation,
      instanceSeq: registration.instanceSeq,
      issuedAt: at,
    };
    registration.inflight += 1;
    this.attempts.set(token.attemptId, {
      token,
      registration,
      state: "inflight",
    });
    return {
      selectionId: this.selectionCount,
      at,
      totalWeight: this.weightIndex.totalWeight,
      draws: [...draws],
      candidates: [...candidates],
      selectedIndex,
      selected,
      reason,
      token,
      inflightAfter: registration.inflight,
    };
  }

  /**
   * Fold a sample into the decaying maximum.
   *
   * Stored state is a maximum already measured at `checkpointAt`. Advancing it
   * to `reportedAt` and comparing with the new sample's already-decayed
   * contribution gives exactly
   *
   *     max(baseline, max_i latency_i * exp(-(reportedAt - completedAt_i)/tau))
   *
   * because every term is multiplied by the same positive exponential factor.
   * Using `completedAt` (not the report time) is why a late sample contributes
   * only what it would have contributed had it arrived on time.
   */
  private recordSample(
    registration: Registration,
    latency: number,
    completedAt: number,
    reportedAt: number,
  ): void {
    const advanced =
      registration.sampleMax === 0
        ? 0
        : registration.sampleMax *
          Math.exp(
            -(reportedAt - registration.checkpointAt) / this.decayConstant,
          );
    const contribution =
      latency *
      Math.exp(-(reportedAt - completedAt) / this.decayConstant);
    registration.sampleMax = Math.max(advanced, contribution);
    registration.checkpointAt = reportedAt;
    registration.acceptedSampleCount += 1;
    registration.lastSample = {
      latency,
      completedAt,
      reportedAt,
      valueAtReport: contribution,
    };
  }

  private statusOf(registration: Registration, at: number): EndpointStatus {
    const peak = this.peakDetailOf(registration, at);
    return {
      id: registration.id,
      generation: registration.generation,
      instanceSeq: registration.instanceSeq,
      at,
      weight: registration.weight,
      inflight: registration.inflight,
      peak,
      score: scoreOf(peak.value, registration.inflight, registration.weight),
    };
  }

  private viewOf(registration: Registration, at: number): EndpointView {
    const peak = this.peakDetailOf(registration, at);
    return {
      id: registration.id,
      generation: registration.generation,
      instanceSeq: registration.instanceSeq,
      weight: registration.weight,
      inflight: registration.inflight,
      baselineLatency: registration.baselineLatency,
      acceptedSampleCount: registration.acceptedSampleCount,
      sampleMax: registration.sampleMax,
      checkpointAt: registration.checkpointAt,
      lastSample: registration.lastSample,
      now: at,
      peak,
    };
  }

  private requireAttempt(token: AttemptToken): AttemptRecord {
    const attemptId = attemptIdOf(token);
    const attempt = this.attempts.get(attemptId);
    if (!attempt) {
      throw new RouterError(
        "unknown-attempt",
        `unknown or already settled attempt ${String(attemptId)}`,
        { attemptId },
      );
    }
    if (!sameToken(attempt.token, token)) {
      throw new RouterError(
        "invalid-token",
        "token does not match the issued attempt",
        { attemptId },
      );
    }
    return attempt;
  }

  /** Reads may query any non-negative time without advancing the clock. */
  private assertQueryTime(now: number): void {
    assertFiniteNonNegative(now, "now");
  }

  /**
   * State-changing calls must observe a non-decreasing clock. The forward-only
   * clock keeps the decayed maximum a valid summary of the whole sample
   * history.
   */
  private observe(now: number): number {
    const at = assertFiniteNonNegative(now, "now");
    if (this.clock !== null && at < this.clock) {
      throw new RouterError(
        "invalid-time",
        `time moved backwards: ${at} < ${this.clock}`,
        { now: at, lastTime: this.clock },
      );
    }
    this.clock = at;
    return at;
  }
}

function attemptIdOf(token: AttemptToken): number {
  if (
    !token ||
    typeof token.attemptId !== "number" ||
    !Number.isSafeInteger(token.attemptId)
  ) {
    throw new RouterError(
      "invalid-token",
      "token with an integer attemptId is required",
    );
  }
  return token.attemptId;
}

function sameToken(a: AttemptToken, b: AttemptToken): boolean {
  return (
    a.attemptId === b.attemptId &&
    a.endpointId === b.endpointId &&
    a.generation === b.generation &&
    a.instanceSeq === b.instanceSeq &&
    a.issuedAt === b.issuedAt
  );
}
