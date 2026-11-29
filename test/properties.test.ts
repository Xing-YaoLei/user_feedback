import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClockEstimator } from "../src/index.ts";
import { Rational } from "../src/rational.ts";

const R = (value: string | number | bigint) => Rational.from(value);

/** Deterministic LCG so any failure is reproducible from its seed. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function rngInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

/**
 * Build a probe that is exactly consistent with the relation
 *    remote = local + offset        (rate exactly 1)
 * and with non-negative, asymmetric forward/backward delays.
 * Every such probe is feasible for bounds that contain rate 1 and the offset.
 */
function feasibleProbe(
  rng: () => number,
  id: string,
  offset: number,
  localSend: number,
): {
  id: string;
  localSend: number;
  remoteReceive: number;
  remoteSend: number;
  localReceive: number;
} {
  const forward = rngInt(rng, 0, 800);
  const backward = rngInt(rng, 0, 800);
  const processing = rngInt(rng, 0, 50);
  const remoteReceive = localSend + offset + forward;
  const remoteSend = remoteReceive + processing;
  const localReceive = remoteSend - offset + backward;
  return { id, localSend, remoteReceive, remoteSend, localReceive };
}

/** The exact tightest vertex quotient is the guaranteed deadline. */
function tightestQuotient(estimator: ClockEstimator, deadline: Rational): Rational | null {
  let tightest: Rational | null = null;
  for (const vertex of estimator.getRegionView().vertices) {
    const quotient = deadline.sub(R(vertex.offset)).div(R(vertex.rate));
    if (tightest === null || quotient.lt(tightest)) tightest = quotient;
  }
  return tightest;
}

function assertSafeAtEveryVertex(
  estimator: ClockEstimator,
  deadline: Rational,
  latest: Rational,
): void {
  for (const vertex of estimator.getRegionView().vertices) {
    const reading = R(vertex.rate).mul(latest).add(R(vertex.offset));
    assert.ok(
      reading.lte(deadline),
      `relation rate=${vertex.rate} offset=${vertex.offset} reads ${reading} > deadline ${deadline} at ${latest}`,
    );
  }
}

