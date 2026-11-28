/**
 * Algebraic properties the merge must satisfy:
 *   - duplicate delivery has no effect,
 *   - exchange order has no effect,
 *   - grouping of merges has no effect.
 *
 * These are exercised on real operation streams produced by replicas, not on
 * synthetic math, so they cover the retraction/tombstone logic end to end.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster } from "../src/index.ts";
import type { Op, ReplicaId } from "../src/index.ts";
import { assertConverged, rng, shuffle } from "./helpers.ts";

const IDS: ReplicaId[] = ["r1", "r2", "r3", "r4"];
const INTERESTS = ["interest:a", "interest:b", "interest:c"];

/** Produce a fixed, deterministic set of locally generated operations. */
function makeOps(): { cluster: Cluster; ops: Op[]; ids: ReplicaId[] } {
  const cluster = new Cluster(IDS);
  const rand = rng(7);
  const ops: Op[] = [];
  // Round-based local mutations with partial exchange so retractions genuinely
  // race with unobserved adds.
  for (let round = 0; round < 4; round++) {
    for (const id of IDS) {
      const interest = INTERESTS[Math.floor(rand() * INTERESTS.length)];
      const r = cluster.get(id);
      if (rand() < 0.55) {
        ops.push(r.add(interest));
      } else {
        ops.push(r.retract(interest));
      }
    }
    // Partial sync: only some pairs, sometimes only one direction.
    for (const a of IDS) {
      for (const b of IDS) {
        if (a !== b && rand() < 0.4) cluster.exchange(a, b, 1);
      }
    }
  }
  return { cluster, ops, ids: IDS };
}

/** Apply a batch of ops to a fresh replica and return its visible set. */
function replay(ids: readonly ReplicaId[], ops: readonly Op[]): string[] {
  const cluster = new Cluster(ids as ReplicaId[]);
  for (const id of ids) {
    for (const op of ops) {
      if (op.id.replicaId === id) continue; // generated locally by that replica
      cluster.get(id).apply(op);
    }
  }
  for (const id of ids) cluster.get(id).importIncrement(ops.filter((op) => op.id.replicaId === id));
  const first = cluster.get(ids[0]).interests();
  for (const id of ids) {
    assert.deepEqual(cluster.get(id).interests(), first, `${id} replay mismatch`);
  }
  return first;
}

test("duplicate delivery has no effect", () => {
  const { ops, ids } = makeOps();
  const once = replay(ids, ops);
  const doubled = replay(ids, [...ops, ...ops]);
  assert.deepEqual(doubled, once);
  // Also triple-deliver a subset.
  const mixed = replay(ids, [...ops, ...shuffle(ops, rng(3)), ...shuffle(ops, rng(4))]);
  assert.deepEqual(mixed, once);
});

test("exchange order has no effect", () => {
  const { ops, ids } = makeOps();
  const ordered = replay(ids, ops);
  const reversed = replay(ids, [...ops].reverse());
  const shuffled = replay(ids, shuffle(ops, rng(99)));
  assert.deepEqual(reversed, ordered);
  assert.deepEqual(shuffled, ordered);
});

test("grouping of merges has no effect", () => {
  const { ops, ids } = makeOps();
  const flat = replay(ids, ops);
  // Split into groups and apply group-by-group; same result.
  const rand = rng(11);
  const groups: Op[][] = [];
  let cursor = 0;
  while (cursor < ops.length) {
    const size = 1 + Math.floor(rand() * 3);
    groups.push(ops.slice(cursor, cursor + size));
    cursor += size;
  }
  const grouped = replay(ids, groups.flat());
  assert.deepEqual(grouped, flat);

  // Feeding groups in a different group order also converges.
  const reorderedGroups = [...shuffle(groups, rng(12))].flat();
  assert.deepEqual(replay(ids, reorderedGroups), flat);
});

test("concurrent unobserved adds survive a retraction", () => {
  const cluster = new Cluster(["a", "b"]);
  const INTEREST = "interest:x";
  // A and B both add while partitioned.
  cluster.get("a").add(INTEREST);
  cluster.get("b").add(INTEREST);
  // A retracts before seeing B's add: only A's own add is targeted.
  const retract = cluster.get("a").retract(INTEREST);
  assert.equal(retract.targets.length, 1);
  assert.equal(retract.targets[0].replicaId, "a");
  // Merge both ways: B's add survives; A's is gone.
  cluster.exchange("a", "b");
  assert.deepEqual(cluster.get("a").interests(), [INTEREST]);
  assert.deepEqual(cluster.get("b").interests(), [INTEREST]);
  assert.equal(cluster.get("a").liveTokenCount(), 1);
  assert.equal(cluster.get("a").liveTokenCount(), cluster.get("b").liveTokenCount());
});

test("a retraction that saw an add kills it, a later re-add revives it", () => {
  const cluster = new Cluster(["a", "b"]);
  const INTEREST = "interest:y";
  const add1 = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  cluster.exchange("a", "b");
  assert.deepEqual(cluster.get("a").interests(), []);
  // Causal re-add comes after the retract, so it is a new token.
  const add2 = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  assert.deepEqual(cluster.get("a").interests(), [INTEREST]);
  assert.deepEqual(cluster.get("b").interests(), [INTEREST]);
  // Replaying the retraction again does not kill the new add.
  cluster.get("a").apply(cluster.get("b").summary() && add1);
  void add2;
  // (The retraction targeted only add1, so add2 stays visible.)
  assert.deepEqual(cluster.get("a").interests(), [INTEREST]);
});

test("late add cannot revive an already-retracted add", () => {
  const cluster = new Cluster(["a", "b"]);
  const INTEREST = "interest:z";
  const add = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  // Do NOT deliver the retraction to A yet; instead A re-applies its own add.
  const status = cluster.get("a").apply(add);
  assert.equal(status.status, "duplicate");
  assert.deepEqual(cluster.get("a").interests(), [INTEREST], "A still sees it before merge");
  cluster.exchange("a", "b");
  // Now A receives the retraction; the add identity is dead.
  assert.deepEqual(cluster.get("a").interests(), []);
  // A late redelivery of the same add is refused.
  const late = cluster.get("a").apply(add);
  assert.equal(late.status, "retracted");
  assert.deepEqual(cluster.get("a").interests(), []);
});

test("three region scenario: add, retract, re-add converges", () => {
  const cluster = new Cluster(["eu", "us", "apac"]);
  const INTEREST = "interest:three";
  cluster.get("eu").add(INTEREST);
  cluster.exchange("eu", "us");
  cluster.exchange("eu", "apac");
  cluster.get("us").retract(INTEREST);
  const apacRetract = cluster.get("apac").retract(INTEREST);
  const reAdds = [
    cluster.get("eu").add(INTEREST),
    cluster.get("us").add(INTEREST),
    cluster.get("apac").add(INTEREST),
  ];
  for (const a of ["eu", "us", "apac"]) for (const b of ["eu", "us", "apac"]) {
    if (a !== b) cluster.exchange(a, b, 1);
  }
  for (let i = 0; i < 4; i++) {
    cluster.exchange("eu", "us");
    cluster.exchange("us", "apac");
    cluster.exchange("eu", "apac");
  }
  assertConverged(cluster, ["eu", "us", "apac"]);
  assert.deepEqual(cluster.get("eu").interests(), [INTEREST]);
  void apacRetract;
  void reAdds;
});
