/**
 * Witness quality and completeness.
 *
 * - Witnesses must be minimal: dropping any single failed replica/domain from
 *   the reported availability witness must restore the missing capability.
 * - Every reported intersection witness must violate the property when
 *   rechecked from first principles.
 * - Maximal enumeration must cover all legal failures: the differential suite
 *   already covers this, and here we re-verify by rechecking a maximal-based
 *   "holds" verdict against the exhaustive legal enumeration on small worlds.
 */

import assert from "assert/strict";
import { describe, test } from "node:test";

import { verify } from "../src/index.ts";
import { capability } from "../src/quorum.ts";
import { describeFailure, minimizeFailure } from "../src/failures.ts";
import { createVerifier } from "../src/index.ts";
import type { WorldSpec } from "../src/types.ts";
import { buildWorld, makeRng, randomWorld } from "./fixtures.ts";
import { legalFailures, qualifies } from "./oracle.ts";

describe("availability witness minimality", () => {
  test("dropping any failed domain from the witness restores the capability", () => {
    const spec = buildWorld({
      replicas: [
        { domain: "A", count: 3 },
        { domain: "B", count: 1 },
      ],
      readPolicy: { minWeight: 2, minDomains: 2 },
      writePolicy: { minWeight: 2, minDomains: 2 },
      maxDomains: 1,
      maxOtherReplicas: 2,
    });
    const report = verify(spec);
    assert.equal(report.availability.status, "violated");
    const detail = report.availability.detail;
    assert.equal(detail.kind, "missing");
    if (detail.kind !== "missing") return;
    const world = createVerifier(spec).world;
    const stillMissing = detail.missing;
    // The reported failure must be inclusion-minimal for the same capability set.
    for (const domain of detail.failureSet.failedDomains) {
      const without = { ...detail.failureSet, failedDomains: detail.failureSet.failedDomains.filter((d) => d !== domain) };
      const survivors = describeFailure(world, without).survivors;
      const readOk = capability(world, "read", survivors).qualified;
      const writeOk = capability(world, "write", survivors).qualified;
      assert.ok(readOk && writeOk, `removing domain ${domain} must restore full availability`);
    }
    for (const replica of detail.failureSet.otherFailedReplicas) {
      const without = { ...detail.failureSet, otherFailedReplicas: detail.failureSet.otherFailedReplicas.filter((r) => r !== replica) };
      const survivors = describeFailure(world, without).survivors;
      const readOk = capability(world, "read", survivors).qualified;
      const writeOk = capability(world, "write", survivors).qualified;
      assert.ok(readOk && writeOk, `removing replica ${replica} must restore full availability`);
    }
    void stillMissing;
  });
});

describe("maximal enumeration completeness vs. exhaustive legal failures", () => {
  test("randomized: a maximal-based holds verdict agrees with checking every legal failure", () => {
    for (let seed = 0x1000; seed < 0x1000 + 200; seed += 1) {
      const rng = makeRng(seed);
      const spec = randomWorld(rng, { maxReplicas: 5, maxDomains: 3, maxWeight: 2, maxThreshold: 4 });
      const report = verify(spec);
      // Recheck holds against the full legal-failure enumeration.
      if (report.availability.status === "holds") {
        for (const { survivors } of legalFailures(spec)) {
          assert.ok(
            qualifies(survivors, spec.readWeights, spec.faultDomains, spec.readPolicy),
            `seed=${seed}: a legal failure loses read availability though the verifier said holds`,
          );
          assert.ok(
            qualifies(survivors, spec.writeWeights, spec.faultDomains, spec.writePolicy),
            `seed=${seed}: a legal failure loses write availability though the verifier said holds`,
          );
        }
      }
    }
  });
});

describe("intersection witness recomputability", () => {
  test("every random counterexample recomputes from the printed sets", () => {
    for (let seed = 0x2000; seed < 0x2000 + 200; seed += 1) {
      const rng = makeRng(seed);
      const spec: WorldSpec = randomWorld(rng, {
        maxReplicas: 5,
        maxDomains: 3,
        maxWeight: 2,
        maxThreshold: 4,
      });
      const report = verify(spec);
      if (report.intersection.status !== "violated") continue;
      const detail = report.intersection.detail;
      assert.equal(detail.kind, "violated");
      if (detail.kind !== "violated") continue;
      // Failed replicas recomputed from domains + extras.
      const failed = new Set<string>();
      for (const domain of detail.failureSet.failedDomains) {
        for (const replica of spec.replicas) if (spec.faultDomains[replica] === domain) failed.add(replica);
      }
      for (const replica of detail.failureSet.otherFailedReplicas) failed.add(replica);
      assert.deepEqual(detail.failedReplicas, [...failed].sort());
      // Qualification of both reported quorums.
      assert.ok(qualifies(detail.readQuorum.replicas, spec.readWeights, spec.faultDomains, spec.readPolicy));
      assert.ok(qualifies(detail.writeQuorum.replicas, spec.writeWeights, spec.faultDomains, spec.writePolicy));
      // Intersection is exactly all shared replicas, and all of them failed.
      const shared = detail.readQuorum.replicas.filter((r) => detail.writeQuorum.replicas.includes(r));
      assert.deepEqual(detail.intersectionReplicas, shared);
      for (const replica of detail.intersectionReplicas) assert.ok(failed.has(replica));
    }
  });
});
