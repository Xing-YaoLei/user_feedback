/**
 * Search-budget behaviour: exhaustion marks the unproven property
 * `undetermined`, while already-found counterexamples are kept.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { verify } from "../src/index.ts";
import { buildWorld } from "./fixtures.ts";

// Four domains, one weight-10 replica each. Read/write need 30 = three
// replicas, hence three domains. Any two such quorums share at least two
// replicas (3+3-4), and failing one whole domain removes only one, so one
// shared replica always survives. One domain failure leaves three replicas
// weighing 30: availability holds with zero slack.
const SAFE_WORLD = buildWorld({
  replicas: [
    { domain: "A", count: 1, readWeight: 10, writeWeight: 10 },
    { domain: "B", count: 1, readWeight: 10, writeWeight: 10 },
    { domain: "C", count: 1, readWeight: 10, writeWeight: 10 },
    { domain: "D", count: 1, readWeight: 10, writeWeight: 10 },
  ],
  readPolicy: { minWeight: 30, minDomains: 3 },
  writePolicy: { minWeight: 30, minDomains: 3 },
  maxDomains: 1,
  maxOtherReplicas: 0,
});

const BAD_WORLD = buildWorld({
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

describe("budget exhaustion", () => {
  test("unproven properties report undetermined instead of pretending to hold", () => {
    const report = verify(SAFE_WORLD, { budget: { maxFailureSets: 1 } });
    assert.equal(report.intersection.status, "undetermined");
    assert.equal(report.availability.status, "undetermined");
    if (report.intersection.detail.kind === "undetermined") {
      assert.equal(report.intersection.detail.exhausted, "failure-sets");
      assert.equal(report.intersection.detail.coverage.complete, false);
      assert.equal(report.intersection.detail.coverage.total, null);
      assert.equal(report.intersection.detail.coverage.examined, 1);
    } else {
      assert.fail("expected undetermined intersection");
    }
    if (report.availability.detail.kind === "undetermined") {
      assert.equal(report.availability.detail.exhausted, "failure-sets");
      assert.equal(report.availability.detail.coverage.complete, false);
    } else {
      assert.fail("expected undetermined availability");
    }
  });

  test("a counterexample found before exhaustion is retained", () => {
    // Little budget, but the very first maximal failure already violates
    // intersection safety; the witness must survive the budget stop.
    const report = verify(BAD_WORLD, { budget: { maxFailureSets: 1 } });
    assert.equal(report.intersection.status, "violated");
    const detail = report.intersection.detail;
    assert.equal(detail.kind, "violated");
    if (detail.kind === "violated") {
      assert.deepEqual(detail.survivorsInIntersection, []);
      assert.ok(detail.failedReplicas.length > 0);
    }
    // Availability is still unproven under that budget.
    assert.equal(report.availability.status, "undetermined");
  });

  test("budget stops exactly at the requested number of failure sets", () => {
    const report = verify(SAFE_WORLD, { budget: { maxFailureSets: 3 } });
    assert.equal(report.intersection.status, "undetermined");
    assert.equal(report.budgetUsed.intersection.failureSetsExamined, 3);
    assert.equal(report.availability.status, "undetermined");
    assert.equal(report.budgetUsed.availability.failureSetsExamined, 3);
  });

  test("candidate-check budget can stop intersection independently", () => {
    // Availability needs one measurement per failure set, so it still completes
    // when only the intersection node budget is tight.
    const report = verify(SAFE_WORLD, { budget: { maxCandidateChecks: 2 } });
    assert.equal(report.availability.status, "holds");
    assert.equal(report.intersection.status, "undetermined");
    const detail = report.intersection.detail;
    assert.equal(detail.kind, "undetermined");
    if (detail.kind === "undetermined") {
      assert.equal(detail.exhausted, "candidate-checks");
      assert.ok(detail.candidateChecks > 2);
    }
  });

  test("a generous budget completes and reports complete coverage", () => {
    const report = verify(SAFE_WORLD, { budget: { maxFailureSets: 100, maxCandidateChecks: 10_000 } });
    assert.equal(report.intersection.status, "holds");
    assert.equal(report.availability.status, "holds");
    if (report.intersection.detail.kind === "holds") {
      assert.equal(report.intersection.detail.coverage.complete, true);
      assert.equal(
        report.intersection.detail.coverage.examined,
        report.intersection.detail.coverage.total,
      );
    }
    if (report.availability.detail.kind === "holds") {
      assert.equal(report.availability.detail.coverage.complete, true);
    }
  });

  test("unlimited budget is the default and never reports undetermined on small worlds", () => {
    const report = verify(SAFE_WORLD);
    assert.equal(report.intersection.status, "holds");
    assert.equal(report.availability.status, "holds");
    assert.deepEqual(report.budget, { maxFailureSets: 0, maxCandidateChecks: 0 });
  });

  test("the candidate-check cap is exact: at the true node count it holds, one less is undetermined", () => {
    const unlimited = verify(SAFE_WORLD);
    const nodes = unlimited.budgetUsed.intersection.candidateChecks;
    assert.ok(nodes > 0);
    assert.equal(verify(SAFE_WORLD, { budget: { maxCandidateChecks: nodes } }).intersection.status, "holds");
    assert.equal(
      verify(SAFE_WORLD, { budget: { maxCandidateChecks: nodes - 1 } }).intersection.status,
      "undetermined",
    );
  });
});
