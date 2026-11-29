import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { SeededRandomSource } from "../src/random.ts";
import { QueueRandomSource, constantRandom } from "./helpers.ts";

const TAU = 10;

function routerWith(random: SeededRandomSource | QueueRandomSource) {
  return new TwoChoiceRouter({ random, decayConstant: TAU, baselineLatency: 5 });
}

test("a single endpoint is selected directly without any random draw", () => {
  const random = new QueueRandomSource([]);
  const router = routerWith(random);
  router.addEndpoint({ id: "only", weight: 7, generation: 1 }, 0);

  const decision = router.select(0);
  assert.deepEqual(decision.draws, []);
  assert.equal(decision.candidates.length, 1);
  assert.equal(decision.candidates[0]!.drawIndex, null);
  assert.equal(decision.reason, "only-endpoint");
  assert.equal(decision.selected.endpointId, "only");
  assert.equal(decision.token.endpointId, "only");
  assert.equal(decision.inflightAfter, 1);
  assert.equal(random.calls.length, 0);
  assert.equal(router.getAttempt(decision.token.attemptId).state, "inflight");
});

test("two draws always pick two distinct endpoints from one snapshot", () => {
  const random = new QueueRandomSource([0, 0]);
  const router = routerWith(random);
  router.addEndpoint({ id: "a", weight: 1, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1, baselineLatency: 1 }, 0);

  const decision = router.select(0);
  assert.equal(decision.totalWeight, 2);
  // Draw 0 over total 2 -> position 0 -> "a".
  assert.deepEqual(random.calls, [
    { bound: 2, value: 0 },
    { bound: 1, value: 0 },
  ]);
  assert.equal(decision.draws[0]!.bound, 2);
  assert.equal(decision.draws[1]!.bound, 1, "second draw excludes the first weight");
  assert.equal(decision.candidates.length, 2);
  assert.notEqual(
    decision.candidates[0]!.endpointId,
    decision.candidates[1]!.endpointId,
  );
  // Both had equal scores, so the lower id wins the tie.
  assert.equal(decision.selected.endpointId, "a");
  assert.equal(decision.reason, "lower-endpoint-id");
});

test("ties break on the lower endpoint id regardless of draw order", () => {
  const random = new QueueRandomSource([1, 0]);
  const router = routerWith(random);
  router.addEndpoint({ id: "a", weight: 1, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1, baselineLatency: 1 }, 0);

  const decision = router.select(0);
  // Draw 0 position 1 -> "b"; draw 1 excludes "b" and resolves to "a".
  assert.equal(decision.candidates[0]!.endpointId, "b");
  assert.equal(decision.candidates[1]!.endpointId, "a");
  assert.equal(decision.selected.endpointId, "a");
  assert.equal(decision.selectedIndex, 1);
  assert.equal(decision.reason, "lower-endpoint-id");
});

test("the first draw follows declared weights", () => {
  // Three endpoints make the drawn pair vary, so the first draw's distribution
  // is observable across many selections.
  const router = routerWith(new SeededRandomSource(1));
  router.addEndpoint({ id: "heavy", weight: 8, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "mid", weight: 1, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "light", weight: 1, generation: 1, baselineLatency: 1 }, 0);

  const draws = new Map<string, number>([
    ["heavy", 0],
    ["mid", 0],
    ["light", 0],
  ]);
  const total = 4000;
  for (let i = 0; i < total; i += 1) {
    const decision = router.select(0);
    const firstId = decision.candidates[0]!.endpointId;
    draws.set(firstId, (draws.get(firstId) ?? 0) + 1);
    // Release occupancy each round so inflight stays at zero and equal scores
    // keep the winner deterministic rather than sampling-related.
    router.settle(decision.token, { status: "failure" }, 0);
  }

  const heavyRate = draws.get("heavy")! / total;
  // Declared 8/10 = 0.8; allow ±3 percentage points over 4000 draws.
  assert.ok(
    heavyRate > 0.77 && heavyRate < 0.83,
    `heavy first-draw rate ${heavyRate} is not near 0.8`,
  );
  assert.ok(draws.get("mid")! > 100 && draws.get("light")! > 100);
});

test("the second draw never retries to avoid the same endpoint", () => {
  // A pathological source that always returns 0: draw 0 -> first endpoint,
  // draw 1 -> bound excludes it and also resolves to a different endpoint in
  // a single call. The source is asked exactly twice.
  const random = constantRandom(0);
  const router = routerWith(random);
  router.addEndpoint({ id: "a", weight: 1, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "c", weight: 1, generation: 1, baselineLatency: 1 }, 0);

  const decision = router.select(0);
  assert.equal(random.calls.length, 2, "exactly two draws, no rejection loop");
  assert.equal(random.calls[0]!.bound, 3, "first draw over total weight");
  assert.equal(random.calls[1]!.bound, 2, "second draw excludes the first weight");
  const first = decision.candidates[0]!.endpointId;
  const second = decision.candidates[1]!.endpointId;
  assert.notEqual(first, second);
});

test("a single heavy endpoint cannot starve the second draw", () => {
  // Weight 99 vs 1: draw 0 is almost always the heavy endpoint, but draw 1
  // still samples from the remaining weight with one call.
  const random = constantRandom(0);
  const router = routerWith(random);
  router.addEndpoint({ id: "heavy", weight: 99, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "light", weight: 1, generation: 1, baselineLatency: 1 }, 0);

  const decision = router.select(0);
  assert.equal(random.calls.length, 2);
  assert.equal(random.calls[0]!.bound, 100);
  assert.equal(random.calls[1]!.bound, 1);
  assert.deepEqual(
    decision.candidates.map((c) => c.endpointId).sort(),
    ["heavy", "light"],
  );
});

test("records expose every value needed to recompute the choice", () => {
  const random = new QueueRandomSource([0, 1]);
  const router = new TwoChoiceRouter({ random, decayConstant: 10, baselineLatency: 10 });
  router.addEndpoint({ id: "a", weight: 2, generation: 3 }, 0);
  router.addEndpoint({ id: "b", weight: 3, generation: 4 }, 0);

  const decision = router.select(0);
  assert.equal(decision.draws.length, 2);
  for (const [i, draw] of decision.draws.entries()) {
    assert.equal(draw.drawIndex, i);
    assert.ok(Number.isSafeInteger(draw.bound) && draw.bound > 0);
    assert.ok(draw.value >= 0 && draw.value < draw.bound);
  }
  for (const candidate of decision.candidates) {
    assert.ok(candidate.score > 0);
    assert.equal(
      candidate.score,
      (candidate.peak.value * (candidate.inflight + 1)) / candidate.weight,
    );
    // The resolved position lies inside the candidate's own weight range.
    assert.ok(candidate.position >= candidate.weightStart);
    assert.ok(candidate.position < candidate.weightStart + candidate.weight);
  }
  assert.equal(decision.selected.generation, decision.token.generation);
  assert.equal(decision.token.instanceSeq, decision.selected.instanceSeq);
});
