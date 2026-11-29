import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { QueueRandomSource } from "./helpers.ts";
import { almostEqual, peakFromSamples, verifyDecision } from "./audit.ts";

const TAU = 10;

function twoEndpointRouter(baseline = 5) {
  const random = new QueueRandomSource([0, 0, 0, 0, 0, 0]);
  const router = new TwoChoiceRouter({
    random,
    decayConstant: TAU,
    baselineLatency: baseline,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1, baselineLatency: baseline }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1, baselineLatency: baseline }, 0);
  return router;
}

test("peak starts at the positive baseline before any accepted sample", () => {
  const router = twoEndpointRouter(5);
  const decision = router.select(0);
  assert.equal(decision.candidates[0]!.peak.value, 5);
  assert.equal(decision.candidates[0]!.peak.sampleMax, 0);
  assert.equal(decision.candidates[0]!.score, 5 * 1 / 1);
});

test("an accepted sample raises the peak on the next selection", () => {
  const router = twoEndpointRouter(5);
  const first = router.select(5);
  const token = first.token;
  const target = token.endpointId;
  router.settle(token, { status: "success", latency: 40, completedAt: 6 }, 6);

  const later = router.select(8);
  const candidate = later.candidates.find((c) => c.endpointId === target)!;
  // 40 * exp(-(8-6)/10) = 40 * exp(-0.2) ≈ 32.75.
  assert.ok(almostEqual(candidate.peak.value, 40 * Math.exp(-0.2)), `peak ${candidate.peak.value}`);
  assert.ok(candidate.peak.value > 5);
});

test("the peak decays exponentially and eventually returns to the baseline", () => {
  const router = twoEndpointRouter(5);
  const decision = router.select(0);
  router.settle(decision.token, { status: "success", latency: 50, completedAt: 0 }, 0);

  const target = decision.token.endpointId;
  // The stored maximum is anchored at the report time (0). The view's `peak`
  // is that same anchor evaluated at the requested `now`.
  const view0 = router.getEndpoint(target, 0)!;
  assert.ok(almostEqual(view0.sampleMax, 50));
  assert.equal(view0.checkpointAt, 0);
  assert.ok(almostEqual(view0.peak.value, 50));

  const viewAt10 = router.getEndpoint(target, 10)!;
  assert.equal(viewAt10.now, 10);
  assert.ok(almostEqual(viewAt10.peak.value, 50 * Math.exp(-1)));
  assert.ok(
    almostEqual(viewAt10.peak.sampleMax, 50),
    "the stored anchor is not decayed in place",
  );

  const at10 = router.inspect(10).find((s) => s.id === target)!;
  assert.ok(almostEqual(at10.peak.value, 50 * Math.exp(-1)), `peak at 10 is ${at10.peak.value}`);

  // A decision at t=10 must score that endpoint with exactly the decayed peak.
  const decisionAt10 = router.select(10);
  const candidate = decisionAt10.candidates.find((c) => c.endpointId === target)!;
  assert.ok(almostEqual(candidate.peak.value, 50 * Math.exp(-1)));
  verifyDecision(decisionAt10);

  const late = router.inspect(200).find((s) => s.id === target)!;
  assert.ok(late.peak.value >= 5, "the baseline is a floor, never undershot");
  assert.ok(late.peak.value < 5.1, `peak at 200 should be near baseline, got ${late.peak.value}`);
  // The view at the far future must agree with inspect.
  const farView = router.getEndpoint(target, 200)!;
  assert.ok(almostEqual(farView.peak.value, late.peak.value));
});

test("peak equals max(baseline, max_i latency_i * exp(-(t-completed_i)/tau))", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(40).fill(0)),
    decayConstant: TAU,
    baselineLatency: 5,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);

  // Accepted samples per endpoint id, in the order they were recorded.
  const samples = new Map<string, Array<{ latency: number; completedAt: number }>>([
    ["a", []],
    ["b", []],
  ]);

  for (let round = 0; round < 8; round += 1) {
    const now = round * 7;
    const decision = router.select(now);
    const target = decision.token.endpointId;
    const latency = 10 + round * 9;
    const completedAt = now + 2;
    const reportedAt = now + 3;
    router.settle(
      decision.token,
      { status: "success", latency, completedAt },
      reportedAt,
    );
    samples.get(target)!.push({ latency, completedAt });

    // Both endpoints are checked against the explicit formula at the
    // observation time, including all samples the router has accepted.
    for (const status of router.inspect(reportedAt)) {
      const expected = peakFromSamples(
        5,
        samples.get(status.id)!,
        reportedAt,
        TAU,
      );
      assert.ok(
        almostEqual(status.peak.value, expected),
        `round ${round} endpoint ${status.id}: router ${status.peak.value} vs formula ${expected}`,
      );
    }
  }
});

