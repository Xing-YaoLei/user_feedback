/**
 * Reclamation, reclamation progress and retirement:
 *   - per-token tombstones are reclaimed only once every *active* replica has
 *     acknowledged the deletion history,
 *   - an active but disconnected replica holds reclamation back,
 *   - a retired identity neither blocks reclamation nor becomes usable again,
 *   - a retired replica re-joining under a new identity from a full checkpoint
 *     starts correct, and its old identity's messages stay invalid,
 *   - stale operations arriving after reclamation are refused by the compact
 *     causal summary (dead ranges / floors).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, converged, Replica } from "../src/index.ts";
import type { AddOp, ReplicaId } from "../src/index.ts";

const REGIONS: ReplicaId[] = ["eu", "us", "apac"];
const INTEREST = "interest:carbon";

function add(seq: number, origin: ReplicaId, interest = INTEREST): AddOp {
  return { kind: "add", id: { replicaId: origin, seq }, interest };
}

test("active-but-disconnected replica blocks tombstone reclamation", () => {
  const cluster = new Cluster(REGIONS);
  for (const id of REGIONS) cluster.get(id).add(INTEREST);
  for (const a of REGIONS) for (const b of REGIONS) if (a !== b) cluster.exchange(a, b);
  // Everyone retracts; deletions propagate to eu and us only.
  for (const id of REGIONS) cluster.get(id).retract(INTEREST);
  cluster.exchange("eu", "us");

  // APAC is still active (disconnected), so its contiguous coverage is low:
  // reclamation must be held back.
  const held = cluster.collectGarbage();
  console.log("held safe:", [...held.safe.entries()]);
  const apacFloor = held.safe.get("apac") ?? 0;
  assert.ok(apacFloor <= 1, "apac's own history cannot be reclaimed");
  // Per-token tombstones for apac-origin retractions remain.
  assert.ok(
    cluster.get("eu").retainedTombstoneCount() > 0 ||
      cluster.get("us").retainedTombstoneCount() > 0,
    "tombstones still retained while apac is behind",
  );

  // APAC catches up on eu/us history; now its own deletions are acknowledged.
  cluster.exchange("eu", "apac");
  cluster.exchange("us", "apac");
  cluster.exchange("eu", "us");
  const advanced = cluster.collectGarbage();
  console.log("advanced safe:", [...advanced.safe.entries()]);
  assert.deepEqual(cluster.get("eu").interests(), []);
  assert.deepEqual(cluster.get("apac").interests(), []);
});

test("tombstones reclaimed after every active replica acknowledges", () => {
  const cluster = new Cluster(["a", "b"]);
  // A adds, then retracts; both converge.
  cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("a").retract(INTEREST);
  cluster.exchange("a", "b");
  assert.equal(cluster.get("b").retainedTombstoneCount(), 1, "one token tombstone");

  const gc = cluster.collectGarbage();
  // Now both have acknowledged a's full history, so the tombstone folds.
  for (const r of gc.results.values()) {
    assert.equal(r.foldedTombstones, 1);
  }
  assert.equal(cluster.get("b").retainedTombstoneCount(), 0);
  assert.equal(cluster.get("a").retainedTombstoneCount(), 0);
  // Visible state unchanged.
  assert.deepEqual(cluster.get("a").interests(), []);
  assert.deepEqual(cluster.get("b").interests(), []);
  // The dead identity is still remembered compactly.
  assert.deepEqual(cluster.get("b").deadRanges("a"), [{ from: 1, to: 1 }]);
});

test("late stale add after reclamation is refused by the causal summary", () => {
  const cluster = new Cluster(["a", "b"]);
  const add1 = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  cluster.exchange("a", "b");
  const gc = cluster.collectGarbage();
  assert.equal(gc.safe.get("a"), 1, "a's contiguous history is fully acknowledged");

  // Deliver the old add again: it must not resurrect. After reclamation the
  // identity falls below the retained floor, so it is refused as `settled`.
  const status = cluster.get("b").apply(add1);
  assert.ok(status.status === "settled" || status.status === "retracted", status.status);
  assert.deepEqual(cluster.get("b").interests(), []);
  // A pre-reclamation copy of the add to A is refused too.
  assert.equal(cluster.get("a").apply(add1).status, "settled");
});

test("reclamation drops retained log but keeps a rejecting floor", () => {
  const cluster = new Cluster(["a", "b"]);
  for (let i = 0; i < 5; i++) cluster.get("a").add(`interest:${i}`);
  cluster.get("a").retract("interest:0");
  cluster.exchange("a", "b");
  const before = cluster.get("b").retainedOpCount();
  assert.ok(before >= 6);
  const gc = cluster.collectGarbage();
  const after0 = cluster.get("b").retainedOpCount();
  assert.ok(after0 < before, "log shrinks after reclamation");
  assert.equal(cluster.get("b").summary().sources.find((s) => s.replicaId === "a")!.floor, 6);
  // Old op is refused as settled.
  const oldOp = add(1, "a");
  assert.equal(cluster.get("b").apply(oldOp).status, "settled");
  // Visible set still correct (only 1..4 minus 0).
  assert.deepEqual(
    cluster.get("b").interests(),
    ["interest:1", "interest:2", "interest:3", "interest:4"],
  );
});

test("retired identity does not block reclamation and stays invalid", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.exchange("a", "c");
  cluster.get("a").retract(INTEREST);
  cluster.exchange("a", "b");
  // c goes away for good, before learning of the retraction.
  const hw = cluster.retire("c");
  assert.equal(hw, 0, "c never emitted an op of its own");
  // b's own coverage is enough once c is retired; a is now off-roster too.
  const gc = cluster.collectGarbage();
  assert.ok(gc.safe.has("a"));
  // Messages from c's old identity are rejected everywhere active.
  const staleAdd = add(1, "c", INTEREST);
  assert.equal(cluster.get("a").apply(staleAdd).status, "retired-identity");
  assert.equal(cluster.get("b").apply(staleAdd).status, "retired-identity");
});

test("retired replica rejoins under a new identity from a full checkpoint", () => {
  const cluster = new Cluster(["a", "b"]);
  cluster.get("a").add(INTEREST);
  cluster.get("a").add("interest:other");
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("a").retireIdentity("b", cluster.get("b").localHighWater());

  // b retires from the cluster entirely; later "b-2" rejoins from a's checkpoint.
  const oldB = cluster.get("b");
  void oldB;
  cluster.retire("b");
  const revived = cluster.reviveFromCheckpoint("b2", "a");
  assert.deepEqual(revived.interests(), ["interest:other"]);
  // Old identity's messages are dead at the revived replica.
  const oldAdd: AddOp = { kind: "add", id: { replicaId: "b", seq: 1 }, interest: INTEREST };
  assert.equal(revived.apply(oldAdd).status, "retired-identity");
  // New identity can add and converge.
  revived.add("interest:new");
  cluster.exchange("a", "b2");
  cluster.exchange("b2", "a");
  assert.deepEqual(revived.interests(), ["interest:new", "interest:other"]);
  assert.deepEqual(cluster.get("a").interests(), ["interest:new", "interest:other"]);
  assert.ok(converged(["a", "b2"], cluster));
});

test("checkpoint carries unmerged tombstones as dead ranges", () => {
  // Oracle with a dead add identity must still reject that add even before
  // any reclamation has folded it.
  const cluster = new Cluster(["a", "b"]);
  const op = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  cluster.exchange("a", "b");
  // Deliberately skip GC: the tombstone is still per-token at b.
  assert.equal(cluster.get("b").retainedTombstoneCount(), 1);
  // A checkpoint used to bootstrap a third replica preserves the tombstone.
  const checkpoint = cluster.get("b").checkpoint();
  const c = Replica.fromCheckpoint(checkpoint, "c");
  assert.deepEqual(c.interests(), []);
  assert.equal(c.apply(op).status, "retracted");
});

test("active/disconnected replica cannot be dropped from the roster silently", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("a").retract(INTEREST);
  cluster.exchange("a", "b");
  // c never heard anything; it is active, so nothing can advance past 0 for a.
  const gc = cluster.collectGarbage();
  assert.equal(gc.safe.get("a") ?? 0, 0);
  assert.equal(cluster.get("b").retainedTombstoneCount(), 1, "still a per-token tombstone");
});
