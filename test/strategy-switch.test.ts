/**
 * Strategy-switch verification: rolling migration between two read/write
 * policies over a shared replica placement and fault budget.
 *
 * Covers:
 *  - the mandated zero-budget a/b case (each generation passes alone, both
 *    mixing directions yield an empty-intersection witness while their read
 *    and write sets can still be formed);
 *  - randomized differential agreement with an independent brute-force
 *    oracle that enumerates every legal failure and every replica subset;
 *  - search-budget exhaustion: unproven directions report `undetermined` and
 *    a counterexample found first is retained;
 *  - mixed-direction availability gaps;
 *  - malformed-input rejection;
 *  - witness recomputability from first principles and determinism.
 *
 * All data is local and synthetic; no external services are used.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  PolicyModelError,
  verifyStrategySwitch,
  formatStrategySwitchReport,
} from "../src/index.ts";
import type {
  IntersectionDetail,
  AvailabilityDetail,
  StrategyChecks,
  StrategySwitchReport,
  StrategySwitchSpec,
} from "../src/types.ts";
import { makeRng, randomSwitchWorld } from "./fixtures.ts";
import { switchOracle, qualifies } from "./oracle.ts";

/** Shared zero-budget a/b world: old policy lives on replica a, new on b. */
function zeroBudgetAbSpec(): StrategySwitchSpec {
  return {
    replicas: ["a", "b"],
    faultDomains: { a: "da", b: "db" },
    faultBudget: { maxDomains: 0, maxOtherReplicas: 0 },
    oldStrategy: {
      readWeights: { a: 1, b: 0 },
      writeWeights: { a: 1, b: 0 },
      readPolicy: { minWeight: 1, minDomains: 1 },
      writePolicy: { minWeight: 1, minDomains: 1 },
    },
    newStrategy: {
      readWeights: { a: 0, b: 1 },
      writeWeights: { a: 0, b: 1 },
      readPolicy: { minWeight: 1, minDomains: 1 },
      writePolicy: { minWeight: 1, minDomains: 1 },
    },
  };
}

function checkStatuses(
  checks: StrategyChecks,
  expected: { intersection: string; availability: string },
  label: string,
): void {
  assert.equal(checks.intersection.status, expected.intersection, `${label}: intersection`);
  assert.equal(checks.availability.status, expected.availability, `${label}: availability`);
}

