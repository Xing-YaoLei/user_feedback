import test from "node:test";
import assert from "node:assert/strict";

import {
  TwoChoiceRouter,
  compareScoreThenId,
  createSeededRandomSource,
  isRouterError,
  peakAt,
  scoreOf,
  RouterError,
  CryptoRandomSource,
} from "../src/index.ts";
import { QueueRandomSource } from "./helpers.ts";

test("the public surface works through src/index.ts alone", () => {
  const router = new TwoChoiceRouter({
    random: createSeededRandomSource("index-surface"),
    decayConstant: 20,
    baselineLatency: 4,
  });
  router.addEndpoint({ id: "alpha", weight: 3, generation: 1 }, 0);
  router.addEndpoint({ id: "beta", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "gamma", weight: 2, generation: 1 }, 0);

  const decision = router.select(0);
  assert.equal(decision.candidates.length, 2);

  // Recomputed from the public helpers only.
  for (const candidate of decision.candidates) {
    const peak = peakAt(candidate.peak, decision.at);
    assert.equal(peak, candidate.peak.value);
    const score = scoreOf(peak, candidate.inflight, candidate.weight);
    assert.equal(score, candidate.score);
  }
  const order = compareScoreThenId(
    decision.candidates[0]!,
    decision.candidates[1]!,
  );
  const expected =
    order < 0 ? decision.candidates[0]! : decision.candidates[1]!;
  assert.equal(decision.selected.endpointId, expected.endpointId);

  router.settle(decision.token, { status: "failure" }, 1);

  // Error helper and crypto source are reachable too.
  const bad = new RouterError("invalid-weight", "nope", { weight: "0" });
  assert.equal(isRouterError(bad), true);
  assert.equal(isRouterError(new Error("other")), false);
  const crypto = new CryptoRandomSource();
  const value = crypto.nextInt(10);
  assert.ok(value >= 0 && value < 10);
});

test("router options are validated at construction", () => {
  for (const decayConstant of [0, -1, Number.NaN, Infinity]) {
    assert.throws(
      () =>
        new TwoChoiceRouter({
          random: new QueueRandomSource([]),
          decayConstant,
        }),
      (error: unknown) =>
        error instanceof RouterError && error.code === "invalid-config",
    );
  }
  assert.throws(
    () =>
      new TwoChoiceRouter({
        random: null as unknown as CryptoRandomSource,
        decayConstant: 5,
      }),
    (error: unknown) =>
      error instanceof RouterError && error.code === "invalid-config",
  );
});

test("state-changing calls reject a clock that moves backwards", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(16).fill(0)),
    decayConstant: 5,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 10);
  assert.throws(
    () => router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 3),
    (error: unknown) =>
      error instanceof RouterError && error.code === "invalid-time",
  );
  // Read-only inspection at an earlier time is allowed.
  assert.ok(router.getEndpoint("a", 0));
  assert.equal(router.getEndpoint("a", 0)!.acceptedSampleCount, 0);
});
