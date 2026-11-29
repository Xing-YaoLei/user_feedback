import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { QueueRandomSource } from "./helpers.ts";
import { verifyDecision } from "./audit.ts";
import type { RandomSource } from "../src/random.ts";

/**
 * A source that answers draw 0 with `firstValue` and draw 1 with `secondValue`
 * (both validated against their actual bounds), recording each bound. It lets
 * a test enumerate first/second draw pairs without knowing the second bound in
 * advance.
 */
class PairSource implements RandomSource {
  readonly bounds: number[] = [];
  private readonly firstValue: number;
  private readonly secondValue: number;
  private calls = 0;

  constructor(firstValue: number, secondValue: number) {
    this.firstValue = firstValue;
    this.secondValue = secondValue;
  }

  nextInt(bound: number): number {
    this.bounds.push(bound);
    const value = this.calls === 0 ? this.firstValue : this.secondValue;
    this.calls += 1;
    if (this.calls > 2) throw new Error("unexpected third draw");
    if (value >= bound) {
      throw new RangeError(`value ${value} not below ${bound}`);
    }
    return value;
  }
}

function buildRouter(weights: Record<string, number>, source: RandomSource) {
  const router = new TwoChoiceRouter({
    random: source,
    decayConstant: 10,
    baselineLatency: 1,
  });
  // Insertion order defines slot order: a, b, c...
  for (const id of Object.keys(weights)) {
    router.addEndpoint({ id, weight: weights[id]!, generation: 1 }, 0);
  }
  return router;
}

test("for every first draw, the second candidate covers the remaining endpoints", () => {
  const weights: Record<string, number> = { a: 2, b: 3, c: 5 };
  const ids = Object.keys(weights);
  const total = 10;

  // For each first draw, resolve the first endpoint, then enumerate every
  // valid value for the second draw under its true bound.
  const firstById = new Map<string, Set<string>>();
  for (let value0 = 0; value0 < total; value0 += 1) {
    const probeSource = new PairSource(value0, 0);
    const probe = buildRouter(weights, probeSource).select(0);
    const first = probe.candidates[0]!.endpointId;
    const firstWeight = weights[first]!;
    const secondBound = total - firstWeight;
    assert.equal(probeSource.bounds[1], secondBound);

    for (let value1 = 0; value1 < secondBound; value1 += 1) {
      const source = new PairSource(value0, value1);
      const router = buildRouter(weights, source);
      const decision = router.select(0);

      assert.equal(decision.candidates.length, 2);
      assert.equal(decision.totalWeight, total);
      assert.equal(decision.candidates[0]!.endpointId, first);
      const second = decision.candidates[1]!.endpointId;
      assert.notEqual(second, first, `(${value0},${value1}): candidates must be distinct`);

      assert.equal(source.bounds.length, 2);
      assert.equal(source.bounds[0], total);
      assert.equal(source.bounds[1], secondBound);
      assert.equal(decision.draws[1]!.bound, secondBound);

      // Both drawn positions resolve back to the reported candidates.
      for (const [index, candidate] of decision.candidates.entries()) {
        const position = decision.draws[index]!.position;
        assert.ok(position >= candidate.weightStart);
        assert.ok(position < candidate.weightStart + candidate.weight);
        assert.equal(candidate.endpointId, candidate.endpointId);
      }

      const set = firstById.get(first) ?? new Set<string>();
      set.add(second);
      firstById.set(first, set);
      verifyDecision(decision);
    }
  }

  for (const first of ids) {
    assert.ok(firstById.has(first), `first endpoint ${first} must be drawable`);
    assert.deepEqual(
      [...(firstById.get(first) ?? new Set())].sort(),
      ids.filter((id) => id !== first).sort(),
      `first=${first} must be able to pair with every other endpoint`,
    );
  }
});

test("the second draw excludes exactly the first endpoint's weight", () => {
  const random = new QueueRandomSource([0, 0]);
  const router = new TwoChoiceRouter({
    random,
    decayConstant: 10,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 7, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "c", weight: 1, generation: 1 }, 0);

  const decision = router.select(0);
  assert.equal(decision.totalWeight, 9);
  assert.equal(random.calls[0]!.bound, 9);
  assert.equal(decision.candidates[0]!.endpointId, "a");
  assert.equal(random.calls[1]!.bound, 2);
  assert.equal(decision.candidates[1]!.endpointId, "b");
});

test("a high-index survivor still uses the direct single-endpoint path", () => {
  const random = new QueueRandomSource([]);
  const router = new TwoChoiceRouter({
    random,
    decayConstant: 10,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 2, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 3, generation: 1 }, 0);
  router.addEndpoint({ id: "survivor", weight: 5, generation: 1 }, 0);
  router.removeEndpoint("a");
  router.removeEndpoint("b");

  const decision = router.select(0);
  assert.equal(decision.candidates.length, 1);
  assert.equal(decision.reason, "only-endpoint");
  assert.equal(decision.selected.endpointId, "survivor");
  assert.equal(decision.selected.position, 0);
  assert.equal(decision.totalWeight, 5);
  assert.equal(random.calls.length, 0);
});

test("selection stays correct with thousands of endpoints", () => {
  const random = new QueueRandomSource(new Array(64).fill(0));
  const router = new TwoChoiceRouter({
    random,
    decayConstant: 10,
    baselineLatency: 1,
  });
  for (let i = 0; i < 5000; i += 1) {
    router.addEndpoint(
      {
        id: `endpoint-${String(i).padStart(4, "0")}`,
        weight: 1 + (i % 7),
        generation: 1,
      },
      0,
    );
  }
  assert.equal(router.endpointCount, 5000);
  const decision = router.select(0);
  assert.equal(decision.candidates.length, 2);
  assert.notEqual(
    decision.candidates[0]!.endpointId,
    decision.candidates[1]!.endpointId,
  );
  verifyDecision(decision);

  const perCycle = 28; // 1+2+3+4+5+6+7
  const cycles = Math.floor(5000 / 7);
  let remainder = 0;
  for (let i = cycles * 7; i < 5000; i += 1) remainder += 1 + (i % 7);
  assert.equal(decision.totalWeight, cycles * perCycle + remainder);
});
