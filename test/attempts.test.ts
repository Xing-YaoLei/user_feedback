import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { RouterError } from "../src/errors.ts";
import { QueueRandomSource, constantRandom } from "./helpers.ts";
import { almostEqual, verifyDecision } from "./audit.ts";

const TAU = 10;

function makeRouter(baseline = 5) {
  const random = new QueueRandomSource(new Array(64).fill(0));
  const router = new TwoChoiceRouter({
    random,
    decayConstant: TAU,
    baselineLatency: baseline,
  });
  router.addEndpoint({ id: "a", weight: 1, generation: 1 }, 0);
  router.addEndpoint({ id: "b", weight: 1, generation: 1 }, 0);
  return router;
}

test("a selection token records the exact registration it belongs to", () => {
  const router = makeRouter();
  const decision = router.select(0);
  const endpoint = router.getEndpoint(decision.token.endpointId, 0)!;

  assert.equal(decision.token.generation, endpoint.generation);
  assert.equal(decision.token.instanceSeq, endpoint.instanceSeq);
  assert.equal(decision.token.issuedAt, 0);
  assert.equal(decision.selected.endpointId, decision.token.endpointId);
  assert.equal(decision.selected.generation, endpoint.generation);
  assert.equal(decision.selected.instanceSeq, endpoint.instanceSeq);

  const status = router.getAttempt(decision.token.attemptId);
  assert.equal(status.state, "inflight");
  assert.equal(status.instanceActive, true);
  assert.equal(endpoint.inflight, 1);
});

test("each selection gets a distinct attempt id", () => {
  const router = makeRouter();
  const seen = new Set<number>();
  for (let i = 0; i < 10; i += 1) {
    const decision = router.select(i);
    assert.ok(!seen.has(decision.token.attemptId));
    seen.add(decision.token.attemptId);
  }
  assert.equal(seen.size, 10);
});

test("cancel alone does not release occupancy; the adapter exit does", () => {
  const router = makeRouter();
  const decision = router.select(0);
  const target = decision.token.endpointId;
  assert.equal(router.getEndpoint(target, 0)!.inflight, 1);

  const cancel = router.cancel(decision.token);
  assert.equal(cancel.cancelled, true);
  assert.equal(cancel.state, "cancelling");
  // Still booked: occupancy survives the cancellation request.
  assert.equal(router.getEndpoint(target, 0)!.inflight, 1);
  assert.equal(router.getAttempt(decision.token.attemptId).state, "cancelling");

  const settled = router.settle(decision.token, { status: "failure" }, 3);
  assert.equal(settled.wasCancelled, true);
  assert.equal(settled.released, true);
  assert.equal(router.getEndpoint(target, 3)!.inflight, 0);
  assert.equal(router.pendingAttempts().length, 0);
});

test("a cancelled attempt that completes successfully still records its sample", () => {
  const router = makeRouter(1);
  const decision = router.select(0);
  const target = decision.token.endpointId;
  router.cancel(decision.token);
  const result = router.settle(
    decision.token,
    { status: "success", latency: 12, completedAt: 5 },
    6,
  );
  assert.equal(result.sampleRecorded, true);
  assert.equal(router.getEndpoint(target, 6)!.acceptedSampleCount, 1);
  const status = router.inspect(6).find((s) => s.id === target)!;
  assert.ok(almostEqual(status.peak.value, Math.max(1, 12 * Math.exp(-0.1))));
});

test("cancelling twice is reported without releasing anything", () => {
  const router = makeRouter();
  const decision = router.select(0);
  assert.equal(router.cancel(decision.token).cancelled, true);
  const second = router.cancel(decision.token);
  assert.equal(second.cancelled, false);
  assert.equal(second.reason, "already-cancelled");
  assert.equal(router.getEndpoint(decision.token.endpointId, 0)!.inflight, 1);
});

test("reporting an unknown or already settled attempt is rejected", () => {
  const router = makeRouter();
  const decision = router.select(0);
  router.settle(decision.token, { status: "failure" }, 1);
  assert.throws(
    () => router.settle(decision.token, { status: "failure" }, 2),
    (error: unknown) =>
      error instanceof RouterError && error.code === "unknown-attempt",
  );
  assert.throws(
    () => router.settle({ ...decision.token, attemptId: 999 }, { status: "failure" }, 2),
    (error: unknown) =>
      error instanceof RouterError && error.code === "unknown-attempt",
  );
});

test("a forged token that changes ownership is rejected", () => {
  const router = makeRouter();
  const decision = router.select(0);
  assert.throws(
    () =>
      router.settle(
        { ...decision.token, endpointId: "some-other-endpoint" },
        { status: "failure" },
        1,
      ),
    (error: unknown) =>
      error instanceof RouterError && error.code === "invalid-token",
  );
  // The real token still works afterwards.
  router.settle(decision.token, { status: "failure" }, 1);
});

