/**
 * Targeted cases with hand-derived expected results, each cross-checked against
 * the independent brute-force oracle.
 *
 * These pin down the corners that random testing reaches rarely: budget
 * semantics, zero-weight replicas supplying domains, cross-domain failures,
 * and both verdicts for each property.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { verify } from "../src/index.ts";
import { oracle } from "./oracle.ts";
import { buildWorld } from "./fixtures.ts";
import type { WorldSpec } from "../src/types.ts";

/** Asserts the verifier and the oracle agree, then returns the report. */
function crossCheck(spec: WorldSpec, label: string): ReturnType<typeof verify> {
  const report = verify(spec);
  const expected = oracle(spec);
  assert.equal(
    report.intersection.status === "holds",
    expected.intersectionHolds,
    `${label}: intersection verdict disagrees with oracle`,
  );
  assert.equal(
    report.availability.status === "holds",
    expected.availabilityHolds,
    `${label}: availability verdict disagrees with oracle`,
  );
  return report;
}

describe("intersection safety", () => {
  test("R+W>N alone is not enough: one failure can eat the shared replica", () => {
    // 3 replicas, one per domain, R=W=2, one replica may fail.
    // Any two read sets and any two write sets share exactly one replica on
    // average, and the failure budget can remove it. The correct verdict is
    // violated: the witness below has intersection {A0}, and A0 is failed.
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 1 },
        { domain: "B", count: 1 },
        { domain: "C", count: 1 },
      ],
      readPolicy: { minWeight: 2, minDomains: 1 },
      writePolicy: { minWeight: 2, minDomains: 1 },
      maxDomains: 0,
      maxOtherReplicas: 1,
    });
    const report = crossCheck(spec, "R+W>N");
    assert.equal(report.intersection.status, "violated");
    const detail = report.intersection.detail;
    assert.equal(detail.kind, "violated");
    if (detail.kind === "violated") {
      assert.equal(detail.intersectionReplicas.length, 1);
      assert.deepEqual(detail.survivorsInIntersection, []);
      for (const replica of detail.intersectionReplicas) {
        assert.ok(detail.failedReplicas.includes(replica));
      }
      assert.deepEqual(detail.failureSet.otherFailedReplicas, detail.intersectionReplicas);
    }
  });

  test("R+W>N+f is safe: intersection strictly larger than the failure budget", () => {
    // 4 replicas in one domain, R=W=3, at most 1 replica may fail.
    // |R ∩ W| >= R+W-N = 2 > 1, so a shared replica always survives.
    const spec = buildWorld({
      replicas: [{ domain: "A", count: 4 }],
      readPolicy: { minWeight: 3, minDomains: 1 },
      writePolicy: { minWeight: 3, minDomains: 1 },
      maxDomains: 0,
      maxOtherReplicas: 1,
    });
    const report = crossCheck(spec, "R+W>N+f");
    assert.equal(report.intersection.status, "holds");
    assert.equal(report.availability.status, "holds");
  });

  test("disjoint read/write quorums are reported with an empty intersection", () => {
    // Four domains: A carries only read weight, B only write weight, C and D
    // are weightless. minDomains=2 lets a read quorum be {A0,A1,C0} and a
    // write quorum {B0,B1,D0}, which are disjoint even with no failure at all.
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 2, readWeight: 1, writeWeight: 0 },
        { domain: "B", count: 2, readWeight: 0, writeWeight: 1 },
        { domain: "C", count: 1, readWeight: 0, writeWeight: 0 },
        { domain: "D", count: 1, readWeight: 0, writeWeight: 0 },
      ],
      readPolicy: { minWeight: 2, minDomains: 2 },
      writePolicy: { minWeight: 2, minDomains: 2 },
      maxDomains: 0,
      maxOtherReplicas: 0,
    });
    const report = crossCheck(spec, "disjoint");
    assert.equal(report.intersection.status, "violated");
    const detail = report.intersection.detail;
    assert.equal(detail.kind, "violated");
    if (detail.kind === "violated") {
      assert.deepEqual(detail.failureSet.failedDomains, []);
      assert.deepEqual(detail.failureSet.otherFailedReplicas, []);
      assert.deepEqual(detail.intersectionReplicas, []);
      assert.deepEqual(detail.survivorsInIntersection, []);
      // All four reported quorum members really qualify.
      assert.ok(detail.readQuorum.replicas.includes("A0"));
      assert.ok(detail.readQuorum.replicas.includes("A1"));
      assert.ok(detail.writeQuorum.replicas.includes("B0"));
      assert.ok(detail.writeQuorum.replicas.includes("B1"));
    }
  });
});

