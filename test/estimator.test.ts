import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { ClockEstimator, ClockModelError, estimatorFromSnapshot } from "../src/index.ts";
import { Rational } from "../src/rational.ts";
import type { ConstraintRef, DeadlineResult, RemoteRangeResult, Snapshot } from "../src/index.ts";

/**
 * Tolerances / helpers. All expectations are exact rationals, never floats.
 */
const R = (value: string | number | bigint) => Rational.from(value);

const defaultBounds = {
  generation: "gen-1",
  minRate: "999/1000",
  maxRate: "1001/1000",
  minOffset: -10 as number | bigint | string,
  maxOffset: 10 as number | bigint | string,
};

function makeEstimator(overrides: {
  generation?: string;
  minRate?: number | bigint | string;
  maxRate?: number | bigint | string;
  minOffset?: number | bigint | string;
  maxOffset?: number | bigint | string;
} = {}): ClockEstimator {
  const bounds = { ...defaultBounds, ...overrides };
  return new ClockEstimator({
    generation: bounds.generation,
    minRate: bounds.minRate,
    maxRate: bounds.maxRate,
    minOffset: bounds.minOffset,
    maxOffset: bounds.maxOffset,
  });
}

/**
 * A probe whose true relation is exactly  remote = 2 + rate*1 * local,
 * with forward delay `forward` and backward delay `backward`.
 * Asymmetric delays are the whole point: no symmetry is ever assumed.
 */
function probeAt(
  id: string,
  localSend: number | bigint,
  forward: number | bigint,
  backward: number | bigint,
  offset: number | bigint = 2,
) {
  const ls = BigInt(localSend);
  const rr = ls + BigInt(offset) + BigInt(forward);
  const rs = rr + 3n;
  const lr = rs - BigInt(offset) + BigInt(backward);
  return { id, localSend: ls, remoteReceive: rr, remoteSend: rs, localReceive: lr };
}

describe("constructor and bounds", () => {
  it("requires strictly positive rate bounds", () => {
    assert.throws(
      () => new ClockEstimator({ generation: "g", minRate: 0, maxRate: 1, minOffset: 0, maxOffset: 1 }),
      /minRate must be strictly positive/,
    );
    assert.throws(
      () => new ClockEstimator({ generation: "g", minRate: "-1/2", maxRate: 1, minOffset: 0, maxOffset: 1 }),
      /minRate must be strictly positive/,
    );
  });

  it("rejects inverted rate or offset ranges", () => {
    assert.throws(
      () => new ClockEstimator({ generation: "g", minRate: 2, maxRate: 1, minOffset: 0, maxOffset: 1 }),
      /maxRate must be >= minRate/,
    );
    assert.throws(
      () => new ClockEstimator({ generation: "g", minRate: 1, maxRate: 2, minOffset: 5, maxOffset: 1 }),
      /maxOffset must be >= minOffset/,
    );
  });

  it("rejects an empty generation label", () => {
    assert.throws(
      () => new ClockEstimator({ generation: "", minRate: 1, maxRate: 2, minOffset: 0, maxOffset: 1 }),
      /generation must be a non-empty string/,
    );
  });

  it("starts with the full caller rectangle and no probes", () => {
    const estimator = makeEstimator();
    assert.equal(estimator.generation, "gen-1");
    assert.equal(estimator.probeCount, 0);
    const region = estimator.getRegionView();
    assert.equal(region.kind, "polygon");
    assert.equal(region.vertices.length, 4);
    assert.deepEqual(estimator.getFeasibleRanges().rate?.min, "999/1000");
    assert.deepEqual(estimator.getFeasibleRanges().rate?.max, "1001/1000");
    assert.deepEqual(estimator.getFeasibleRanges().offset?.min, "-10");
    assert.deepEqual(estimator.getFeasibleRanges().offset?.max, "10");
  });

  it("accepts fractional rate and offset bounds exactly", () => {
    const estimator = new ClockEstimator({
      generation: "g",
      minRate: "1000001/1000000",
      maxRate: "1000003/1000000",
      minOffset: "-1/7",
      maxOffset: "1/11",
    });
    const rateRange = estimator.getFeasibleRanges().rate!;
    assert.equal(rateRange.min, "1000001/1000000");
    assert.equal(rateRange.max, "1000003/1000000");
    assert.equal(rateRange.max, "1000003/1000000");
  });

  it("collapses to a point when the bounds are single-valued", () => {
    const estimator = new ClockEstimator({
      generation: "g",
      minRate: 1,
      maxRate: 1,
      minOffset: "2/3",
      maxOffset: "2/3",
    });
    assert.equal(estimator.getRegionView().kind, "point");
    assert.equal(estimator.getRegionView().vertices[0].rate, "1");
    assert.equal(estimator.getRegionView().vertices[0].offset, "2/3");
  });

  it("reports a malformed bound with a stable code", () => {
    assert.throws(
      () =>
        new ClockEstimator({
          generation: "g",
          minRate: "garbage",
          maxRate: 1,
          minOffset: 0,
          maxOffset: 1,
        }),
      (error: unknown) => error instanceof ClockModelError && error.code === "BAD_BOUND",
    );
  });
});

