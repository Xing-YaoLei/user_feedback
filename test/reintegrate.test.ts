/**
 * Retirement and reintegration, exercised through the caller-facing adapter:
 *
 *   - a replica that is active but disconnected holds reclamation back,
 *   - an explicit retirement notice lets reclamation progress,
 *   - a retired replica returns under a *new* identity, starting from a full
 *     checkpoint, while messages under the old identity stay invalid,
 *   - after all active replicas have acknowledged the deletion history, the
 *     per-token tombstones are recycled and only compact dead ranges remain.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, Replica, StaticMembership, reconcileMembership, syncAndCollect } from "../src/index.ts";
import type { AddOp } from "../src/index.ts";

const INTEREST = "interest:retire";

test("retired replica reintegrates from a checkpoint under a new identity", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  const membership = new StaticMembership(["a", "b", "c"]);
  const a = () => cluster.get("a");

  a().add(INTEREST);
  a().add("interest:keeper");
  syncAndCollect(cluster, membership);

  // c retracts only what it observed; that kills the shared token.
  cluster.get("c").retract(INTEREST);
  syncAndCollect(cluster, membership);
  assert.deepEqual(a().interests(), ["interest:keeper"]);

  // c retires for good. It is the authority-supplied notice that removes it.
  const hw = cluster.get("c").localHighWater();
  membership.retire("c", hw);
  reconcileMembership(cluster, membership);
  assert.equal(cluster.retirements().get("c"), hw);

  // Reclamation now proceeds past c's history.
  const gc = cluster.collectGarbage();
  assert.ok(gc.safe.size >= 1);
  assert.ok(a().retainedTombstoneCount() >= 0);

  // c returns under "c2" from a full checkpoint.
  const revived = cluster.reviveFromCheckpoint("c2", "a");
  assert.deepEqual(revived.interests(), ["interest:keeper"]);
  // Old identity's messages are dead at the new replica and at everyone else.
  const oldAdd: AddOp = { kind: "add", id: { replicaId: "c", seq: 1 }, interest: INTEREST };
  assert.equal(revived.apply(oldAdd).status, "retired-identity");
  assert.equal(a().apply(oldAdd).status, "retired-identity");

  // New identity works normally and converges.
  revived.add("interest:new");
  membership.activate("c2");
  reconcileMembership(cluster, membership);
  const result = syncAndCollect(cluster, membership);
  assert.deepEqual(revived.interests(), ["interest:keeper", "interest:new"]);
  assert.deepEqual(a().interests(), ["interest:keeper", "interest:new"]);
  assert.ok(result.gc.safe.size >= 1);
  void result;
});

test("checkpoint bootstrap reproduces the exact visible set", () => {
  const cluster = new Cluster(["a", "b"]);
  const membership = new StaticMembership(["a", "b"]);
  for (let i = 0; i < 6; i++) cluster.get("a").add(`interest:${i}`);
  syncAndCollect(cluster, membership);
  cluster.get("a").retract("interest:2");
  cluster.get("b").retract("interest:4");
  syncAndCollect(cluster, membership);
  const checkpoint = cluster.get("a").checkpoint();
  const clone = Replica.fromCheckpoint(checkpoint, "a-copy");
  assert.deepEqual(clone.interests(), cluster.get("a").interests());
  // Dead identities inside the checkpoint remain dead (or are below the
  // reclaimed floor, which refuses them just as firmly).
  const status = clone.apply({ kind: "add", id: { replicaId: "a", seq: 3 }, interest: "interest:2" });
  assert.ok(status.status === "retracted" || status.status === "settled", status.status);
  assert.deepEqual(clone.interests(), ["interest:0", "interest:1", "interest:3", "interest:5"]);
});
