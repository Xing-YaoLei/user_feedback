import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { SeededRandomSource } from "../src/random.ts";
import { verifyDecision } from "./audit.ts";

/**
 * Random churn: add, remove, reweight and upsert endpoints in any order, while
 * tracking the declared weights in a reference map. After every mutation the
 * router's total weight must equal the reference sum, and selections must
 * still be well-formed.
 */
test("randomized endpoint churn keeps the weight index consistent", () => {
  const random = new SeededRandomSource("churn");
  const router = new TwoChoiceRouter({
    random,
    decayConstant: 8,
    baselineLatency: 1,
  });
  const reference = new Map<string, number>();
  const idPool = Array.from({ length: 12 }, (_, i) => `ep-${i}`);

  let now = 0;
  for (let step = 0; step < 2000; step += 1) {
    now += 1;
    const id = idPool[Math.floor(random.nextInt(idPool.length))]!;
    const action = random.nextInt(10);

    if (action < 4) {
      // add or upsert
      const weight = 1 + random.nextInt(9);
      if (reference.has(id)) {
        router.upsertEndpoint({ id, weight, generation: 2 }, now);
      } else {
        try {
          router.addEndpoint({ id, weight, generation: 1 }, now);
        } catch (error) {
          // A duplicate can only happen if the reference is stale; fail loudly.
          throw error;
        }
      }
      reference.set(id, weight);
    } else if (action < 6) {
      // remove
      if (reference.has(id)) {
        router.removeEndpoint(id);
        reference.delete(id);
      }
    } else if (action < 8) {
      // reweight
      if (reference.has(id)) {
        const weight = 1 + random.nextInt(9);
        router.setEndpointWeight(id, weight, now);
        reference.set(id, weight);
      }
    } else {
      // select and settle immediately to keep occupancy bounded
      if (router.endpointCount >= 2) {
        const decision = router.select(now);
        verifyDecision(decision);
        assert.equal(
          decision.candidates.length,
          2,
          "with >=2 endpoints there must be two candidates",
        );
        assert.notEqual(
          decision.candidates[0]!.endpointId,
          decision.candidates[1]!.endpointId,
        );
        router.settle(decision.token, { status: "failure" }, now);
      }
    }

    const expectedTotal = [...reference.values()].reduce((a, b) => a + b, 0);
    assert.equal(router.totalWeight, expectedTotal, `step ${step}: total weight`);
    assert.equal(router.endpointCount, reference.size, `step ${step}: endpoint count`);

    // Every active endpoint must be findable and carry its reference weight.
    for (const [refId, refWeight] of reference) {
      const view = router.getEndpoint(refId, now);
      assert.ok(view, `step ${step}: missing ${refId}`);
      assert.equal(view.weight, refWeight, `step ${step}: ${refId} weight`);
    }
  }
});

test("randomized churn with a single survivor keeps the shortcut valid", () => {
  const random = new SeededRandomSource("survivor");
  const router = new TwoChoiceRouter({
    random,
    decayConstant: 8,
    baselineLatency: 1,
  });
  const reference = new Map<string, number>();
  let now = 0;

  for (let step = 0; step < 600; step += 1) {
    now += 1;
    const id = `s-${random.nextInt(6)}`;
    if (!reference.has(id) && reference.size < 2) {
      const weight = 1 + random.nextInt(5);
      router.addEndpoint({ id, weight, generation: 1 }, now);
      reference.set(id, weight);
    } else if (reference.size === 2) {
      const victim = [...reference.keys()][random.nextInt(2)]!;
      router.removeEndpoint(victim);
      reference.delete(victim);
    }
    if (reference.size === 1 && random.nextInt(3) === 0) {
      const decision = router.select(now);
      assert.equal(decision.reason, "only-endpoint");
      assert.equal(decision.candidates.length, 1);
      assert.equal(decision.draws.length, 0);
      assert.equal(decision.selected.endpointId, [...reference.keys()][0]);
      router.settle(decision.token, { status: "failure" }, now);
    }
    const expected = [...reference.values()].reduce((a, b) => a + b, 0);
    assert.equal(router.totalWeight, expected);
  }
});