describe("adding probes", () => {
  it("tightens the feasible relation and reports it", () => {
    const estimator = makeEstimator();
    const before = estimator.getSnapshot();
    const result = estimator.addProbe(probeAt("p1", 1000, 1, 5));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, "added");
    assert.equal(result.changed, true);
    assert.equal(result.generation, "gen-1");
    assert.ok(result.snapshot.feasibleRegion.vertices.length >= 3);

    // The rate range must be contained in the earlier one.
    assert.ok(R(result.snapshot.feasibleRateRange!.min).gte(R(before.feasibleRateRange!.min)));
    assert.ok(R(result.snapshot.feasibleRateRange!.max).lte(R(before.feasibleRateRange!.max)));
  });

  it("accepts probes in any order and reaches an identical region", () => {
    const probes = [
      probeAt("a", 0, 1, 90),
      probeAt("b", 10_000, 2, 3),
      probeAt("c", 90_000, 5, 1),
    ];

    const forward = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    for (const probe of probes) forward.addProbe(probe);
    const reverse = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    for (const probe of [...probes].reverse()) reverse.addProbe(probe);
    const interleaved = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    interleaved.addProbe(probes[1]);
    interleaved.addProbe(probes[2]);
    interleaved.addProbe(probes[0]);

    const regionA = JSON.stringify(forward.getRegionView());
    assert.equal(JSON.stringify(reverse.getRegionView()), regionA);
    assert.equal(JSON.stringify(interleaved.getRegionView()), regionA);
    assert.equal(JSON.stringify(forward.getSnapshot()), JSON.stringify(reverse.getSnapshot()));
  });

  it("treats an identical re-add under the same id as a no-op", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 2, 4));
    const before = JSON.stringify(estimator.getSnapshot());

    const again = estimator.addProbe({
      id: "p1",
      localSend: "100",
      remoteReceive: "104",
      remoteSend: "107",
      localReceive: 109,
    });
    assert.equal(again.ok, true);
    if (!again.ok) return;
    assert.equal(again.status, "unchanged");
    assert.equal(again.changed, false);
    assert.equal(JSON.stringify(estimator.getSnapshot()), before);
    assert.equal(estimator.probeCount, 1);
  });

  it("treats duplicate content under a different id as informational", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 2, 4));
    const before = estimator.getRegionView();

    const duplicate = estimator.addProbe({ ...probeAt("p2", 100, 2, 4) });
    assert.equal(duplicate.ok, true);
    if (!duplicate.ok) return;
    assert.equal(duplicate.status, "added");
    assert.equal(duplicate.changed, false, "duplicate content cannot change the region");
    assert.deepEqual(duplicate.duplicateContentOf, ["p1"]);
    // Geometry identical; only the set of tight constraints gains p2's legs.
    assert.deepEqual(
      duplicate.region.vertices.map((v) => [v.rate, v.offset]),
      before.vertices.map((v) => [v.rate, v.offset]),
    );
    assert.equal(estimator.probeCount, 2);
  });

  it("rejects conflicting content under an existing id and keeps state", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 2, 4));
    const before = JSON.stringify(estimator.getSnapshot());

    const conflict = estimator.addProbe({
      id: "p1",
      localSend: 100,
      remoteReceive: 999,
      remoteSend: 1000,
      localReceive: 1001,
    });
    assert.equal(conflict.ok, false);
    if (conflict.ok) return;
    assert.equal(conflict.code, "PROBE_ID_CONFLICT");
    assert.match(conflict.reason, /already exists/);
    assert.deepEqual(conflict.conflictingConstraints, [
      { kind: "probe", probeId: "p1", leg: "request" },
      { kind: "probe", probeId: "p1", leg: "reply" },
    ]);    assert.equal(JSON.stringify(estimator.getSnapshot()), before);
    assert.equal(estimator.probeCount, 1);
  });

  it("rejects a record whose local clock runs backwards and keeps state", () => {
    const estimator = makeEstimator();
    const before = JSON.stringify(estimator.getSnapshot());
    const result = estimator.addProbe({
      id: "bad",
      localSend: 100,
      remoteReceive: 105,
      remoteSend: 110,
      localReceive: 90,
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "ORDER_VIOLATION");
    assert.equal(JSON.stringify(estimator.getSnapshot()), before);
  });

  it("rejects a malformed timestamp with a stable code and keeps state", () => {
    const estimator = makeEstimator();
    const before = JSON.stringify(estimator.getSnapshot());
    const result = estimator.addProbe({
      id: "bad",
      localSend: "not-a-number",
      remoteReceive: 1,
      remoteSend: 2,
      localReceive: 3,
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "BAD_TIMESTAMP");
    assert.equal(JSON.stringify(estimator.getSnapshot()), before);
  });

  it("rejects an infeasible probe, names the conflicting constraints, keeps state", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 1, 1));
    const before = JSON.stringify(estimator.getSnapshot());

    // A reply that claims to arrive before the request could even leave.
    const infeasible = estimator.addProbe({
      id: "impossible",
      localSend: 500,
      remoteReceive: 100,
      remoteSend: 600,
      localReceive: 510,
    });
    assert.equal(infeasible.ok, false);
    if (infeasible.ok) return;
    assert.equal(infeasible.code, "INFEASIBLE_PROBE");
    assert.ok(infeasible.conflictingConstraints.length >= 2);
    assert.ok(
      infeasible.conflictingConstraints.some(
        (ref) => ref.kind === "probe" && ref.probeId === "impossible",
      ),
      "the rejected probe itself must appear in the conflict set",
    );
    assert.equal(JSON.stringify(estimator.getSnapshot()), before);
    assert.equal(estimator.probeCount, 1);

    // The rejection still carries a usable snapshot of the previous state.
    assert.equal(infeasible.snapshot.feasibleRegion.kind, estimator.getRegionView().kind);
  });

  it("rejects a probe that no choice of offset inside the bounds can satisfy", () => {
    const estimator = makeEstimator({ minOffset: -1, maxOffset: 1, minRate: 1, maxRate: "1001/1000" });
    const result = estimator.addProbe({
      id: "wild",
      localSend: 0,
      remoteReceive: 100,
      remoteSend: 100,
      localReceive: 0,
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INFEASIBLE_PROBE");
    // The bounds that make it impossible are surfaced explicitly.
    assert.ok(
      result.conflictingConstraints.some((ref) => ref.kind === "bound"),
      `expected a bound in the conflict set, got ${JSON.stringify(result.conflictingConstraints)}`,
    );
  });
});