test("a replacement generation cannot be updated by a stale report", () => {
  const router = makeRouter(1);
  const decision = router.select(0);
  const staleToken = decision.token;
  const endpointId = staleToken.endpointId;
  const originalSeq = router.getEndpoint(endpointId, 0)!.instanceSeq;

  // Restart the same endpoint with a new generation: same id, new instance.
  const replaced = router.upsertEndpoint(
    { id: endpointId, weight: 1, generation: 2 },
    2,
  );
  assert.notEqual(replaced.instanceSeq, originalSeq);

  // The old attempt is still pending and now points at a dead registration.
  const pending = router.getAttempt(staleToken.attemptId);
  assert.equal(pending.instanceActive, false);

  const result = router.settle(
    staleToken,
    { status: "success", latency: 500, completedAt: 1 },
    3,
  );
  assert.equal(result.stale, true);
  assert.equal(result.reason, "stale-instance");
  assert.equal(result.sampleRecorded, false);

  // The new instance is untouched: no samples, no inflight from the old token.
  const fresh = router.getEndpoint(endpointId, 4)!;
  assert.equal(fresh.generation, 2);
  assert.equal(fresh.acceptedSampleCount, 0);
  assert.equal(fresh.inflight, 0);
  assert.equal(fresh.sampleMax, 0);
  const status = router.inspect(4).find((s) => s.id === endpointId)!;
  assert.equal(status.peak.value, 1, "the new instance still has only its baseline");
});

test("removing an endpoint also orphans its attempts", () => {
  const router = makeRouter(1);
  const decision = router.select(0);
  const endpointId = decision.token.endpointId;
  assert.equal(router.removeEndpoint(endpointId), true);
  assert.equal(router.hasEndpoint(endpointId), false);

  const status = router.getAttempt(decision.token.attemptId);
  assert.equal(status.instanceActive, false);

  const result = router.settle(
    decision.token,
    { status: "success", latency: 90, completedAt: 1 },
    4,
  );
  assert.equal(result.stale, true);
  assert.equal(result.sampleRecorded, false);
});

test("even a re-registration with the same generation number is a distinct instance", () => {
  // A buggy caller might upsert with the same generation number. The router
  // still distinguishes instances by an internal monotonic sequence, so the
  // old attempt can never update the new registration.
  const router = makeRouter(1);
  const decision = router.select(0);
  const endpointId = decision.token.endpointId;
  const firstSeq = decision.token.instanceSeq;

  const reRegistered = router.upsertEndpoint(
    { id: endpointId, weight: 1, generation: decision.token.generation },
    1,
  );
  assert.notEqual(reRegistered.instanceSeq, firstSeq);

  const result = router.settle(
    decision.token,
    { status: "success", latency: 500, completedAt: 0 },
    2,
  );
  assert.equal(result.stale, true);
  assert.equal(result.sampleRecorded, false);
  const fresh = router.getEndpoint(endpointId, 2)!;
  assert.equal(fresh.acceptedSampleCount, 0);
  assert.equal(fresh.peak.value, 1);
});

test("re-adding a removed id never inherits old latency samples", () => {
  const router = makeRouter(1);
  const decision = router.select(0);
  router.settle(decision.token, { status: "success", latency: 80, completedAt: 0 }, 0);
  const slowId = decision.token.endpointId;
  assert.ok(router.getEndpoint(slowId, 0)!.acceptedSampleCount === 1);

  router.removeEndpoint(slowId);
  router.addEndpoint({ id: slowId, weight: 1, generation: 7 }, 1);
  const view = router.getEndpoint(slowId, 1)!;
  assert.equal(view.generation, 7);
  assert.equal(view.acceptedSampleCount, 0);
  assert.equal(view.sampleMax, 0);
  assert.equal(view.inflight, 0);
});

test("occupancy is tracked per registration across a replacement", () => {
  const router = makeRouter(1);
  const first = router.select(0);
  const endpointId = first.token.endpointId;
  // Leave the old attempt inflight, then replace the registration.
  router.upsertEndpoint({ id: endpointId, weight: 1, generation: 2 }, 1);
  const fresh = router.getEndpoint(endpointId, 1)!;
  assert.equal(fresh.inflight, 0, "a replacement starts with no occupancy");

  // Settling the old attempt must not decrement the new instance below zero.
  router.settle(first.token, { status: "failure" }, 2);
  assert.equal(router.getEndpoint(endpointId, 2)!.inflight, 0);
});

test("settle rejects a success whose completion is after the report time", () => {
  const router = makeRouter();
  const decision = router.select(0);
  assert.throws(
    () =>
      router.settle(
        decision.token,
        { status: "success", latency: 10, completedAt: 20 },
        5,
      ),
    (error: unknown) =>
      error instanceof RouterError && error.code === "invalid-completed-at",
  );
  // The attempt is still pending because validation happens before mutation.
  assert.equal(router.getAttempt(decision.token.attemptId).state, "inflight");
});

test("settle validates latency and status before mutating occupancy", () => {
  const router = makeRouter();
  const decision = router.select(0);
  const target = decision.token.endpointId;
  assert.throws(
    () =>
      router.settle(
        decision.token,
        { status: "success", latency: Number.NaN, completedAt: 0 },
        1,
      ),
    (error: unknown) =>
      error instanceof RouterError && error.code === "invalid-latency",
  );
  assert.throws(
    () =>
      router.settle(
        decision.token,
        { status: "weird" } as unknown as { status: "success" | "failure" },
        1,
      ),
    (error: unknown) =>
      error instanceof RouterError && error.code === "invalid-outcome",
  );
  assert.equal(router.getEndpoint(target, 1)!.inflight, 1);
});
