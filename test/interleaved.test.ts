import test from "node:test";
import assert from "node:assert/strict";

import { TwoChoiceRouter } from "../src/router.ts";
import { SeededRandomSource } from "../src/random.ts";
import type { AttemptToken } from "../src/types.ts";
import {
  almostEqual,
  peakFromSamples,
  recomputePeak,
  verifyDecision,
} from "./audit.ts";

const TAU = 8;
const BASELINE = 2;

interface AcceptedSample {
  latency: number;
  completedAt: number;
}

/**
 * Drive an interleaved workload and check that every single decision can be
 * recomputed from the values it recorded, not from the router's live state.
 */
function run(seed: number, options?: { weights?: number }): { decisions: number } {
  const router = new TwoChoiceRouter({
    random: new SeededRandomSource(seed),
    decayConstant: TAU,
    baselineLatency: BASELINE,
  });

  const endpointIds = ["alpha", "beta", "gamma", "delta", "epsilon"];
  const specs: Array<{ id: string; weight: number; generation: number }> = [];
  endpointIds.forEach((id, i) => {
    specs.push({ weight: (i + 1) * 2, generation: 1, id });
  });
  for (const spec of specs) router.addEndpoint(spec, 0);

  // Per-instance sample history, keyed by instanceSeq, used to recompute peaks
  // from the explicit formula the requirement states.
  const history = new Map<number, AcceptedSample[]>();

  // Tokens still pending with the times at which they were issued and the
  // latency the simulated adapter will report.
  interface Pending {
    token: AttemptToken;
    issuedAt: number;
    latency: number;
    fail: boolean;
    finishAt: number;
    completedAt: number;
  }
  const pending: Pending[] = [];
  let now = 0;
  let decisions = 0;
  let nextAttempt = 1;

  for (let step = 0; step < 900; step += 1) {
    now += 3;

    // Occasionally change weights or churn an endpoint, which is exactly the
    // kind of abrupt change the requirement says must be replayable.
    if (step % 37 === 0) {
      const victim = endpointIds[step % endpointIds.length]!;
      const weight = ((step * 13) % 9) + 1;
      if (router.hasEndpoint(victim)) {
        router.setEndpointWeight(victim, weight, now);
      }
    }
    if (step % 61 === 0) {
      const victim = endpointIds[(step + 2) % endpointIds.length]!;
      if (router.hasEndpoint(victim)) {
        // Keep at least two endpoints alive so the two-choice path is always
        // exercised rather than the single-endpoint shortcut.
        if (router.endpointCount > 2) router.removeEndpoint(victim);
      } else {
        router.addEndpoint(
          { id: victim, weight: 3, generation: 2 },
          now,
        );
      }
    }

    // Settle some of the existing attempts: successes carry their real
    // completion time, which may be far in the past of this report.
    while (pending.length > 0 && pending[0]!.finishAt <= now) {
      const head = pending.shift()!;
      const view = router.getEndpoint(head.token.endpointId, now);
      const result = router.settle(
        head.token,
        head.fail
          ? { status: "failure" }
          : {
              status: "success",
              latency: head.latency,
              completedAt: head.completedAt,
            },
        now,
      );
      if (!result.stale && !head.fail) {
        const samples = history.get(head.token.instanceSeq) ?? [];
        samples.push({ latency: head.latency, completedAt: head.completedAt });
        history.set(head.token.instanceSeq, samples);
      }
      if (view && view.instanceSeq === head.token.instanceSeq) {
        assert.equal(view.generation, head.token.generation);
      }
    }

    // Every decision must be independently replayable.
    const decision = router.select(now);
    decisions += 1;
    verifyDecision(decision);

    // The recorded peak for each candidate must equal the explicit formula
    // over the samples accepted for that exact instance.
    for (const candidate of decision.candidates) {
      const samples = history.get(candidate.instanceSeq) ?? [];
      const expected = peakFromSamples(BASELINE, samples, now, TAU);
      assert.ok(
        almostEqual(candidate.peak.value, expected),
        `step ${step} ${candidate.endpointId}#${candidate.instanceSeq}: ` +
          `recorded ${candidate.peak.value} vs formula ${expected}`,
      );
      // And the recorded detail itself replays at the decision time.
      assert.ok(
        almostEqual(recomputePeak(candidate.peak, decision.at), candidate.peak.value),
      );
    }

    // One of the two candidates must be the recorded winner, and the token
    // must belong to that winner's instance.
    assert.equal(decision.token.endpointId, decision.selected.endpointId);
    assert.equal(decision.token.instanceSeq, decision.selected.instanceSeq);
    assert.equal(decision.token.generation, decision.selected.generation);

    // Schedule this attempt's adapter outcome. `completedAt` is always at or
    // before `finishAt` (the report time), and a third of the reports are
    // deliberately late so the decay-from-completion path is exercised.
    const latency = 4 + ((step * 7 + nextAttempt) % 60);
    const late = ((step * 5) % 9 === 0);
    const completedAt = late ? now + 2 : now + latency;
    const reportDelay = late ? 40 : (latency % 17);
    if (((step * 3) % 11 === 0)) {
      router.cancel(decision.token);
    }
    pending.push({
      token: decision.token,
      issuedAt: now,
      latency,
      fail: ((step * 2) % 7 === 0),
      completedAt,
      finishAt: completedAt + reportDelay,
    });
    pending.sort((a, b) => a.finishAt - b.finishAt);
    nextAttempt += 1;
  }

  // Drain the queue after the loop so occupancy can be verified at the end.
  for (const head of pending) {
    now = Math.max(now, head.finishAt);
    router.settle(
      head.token,
      head.fail
        ? { status: "failure" }
        : { status: "success", latency: head.latency, completedAt: head.completedAt },
      now,
    );
  }
  for (const status of router.inspect(now)) {
    assert.equal(status.inflight, 0, `endpoint ${status.id} still has occupancy`);
  }
  return { decisions };
}

test("every interleaved decision replays from its own recorded formulas", () => {
  const result = run(2024);
  assert.ok(result.decisions === 900);
});

test("interleaving across multiple seeds stays replayable", () => {
  for (const seed of [1, 77, 9001]) {
    const result = run(seed);
    assert.equal(result.decisions, 900);
  }
});
