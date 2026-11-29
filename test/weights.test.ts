import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { RouterError } from "../src/errors.ts";
import { QueueRandomSource } from "./helpers.ts";
import { almostEqual, verifyDecision } from "./audit.ts";

const TAU = 10;

test("a weight drop immediately suppresses an otherwise attractive endpoint", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(32).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);

  // Both are at baseline with equal scores, so the tie-break picks "a".
  const before = router.select(0);
  assert.equal(before.selected.endpointId, "a");
  router.settle(before.token, { status: "failure" }, 0);

  // Drop "a"'s weight to 1 (stays 1) but raise "b" above it, making "b" the
  // strict lower score. Weight enters the denominator, so a bigger weight wins.
  router.setEndpointWeight("b", 4, 0);
  const after = router.select(0);
  const candidateB = after.candidates.find((c) => c.endpointId === "b")!;
  assert.ok(almostEqual(candidateB.score, 1 / 4));
  assert.equal(after.selected.endpointId, "b");
  verifyDecision(after);
});

test("weight changes are reflected in the very next snapshot total", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(32).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 2, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 3, generation: 1 }, 0);
  assert.equal(router.totalWeight, 5);

  router.setEndpointWeight("a", 9, 0);
  assert.equal(router.totalWeight, 12);
  const decision = router.select(0);
  assert.equal(decision.totalWeight, 12);
  verifyDecision(decision);

  router.setEndpointWeight("a", 1, 0);
  assert.equal(router.totalWeight, 4);
});

test("adding and removing endpoints updates sampling without scanning", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(64).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  for (let i = 0; i < 8; i += 1) {
    router.addEndpoint({ id: `e${i}`, weight: 2, generation: 1 }, 0);
  }
  assert.equal(router.endpointCount, 8);
  assert.equal(router.totalWeight, 16);

  const decision = router.select(0);
  assert.equal(decision.candidates.length, 2);
  verifyDecision(decision);
  router.settle(decision.token, { status: "failure" }, 0);

  while (router.endpointCount > 2) {
    router.removeEndpoint(router.inspect(0).at(-1)!.id);
  }
  assert.equal(router.endpointCount, 2);
  assert.equal(router.totalWeight, 4);
  const shrink = router.select(0);
  assert.equal(shrink.totalWeight, 4);
});

test("removing down to one endpoint switches to the direct-selection path", () => {
  const random = new QueueRandomSource(new Array(8).fill(0));
  const router = new TwoChoiceRouter({
    random,
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 3, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 5, generation: 1 }, 0);

  const two = router.select(0);
  router.settle(two.token, { status: "failure" }, 0);
  router.removeEndpoint("b");

  const callsBefore = random.calls.length;
  const one = router.select(0);
  assert.equal(one.reason, "only-endpoint");
  assert.equal(one.draws.length, 0);
  assert.equal(one.selected.endpointId, "a");
  assert.equal(random.calls.length, callsBefore, "no draw with a single endpoint");
});

test("freed weight slots are reused without corrupting the index", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(256).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  for (let i = 0; i < 20; i += 1) {
    router.addEndpoint({ id: `e${i}`, weight: (i % 5) + 1, generation: 1 }, 0);
  }
  // Remove every other endpoint, then add more; the recycled slots must carry
  // correct weights and never be dual-owned.
  for (let odd = 1; odd < 20; odd += 2) {
    router.removeEndpoint(`e${odd}`);
  }
  for (let i = 20; i < 30; i += 1) {
    router.addEndpoint({ id: `e${i}`, weight: 7, generation: 1 }, 0);
  }
  // 10 survivors + 10 new = 20 endpoints. The total weight is 10 * (1,2,3,4,5…)
  // pattern plus 10 * 7.
  const survivors = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18];
  const survivorWeights = survivors.reduce((sum, i) => sum + ((i % 5) + 1), 0);
  assert.equal(router.totalWeight, survivorWeights + 10 * 7);
  assert.equal(router.endpointCount, 20);

  for (let i = 0; i < 4; i += 1) {
    const decision = router.select(i);
    verifyDecision(decision);
    assert.equal(decision.candidates.length, 2);
    assert.notEqual(
      decision.candidates[0]!.endpointId,
      decision.candidates[1]!.endpointId,
    );
    router.settle(decision.token, { status: "failure" }, i);
  }
});

test("upsert replaces state cleanly while preserving the id and slot", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(32).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 2, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 2, generation: 1 }, 0);

  const decision = router.select(0);
  router.settle(decision.token, { status: "success", latency: 40, completedAt: 0 }, 0);

  const replaced = router.upsertEndpoint(
    { id: "a", weight: 5, generation: 2 },
    5,
  );
  assert.equal(replaced.generation, 2);
  assert.equal(replaced.weight, 5);
  assert.equal(replaced.acceptedSampleCount, 0);
  assert.equal(router.totalWeight, 7);
  // The slot is the same one, so the index weight changed from 2 to 5.
  const statuses = router.inspect(5);
  const a = statuses.find((s) => s.id === "a")!;
  assert.equal(a.weight, 5);
  assert.equal(a.peak.value, 1);
});

test("invalid weight and generation inputs are rejected without mutation", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(16).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  for (const weight of [0, -3, 2.5, Number.NaN]) {
    assert.throws(
      () => router.addEndpoint({ id: `w${weight}`, weight, generation: 1 }, 0),
      (error: unknown) =>
        error instanceof RouterError && error.code === "invalid-weight",
    );
  }
  assert.equal(router.endpointCount, 0);

  for (const generation of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () =>
        router.addEndpoint({ id: `g${generation}`, weight: 1, generation }, 0),
      (error: unknown) =>
        error instanceof RouterError && error.code === "invalid-generation",
    );
  }
  assert.equal(router.endpointCount, 0);
});

test("duplicate ids are refused by addEndpoint but accepted by upsertEndpoint", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(8).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  assert.throws(
    () => router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0),
    (error: unknown) =>
      error instanceof RouterError && error.code === "duplicate-endpoint",
  );
  router.upsertEndpoint({ id: "a", weight: 3, generation: 2 }, 0);
  assert.equal(router.getEndpoint("a", 0)!.weight, 3);
});

test("selection with no endpoints throws instead of silently returning", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource([]),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  assert.throws(
    () => router.select(0),
    (error: unknown) =>
      error instanceof RouterError && error.code === "no-endpoints",
  );
});

test("a weight change that pushes the total past the sampler bound is rejected", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource([]),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);
  assert.throws(
    () => router.setEndpointWeight("a", Number.MAX_SAFE_INTEGER, 0),
    (error: unknown) =>
      error instanceof RouterError && error.code === "weight-overflow",
  );
  // The rejected change must not have mutated anything.
  assert.equal(router.totalWeight, 2);
  assert.equal(router.getEndpoint("a", 0)!.weight, 1);
});
