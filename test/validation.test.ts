/**
 * Input validation: every malformed world is rejected with a precise,
 * actionable PolicyModelError, and nothing is silently coerced.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { PolicyModelError, verify, normalizeWorld } from "../src/index.ts";
import type { WorldSpec } from "../src/types.ts";
import { buildWorld } from "./fixtures.ts";

const VALID: WorldSpec = buildWorld({
  replicas: [{ domain: "A", count: 2 }],
  readPolicy: { minWeight: 1, minDomains: 1 },
  writePolicy: { minWeight: 1, minDomains: 1 },
  maxDomains: 0,
  maxOtherReplicas: 1,
});

function mutate(patch: Record<string, unknown>): WorldSpec {
  return { ...VALID, ...patch } as unknown as WorldSpec;
}

function expectRejected(spec: unknown, pattern: RegExp): void {
  assert.throws(
    () => normalizeWorld(spec as WorldSpec),
    (error: unknown) => {
      assert.ok(error instanceof PolicyModelError, `expected PolicyModelError, got ${String(error)}`);
      assert.match((error as Error).message, pattern);
      return true;
    },
  );
}

describe("world validation", () => {
  test("accepts the valid baseline", () => {
    const world = normalizeWorld(VALID);
    assert.deepEqual([...world.replicas], ["A0", "A1"]);
    assert.equal(world.readTotalWeight, 2);
  });

  test("rejects null and non-object worlds", () => {
    expectRejected(null, /must be a plain object/);
    expectRejected([], /must be a plain object/);
    expectRejected("world", /must be a plain object/);
  });

  test("rejects unknown fields", () => {
    expectRejected(mutate({ extra: 1 }), /unknown field "extra"/);
  });

  test("rejects empty, duplicate, non-string and whitespace replica ids", () => {
    expectRejected(mutate({ replicas: [] }), /at least one replica/);
    expectRejected(mutate({ replicas: ["x", "x"] }), /duplicates replica id "x"/);
    expectRejected(mutate({ replicas: [42] }), /must be a string/);
    expectRejected(mutate({ replicas: [" x"] }), /must not contain whitespace/);
    expectRejected(mutate({ replicas: [""] }), /non-empty id/);
  });

  test("rejects mismatched fault domain maps", () => {
    expectRejected(mutate({ faultDomains: { A0: "A" } }), /missing an entry for replica "A1"/);
    expectRejected(
      mutate({ faultDomains: { A0: "A", A1: "A", ghost: "B" } }),
      /entry "ghost" that is not in the replica list/,
    );
    expectRejected(
      mutate({ faultDomains: { A0: "A", A1: "" } }),
      /must be a non-empty domain name/,
    );
    expectRejected(mutate({ faultDomains: { A0: "A", A1: " A" } }), /leading or trailing whitespace/);
    expectRejected(mutate({ faultDomains: { A0: "A", A1: 7 } }), /must be a string domain name/);
  });

  test("rejects mismatched weight maps", () => {
    expectRejected(mutate({ readWeights: { A0: 1 } }), /readWeights is missing an entry for replica "A1"/);
    expectRejected(
      mutate({ writeWeights: { A0: 1, A1: 1, ghost: 2 } }),
      /writeWeights has entry "ghost"/,
    );
    expectRejected(mutate({ readWeights: { A0: 1, A1: -1 } }), /must be non-negative/);
    expectRejected(mutate({ writeWeights: { A0: 1, A1: 1.5 } }), /must be a finite integer/);
    expectRejected(mutate({ writeWeights: { A0: 1, A1: "1" } }), /must be a finite integer/);
    expectRejected(mutate({ readWeights: { A0: 1, A1: Number.NaN } }), /must be a finite integer/);
    expectRejected(mutate({ readWeights: { A0: 1, A1: Number.POSITIVE_INFINITY } }), /must be a finite integer/);
  });

  test("rejects malformed policies", () => {
    expectRejected(mutate({ readPolicy: { minWeight: -1, minDomains: 0 } }), /readPolicy\.minWeight must be non-negative/);
    expectRejected(mutate({ writePolicy: { minWeight: 0, minDomains: 1.2 } }), /writePolicy\.minDomains must be a finite integer/);
    expectRejected(mutate({ readPolicy: { minWeight: 0 } }), /readPolicy\.minDomains must be a finite integer/);
    expectRejected(mutate({ readPolicy: { minWeight: 0, minDomains: 0, extra: 1 } }), /readPolicy has unknown field "extra"/);
    expectRejected(mutate({ readPolicy: null }), /readPolicy must be a plain object/);
  });

  test("rejects malformed fault budgets", () => {
    expectRejected(
      mutate({ faultBudget: { maxDomains: -1, maxOtherReplicas: 0 } }),
      /maxDomains must be non-negative/,
    );
    expectRejected(
      mutate({ faultBudget: { maxDomains: 0, maxOtherReplicas: 0.5 } }),
      /maxOtherReplicas must be a finite integer/,
    );
    expectRejected(mutate({ faultBudget: { maxDomains: 0 } }), /maxOtherReplicas must be a finite integer/);
    expectRejected(
      mutate({ faultBudget: { maxDomains: 0, maxOtherReplicas: 0, extra: 1 } }),
      /faultBudget has unknown field "extra"/,
    );
  });

  test("rejects malformed search budgets", () => {
    assert.throws(
      () => verify(VALID, { budget: { maxFailureSets: -3 } }),
      /options\.budget\.maxFailureSets must be non-negative/,
    );
    assert.throws(
      () => verify(VALID, { budget: { maxCandidateChecks: 1.5 } }),
      /options\.budget\.maxCandidateChecks must be a finite integer/,
    );
    assert.throws(
      () => verify(VALID, { budget: { wrong: 1 } as never }),
      /options\.budget has unknown field "wrong"/,
    );
  });
});