describe("availability after failure", () => {
  test("read quorum survives but write quorum does not", () => {
    // Domain A carries the write weight, domain B the read weight. Failing
    // domain A leaves two read-capable replicas in B: read qualifies, write
    // is entirely gone.
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 2, readWeight: 1, writeWeight: 2 },
        { domain: "B", count: 2, readWeight: 1, writeWeight: 0 },
      ],
      readPolicy: { minWeight: 2, minDomains: 1 },
      writePolicy: { minWeight: 4, minDomains: 1 },
      maxDomains: 1,
      maxOtherReplicas: 0,
    });
    const report = crossCheck(spec, "write-only loss");
    assert.equal(report.availability.status, "violated");
    const detail = report.availability.detail;
    assert.equal(detail.kind, "missing");
    if (detail.kind === "missing") {
      assert.equal(detail.missing, "write");
      assert.equal(detail.read.qualified, true);
      assert.equal(detail.write.qualified, false);
      assert.deepEqual(detail.failureSet.failedDomains, ["A"]);
      assert.deepEqual(detail.failureSet.otherFailedReplicas, []);
      assert.ok(detail.write.shortfall.weight > 0);
    }
  });

  test("losing both capabilities reports missing=both", () => {
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 1 },
        { domain: "B", count: 1 },
        { domain: "C", count: 1 },
      ],
      readPolicy: { minWeight: 2, minDomains: 2 },
      writePolicy: { minWeight: 2, minDomains: 2 },
      maxDomains: 2,
      maxOtherReplicas: 0,
    });
    const report = crossCheck(spec, "both lost");
    assert.equal(report.availability.status, "violated");
    const detail = report.availability.detail;
    assert.equal(detail.kind, "missing");
    if (detail.kind === "missing") {
      assert.equal(detail.missing, "both");
      assert.equal(detail.survivors.length, 1);
      assert.equal(detail.read.qualified, false);
      assert.equal(detail.write.qualified, false);
    }
  });
});