describe("removing probes", () => {
  it("widens uncertainty again and reports the previous region", () => {
    const estimator = makeEstimator();
    // Two probes with clearly different round-trip delays narrow the band
    // considerably; dropping the tighter one must widen it back.
    estimator.addProbe(probeAt("tight", 0, 0, 0));
    estimator.addProbe(probeAt("loose", 10_000, 50, 50));
    const tight = estimator.getFeasibleRanges();

    const removal = estimator.removeProbe("tight");
    assert.equal(removal.status, "removed");
    assert.equal(removal.changed, true);
    assert.deepEqual(removal.previousRegion, tight.region);

    const loose = estimator.getFeasibleRanges();
    const rateSpanBefore = R(tight.rate!.max).sub(R(tight.rate!.min));
    const rateSpanAfter = R(loose.rate!.max).sub(R(loose.rate!.min));
    const offsetSpanBefore = R(tight.offset!.max).sub(R(tight.offset!.min));
    const offsetSpanAfter = R(loose.offset!.max).sub(R(loose.offset!.min));
    assert.ok(rateSpanAfter.gte(rateSpanBefore), "rate range must not shrink after removing a probe");
    assert.ok(offsetSpanAfter.gte(offsetSpanBefore), "offset range must not shrink after removing a probe");
    assert.ok(
      rateSpanAfter.gt(rateSpanBefore) || offsetSpanAfter.gt(offsetSpanBefore),
      "removing the tight probe must strictly widen at least one range",
    );
    assert.equal(estimator.hasProbe("tight"), false);
    assert.equal(estimator.probeCount, 1);
  });

  it("reports not-found without changing state", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 1, 1));
    const before = JSON.stringify(estimator.getSnapshot());
    const removal = estimator.removeProbe("missing");
    assert.equal(removal.status, "not-found");
    assert.equal(removal.changed, false);
    assert.equal(removal.previousRegion, null);
    assert.equal(JSON.stringify(estimator.getSnapshot()), before);
  });

  it("removing the only probe restores the caller rectangle exactly", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 1, 1));
    estimator.removeProbe("p1");
    assert.equal(
      JSON.stringify(estimator.getFeasibleRanges().region),
      JSON.stringify(makeEstimator().getRegionView()),
    );
  });
});

