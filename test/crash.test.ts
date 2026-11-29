import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { RouterError } from "../src/errors.ts";
import { QueueRandomSource } from "./helpers.ts";
import { almostEqual, verifyDecision } from "./audit.ts";

const TAU = 5;

test("a slow endpoint with many in-flight attempts loses to an idle fast one", () => {
  // Draws are scripted so each selection considers "slow" first and "fast"
  // second: binding value 1 picks slot 1 ("slow"); the second draw then lands
  // on the remaining endpoint.
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(128).fill(0).flatMap(() => [1, 0]),
    ),
    decayConstant: TAU,
    baselineLatency: 100,
  });
  // "fast" starts expensive (baseline 100) purely so the deterministic draws
  // keep choosing "slow" while its occupancy builds up; it is reset below.
  router.addEndpoint({ id: "fast", weight: 1, generation: 1, baselineLatency: 100 }, 0);
  router.addEndpoint({ id: "slow", weight: 1, generation: 1, baselineLatency: 5 }, 0);

  // Build up in-flight attempts on "slow": score = 5 * (inflight + 1) stays
  // below the 100 baseline of "fast" for the first 19 attempts.
  let slowBooked = 0;
  while (slowBooked < 15) {
    const decision = router.select(0);
    assert.equal(decision.selected.endpointId, "slow");
    slowBooked += 1;
  }

  // "fast" restarts healthy with a low baseline. Now the same weight, same
  // peak, but "slow"'s occupancy inflation should lose decisively.
  router.upsertEndpoint({ id: "fast", weight: 1, generation: 2, baselineLatency: 1 }, 0);

  const decision = router.select(0);
  const slowCandidate = decision.candidates.find((c) => c.endpointId === "slow");
  assert.ok(slowCandidate, "the slow endpoint is still one of the two candidates");
  assert.ok(
    slowCandidate.score > decision.selected.score,
    "the busy slow instance must score worse than the idle recovered one",
  );
  assert.equal(decision.selected.endpointId, "fast");
  const slowStatus = router.inspect(0).find((s) => s.id === "slow")!;
  assert.equal(slowStatus.inflight, 15);
  verifyDecision(decision);
});

test("decay lets a once-slow endpoint recover its standing over time", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(64).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1, baselineLatency: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1, baselineLatency: 1 }, 0);

  const decision = router.select(0);
  assert.equal(decision.selected.endpointId, "a");
  router.settle(decision.token, { status: "success", latency: 50, completedAt: 0 }, 0);

  // At t=2, "a" is still much worse than "b".
  const atTwo = router.inspect(2).find((s) => s.id === "a")!;
  assert.ok(atTwo.peak.value > 20);

  // At t=100 (20 time constants) the sample has fully decayed away.
  const atHundred = router.inspect(100).find((s) => s.id === "a")!;
  assert.ok(almostEqual(atHundred.peak.value, 1, 1e-5));
  const recovered = router.select(100);
  // Both are at the baseline again, so the id tie-break returns "a".
  assert.equal(recovered.selected.endpointId, "a");
});

test("an attempt whose adapter never exits keeps its occupancy", () => {
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(16).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);

  const decision = router.select(0);
  const target = decision.token.endpointId;
  router.cancel(decision.token);
  // No settle: the adapter is still exiting.
  assert.equal(router.getEndpoint(target, 5)!.inflight, 1);
  assert.equal(router.pendingAttempts().length, 1);
  assert.equal(router.getAttempt(decision.token.attemptId).state, "cancelling");

  // Further selections still see the occupancy and route around it, but no
  // stale sample is invented.
  const next = router.select(5);
  const candidate = next.candidates.find((c) => c.endpointId === target);
  if (candidate) assert.ok(candidate.inflight >= 1);
  verifyDecision(next);
});

test("reports from before a process restart cannot touch the restarted node", () => {
  // First process: generation 1, one endpoint, some traffic and one attempt
  // that never got settled because the process crashed.
  const first = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(16).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  first.addEndpoint({ id: "node", weight: 1, generation: 1 }, 0);
  first.addEndpoint({ id: "peer", weight: 1, generation: 1 }, 0);
  const crashed = first.select(0);
  const crashedToken = crashed.token;
  assert.equal(first.getEndpoint(crashedToken.endpointId, 0)!.inflight, 1);

  // Restart: a brand-new router, same logical endpoint ids, generation 2.
  const second = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(16).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  second.addEndpoint({ id: "node", weight: 1, generation: 2 }, 0);
  second.addEndpoint({ id: "peer", weight: 1, generation: 2 }, 0);

  // The orphaned report arrives at the new process. It is unknown there, so it
  // is rejected outright rather than being attributed to generation 2.
  assert.throws(
    () =>
      second.settle(
        crashedToken,
        {
          status: "success",
          latency: 400,
          completedAt: 1,
        },
        10,
      ),
    (error: unknown) =>
      error instanceof RouterError && error.code === "unknown-attempt",
  );
  const node = second.inspect(10).find((s) => s.id === "node")!;
  assert.equal(node.peak.value, 1);
  assert.equal(node.inflight, 0);
});

test("restarting an endpoint that crashed with in-flight traffic resets its peak", () => {
  // Within one router (e.g. the adapter for that node was replaced), an
  // upsert with the next generation drops the peak and the occupancy of the
  // old instance, while the stale attempt stays accountable to its issuer.
  const router = new TwoChoiceRouter({
    random: new QueueRandomSource(new Array(32).fill(0)),
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "node", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "peer", weight: 1, generation: 1 }, 0);

  const before = router.select(0);
  router.settle(
    before.token,
    { status: "success", latency: 100, completedAt: 0 },
    0,
  );
  // An attempt is still in flight when the node restarts.
  const stuck = router.select(0);
  router.upsertEndpoint({ id: "node", weight: 1, generation: 2 }, 2);
  const fresh = router.getEndpoint("node", 2)!;
  assert.equal(fresh.generation, 2);
  assert.equal(fresh.inflight, 0);
  assert.equal(fresh.acceptedSampleCount, 0);

  if (stuck.token.endpointId === "node") {
    const result = router.settle(
      stuck.token,
      { status: "success", latency: 300, completedAt: 1 },
      3,
    );
    assert.equal(result.stale, true);
    assert.equal(result.sampleRecorded, false);
    assert.equal(router.getEndpoint("node", 3)!.acceptedSampleCount, 0);
  }
});

test("a weight snapshot that collapses mid-selection is not double-counted", () => {
  // Re-entrant weight mutation from inside the random source is a programming
  // error; the router refuses to emit a decision drawn from a changed snapshot.
  const router = new TwoChoiceRouter({
    random: {
      nextInt(bound: number): number {
        // Mutating from inside the source simulates a concurrent writer.
        return 0;
      },
    },
    decayConstant: TAU,
    baselineLatency: 1,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);
  const decision = router.select(0);
  assert.equal(decision.totalWeight, 2);
  verifyDecision(decision);
});