test("a late sample is decayed to the current time, not credited at the report time", () => {
  const router = twoEndpointRouter(1);
  const decision = router.select(0);
  const target = decision.token.endpointId;

  // The adapter finished at t=2 with latency 40, but only reports at t=20.
  router.settle(decision.token, { status: "success", latency: 40, completedAt: 2 }, 20);
  const status = router.inspect(20).find((s) => s.id === target)!;

  // If the report time had been used, the peak would be 40. Because decay is
  // applied from the real completion time, it is 40 * exp(-(20-2)/10).
  assert.ok(
    almostEqual(status.peak.value, 40 * Math.exp(-1.8)),
    `late-sample peak ${status.peak.value}`,
  );
  assert.ok(status.peak.value < 40, "a late sample must not look fresh");
  // lastSample records both times, which makes the audit explicit.
  const view = router.getEndpoint(target, 20)!;
  assert.equal(view.lastSample!.completedAt, 2);
  assert.equal(view.lastSample!.reportedAt, 20);
});

test("late sample is consistent with an on-time sample of the same completion time", () => {
  // Two routers fed the same logical event: one reports on time, one late.
  // At the same observation time their peaks must be identical.
  const early = new TwoChoiceRouter({
    random: new QueueRandomSource([0, 0]),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  const late = new TwoChoiceRouter({
    random: new QueueRandomSource([0, 0]),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  for (const router of [early, late]) {
    router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
    router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);
  }

  const e = early.select(0);
  early.settle(e.token, { status: "success", latency: 30, completedAt: 2 }, 2);
  const l = late.select(0);
  late.settle(l.token, { status: "success", latency: 30, completedAt: 2 }, 25);

  const earlyPeak = early.inspect(30).find((s) => s.id === e.token.endpointId)!.peak.value;
  const latePeak = late.inspect(30).find((s) => s.id === l.token.endpointId)!.peak.value;
  assert.ok(almostEqual(earlyPeak, latePeak), `${earlyPeak} vs ${latePeak}`);
});

test("failure ends occupancy without creating a latency sample", () => {
  const router = twoEndpointRouter(5);
  const decision = router.select(0);
  const target = decision.token.endpointId;
  const before = router.getEndpoint(target, 0)!;

  const result = router.settle(decision.token, { status: "failure" }, 20);
  assert.equal(result.sampleRecorded, false);
  assert.equal(result.released, true);
  assert.equal(result.state, "ended");

  const after = router.getEndpoint(target, 20)!;
  assert.equal(after.inflight, before.inflight - 1);
  assert.equal(after.acceptedSampleCount, 0);
  assert.equal(after.sampleMax, 0);
  assert.equal(after.lastSample, null);
  // The peak is still exactly the baseline.
  const status = router.inspect(20).find((s) => s.id === target)!;
  assert.equal(status.peak.value, 5);
});

test("failure does not disturb an existing sample maximum", () => {
  const router = twoEndpointRouter(1);
  const ok = router.select(0);
  router.settle(ok.token, { status: "success", latency: 30, completedAt: 1 }, 1);
  const bad = router.select(5);
  const target = bad.token.endpointId;
  const sampleBefore = router.getEndpoint(target, 5)!.sampleMax;
  const result = router.settle(bad.token, { status: "failure" }, 6);
  assert.equal(result.sampleRecorded, false);
  const sampleAfter = router.getEndpoint(target, 6)!.sampleMax;
  // The stored maximum is only re-anchored to the report time; it decays
  // rather than being cleared or increased.
  assert.ok(sampleAfter <= sampleBefore + 1e-9);
});

test("inflight inflates the score: a busy endpoint loses to a single-flight one", () => {
  const router = twoEndpointRouter(5);
  // Force one endpoint to accumulate inflight by settling nothing.
  const first = router.select(0);
  const firstId = first.token.endpointId;

  // Second selection at the same state: the same endpoint now scores 2x,
  // so the other endpoint should win unless it ties by id.
  const second = router.select(0);
  const candidateOfFirst = second.candidates.find((c) => c.endpointId === firstId)!;
  assert.equal(candidateOfFirst.inflight, 1);
  assert.ok(
    candidateOfFirst.score > 5,
    "the already-busy candidate must score higher than the idle one",
  );
  verifyDecision(second);
});