describe("failure-budget semantics", () => {
  test("individual failures may land in different domains", () => {
    // Domain A holds 3 weight-1 replicas, domain B holds 1. minDomains=2 forces
    // every quorum to span both domains and minWeight=2 is met by e.g. one A
    // plus B. Two extra failures confined to a single domain cannot break it:
    // failing A0,A1 leaves A2,B0 (weight 2, 2 domains), and B cannot supply 2.
    // But failing B0 plus one A replica leaves only A replicas, which misses
    // minDomains. So cross-domain failures are the only violating ones -
    // exactly what per-domain-independent checking would fail to model.
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 3 },
        { domain: "B", count: 1 },
      ],
      readPolicy: { minWeight: 2, minDomains: 2 },
      writePolicy: { minWeight: 2, minDomains: 2 },
      maxDomains: 0,
      maxOtherReplicas: 2,
    });
    const report = crossCheck(spec, "cross-domain extras");
    assert.equal(report.availability.status, "violated");

    const qualifiesNow = (survivors: readonly string[]): boolean => {
      const readWeight = survivors.reduce((sum, r) => sum + spec.readWeights[r], 0);
      const writeWeight = survivors.reduce((sum, r) => sum + spec.writeWeights[r], 0);
      const domains = new Set(survivors.map((r) => spec.faultDomains[r]));
      return (
        readWeight >= spec.readPolicy.minWeight &&
        writeWeight >= spec.writePolicy.minWeight &&
        domains.size >= 2
      );
    };

    // Single-domain-confined extras never break availability.
    for (const domain of ["A", "B"]) {
      const members = spec.replicas.filter((r) => spec.faultDomains[r] === domain);
      for (const first of members) {
        for (const second of members) {
          if (first === second) continue;
          const survivors = spec.replicas.filter((r) => r !== first && r !== second);
          assert.ok(qualifiesNow(survivors), `failing ${first},${second} (both in ${domain}) must not break availability`);
        }
      }
    }

    // A cross-domain extra pair does break it.
    const crossSurvivors = spec.replicas.filter((r) => r !== "B0" && r !== "A0");
    assert.equal(qualifiesNow(crossSurvivors), false, "failing B0 plus one A replica must break availability");

    const detail = report.availability.detail;
    assert.equal(detail.kind, "missing");
    if (detail.kind === "missing") {
      assert.equal(detail.missing, "both");
      // The reported witness is a legal failure that genuinely loses a quorum.
      assert.ok(detail.failureSet.failedDomains.length <= spec.faultBudget.maxDomains);
      assert.ok(detail.failureSet.otherFailedReplicas.length <= spec.faultBudget.maxOtherReplicas);
      assert.equal(qualifiesNow(detail.survivors), false);
    }
  });

  test("extras never sit inside a whole-failed domain", () => {
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 3 },
        { domain: "B", count: 3 },
      ],
      readPolicy: { minWeight: 3, minDomains: 2 },
      writePolicy: { minWeight: 3, minDomains: 2 },
      maxDomains: 1,
      maxOtherReplicas: 2,
    });
    const report = crossCheck(spec, "extras disjoint from domains");
    const detail = report.availability.detail;
    if (detail.kind === "missing") {
      const failedDomainSet = new Set(detail.failureSet.failedDomains);
      for (const replica of detail.failureSet.otherFailedReplicas) {
        assert.ok(
          !failedDomainSet.has(spec.faultDomains[replica]),
          `extra replica ${replica} lies inside a whole-failed domain`,
        );
      }
      // Legality is fully recomputable from the reported witness.
      assert.ok(detail.failureSet.failedDomains.length <= spec.faultBudget.maxDomains);
      assert.ok(
        detail.failureSet.otherFailedReplicas.length <= spec.faultBudget.maxOtherReplicas,
      );
    }
  });

  test("zero-weight replicas still supply fault domains", () => {
    // Domain B holds only a zero-weight replica. minDomains=2 is reachable
    // only by including it, so weight alone is not enough to qualify.
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 2, readWeight: 2, writeWeight: 2 },
        { domain: "B", count: 1, readWeight: 0, writeWeight: 0 },
      ],
      readPolicy: { minWeight: 2, minDomains: 2 },
      writePolicy: { minWeight: 2, minDomains: 2 },
      maxDomains: 0,
      maxOtherReplicas: 0,
    });
    const report = crossCheck(spec, "zero-weight domain");
    assert.equal(report.intersection.status, "holds");
    assert.equal(report.availability.status, "holds");
    if (report.availability.detail.kind === "holds") {
      const tightest = report.availability.detail.tightest;
      assert.deepEqual(tightest.survivors, ["A0", "A1", "B0"]);
      assert.deepEqual(tightest.read.domains, ["A", "B"]);
      // Losing B0 loses the domain criterion even though no weight is lost.
      assert.equal(tightest.read.domains.length, 2);
    }
  });

  test("fault budget larger than the world is clipped, not rejected", () => {
    // Two replicas in one domain. With minWeight 1, the empty failure already
    // violates intersection safety because the empty set is not a quorum when
    // minWeight=1, but a *read quorum of one replica* and a *write quorum of
    // the other* are disjoint and no failure is needed, so the intersection
    // verdict is violated with an empty failure witness.
    const spec = buildWorld({
      replicas: [{ domain: "A", count: 2 }],
      readPolicy: { minWeight: 1, minDomains: 1 },
      writePolicy: { minWeight: 1, minDomains: 1 },
      maxDomains: 99,
      maxOtherReplicas: 99,
    });
    const report = crossCheck(spec, "clipped budget");
    assert.equal(report.intersection.status, "violated");
    const detail = report.intersection.detail;
    assert.equal(detail.kind, "violated");
    if (detail.kind === "violated") {
      assert.deepEqual(detail.failureSet.failedDomains, []);
      assert.deepEqual(detail.failureSet.otherFailedReplicas, []);
      assert.deepEqual(detail.intersectionReplicas, []);
    }
    assert.equal(report.availability.status, "violated");
    // Out-of-range quotas are clipped: the effective caps reflect reality.
    assert.equal(report.world.effectiveMaxDomains, 1);
    assert.equal(report.world.effectiveMaxOtherReplicas, 99);
    assert.ok(report.warnings.some((w) => w.includes("can take every")));
  });
});

describe("zero-threshold policies", () => {
  test("an empty read quorum makes intersection safety fail, by the literal definition", () => {
    // minWeight=0/minDomains=0 admits the empty set as a read quorum, which is
    // disjoint from any non-empty write quorum. The literal property ("a common
    // replica survives") is then false, and the verifier reports it, while the
    // warning flags the degenerate policy.
    const spec = buildWorld({
      replicas: [{ domain: "A", count: 1 }],
      readPolicy: { minWeight: 0, minDomains: 0 },
      writePolicy: { minWeight: 1, minDomains: 1 },
      maxDomains: 0,
      maxOtherReplicas: 0,
    });
    const report = crossCheck(spec, "empty read quorum");
    assert.equal(report.intersection.status, "violated");
    assert.equal(report.availability.status, "holds");
    assert.ok(report.warnings.some((w) => w.includes("empty set")));
  });
});
