import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  driftBounds,
  microsToNanos,
  rateFromPartsPerMillion,
  remoteDeadline,
  wireToProbeInput,
} from "../src/index.ts";
import { Rational } from "../src/rational.ts";

const R = (value: string | number | bigint) => Rational.from(value);

describe("caller adapters", () => {
  it("converts microseconds to nanoseconds exactly, including huge counters", () => {
    assert.equal(microsToNanos("1234567").toString(), "1234567000");
    assert.equal(microsToNanos(1n).toString(), "1000");
    // Above 2^53 nanoseconds, the exact value must be preserved.
    assert.equal(microsToNanos(10n ** 16n).toString(), (10n ** 19n).toString());
  });

  it("converts ppm rates exactly", () => {
    assert.equal(rateFromPartsPerMillion(999_000).toString(), "999/1000");
    assert.equal(rateFromPartsPerMillion(1_000_000).toString(), "1");
    assert.equal(rateFromPartsPerMillion(1).toString(), "1/1000000");
  });

  it("produces exact drift bounds around a nominal rate", () => {
    const bounds = driftBounds(1, 50);
    assert.equal(bounds.minRate.toString(), "19999/20000");
    assert.equal(bounds.maxRate.toString(), "20001/20000");

    const other = driftBounds("3/2", 100);
    // 1.5 * (1 - 100/1e6) = 1.49985 = 29997/20000; 1.5 * (1 + 100/1e6) = 1.50015 = 30003/20000.
    assert.equal(other.minRate.toString(), "29997/20000");
    assert.equal(other.maxRate.toString(), "30003/20000");
  });

  it("adapts a wire probe without touching any numeric value", () => {
    const wire = {
      id: "w1",
      localSend: "1234567890123456789",
      remoteReceive: "1234567890123459999",
      remoteSend: "1234567890123460001",
      localReceive: "1234567890123461111",
    };
    const probe = wireToProbeInput(wire);
    assert.equal(probe.id, "w1");
    assert.equal(probe.localSend, wire.localSend);
    assert.equal(probe.localReceive, wire.localReceive);
  });

  it("converts a remote deadline to an exact rational", () => {
    assert.equal(remoteDeadline("0").toString(), "0");
    assert.equal(remoteDeadline(10n ** 25n).toString(), (10n ** 25n).toString());
  });

  it("plugs directed into the estimator end to end", async () => {
    const { createClockEstimator } = await import("../src/index.ts");
    const bounds = {
      ...driftBounds(1, 1000),
      minOffset: microsToNanos(-1_000_000),
      maxOffset: microsToNanos(1_000_000),
    };
    const estimator = createClockEstimator({ generation: "gen", ...bounds });
    const offsetMicros = 250_000;
    const localMicros = 5_000_000_000; // 5000 s, well past 2^32 microseconds
    const remoteReceive = localMicros + offsetMicros + 1000;
    const remoteSend = remoteReceive + 1;
    const localReceive = remoteSend - offsetMicros + 2000;

    const result = estimator.addProbe(
      wireToProbeInput({
        id: "w1",
        localSend: microsToNanos(localMicros).toString(),
        remoteReceive: microsToNanos(remoteReceive).toString(),
        remoteSend: microsToNanos(remoteSend).toString(),
        localReceive: microsToNanos(localReceive).toString(),
      }),
    );
    assert.equal(result.ok, true, result.ok ? "" : result.reason);

    const deadline = remoteDeadline(microsToNanos(localMicros + 10_000_000));
    const plan = estimator.queryLatestSafeLocal(deadline, microsToNanos(localMicros));
    if (!plan.ok) throw new Error(plan.reason);
    assert.equal(plan.expired, false);
    // The guaranteed bound must leave room for the worst-case offset, so it is
    // strictly earlier than the nominal local deadline.
    assert.ok(R(plan.latestSafeLocalReal).lt(R(microsToNanos(localMicros + 10_000_000))));
  });
});