describe("remote time range query", () => {
  it("returns exact inclusive bounds over every feasible relation", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 1000, 1, 5));

    const result = estimator.queryRemoteRange(0);
    assert.equal(result.ok, true);
    if (!result.ok) return;

    // remote = rate*0 + offset, so the range is exactly the feasible offset range.
    assert.equal(result.remoteMin, estimator.getFeasibleRanges().offset!.min);
    assert.equal(result.remoteMax, estimator.getFeasibleRanges().offset!.max);
    assert.ok(result.minConstraints.length > 0);
    assert.ok(result.maxConstraints.length > 0);
  });

  it("matches brute-force evaluation at every feasible vertex", () => {
    const estimator = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    estimator.addProbe(probeAt("a", 0, 1, 90));
    estimator.addProbe(probeAt("b", 10_000, 2, 3));

    const local = R("4321");
    const result = estimator.queryRemoteRange(local);
    assert.equal(result.ok, true);
    if (!result.ok) return;

    const region = estimator.getRegionView();
    let observedMin: Rational | null = null;
    let observedMax: Rational | null = null;
    for (const vertex of region.vertices) {
      const remote = R(vertex.rate).mul(local).add(R(vertex.offset));
      if (observedMin === null || remote.lt(observedMin)) observedMin = remote;
      if (observedMax === null || remote.gt(observedMax)) observedMax = remote;
    }
    assert.equal(result.remoteMin, observedMin!.toString());
    assert.equal(result.remoteMax, observedMax!.toString());
  });

  it("keeps exact endpoints for a local instant far beyond the safe integer range", () => {
    const estimator = makeEstimator({ minRate: 1, maxRate: 2, minOffset: 0, maxOffset: 0 });
    const local = R(10n ** 25n);
    const result = estimator.queryRemoteRange(local);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.remoteMin, (10n ** 25n).toString());
    assert.equal(result.remoteMax, (2n * 10n ** 25n).toString());
  });

  it("is conservative: the true relation's reading lies inside the interval", () => {
    const estimator = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    estimator.addProbe(probeAt("a", 0, 7, 1));
    estimator.addProbe(probeAt("b", 1000, 1, 7));

    // True relation is rate 1, offset 2. It must remain feasible.
    assert.equal(estimator.relationIsFeasible(1, 2), true);

    const local = R("12345");
    const result = estimator.queryRemoteRange(local);
    if (!result.ok) throw new Error(result.reason);
    const truth = Rational.ONE.mul(local).add(2);
    assert.ok(R(result.remoteMin).lte(truth), "interval must include the true remote time");
    assert.ok(R(result.remoteMax).gte(truth), "interval must include the true remote time");
  });
});