describe("zero-budget a/b migration (the mandated corner case)", () => {
  const spec = zeroBudgetAbSpec();
  const report = verifyStrategySwitch(spec);

  test("each generation passes when judged by its own policy", () => {
    checkStatuses(report.self.old.checks, { intersection: "holds", availability: "holds" }, "old self");
    checkStatuses(report.self.new.checks, { intersection: "holds", availability: "holds" }, "new self");
  });

  test("the old strategy only depends on replica a and the new one only on b", () => {
    for (const verdict of [report.self.old, report.self.new]) {
      const detail = verdict.checks.availability.detail;
      assert.equal(detail.kind, "holds");
      if (detail.kind !== "holds") continue;
      const expectedReplica = verdict.strategy === "old" ? "a" : "b";
      const weights = verdict.strategy === "old" ? spec.oldStrategy : spec.newStrategy;
      // The surviving set contains both replicas, but only one carries weight.
      assert.equal(weights.readWeights[expectedReplica], 1);
      assert.equal(weights.writeWeights[expectedReplica], 1);
      const otherReplica = verdict.strategy === "old" ? "b" : "a";
      assert.equal(weights.readWeights[otherReplica], 0);
      assert.equal(weights.writeWeights[otherReplica], 0);
    }
  });

  test("both mixing directions give an empty read/write intersection witness", () => {
    for (const mix of [report.mixes.oldReadNewWrite, report.mixes.newReadOldWrite]) {
      assert.equal(mix.direction.split("/").length, 2);
      const detail = mix.checks.intersection.detail;
      assert.equal(detail.kind, "violated", `${mix.direction}: expected an intersection violation`);
      if (detail.kind !== "violated") continue;
      assert.deepEqual(detail.failureSet.failedDomains, []);
      assert.deepEqual(detail.failureSet.otherFailedReplicas, []);
      assert.deepEqual(detail.failedReplicas, []);
      assert.deepEqual(detail.intersectionReplicas, []);
      assert.deepEqual(detail.survivorsInIntersection, []);
      // The two quorums are the disjoint singleton replicas a and b.
      assert.equal(detail.readQuorum.replicas.length, 1);
      assert.equal(detail.writeQuorum.replicas.length, 1);
      assert.notDeepEqual(detail.readQuorum.replicas, detail.writeQuorum.replicas);
      assert.deepEqual(
        [...detail.readQuorum.replicas, ...detail.writeQuorum.replicas].sort(),
        ["a", "b"],
      );
    }

    // Direction-specific orientation: old-read/new-write reads a, writes b.
    const ornw = report.mixes.oldReadNewWrite.checks.intersection.detail;
    if (ornw.kind === "violated") {
      assert.deepEqual(ornw.readQuorum.replicas, ["a"]);
      assert.deepEqual(ornw.writeQuorum.replicas, ["b"]);
    }
    const nrow = report.mixes.newReadOldWrite.checks.intersection.detail;
    if (nrow.kind === "violated") {
      assert.deepEqual(nrow.readQuorum.replicas, ["b"]);
      assert.deepEqual(nrow.writeQuorum.replicas, ["a"]);
    }
  });

  test("the mixed read and write sets can still each be formed (availability holds)", () => {
    for (const mix of [report.mixes.oldReadNewWrite, report.mixes.newReadOldWrite]) {
      checkStatuses(
        mix.checks,
        { intersection: "violated", availability: "holds" },
        mix.direction,
      );
    }
  });

  test("the witnesses recompute from first principles", () => {
    for (const mix of [report.mixes.oldReadNewWrite, report.mixes.newReadOldWrite]) {
      const detail = mix.checks.intersection.detail as IntersectionDetail;
      if (detail.kind !== "violated") continue;
      const readIsOld = mix.direction === "old-read/new-write";
      const readStrategy = readIsOld ? spec.oldStrategy : spec.newStrategy;
      const writeStrategy = readIsOld ? spec.newStrategy : spec.oldStrategy;
      assert.ok(
        qualifies(
          detail.readQuorum.replicas,
          readStrategy.readWeights,
          spec.faultDomains,
          readStrategy.readPolicy,
        ),
        `${mix.direction}: reported read quorum does not qualify under its generation`,
      );
      assert.ok(
        qualifies(
          detail.writeQuorum.replicas,
          writeStrategy.writeWeights,
          spec.faultDomains,
          writeStrategy.writePolicy,
        ),
        `${mix.direction}: reported write quorum does not qualify under its generation`,
      );
      // No common member at all, so the empty failure already "covers" it.
      const shared = detail.readQuorum.replicas.filter((r) =>
        detail.writeQuorum.replicas.includes(r),
      );
      assert.deepEqual(shared, []);
    }
  });

  test("the overall status is violated while every self verdict holds", () => {
    assert.equal(report.overallStatus, "violated");
  });

  test("the rendered report names both directions and the empty intersection", () => {
    const text = formatStrategySwitchReport(report);
    assert.match(text, /MIX DIRECTION: old-read\/new-write/);
    assert.match(text, /MIX DIRECTION: new-read\/old-write/);
    assert.match(text, /intersection\s+: \{\}/);
    assert.match(text, /OVERALL: VIOLATED/);
  });
});

