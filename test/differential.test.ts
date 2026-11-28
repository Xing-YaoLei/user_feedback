/**
 * Differential tests: verifier vs. independent brute-force oracle.
 *
 * The oracle enumerates every legal failure set (including non-maximal ones)
 * and every replica subset as a candidate quorum. This is what makes the
 * maximal-failure reduction and the partition search trustworthy: any
 * disagreement on a random small world is a real bug.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { verify } from "../src/index.ts";
import { oracle } from "./oracle.ts";
import { makeRng, randomWorld } from "./fixtures.ts";
import type { RandomWorldConstraints } from "./fixtures.ts";

const CONSTRAINTS: RandomWorldConstraints = {
  maxReplicas: 6,
  maxDomains: 3,
  maxWeight: 2,
  maxThreshold: 5,
};

function assertAgrees(spec: Parameters<typeof verify>[0], label: string): void {
  const report = verify(spec);
  const expected = oracle(spec);

  assert.equal(
    report.intersection.status === "holds",
    expected.intersectionHolds,
    `${label}: intersection verdict disagrees with oracle ` +
      `(verifier=${report.intersection.status}, oracle=${expected.intersectionHolds})`,
  );
  assert.equal(
    report.availability.status === "holds",
    expected.availabilityHolds,
    `${label}: availability verdict disagrees with oracle ` +
      `(verifier=${report.availability.status}, oracle=${expected.availabilityHolds})`,
  );

  // A violated verdict must ship a witness we can recompute from the world.
  if (report.intersection.status === "violated") {
    const detail = report.intersection.detail;
    assert.equal(detail.kind, "violated");
    if (detail.kind === "violated") {
      assert.deepEqual(
        detail.survivorsInIntersection,
        [],
        `${label}: verifier intersection witness has a surviving common replica`,
      );
      const failedSet = new Set(detail.failedReplicas);
      for (const replica of detail.intersectionReplicas) {
        assert.ok(
          failedSet.has(replica),
          `${label}: intersection replica ${replica} is not in the reported failure set`,
        );
      }
      // Recheck qualification straight from the spec.
      assert.ok(
        qualifiesFromSpec(spec, detail.readQuorum.replicas, "read"),
        `${label}: reported read quorum does not qualify`,
      );
      assert.ok(
        qualifiesFromSpec(spec, detail.writeQuorum.replicas, "write"),
        `${label}: reported write quorum does not qualify`,
      );
    }
  }

  if (report.availability.status === "violated") {
    const detail = report.availability.detail;
    assert.equal(detail.kind, "missing");
    if (detail.kind === "missing") {
      // Survivors under the reported failure must genuinely fail to qualify.
      const readQualified = qualifiesFromSpec(spec, detail.survivors, "read");
      const writeQualified = qualifiesFromSpec(spec, detail.survivors, "write");
      assert.ok(!readQualified || !writeQualified, `${label}: reported availability failure is not real`);
      assert.equal(detail.read.qualified, readQualified, `${label}: read capability mismatch`);
      assert.equal(detail.write.qualified, writeQualified, `${label}: write capability mismatch`);
      assert.ok(isLegal(spec, detail.failureSet), `${label}: reported failure set is not legal`);
    }
  }
}

function qualifiesFromSpec(
  spec: Parameters<typeof verify>[0],
  set: readonly string[],
  kind: "read" | "write",
): boolean {
  const weights = kind === "read" ? spec.readWeights : spec.writeWeights;
  const policy = kind === "read" ? spec.readPolicy : spec.writePolicy;
  let weight = 0;
  const domains = new Set<string>();
  for (const replica of set) {
    weight += weights[replica];
    domains.add(spec.faultDomains[replica]);
  }
  return weight >= policy.minWeight && domains.size >= policy.minDomains;
}

function isLegal(spec: Parameters<typeof verify>[0], failure: { failedDomains: string[]; otherFailedReplicas: string[] }): boolean {
  if (failure.failedDomains.length > spec.faultBudget.maxDomains) return false;
  if (failure.otherFailedReplicas.length > spec.faultBudget.maxOtherReplicas) return false;
  const domains = new Set(failure.failedDomains);
  for (const replica of failure.otherFailedReplicas) {
    if (!(replica in spec.faultDomains)) return false;
    if (domains.has(spec.faultDomains[replica])) return false;
  }
  return true;
}

test("randomized differential check against the brute-force oracle", () => {
  const baseSeed = 0x5eed;
  for (let seed = baseSeed; seed < baseSeed + 400; seed += 1) {
    const rng = makeRng(seed);
    const spec = randomWorld(rng, CONSTRAINTS);
    assertAgrees(spec, `seed=${seed}`);
  }
});

test("differential check over denser worlds", () => {
  const baseSeed = 0xc0ffee;
  for (let seed = baseSeed; seed < baseSeed + 150; seed += 1) {
    const rng = makeRng(seed);
    const spec = randomWorld(rng, {
      maxReplicas: 7,
      maxDomains: 3,
      maxWeight: 3,
      maxThreshold: 8,
    });
    assertAgrees(spec, `seed=${seed}`);
  }
});

test("differential check specifically stresses weight-heavy read/write asymmetry", () => {
  // Read and write weights differ per replica here, which exercises the
  // write-complement pruning in the intersection search.
  for (let seed = 0xabcd; seed < 0xabcd + 250; seed += 1) {
    const rng = makeRng(seed);
    const spec = randomWorld(rng, {
      maxReplicas: 7,
      maxDomains: 3,
      maxWeight: 4,
      maxThreshold: 9,
    });
    assertAgrees(spec, `asym seed=${seed}`);
  }
});