describe("latest safe local instant for a remote deadline", () => {
  it("returns the floor of the exact supremum and never a point estimate", () => {
    const estimator = makeEstimator({ minRate: "1/2", maxRate: "3/2", minOffset: -4, maxOffset: 4 });
    estimator.addProbe(probeAt("p1", 1000, 1, 5, 2));

    const deadline = R("2000");
    const result = estimator.queryLatestSafeLocal(deadline, R("0"));
    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.guarantee, "safe-under-all-feasible-clock-relations");
    assert.equal(result.latestSafeLocalInstant, R(result.latestSafeLocalReal).floor().toString());
    assert.equal(result.expired, false);
    assert.ok(result.bindingConstraints.length > 0);
    assert.ok(result.bindingVertices.length > 0);
  });

  it("the returned instant is safe under every feasible relation, the next tick is not guaranteed", () => {
    const estimator = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    estimator.addProbe(probeAt("a", 0, 1, 90));
    estimator.addProbe(probeAt("b", 10_000, 2, 3));

    const deadline = R("5000");
    const result = estimator.queryLatestSafeLocal(deadline, R("0"));
    if (!result.ok) throw new Error(result.reason);

    const T = R(result.latestSafeLocalInstant);
    const next = T.add(1);

    // Every feasible relation must read <= deadline at T.
    for (const vertex of estimator.getRegionView().vertices) {
      const rate = R(vertex.rate);
      const offset = R(vertex.offset);
      assert.ok(
        rate.mul(T).add(offset).lte(deadline),
        `relation ${vertex.rate}/${vertex.offset} reads beyond the deadline at the returned instant`,
      );
    }

    // And for at least one feasible relation, the next tick exceeds it.
    let sawUnsafe = false;
    for (const vertex of estimator.getRegionView().vertices) {
      const rate = R(vertex.rate);
      const offset = R(vertex.offset);
      if (rate.mul(next).add(offset).gt(deadline)) sawUnsafe = true;
    }
    assert.ok(sawUnsafe, "the bound must be tight: some feasible relation exceeds the deadline one tick later");
    // The integer bound is exactly the floor of the exact real supremum.
    assert.equal(result.latestSafeLocalInstant, R(result.latestSafeLocalReal).floor().toString());
  });

  it("checks safety against every feasible vertex, not just one point estimate", () => {
    const estimator = makeEstimator({ minOffset: -1000n, maxOffset: 1000n });
    // Strongly asymmetric delays create a wide, slanted feasible region.
    estimator.addProbe(probeAt("a", 0, 100, 1));
    estimator.addProbe(probeAt("b", 20_000, 1, 100));

    const deadline = R("30000");
    const result = estimator.queryLatestSafeLocal(deadline, R("0"));
    if (!result.ok) throw new Error(result.reason);

    const T = R(result.latestSafeLocalInstant);
    const vertexReadings = estimator.getRegionView().vertices.map((vertex) =>
      R(vertex.rate).mul(T).add(R(vertex.offset)),
    );
    const worst = vertexReadings.reduce((a, b) => (a.gt(b) ? a : b));
    assert.ok(worst.lte(deadline));

    // The exact supremum equals the tightest vertex quotient.
    const quotients = estimator.getRegionView().vertices.map((vertex) =>
      deadline.sub(R(vertex.offset)).div(R(vertex.rate)),
    );
    const tightest = quotients.reduce((a, b) => (a.lt(b) ? a : b));
    assert.equal(result.latestSafeLocalReal, tightest.toString());
  });

  it("reports expired when the safe instant is already in the past", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 0, 1, 1));

    // Deadline well below what any feasible relation can still meet now.
    const result = estimator.queryLatestSafeLocal(R("0"), R("100000"));
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.expired, true);
    assert.ok(R(result.latestSafeLocalInstant).lt(R("100000")));
  });

  it("is not expired when the safe instant equals the current instant", () => {
    const estimator = makeEstimator({ minRate: 1, maxRate: 1, minOffset: 0, maxOffset: 0 });
    const now = R("100");
    const result = estimator.queryLatestSafeLocal(now, now);
    if (!result.ok) throw new Error(result.reason);
    assert.equal(result.latestSafeLocalInstant, "100");
    assert.equal(result.expired, false);
  });

  it("handles a degenerate point relation exactly", () => {
    // Bounds that admit exactly one relation (rate 1, offset 10); the probe's
    // zero local latency is then a consistency check, not a region constraint.
    const estimator = makeEstimator({ minRate: 1, maxRate: 1, minOffset: 10, maxOffset: 10 });
    assert.equal(estimator.getRegionView().kind, "point");

    const probe = estimator.addProbe({
      id: "exact",
      localSend: 100,
      remoteReceive: 110,
      remoteSend: 110,
      localReceive: 100,
    });
    assert.equal(probe.ok, true);

    const result = estimator.queryLatestSafeLocal(R("1000"), R("0"));
    if (!result.ok) throw new Error(result.reason);
    // remote = T + 10 <= 1000, so T <= 990.
    assert.equal(result.latestSafeLocalInstant, "990");
    assert.equal(result.latestSafeLocalReal, "990");
  });

  it("keeps exact bounds for huge deadlines", () => {
    const estimator = makeEstimator({ minRate: "1/2", maxRate: 2, minOffset: 0, maxOffset: 0 });
    const deadline = R(10n ** 40n);
    const result = estimator.queryLatestSafeLocal(deadline, 0n);
    if (!result.ok) throw new Error(result.reason);
    // Tightest quotient is (D - 0)/2 = D/2, exactly.
    assert.equal(result.latestSafeLocalReal, (10n ** 40n / 2n).toString());
    assert.equal(result.latestSafeLocalInstant, (10n ** 40n / 2n).toString());
  });
});