describe("differential agreement with the brute-force oracle", () => {
  test("randomized switch specs: all eight checks agree with the oracle", () => {
    const baseSeed = 0x517c;
    for (let seed = baseSeed; seed < baseSeed + 250; seed += 1) {
      const rng = makeRng(seed);
      const spec = randomSwitchWorld(rng, {
        maxReplicas: 5,
        maxDomains: 3,
        maxWeight: 2,
        maxThreshold: 4,
      });
      const report = verifyStrategySwitch(spec);
      const expected = switchOracle(spec);

      const cases: Array<{
        label: string;
        checks: StrategyChecks;
        oracle: { intersectionHolds: boolean; availabilityHolds: boolean };
      }> = [
        { label: "old", checks: report.self.old.checks, oracle: expected.verdicts.old },
        { label: "new", checks: report.self.new.checks, oracle: expected.verdicts.new },
        {
          label: "old-read/new-write",
          checks: report.mixes.oldReadNewWrite.checks,
          oracle: expected.verdicts["old-read/new-write"],
        },
        {
          label: "new-read/old-write",
          checks: report.mixes.newReadOldWrite.checks,
          oracle: expected.verdicts["new-read/old-write"],
        },
      ];

      for (const entry of cases) {
        assert.equal(
          entry.checks.intersection.status === "holds",
          entry.oracle.intersectionHolds,
          `seed=${seed} ${entry.label}: intersection disagrees with oracle`,
        );
        assert.equal(
          entry.checks.availability.status === "holds",
          entry.oracle.availabilityHolds,
          `seed=${seed} ${entry.label}: availability disagrees with oracle`,
        );
        // An unlimited budget must never leave a small world undetermined.
        assert.notEqual(entry.checks.intersection.status, "undetermined");
        assert.notEqual(entry.checks.availability.status, "undetermined");
      }
    }
  });

  test("the random batch actually exercises all mixed verdicts", () => {
    const seen = new Set<string>();
    for (let seed = 0x900; seed < 0x900 + 200; seed += 1) {
      const spec = randomSwitchWorld(makeRng(seed), {
        maxReplicas: 5,
        maxDomains: 3,
        maxWeight: 2,
        maxThreshold: 4,
      });
      const report = verifyStrategySwitch(spec);
      for (const mix of [report.mixes.oldReadNewWrite, report.mixes.newReadOldWrite]) {
        seen.add(`${mix.direction}:${mix.checks.intersection.status}`);
        seen.add(`${mix.direction}:${mix.checks.availability.status}`);
      }
    }
    for (const direction of ["old-read/new-write", "new-read/old-write"]) {
      assert.ok(seen.has(`${direction}:holds`), `batch never saw a holds verdict for ${direction}`);
      assert.ok(seen.has(`${direction}:violated`), `batch never saw a violated verdict for ${direction}`);
    }
  });
});

describe("budget exhaustion on a switch report", () => {
  // Six singleton-domain, weight-10 replicas. Threshold 40/3 domains means
  // every quorum has at least four replicas, so any two share at least
  // 4+4-6=2 members and one whole-domain failure (one replica) cannot cover
  // them; availability after one domain failure leaves 50 weight over five
  // domains. Every configuration is therefore safe, while the partition
  // search still expands enough nodes for a tight budget to stop it mid-proof.
  function safeSwitchSpec(): StrategySwitchSpec {
    const ids = ["A", "B", "C", "D", "E", "F"];
    const faultDomains: Record<string, string> = {};
    const unit: Record<string, number> = {};
    for (const id of ids) {
      faultDomains[id] = `d${id}`;
      unit[id] = 10;
    }
    const policy = { minWeight: 40, minDomains: 3 };
    return {
      replicas: ids,
      faultDomains,
      faultBudget: { maxDomains: 1, maxOtherReplicas: 0 },
      oldStrategy: {
        readWeights: { ...unit },
        writeWeights: { ...unit },
        readPolicy: policy,
        writePolicy: policy,
      },
      newStrategy: {
        readWeights: { ...unit },
        writeWeights: { ...unit },
        readPolicy: policy,
        writePolicy: policy,
      },
    };
  }

  test("an unproven direction reports undetermined, never a fake holds", () => {
    const report = verifyStrategySwitch(safeSwitchSpec(), {
      budget: { maxFailureSets: 1 },
    });
    assert.equal(report.overallStatus, "undetermined");
    const all = [
      report.self.old.checks,
      report.self.new.checks,
      report.mixes.oldReadNewWrite.checks,
      report.mixes.newReadOldWrite.checks,
    ];
    for (const checks of all) {
      assert.equal(checks.intersection.status, "undetermined");
      assert.equal(checks.availability.status, "undetermined");
      if (checks.intersection.detail.kind === "undetermined") {
        assert.equal(checks.intersection.detail.coverage.complete, false);
      }
    }
  });

  test("a generous budget completes every check with complete coverage", () => {
    const report = verifyStrategySwitch(safeSwitchSpec(), {
      budget: { maxFailureSets: 1000, maxCandidateChecks: 1_000_000 },
    });
    assert.equal(report.overallStatus, "holds");
    for (const checks of [
      report.self.old.checks,
      report.self.new.checks,
      report.mixes.oldReadNewWrite.checks,
      report.mixes.newReadOldWrite.checks,
    ]) {
      assert.equal(checks.intersection.status, "holds");
      assert.equal(checks.availability.status, "holds");
      if (checks.intersection.detail.kind === "holds") {
        assert.equal(checks.intersection.detail.coverage.complete, true);
      }
      if (checks.availability.detail.kind === "holds") {
        assert.equal(checks.availability.detail.coverage.complete, true);
      }
    }
  });

  test("a counterexample found before exhaustion is retained", () => {
    // The zero-budget a/b world violates intersection at its very first (and
    // only) maximal failure, so even a one-failure-set budget completes with
    // the witness rather than an undetermined verdict. The reported
    // counterexample is kept and remains fully recomputable.
    const report = verifyStrategySwitch(zeroBudgetAbSpec(), {
      budget: { maxFailureSets: 1 },
    });
    assert.equal(report.overallStatus, "violated");
    for (const mix of [report.mixes.oldReadNewWrite, report.mixes.newReadOldWrite]) {
      assert.equal(mix.checks.intersection.status, "violated");
      const detail = mix.checks.intersection.detail;
      assert.equal(detail.kind, "violated");
      if (detail.kind === "violated") {
        assert.deepEqual(detail.survivorsInIntersection, []);
        assert.ok(detail.examinedFailureSets <= 1);
      }
    }
  });

  test("the candidate-check budget can leave intersection unproven while availability holds", () => {
    const report = verifyStrategySwitch(safeSwitchSpec(), {
      budget: { maxCandidateChecks: 2 },
    });
    for (const checks of [
      report.self.old.checks,
      report.mixes.oldReadNewWrite.checks,
    ]) {
      assert.equal(checks.intersection.status, "undetermined");
      assert.equal(checks.availability.status, "holds");
      if (checks.intersection.detail.kind === "undetermined") {
        assert.equal(checks.intersection.detail.exhausted, "candidate-checks");
      }
    }
  });
});

