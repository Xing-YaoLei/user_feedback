/**
 * End-to-end demo: convert a remote absolute deadline into the latest local
 * instant that is guaranteed to still meet it.
 *
 * Run with:  npm run demo
 */
import {
  createClockEstimator,
  driftBounds,
  microsToNanos,
  remoteDeadline,
  wireToProbeInput,
} from "./index.ts";

// Two peers whose clocks differ slightly. We only know each clock drifts by
// at most 50 ppm relative to a nominal 1:1 rate, and the offset is somewhere
// within +/- 1 second.
const bounds = {
  ...driftBounds(1, 50),
  minOffset: microsToNanos(-1_000_000),
  maxOffset: microsToNanos(1_000_000),
};

console.log("rate bounds:", bounds.minRate.toString(), "..", bounds.maxRate.toString());

const estimator = createClockEstimator({ generation: "peer-gen-1", ...bounds });

// Three probes. The true relation is remote = local + 250ms, and the link is
// deliberately asymmetric: forward legs much slower than return legs.
const offsetMicros = 250_000;
const probes = [
  { id: "p1", localMicros: 1_000_000_000, forwardMicros: 12_000, backwardMicros: 3_000 },
  { id: "p2", localMicros: 1_000_100_000, forwardMicros: 2_000, backwardMicros: 9_000 },
  { id: "p3", localMicros: 1_000_900_000, forwardMicros: 7_000, backwardMicros: 5_000 },
];

for (const item of probes) {
  const remoteReceive = item.localMicros + offsetMicros + item.forwardMicros;
  const remoteSend = remoteReceive + 1_000;
  const localReceive = remoteSend - offsetMicros + item.backwardMicros;

  const result = estimator.addProbe(
    wireToProbeInput({
      id: item.id,
      localSend: microsToNanos(item.localMicros).toString(),
      remoteReceive: microsToNanos(remoteReceive).toString(),
      remoteSend: microsToNanos(remoteSend).toString(),
      localReceive: microsToNanos(localReceive).toString(),
    }),
  );
  console.log(
    result.ok
      ? `accepted ${item.id}  region=${result.region.kind}/${result.region.vertices.length} vertices`
      : `rejected ${item.id}: ${result.code} ${result.reason}`,
  );
}

// Feasible ranges after the probes.
const ranges = estimator.getFeasibleRanges();
console.log("\nfeasible rate   :", ranges.rate?.min, "..", ranges.rate?.max);
console.log("feasible offset :", ranges.offset?.min, "..", ranges.offset?.max);

// Query the remote time range at a local instant.
const localNowMicros = 1_002_000_000;
const localNow = microsToNanos(localNowMicros);
const range = estimator.queryRemoteRange(localNow);
if (range.ok) {
  console.log("\nremote time at local", localNow.toString());
  console.log("  min:", range.remoteMin);
  console.log("  max:", range.remoteMax);
}

// The peer says "expire at remote time 1_003_000_000 us".
const deadline = remoteDeadline(microsToNanos(1_003_000_000));
const plan = estimator.queryLatestSafeLocal(deadline, localNow);
if (!plan.ok) {
  console.log("\nno feasible relation:", plan.reason);
} else {
  console.log("\nremote deadline :", plan.remoteDeadline);
  console.log("latest safe local (exact) :", plan.latestSafeLocalReal);
  console.log("latest safe local (integer):", plan.latestSafeLocalInstant);
  console.log("expired:", plan.expired);
  console.log("guarantee:", plan.guarantee);
  console.log(
    "binding constraints:",
    plan.bindingConstraints.map((ref) => (ref.kind === "bound" ? ref.name : `${ref.probeId}.${ref.leg}`)).join(", "),
  );
}

// Revoke p2 (the probe currently pinning the deadline): the guaranteed
// deadline must move earlier, and a different constraint takes over.
const removal = estimator.removeProbe("p2");
console.log("\nrevoked p2, changed:", removal.changed);
const afterRevoke = estimator.queryLatestSafeLocal(deadline, localNow);
if (afterRevoke.ok) {
  console.log("latest safe local after revoke:", afterRevoke.latestSafeLocalInstant);
  console.log(
    "constraints now:",
    afterRevoke.bindingConstraints
      .map((ref) => (ref.kind === "bound" ? ref.name : `${ref.probeId}.${ref.leg}`))
      .join(", "),
  );
}