describe("generation changes", () => {
  it("re-estimates from scratch when the peer generation changes", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 1, 1));
    estimator.addProbe(probeAt("p2", 200, 1, 1));
    const snapshotV1 = estimator.getSnapshot();

    const result = estimator.startGeneration("gen-2", {
      minRate: "1",
      maxRate: "2",
      minOffset: -3,
      maxOffset: 3,
    });
    assert.equal(result.previousGeneration, "gen-1");
    assert.equal(result.generation, "gen-2");
    assert.deepEqual(result.previousSnapshot.activeProbes, snapshotV1.activeProbes);
    assert.equal(estimator.probeCount, 0);
    assert.equal(estimator.getRegionView().vertices.length, 4);
    assert.equal(result.snapshot.activeProbes.length, 0);
    assert.equal(result.bounds.minRate, "1");
    assert.equal(result.bounds.maxOffset, "3");
  });

  it("does not carry earlier probes into the new generation's constraints", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 1, 1));
    estimator.startGeneration("gen-2");

    // A relation that p1 would have excluded is now fine again.
    assert.equal(estimator.relationIsFeasible("1", "0"), true);
    assert.equal(estimator.generation, "gen-2");
    assert.equal(estimator.getSnapshot().activeProbes.length, 0);
  });

  it("keeps the previous generation's bounds when none are supplied", () => {
    const estimator = makeEstimator({ minRate: "1", maxRate: "2", minOffset: 0, maxOffset: 0 });
    estimator.startGeneration("gen-2");
    assert.equal(estimator.bounds.minRate.toString(), "1");
    assert.equal(estimator.bounds.maxOffset.toString(), "0");
  });
});