describe("mixed-direction availability gap", () => {
  test("one allowed failure removes a capability in each mixing direction", () => {
    // Replica a carries the old weights, b the new weights, each in its own
    // domain. One individual failure is allowed. Failing a removes every
    // old-generation capability and failing b every new-generation one, so
    // under failure {a} each mixed configuration loses exactly one side:
    //   - old-read/new-write loses its (old) read side;
    //   - new-read/old-write loses its (old) write side.
    // The reported failure is inclusion-minimal: the single replica a.
    const spec: StrategySwitchSpec = {
      replicas: ["a", "b"],
      faultDomains: { a: "da", b: "db" },
      faultBudget: { maxDomains: 0, maxOtherReplicas: 1 },
      oldStrategy: {
        readWeights: { a: 1, b: 0 },
        writeWeights: { a: 1, b: 0 },
        readPolicy: { minWeight: 1, minDomains: 1 },
        writePolicy: { minWeight: 1, minDomains: 1 },
      },
      newStrategy: {
        readWeights: { a: 0, b: 1 },
        writeWeights: { a: 0, b: 1 },
        readPolicy: { minWeight: 1, minDomains: 1 },
        writePolicy: { minWeight: 1, minDomains: 1 },
      },
    };
    const report = verifyStrategySwitch(spec);
    const expected = switchOracle(spec);

    const expectations: Array<{
      label: keyof typeof expected.verdicts;
      checks: StrategyChecks;
      missing: "read" | "write";
      survivingSide: "read" | "write";
    }> = [
      {
        label: "old-read/new-write",
        checks: report.mixes.oldReadNewWrite.checks,
        missing: "read",
        survivingSide: "write",
      },
      {
        label: "new-read/old-write",
        checks: report.mixes.newReadOldWrite.checks,
        missing: "write",
        survivingSide: "read",
      },
    ];

    for (const entry of expectations) {
      assert.equal(
        entry.checks.availability.status === "holds",
        expected.verdicts[entry.label].availabilityHolds,
        `${entry.label}: availability disagrees with oracle`,
      );
      assert.equal(entry.checks.availability.status, "violated", entry.label);
      const detail = entry.checks.availability.detail as AvailabilityDetail;
      assert.equal(detail.kind, "missing");
      if (detail.kind !== "missing") continue;
      assert.deepEqual(detail.failureSet.failedDomains, []);
      assert.deepEqual(detail.failureSet.otherFailedReplicas, ["a"]);
      assert.equal(detail.missing, entry.missing, entry.label);
      assert.equal(detail[entry.missing].qualified, false);
      assert.equal(detail[entry.survivingSide].qualified, true);
      assert.ok(detail[entry.missing].shortfall.weight > 0);
      // Legality and survivor content are directly recomputable.
      assert.ok(detail.failureSet.otherFailedReplicas.length <= spec.faultBudget.maxOtherReplicas);
      assert.deepEqual(detail.survivors, ["b"]);
    }
  });
});

