import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClockEstimator, estimatorFromSnapshot } from "../src/index.ts";
import { Rational } from "../src/rational.ts";

const R = (value: string | number | bigint) => Rational.from(value);

/**
 * Every instant in these tests is far above Number.MAX_SAFE_INTEGER
 * (9_007_199_254_740_991). All arithmetic must remain exact.
 */
const BEYOND_SAFE = 2n ** 60n; // ~1.15e18

describe("timestamps beyond the safe integer range", () => {
  it("keeps an exact feasible region built from huge bigint probes", () => {
    const estimator = new ClockEstimator({
      generation: "huge",
      minRate: "1/2",
      maxRate: "3/2",
      minOffset: -(BEYOND_SAFE * 4n),
      maxOffset: BEYOND_SAFE * 4n,
    });

    // True relation: rate 1, offset 0, asymmetric legs, all huge.
    const result = estimator.addProbe({
      id: "huge-1",
      localSend: BEYOND_SAFE,
      remoteReceive: BEYOND_SAFE + 12345n,
      remoteSend: BEYOND_SAFE + 12346n,
      localReceive: BEYOND_SAFE + 999_999n,
    });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);

    // Exact offset projection of the region. The request leg gives
    //   offset <= remoteReceive - rate*localSend,
    // maximised at the smallest rate; the reply leg gives
    //   offset >= remoteSend - rate*localReceive,
    // minimised at the largest rate. With a 0.1% rate tolerance the offset
    // range is enormous, so it can only be represented exactly with bigints.
    const offsetRange = estimator.getSnapshot().feasibleOffsetRange!;
    const expectedMax = R(BEYOND_SAFE + 12345n).sub(R("1/2").mul(BEYOND_SAFE));
    const expectedMin = R(BEYOND_SAFE + 12346n).sub(R("3/2").mul(BEYOND_SAFE + 999_999n));
    assert.equal(offsetRange.max, expectedMax.toString());
    assert.equal(offsetRange.min, expectedMin.toString());
    // Both endpoints exceed the safe integer range, so any float representation
    // would snap them onto a coarse grid; the exact strings must not.
    assert.ok(R(offsetRange.max).abs().gt(R(Number.MAX_SAFE_INTEGER)));
    assert.ok(R(offsetRange.min).abs().gt(R(Number.MAX_SAFE_INTEGER)));
  });

  it("computes an exact remote range at a huge local instant", () => {
    const estimator = new ClockEstimator({
      generation: "huge",
      minRate: "1/2",
      maxRate: "3/2",
      minOffset: 0,
      maxOffset: 0,
    });
    const local = BEYOND_SAFE * 3n + 1n;
    const result = estimator.queryRemoteRange(local);
    if (!result.ok) throw new Error(result.reason);

    assert.equal(result.remoteMin, new Rational(local, 2n).toString());
    assert.equal(result.remoteMax, new Rational(local * 3n, 2n).toString());
    // The low-order digit must survive the halving, i.e. no float rounding.
    assert.equal(result.remoteMin.endsWith("/2"), local % 2n === 1n);
  });

  it("returns a huge guaranteed deadline exactly, including fractional boundaries", () => {
    const estimator = new ClockEstimator({
      generation: "huge",
      minRate: "1001/1000",
      maxRate: "1001/1000",
      minOffset: 7,
      maxOffset: 7,
    });
    const deadline = BEYOND_SAFE * 10n + 3n;
    const result = estimator.queryLatestSafeLocal(deadline, 0n);
    if (!result.ok) throw new Error(result.reason);

    const exact = new Rational((deadline - 7n) * 1000n, 1001n);
    assert.equal(result.latestSafeLocalReal, exact.toString());
    assert.equal(result.latestSafeLocalInstant, exact.floor().toString());

    // Safety check at the huge instant itself.
    const worst = new Rational(1001n, 1000n)
      .mul(result.latestSafeLocalInstant)
      .add(7);
    assert.ok(worst.lte(deadline));
  });

  it("detects expiry at a huge current instant", () => {
    const estimator = new ClockEstimator({
      generation: "huge",
      minRate: 1,
      maxRate: 1,
      minOffset: 500,
      maxOffset: 500,
    });
    const now = BEYOND_SAFE * 100n;
    const result = estimator.queryLatestSafeLocal(now, now + 1n);
    if (!result.ok) throw new Error(result.reason);
    assert.equal(result.latestSafeLocalInstant, new Rational(now - 500n, 1n).toString());
    assert.equal(result.expired, true);
  });

  it("replays a snapshot of huge probes exactly", () => {
    const estimator = new ClockEstimator({
      generation: "huge",
      minRate: "7/8",
      maxRate: "9/8",
      minOffset: -(BEYOND_SAFE * 2n),
      maxOffset: BEYOND_SAFE * 2n,
    });
    estimator.addProbe({
      id: "h1",
      localSend: BEYOND_SAFE * 5n,
      remoteReceive: BEYOND_SAFE * 5n + 777n,
      remoteSend: BEYOND_SAFE * 5n + 779n,
      localReceive: BEYOND_SAFE * 5n + 42_424n,
    });
    const snapshot = estimator.getSnapshot();
    const replayed = estimatorFromSnapshot(snapshot);
    assert.equal(JSON.stringify(replayed.getRegionView()), JSON.stringify(estimator.getRegionView()));
    assert.equal(
      JSON.stringify(replayed.getSnapshot().feasibleOffsetRange),
      JSON.stringify(snapshot.feasibleOffsetRange),
    );
  });

  it("rejects unsafe number timestamps with a clear error rather than rounding", () => {
    const estimator = new ClockEstimator({
      generation: "g",
      minRate: 1,
      maxRate: 1,
      minOffset: 0,
      maxOffset: 0,
    });
    const rounded = Number(BEYOND_SAFE);
    assert.equal(Number.isSafeInteger(rounded), false);
    const result = estimator.addProbe({
      id: "unsafe",
      localSend: rounded,
      remoteReceive: rounded,
      remoteSend: rounded,
      localReceive: rounded,
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "BAD_TIMESTAMP");
    assert.match(result.reason, /safe range/);
  });
});