describe("snapshots and recomputability", () => {
  it("reports every constraint that defines the region", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 1000, 1, 5));

    const descriptions = estimator.describeConstraints();
    assert.equal(descriptions.length, 4 + 2, "four bounds plus two probe legs");
    const probeLegs = descriptions.filter((d) => d.ref.kind === "probe");
    assert.equal(probeLegs.length, 2);
    for (const description of descriptions) {
      assert.match(description.halfPlane.expression, /<=/);
    }

    // Each reported vertex is explained by constraints that are actually tight.
    for (const vertex of estimator.getRegionView().vertices) {
      assert.ok(vertex.tightConstraints.length >= 2);
      for (const ref of vertex.tightConstraints) {
        const description = estimator.describeConstraint(ref);
        assert.ok(description, `missing description for ${JSON.stringify(ref)}`);
        const lhs = R(description.halfPlane.a).mul(R(vertex.rate)).add(R(description.halfPlane.b).mul(R(vertex.offset)));
        assert.equal(lhs.toString(), R(description.halfPlane.c).toString(), "reported constraint is not exactly tight");
      }
    }
  });

  it("replays a snapshot into an identical estimator", () => {
    const estimator = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    estimator.addProbe(probeAt("a", 0, 1, 90));
    estimator.addProbe(probeAt("b", 10_000, 2, 3));
    const snapshot = estimator.getSnapshot();

    const replayed = estimatorFromSnapshot(snapshot);
    assert.equal(JSON.stringify(replayed.getRegionView()), JSON.stringify(estimator.getRegionView()));
    assert.equal(JSON.stringify(replayed.getSnapshot()), JSON.stringify(snapshot));

    const deadline = replayed.queryLatestSafeLocal(R("2000"), R("0"));
    const original = estimator.queryLatestSafeLocal(R("2000"), R("0"));
    if (!deadline.ok || !original.ok) throw new Error("unexpected query failure");
    assert.equal(deadline.latestSafeLocalInstant, original.latestSafeLocalInstant);
    assert.equal(deadline.latestSafeLocalReal, original.latestSafeLocalReal);
  });

  it("after removing an probe, replaying the current snapshot reproduces the widened uncertainty", () => {
    const estimator = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    estimator.addProbe(probeAt("keep", 0, 1, 90));
    estimator.addProbe(probeAt("drop", 10_000, 1, 1));
    const tight = estimator.queryLatestSafeLocal(R("5000"), R("0"));
    estimator.removeProbe("drop");
    const loose = estimator.queryLatestSafeLocal(R("5000"), R("0"));

    assert.equal(estimator.getSnapshot().activeProbes.some((p) => p.id === "drop"), false);

    const replayed = estimatorFromSnapshot(estimator.getSnapshot());
    const replayedLoose = replayed.queryLatestSafeLocal(R("5000"), R("0"));
    if (!tight.ok || !loose.ok || !replayedLoose.ok) throw new Error("unexpected query failure");

    // Wider uncertainty can only push the guaranteed-safe deadline earlier.
    assert.ok(R(loose.latestSafeLocalReal).lte(R(tight.latestSafeLocalReal)));
    assert.equal(replayedLoose.latestSafeLocalReal, loose.latestSafeLocalReal);
    assert.equal(replayedLoose.latestSafeLocalInstant, loose.latestSafeLocalInstant);
  });

  it("refuses to replay a snapshot whose probes do not reproduce its region", () => {
    const estimator = makeEstimator();
    estimator.addProbe(probeAt("p1", 100, 1, 1));
    const snapshot = estimator.getSnapshot();

    // Corrupt the recorded region.
    const corrupted: Snapshot = {
      ...snapshot,
      feasibleRegion: { kind: "empty", vertices: [] },
    };
    assert.throws(
      () => estimatorFromSnapshot(corrupted),
      (error: unknown) => error instanceof ClockModelError && error.code === "SNAPSHOT_MISMATCH",
    );
  });
  it("serialises completely to JSON without losing precision", () => {
    const estimator = makeEstimator({ minOffset: -100n, maxOffset: 100n });
    estimator.addProbe(probeAt("a", 10n ** 20n, 1, 3));
    const json = JSON.stringify(estimator.getSnapshot());
    const parsed = JSON.parse(json) as Snapshot;
    assert.equal(parsed.generation, "gen-1");
    assert.equal(parsed.activeProbes.length, 1);
    assert.equal(parsed.activeProbes[0].localSend, (10n ** 20n).toString());
    const replayed = estimatorFromSnapshot(parsed);
    assert.equal(JSON.stringify(replayed.getRegionView()), JSON.stringify(estimator.getRegionView()));
  });
});