describe("identical generations", () => {
  test("when old and new are identical, mixed verdicts equal the self verdicts", () => {
    const rng = makeRng(0x1234);
    const base = randomSwitchWorld(rng, {
      maxReplicas: 5,
      maxDomains: 3,
      maxWeight: 2,
      maxThreshold: 4,
    });
    const spec: StrategySwitchSpec = { ...base, oldStrategy: base.newStrategy };
    const report = verifyStrategySwitch(spec);

    assert.deepEqual(report.self.old.checks, report.self.new.checks);
    assert.deepEqual(
      report.mixes.oldReadNewWrite.checks.intersection,
      report.self.old.checks.intersection,
    );
    assert.deepEqual(
      report.mixes.newReadOldWrite.checks.availability,
      report.self.old.checks.availability,
    );
    assert.equal(report.overallStatus, report.self.old.checks.intersection.status === "holds" &&
      report.self.old.checks.availability.status === "holds" ? "holds" : "violated");
  });
});

describe("switch input validation", () => {
  const valid = zeroBudgetAbSpec();

  function expectRejected(raw: unknown, pattern: RegExp): void {
    assert.throws(
      () => verifyStrategySwitch(raw as StrategySwitchSpec),
      (error: unknown) => {
        assert.ok(error instanceof PolicyModelError, `expected PolicyModelError, got ${String(error)}`);
        assert.match((error as Error).message, pattern);
        return true;
      },
    );
  }

  test("rejects non-object and unknown top-level fields", () => {
    expectRejected(null, /must be a plain object/);
    expectRejected([], /must be a plain object/);
    expectRejected({ ...valid, extra: 1 }, /unknown field "extra"/);
  });

  test("rejects an empty replica list", () => {
    expectRejected({ ...valid, replicas: [] }, /replicas must be a non-empty array/);
  });

  test("rejects unknown strategy fields", () => {
    expectRejected(
      { ...valid, oldStrategy: { ...valid.oldStrategy, bogus: 1 } },
      /oldStrategy has unknown field "bogus"/,
    );
  });

  test("inner policy validation is enforced per generation with a precise message", () => {
    expectRejected(
      {
        ...valid,
        newStrategy: { ...valid.newStrategy, readPolicy: { minWeight: -2, minDomains: 0 } },
      },
      /newStrategy:[\s\S]*minWeight must be non-negative/,
    );
    expectRejected(
      {
        ...valid,
        oldStrategy: {
          ...valid.oldStrategy,
          writeWeights: { a: 1, b: "x" },
        },
      },
      /oldStrategy:[\s\S]*must be a finite integer/,
    );
  });

  test("rejects a weight map missing a replica entry", () => {
    expectRejected(
      {
        ...valid,
        newStrategy: { ...valid.newStrategy, readWeights: { a: 0 } },
      },
      /newStrategy:[\s\S]*missing an entry for replica "b"/,
    );
  });

  test("rejects malformed fault budgets", () => {
    expectRejected(
      { ...valid, faultBudget: { maxDomains: -1, maxOtherReplicas: 0 } },
      /maxDomains must be non-negative/,
    );
  });
});

describe("determinism and report shape", () => {
  test("identical switch specs produce identical reports", () => {
    const spec = randomSwitchWorld(makeRng(777), {
      maxReplicas: 6,
      maxDomains: 3,
      maxWeight: 3,
      maxThreshold: 5,
    });
    assert.deepEqual(verifyStrategySwitch(spec), verifyStrategySwitch(spec));
  });

  test("the report echoes the shared placement and the effective budget", () => {
    const report: StrategySwitchReport = verifyStrategySwitch(zeroBudgetAbSpec());
    assert.equal(report.world.replicaCount, 2);
    assert.equal(report.world.domainCount, 2);
    assert.equal(report.world.effectiveMaxDomains, 0);
    assert.equal(report.world.effectiveMaxOtherReplicas, 0);
    assert.deepEqual(report.budget, { maxFailureSets: 0, maxCandidateChecks: 0 });
    assert.equal(report.mixes.oldReadNewWrite.direction, "old-read/new-write");
    assert.equal(report.mixes.newReadOldWrite.direction, "new-read/old-write");
  });
});
