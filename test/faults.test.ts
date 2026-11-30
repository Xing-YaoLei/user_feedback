/**
 * Adversarial delivery: messages may be dropped, reordered and duplicated.
 * A reliable eventual retry still has to converge every active replica to the
 * same visible set, and hole reports must be exact throughout.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster } from "../src/index.ts";
import type { Op, ReplicaId } from "../src/index.ts";
import { assertConverged, deliverFaulty, rng, shuffle, syncAll } from "./helpers.ts";

const INTERESTS = [
  "interest:news",
  "interest:sports",
  "interest:finance",
  "interest:weather",
];

/** Build a deterministic multi-replica op stream. */
function buildOps(seed: number, ids: readonly ReplicaId[]): Op[] {
  const cluster = new Cluster(ids);
  const rand = rng(seed);
  const ops: Op[] = [];
  for (let round = 0; round < 6; round++) {
    for (const id of ids) {
      const r = cluster.get(id);
      const interest = INTERESTS[Math.floor(rand() * INTERESTS.length)];
      if (rand() < 0.6) ops.push(r.add(interest));
      else ops.push(r.retract(interest));
    }
    // Partial exchange so retractions race with unobserved adds.
    for (const a of ids) {
      for (const b of ids) {
        if (a !== b && rand() < 0.35) cluster.exchange(a, b, 1);
      }
    }
  }
  return ops;
}

for (const seed of [1, 2, 3, 17, 42, 101]) {
  test(`faulty delivery converges (seed ${seed})`, () => {
    const ids: ReplicaId[] = ["n1", "n2", "n3", "n4"];
    const ops = buildOps(seed, ids);
    const rand = rng(seed * 31 + 5);

    // Reference: every op applied once to every replica (own ops included,
    // which is equivalent to having generated them locally).
    const reference = new Cluster(ids);
    for (const id of ids) reference.get(id).importIncrement(ops);
    const target = reference.get(ids[0]).interests();

    // Each replica receives the full stream plus its own ops with faults.
    const faulty = new Cluster(ids);
    for (const id of ids) {
      deliverFaulty(faulty, id, ops, rng(seed * 7 + ids.indexOf(id)));
    }
    assertConverged(faulty, ids);
    assert.deepEqual(faulty.get(ids[0]).interests(), target, "faulty == clean");

    // No replica claims to be missing anything after full delivery.
    for (const id of ids) {
      assert.equal(faulty.missingOf(id).size, 0, `${id} must be complete`);
    }
  });
}

test("holes are exact while some messages are still missing", () => {
  const cluster = new Cluster(["a", "b"]);
  const ops: Op[] = [];
  for (let i = 0; i < 6; i++) ops.push(cluster.get("a").add(`interest:${i}`));

  // Deliver only sequences 1, 2, 5 to b: it should report holes for 3,4,6.
  cluster.get("b").importIncrement([ops[0], ops[1], ops[4]]);
  const missing = cluster.get("b").missing().get("a")!;
  assert.deepEqual(missing, [{ from: 3, to: 4 }]);
  assert.equal(cluster.get("b").sourceSummary("a")!.contiguousThrough, 2);
  assert.deepEqual(cluster.get("b").sourceSummary("a")!.holes, [{ from: 5, to: 5 }]);

  // Deliver the rest out of order; holes collapse and converge.
  cluster.get("b").importIncrement([ops[5], ops[3], ops[2]]);
  assert.equal(cluster.missingOf("b").size, 0);
  assert.deepEqual(cluster.get("b").interests(), cluster.get("a").interests());
});

test("dropping a whole range then delivering later converges", () => {
  const cluster = new Cluster(["a", "b"]);
  const INTEREST = "interest:x";
  const sent: Op[] = [];
  sent.push(cluster.get("a").add(INTEREST));
  cluster.exchange("a", "b");
  sent.push(cluster.get("a").retract(INTEREST));
  // Drop the retraction entirely for now.
  // B still shows the interest.
  assert.deepEqual(cluster.get("b").interests(), [INTEREST]);
  // Later, on a retry, deliver the retraction plus a duplicate add.
  cluster.get("b").apply(sent[1]);
  cluster.get("b").apply(sent[0]);
  assert.deepEqual(cluster.get("b").interests(), []);
  cluster.exchange("b", "a");
  assert.deepEqual(cluster.get("a").interests(), []);
});

test("randomized reordering of the same batch yields identical results", () => {
  const ids = ["x", "y", "z"];
  const ops = buildOps(555, ids);
  const results: string[][] = [];
  for (const permSeed of [1, 2, 3, 4, 5]) {
    const cluster = new Cluster(ids);
    for (const id of ids) cluster.get(id).importIncrement(shuffle(ops, rng(permSeed)));
    results.push(cluster.get("x").interests());
  }
  for (const r of results) assert.deepEqual(r, results[0]);
});

test("stable convergence under alternating partitions", () => {
  const ids = ["p1", "p2", "p3"];
  const cluster = new Cluster(ids);
  const rand = rng(808);
  // Two partitions with local activity, then heal, repeated.
  for (let epoch = 0; epoch < 5; epoch++) {
    for (const id of ids) {
      const op = rand() < 0.5 ? "add" : "retract";
      const interest = INTERESTS[Math.floor(rand() * INTERESTS.length)];
      cluster[op === "add" ? "get" : "get"](id);
      if (op === "add") cluster.get(id).add(interest);
      else cluster.get(id).retract(interest);
    }
    cluster.exchange("p1", "p2", 2);
    cluster.exchange("p2", "p3", 2);
    cluster.exchange("p1", "p3", 2);
    syncAll(cluster, ids, 2);
    assertConverged(cluster, ids);
  }
});
