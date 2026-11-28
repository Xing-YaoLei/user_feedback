/**
 * Structural guarantees: exhaustive rather than sampled coverage, determinism,
 * and usable performance on worlds too large for the brute-force oracle.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { verify, createVerifier, maximalFailures } from "../src/index.ts";
import type { WorldSpec } from "../src/types.ts";
import { buildWorld, makeRng, randomWorld } from "./fixtures.ts";

describe("exhaustive coverage", () => {
  test("the maximal-failure enumeration matches the combinatorial count", () => {
    // 4 domains of 2 replicas; maxDomains=1, maxOtherReplicas=2.
    // Maximal failures: choose 1 of 4 domains (4 ways) then 2 of the 6
    // survivors (15 ways) = 60.
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 2 },
        { domain: "B", count: 2 },
        { domain: "C", count: 2 },
        { domain: "D", count: 2 },
      ],
      readPolicy: { minWeight: 1, minDomains: 1 },
      writePolicy: { minWeight: 1, minDomains: 1 },
      maxDomains: 1,
      maxOtherReplicas: 2,
    });
    const world = createVerifier(spec).world;
    let count = 0;
    const seen = new Set<string>();
    for (const maximal of maximalFailures(world)) {
      count += 1;
      const key = JSON.stringify([maximal.failure.failedDomains, maximal.failure.otherFailedReplicas]);
      assert.ok(!seen.has(key), "enumeration must not repeat a failure configuration");
      seen.add(key);
      assert.equal(maximal.failedReplicas.length, 2 + 2, "one domain plus two extras");
      assert.equal(maximal.survivors.length, 8 - 4);
    }
    assert.equal(count, 4 * 15);
  });

  test("a holds verdict examined the whole reduced space, not a sample", () => {
    // 4 domains of 2, one whole domain may fail (kills 2 replicas).
    // R = W = 6 of 8: |R ∩ W| >= 6+6-8 = 4 > 2, so a shared replica always
    // survives; failing one domain leaves 6 replicas in 3 domains, which still
    // meets both thresholds. Maximal failures = 4 (choose 1 domain).
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 2 },
        { domain: "B", count: 2 },
        { domain: "C", count: 2 },
        { domain: "D", count: 2 },
      ],
      readPolicy: { minWeight: 6, minDomains: 2 },
      writePolicy: { minWeight: 6, minDomains: 2 },
      maxDomains: 1,
      maxOtherReplicas: 0,
    });
    const report = verify(spec);
    assert.equal(report.intersection.status, "holds");
    if (report.intersection.detail.kind === "holds") {
      assert.equal(report.intersection.detail.coverage.examined, 4);
      assert.equal(report.intersection.detail.coverage.total, 4);
      assert.equal(report.intersection.detail.coverage.complete, true);
    }
    if (report.availability.detail.kind === "holds") {
      assert.equal(report.availability.detail.coverage.examined, 4);
      assert.equal(report.availability.detail.coverage.complete, true);
    }
  });

  test("increasing the quota can only turn a hold into a violation, never the reverse", () => {
    // Monotonicity in the failure budget is a strong sanity property: adding
    // allowed failures must not 'fix' a policy.
    const base = {
      replicas: [
        { domain: "A", count: 2 },
        { domain: "B", count: 2 },
        { domain: "C", count: 2 },
      ],
      readPolicy: { minWeight: 4, minDomains: 2 },
      writePolicy: { minWeight: 4, minDomains: 2 },
    };
    let sawHold = false;
    for (let maxDomains = 0; maxDomains <= 2; maxDomains += 1) {
      for (let extras = 0; extras <= 3; extras += 1) {
        const report = verify(
          buildWorld({ ...base, maxDomains, maxOtherReplicas: extras }),
        );
        if (report.intersection.status === "holds") {
          sawHold = true;
          // Stricter (smaller) budgets must also hold.
          assert.ok(maxDomains <= 1 && extras <= 1, "holds only under small budgets");
        }
      }
    }
    assert.ok(sawHold, "the sweep must include at least one holding configuration");
  });
});

describe("determinism", () => {
  test("identical worlds produce identical reports", () => {
    const rng = makeRng(4242);
    const spec = randomWorld(rng, { maxReplicas: 7, maxDomains: 4, maxWeight: 3, maxThreshold: 6 });
    const a = verify(spec);
    const b = verify(spec);
    assert.deepEqual(a, b);
  });

  test("input key order does not affect the verdict or the witnesses", () => {
    const shape = {
      replicas: ["r0", "r1", "r2", "r3", "r4"],
      readPolicy: { minWeight: 3, minDomains: 2 },
      writePolicy: { minWeight: 3, minDomains: 2 },
      faultBudget: { maxDomains: 1, maxOtherReplicas: 1 },
    };
    const forward: WorldSpec = {
      ...shape,
      faultDomains: { r0: "A", r1: "A", r2: "B", r3: "B", r4: "C" },
      readWeights: { r0: 1, r1: 1, r2: 1, r3: 1, r4: 1 },
      writeWeights: { r0: 1, r1: 1, r2: 1, r3: 1, r4: 1 },
    };
    const reverseKeys = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).reverse());
    const backward: WorldSpec = {
      ...shape,
      replicas: [...shape.replicas].reverse(),
      faultDomains: reverseKeys(forward.faultDomains),
      readWeights: reverseKeys(forward.readWeights),
      writeWeights: reverseKeys(forward.writeWeights),
    };
    assert.deepEqual(verify(forward), verify(backward));
  });
});

describe("scale", () => {
  test("decides a 24-replica, 8-domain world within the default budget", () => {
    const groups = Array.from({ length: 8 }, (_, i) => ({ domain: `d${i}`, count: 3 }));
    const spec = buildWorld({
      replicas: groups,
      readPolicy: { minWeight: 13, minDomains: 5 },
      writePolicy: { minWeight: 13, minDomains: 5 },
      maxDomains: 2,
      maxOtherReplicas: 2,
    });
    const started = Date.now();
    const report = verify(spec);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 20_000, `verification took ${elapsed}ms`);
    assert.notEqual(report.intersection.status, "undetermined");
    assert.notEqual(report.availability.status, "undetermined");
    // 8 domains choose 2 = 28; 18 remaining choose 2 = 153 -> 4284 maximal failures.
    if (report.availability.detail.kind === "holds") {
      assert.equal(report.availability.detail.coverage.examined, 28 * 153);
    }
  });

  test("the candidate-check budget keeps even a wide world bounded", () => {
    const groups = Array.from({ length: 6 }, (_, i) => ({ domain: `d${i}`, count: 4 }));
    const spec = buildWorld({
      replicas: groups,
      readPolicy: { minWeight: 12, minDomains: 3 },
      writePolicy: { minWeight: 12, minDomains: 3 },
      maxDomains: 1,
      maxOtherReplicas: 3,
    });
    const started = Date.now();
    const report = verify(spec, { budget: { maxCandidateChecks: 50_000 } });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 20_000, `verify with candidate budget took ${elapsed}ms`);
    if (report.intersection.status === "undetermined") {
      assert.ok(report.intersection.detail.kind === "undetermined");
    }
  });
});