describe("probe parsing and ordering", () => {
  it("rejects a probe whose remote clock runs backwards", () => {
    const estimator = makeEstimator();
    const before = JSON.stringify(estimator.getSnapshot());
    const result = estimator.addProbe({
      id: "bad-remote",
      localSend: 10,
      remoteReceive: 100,
      remoteSend: 90,
      localReceive: 200,
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "ORDER_VIOLATION");
    assert.match(result.reason, /remoteSend precedes remoteReceive/);
    assert.equal(JSON.stringify(estimator.getSnapshot()), before);
  });

  it("accepts a probe where the offset makes remote and local orderings cross", () => {
    // remote clock is far behind local: remoteReceive < localSend is legal.
    const estimator = makeEstimator({ minOffset: -1000, maxOffset: -900 });
    const result = estimator.addProbe({
      id: "behind",
      localSend: 1000,
      remoteReceive: 50,
      remoteSend: 60,
      localReceive: 1100,
    });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
  });

  it("accepts zero-delay probes and pins the relation to a segment", () => {
    const estimator = makeEstimator();
    const exact = estimator.addProbe({
      id: "exact",
      localSend: 100,
      remoteReceive: 110,
      remoteSend: 110,
      localReceive: 100,
    });
    assert.equal(exact.ok, true);
    if (!exact.ok) return;
    assert.equal(exact.region.kind, "segment");
    // Remote is between 100 and 110 at local 100, so the rate/offset relation
    // must pass through both corner observations.
    assert.equal(estimator.relationIsFeasible("1", "10"), true);
  });

  it("accepts huge bigint timestamps without precision loss", () => {
    const estimator = new ClockEstimator({
      generation: "big",
      minRate: 1,
      maxRate: 1,
      minOffset: 0,
      maxOffset: 0,
    });
    const base = 10n ** 30n;
    const result = estimator.addProbe({
      id: "big",
      localSend: base,
      remoteReceive: base + 7n,
      remoteSend: base + 9n,
      localReceive: base + 100n,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    // rate == 1 and offset == 0 is forced; the forward delay shows up only as slack.
    assert.equal(result.snapshot.activeProbes[0].localSend, base.toString());

    const deadline = estimator.queryLatestSafeLocal(base + 50n, base);
    if (!deadline.ok) throw new Error(deadline.reason);
    assert.equal(deadline.latestSafeLocalInstant, (base + 50n).toString());
  });

  it("accepts huge decimal-string timestamps exactly", () => {
    const estimator = makeEstimator({ minRate: 1, maxRate: 1, minOffset: 0, maxOffset: 0 });
    const base = "10000000000000000000000000000000000000000"; // 10^40
    const result = estimator.addProbe({
      id: "str",
      localSend: base,
      remoteReceive: `${base}0000001`,
      remoteSend: `${base}0000003`,
      localReceive: `${base}0000100`,
    });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
  });
});

describe("exact queries without a conservative shortcut", () => {
  it("a failed query never silently returns a point estimate", () => {
    const estimator = new ClockEstimator({
      generation: "g",
      minRate: 1,
      maxRate: 1,
      minOffset: 0,
      maxOffset: 0,
    });
    const range = estimator.queryRemoteRange(0);
    // A single exact relation is feasible; the key property is that the result
    // is tagged ok:true with explicit bounds, never an untagged point value.
    assert.equal(range.ok, true);
    if (!range.ok) return;
    assert.equal(range.remoteMin, "0");
    assert.equal(range.remoteMax, "0");

    const deadline = estimator.queryLatestSafeLocal(R("500"), R("0"));
    assert.equal(deadline.ok, true);
    if (!deadline.ok) return;
    assert.equal(deadline.guarantee, "safe-under-all-feasible-clock-relations");
    assert.equal(deadline.latestSafeLocalInstant, "500");
    assert.equal(deadline.latestSafeLocalReal, "500");
  });
});
