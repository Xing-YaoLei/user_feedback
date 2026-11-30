/**
 * Crash recovery: a replica is torn down and rebuilt from a checkpoint.
 *
 * Two flavours are covered:
 *   - same identity restart (crash + reload): the sequence counter must not
 *     reuse numbers it already published,
 *   - new-identity restart (retire + rejoin): old messages stay invalid.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, Replica, converged } from "../src/index.ts";
import type { AddOp } from "../src/index.ts";

const INTEREST = "interest:topic";

test("crash restart from checkpoint at the same identity is seamless", () => {
  const cluster = new Cluster(["a", "b"]);
  cluster.get("a").add("interest:one");
  cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract("interest:one");
  cluster.exchange("a", "b");

  const checkpoint = cluster.get("a").checkpoint();
  const restarted = Replica.fromCheckpoint(checkpoint, "a");
  assert.deepEqual(restarted.interests(), [INTEREST]);
  assert.equal(restarted.localHighWater(), cluster.get("a").localHighWater());

  // A new local add after restart must not collide with any published seq.
  const beforeSeq = cluster.get("a").localHighWater();
  const next = restarted.add(INTEREST);
  assert.equal(next.id.seq, beforeSeq + 1, "sequence counter preserved across crash");

  // The restarted replica can exchange with b and they converge.
  const fresh = new Cluster(["a", "b"]);
  fresh.attach(restarted);
  const bRestored = Replica.fromCheckpoint(cluster.get("b").checkpoint(), "b");
  fresh.attach(bRestored);
  fresh.exchange("a", "b");
  assert.ok(converged(["a", "b"], fresh));
  assert.ok(fresh.get("a").has(INTEREST));
  assert.ok(!fresh.get("a").has("interest:one"));
});

test("crash restart re-applying pre-crash ops is idempotent", () => {
  const cluster = new Cluster(["a", "b"]);
  const op1 = cluster.get("a").add(INTEREST);
  const op2 = cluster.get("a").add("interest:two");
  const checkpoint = cluster.get("a").checkpoint();
  const restarted = Replica.fromCheckpoint(checkpoint, "a");
  assert.equal(restarted.apply(op1).status, "duplicate");
  assert.equal(restarted.apply(op2).status, "duplicate");
  assert.deepEqual(restarted.interests(), [INTEREST, "interest:two"]);
});

test("new identity after crash keeps the old identity's messages invalid", () => {
  const cluster = new Cluster(["a", "b"]);
  const op = cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("b").retract(INTEREST);
  cluster.exchange("a", "b");
  // a is declared gone for good; b learns the retirement notice.
  cluster.retire("a");
  const checkpoint = cluster.get("b").checkpoint();
  const revived = Replica.fromCheckpoint(checkpoint, "a2");
  // Old identity's add must not be incorporated by a2.
  assert.equal(revived.apply(op).status, "retired-identity");
  assert.deepEqual(revived.interests(), []);
  // a2 may add independently.
  const fresh: AddOp = revived.add("interest:fresh");
  assert.equal(fresh.id.replicaId, "a2");
  assert.deepEqual(revived.interests(), ["interest:fresh"]);
});
