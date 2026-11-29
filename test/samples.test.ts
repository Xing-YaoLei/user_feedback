import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { QueueRandomSource } from "./helpers.ts";
import { almostEqual, peakFromSamples, verifyDecision } from "./audit.ts";

const TAU = 10;

test("samples straddling the checkpoint fold in at their real completion times", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(64).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);

  const perEndpoint = new Map<string, Array<{ latency: number; completedAt: number }>>([
    ["a", []],
    ["b", []],
  ]);

  // Three samples with completion times (0, 3, 2) and report times (5, 10,
  // 30). The third is a very late report whose completion is *older* than the
  // current checkpoint — the hardest case for the incremental maximum.
  function accept(latency: number, completedAt: number, reportedAt: number): void {
    const decision = router.select(reportedAt);
    const id = decision.token.endpointId;
    router.settle(
      decision.token,
      { status: "success", latency, completedAt },
      reportedAt,
    );
    perEndpoint.get(id)!.push({ latency, completedAt });
  }
  accept(30, 0, 5);
  accept(20, 3, 10);
  accept(80, 2, 30);

  // Verify every endpoint against the explicit formula at every observation
  // point, including times before all checkpoints.
  for (const at of [1, 5, 10, 20, 30, 40]) {
    for (const status of router.inspect(at)) {
      const expected = peakFromSamples(
        1,
        perEndpoint.get(status.id)!,
        at,
        TAU,
      );
      assert.ok(
        almostEqual(status.peak.value, expected),
        `t=${at} ${status.id}: router ${status.peak.value} vs formula ${expected}`,
      );
    }
  }

  // And a decision taken at one of those times replays correctly.
  const decision = router.select(40);
  verifyDecision(decision);
});

test("a sample completed exactly at the report time is not decayed", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(16).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);

  const decision = router.select(7);
  const target = decision.token.endpointId;
  router.settle(
    decision.token,
    { status: "success", latency: 44, completedAt: 7 },
    7,
  );
  const view = router.getEndpoint(target, 7)!;
  assert.ok(almostEqual(view.peak.value, 44), `expected full 44, got ${view.peak.value}`);
  assert.ok(almostEqual(view.lastSample!.valueAtReport, 44));
});

test("many short samples never exceed the largest fresh sample", () => {
  // A stream of small latencies must not accumulate into a runaway peak: the
  // operator is a maximum, not a sum.
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(128).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);

  let now = 0;
  let largest = 1;
  for (let i = 0; i < 40; i += 1) {
    now += 1;
    const decision = router.select(now);
    const latency = 5 + (i % 6);
    largest = Math.max(largest, latency);
    router.settle(
      decision.token,
      { status: "success", latency, completedAt: now },
      now,
    );
  }
  for (const status of router.inspect(now)) {
    assert.ok(
      status.peak.value <= largest + 1e-9,
      `${status.id} peak ${status.peak.value} exceeds largest sample ${largest}`,
    );
  }
});