describe("deadline bound is safe under every feasible relation", () => {
  it("holds across 60 randomized probe sets, including the tightness direction", () => {
    const rng = makeRng(20261129);
    let checked = 0;

    for (let trial = 0; trial < 60; trial += 1) {
      const rateLow = "1/2";
      const rateHigh = "3/2";
      const offsetLow = -2000;
      const offsetHigh = 2000;
      const offset = rngInt(rng, -800, 800);

      const estimator = new ClockEstimator({
        generation: `g-${trial}`,
        minRate: rateLow,
        maxRate: rateHigh,
        minOffset: offsetLow,
        maxOffset: offsetHigh,
      });

      const probeCount = rngInt(rng, 2, 6);
      let accepted = 0;
      for (let index = 0; index < probeCount; index += 1) {
        const localSend = rngInt(rng, 0, 1_000_000);
        const result = estimator.addProbe(feasibleProbe(rng, `p${index}`, offset, localSend));
        if (result.ok) accepted += 1;
      }
      assert.equal(accepted, probeCount, `trial ${trial}: a probe built from a feasible relation was rejected`);

      const deadline = R(rngInt(rng, -5000, 3_000_000));
      const now = R(rngInt(rng, 0, 1_000_000));
      const result = estimator.queryLatestSafeLocal(deadline, now);
      assert.equal(result.ok, true);
      if (!result.ok) continue;

      const latest = R(result.latestSafeLocalInstant);
      const supremum = R(result.latestSafeLocalReal);

      // 1. Safe: every vertex reads at or before the deadline.
      assertSafeAtEveryVertex(estimator, deadline, latest);

      // 2. Tight: the exact supremum is the min over vertices of (D - offset)/rate.
      assert.equal(supremum.toString(), tightestQuotient(estimator, deadline)!.toString());

      // 3. Integer: latest is the floor of the exact supremum.
      assert.equal(latest.toString(), supremum.floor().toString());

      // 4. The true generating relation must read the remote deadline as reachable:
      //    the tracked relation rate=1, offset stays feasible.
      assert.equal(estimator.relationIsFeasible(1, offset), true, `trial ${trial}: true relation was lost`);

      // 5. Expiry agrees with the comparison against `now`.
      assert.equal(result.expired, latest.lt(now));

      checked += 1;
    }

    assert.equal(checked, 60);
  });

  it("holds on a one-dimensional rate-pinned region (segment arithmetic)", () => {
    const rng = makeRng(777);
    for (let trial = 0; trial < 40; trial += 1) {
      const estimator = new ClockEstimator({
        generation: `seg-${trial}`,
        minRate: 1,
        maxRate: 1,
        minOffset: -5000,
        maxOffset: 5000,
      });
      const offset = rngInt(rng, -1000, 1000);
      const probeCount = rngInt(rng, 1, 6);
      for (let index = 0; index < probeCount; index += 1) {
        const localSend = rngInt(rng, 0, 100_000);
        const result = estimator.addProbe(feasibleProbe(rng, `s${index}`, offset, localSend));
        assert.equal(result.ok, true, result.ok ? "" : result.reason);
      }

      const deadline = R(rngInt(rng, -1000, 200_000));
      const result = estimator.queryLatestSafeLocal(deadline, 0);
      if (!result.ok) throw new Error(result.reason);

      // With rate pinned to 1 the requirement is T <= deadline - offset for every
      // feasible offset, so the guarantee is governed by the largest offset.
      const latest = R(result.latestSafeLocalInstant);
      assert.equal(
        latest.toString(),
        deadline.sub(R(result.snapshot.feasibleOffsetRange!.max)).floor().toString(),
      );
      assertSafeAtEveryVertex(estimator, deadline, latest);
    }
  });

  it("does not assume a symmetric round trip", () => {
    // True relation rate 1, offset 100, with strongly asymmetric legs.
    //   request leg  =>  offset <= remoteReceive - localSend
    //   reply leg    =>  offset >= remoteSend    - localReceive
    // A symmetric-delay assumption would additionally force both legs equal,
    // which neither probe satisfies.
    const estimator = new ClockEstimator({
      generation: "g",
      minRate: 1,
      maxRate: 1,
      minOffset: -1000,
      maxOffset: 1000,
    });

    // Forward 400, backward 599, processing 1.
    const a = estimator.addProbe({
      id: "a",
      localSend: 0,
      remoteReceive: 500,
      remoteSend: 501,
      localReceive: 1000,
    });
    assert.equal(a.ok, true, a.ok ? "" : a.reason);

    // Forward 1, backward 498, processing 1.
    const b = estimator.addProbe({
      id: "b",
      localSend: 2000,
      remoteReceive: 2101,
      remoteSend: 2102,
      localReceive: 2500,
    });
    assert.equal(b.ok, true, b.ok ? "" : b.reason);

    // The two one-sided constraints intersect at offset in [-398, 101].
    const ranges = estimator.getFeasibleRanges();
    assert.equal(ranges.offset!.min, "-398");
    assert.equal(ranges.offset!.max, "101");
    assert.equal(ranges.rate!.min, "1");
    assert.equal(ranges.rate!.max, "1");

    const deadline = R("1000100"); // remote 1000100 => local 1000000 at offset 100
    const result = estimator.queryLatestSafeLocal(deadline, 0);
    if (!result.ok) throw new Error(result.reason);
    // Conservative bound uses the largest feasible offset: 1000100 - 101 = 999999.
    assert.equal(result.latestSafeLocalInstant, "999999");
    assertSafeAtEveryVertex(estimator, deadline, R(result.latestSafeLocalInstant));
  });

  it("widens the guaranteed window when an asymmetric probe is revoked", () => {
    const estimator = new ClockEstimator({
      generation: "g",
      minRate: "999/1000",
      maxRate: "1001/1000",
      minOffset: -2000,
      maxOffset: 2000,
    });
    estimator.addProbe({ id: "slow-forward", localSend: 0, remoteReceive: 1500, remoteSend: 1501, localReceive: 1001 });
    estimator.addProbe({ id: "slow-backward", localSend: 4000, remoteReceive: 4001, remoteSend: 4002, localReceive: 5502 });

    const tight = estimator.queryLatestSafeLocal(R("10000"), 0);
    estimator.removeProbe("slow-forward");
    const wide = estimator.queryLatestSafeLocal(R("10000"), 0);
    if (!tight.ok || !wide.ok) throw new Error("unexpected query failure");

    assert.ok(
      R(wide.latestSafeLocalReal).lte(R(tight.latestSafeLocalReal)),
      "revoking a probe must not move a guaranteed deadline later",
    );
    assertSafeAtEveryVertex(estimator, R("10000"), R(wide.latestSafeLocalInstant));
  });

  it("is monotone in the remote deadline", () => {
    const estimator = new ClockEstimator({
      generation: "g",
      minRate: "1/2",
      maxRate: "3/2",
      minOffset: -50,
      maxOffset: 50,
    });
    estimator.addProbe({ id: "p1", localSend: 100, remoteReceive: 102, remoteSend: 104, localReceive: 101 });
    estimator.addProbe({ id: "p2", localSend: 900, remoteReceive: 905, remoteSend: 909, localReceive: 905 });

    let previous: Rational | null = null;
    for (let deadline = -100; deadline <= 2000; deadline += 25) {
      const result = estimator.queryLatestSafeLocal(R(deadline), 0);
      if (!result.ok) throw new Error(result.reason);
      const current = R(result.latestSafeLocalReal);
      if (previous !== null) assert.ok(previous.lte(current), "deadline bound must be monotone in the deadline");
      previous = current;
    }
  });
});
