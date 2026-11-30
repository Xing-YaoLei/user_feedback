/**
 * Edge cases around learning about an add's existence only via a retraction,
 * and around tombstones originating from an identity that then retires.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, Replica } from "../src/index.ts";

const INTEREST = "interest:edge";

test("a retraction of an unseen add closes the hole it implies", () => {
  const r = new Replica({ replicaId: "obs" });
  const origin = "src";
  const target = { replicaId: origin, seq: 2 };
  // Obs learns src#2 exists (and is dead) only because src retracted it.
  const retract = {
    kind: "retract" as const,
    id: { replicaId: origin, seq: 3 },
    targets: [target],
  };
  r.apply(retract);
  // The causal summary must not leave an unfillable hole at 2; sequence 1 is
  // still genuinely unknown (nothing was ever observed about it).
  assert.equal(r.sourceSummary(origin)!.contiguousThrough, 0);
  assert.deepEqual(r.sourceSummary(origin)!.holes, [{ from: 2, to: 3 }]);
  assert.deepEqual(r.missing().get(origin), [{ from: 1, to: 1 }]);
  assert.deepEqual(r.tombstoneSnapshot(), ["src#2"]);
  // The add itself, arriving late, is refused.
  assert.equal(
    r.apply({ kind: "add", id: target, interest: INTEREST }).status,
    "retracted",
  );
  assert.deepEqual(r.interests(), []);
});

test("a retraction arriving without its add still closes the causal gap", () => {
  const cluster = new Cluster(["a", "b"]);
  const add = cluster.get("a").add(INTEREST);
  const retract = cluster.get("a").retract(INTEREST);
  // The add is lost in transit; only seq 2 (the retraction) reaches b.
  cluster.get("b").apply(retract);
  assert.deepEqual(cluster.missingOf("b").size, 0, "no unfillable hole at seq 1");
  assert.equal(cluster.get("b").contiguousFor("a"), 2);
  assert.deepEqual(cluster.get("b").interests(), []);
  // The lost add arriving later is still refused, never reviving the interest.
  assert.equal(cluster.get("b").apply(add).status, "retracted");
  assert.deepEqual(cluster.get("b").interests(), []);
});

test("retiring a deleter identity does not leave dangling pending tombstones", () => {
  const cluster = new Cluster(["a", "b"]);
  const op = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  // Deliver the retraction to a; it is now pending (unfolded) there.
  cluster.exchange("a", "b");
  assert.equal(cluster.get("a").retainedTombstoneCount(), 1);
  // b retires before reclamation ever folds the tombstone.
  cluster.retire("b");
  // a's pending retraction from the dead identity is folded, not leaked.
  assert.equal(cluster.get("a").retainedTombstoneCount(), 0);
  // The target add was originated by a, so the dead range is keyed by "a".
  assert.deepEqual(cluster.get("a").deadRanges("a"), [{ from: 1, to: 1 }]);
  // Visible state remains and the late duplicate of the add is still refused.
  assert.deepEqual(cluster.get("a").interests(), []);
  assert.equal(cluster.get("a").apply(op).status, "retracted");
});

test("reclamation is monotone and never resurrects a folded tombstone", () => {
  const cluster = new Cluster(["a", "b"]);
  const add = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  cluster.exchange("a", "b");
  cluster.collectGarbage();
  // Replay the exact retraction and the add after folding; no revival.
  const retract = {
    kind: "retract" as const,
    id: { replicaId: "b", seq: 1 },
    targets: [add.id],
  };
  for (const id of ["a", "b"]) {
    cluster.get(id).apply(retract);
    cluster.get(id).apply(add);
  }
  assert.deepEqual(cluster.get("a").interests(), []);
  assert.deepEqual(cluster.get("b").interests(), []);
});
