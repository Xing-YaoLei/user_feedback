/**
 * Safe-point invariant: after any sequence of actions, no active replica may
 * ever be left unable to catch up because history it needs was reclaimed.
 * If a replica falls behind a reclaimed floor, a plain increment cannot fix it
 * and `needsCheckpoint` must say so.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, Replica, StaticMembership, reconcileMembership, syncAndCollect } from "../src/index.ts";
import { rng } from "./helpers.ts";
import type { Op, OpId, ReplicaId } from "../src/index.ts";

const INTEREST = "interest:safe";
const IDS: ReplicaId[] = ["eu", "us", "apac", "sa"];

function key(id: OpId): string {
  return `${id.replicaId}#${id.seq}`;
}

for (const seed of [1, 2, 3, 4, 5]) {
  test(`reclamation never strands an active replica (seed ${seed})`, () => {
    const cluster = new Cluster(IDS);
    const membership = new StaticMembership([...IDS]);
    const rand = rng(seed * 11);
    const emitted: Op[] = [];

    for (let step = 0; step < 30; step++) {
      // Local activity on a random replica.
      const actor = IDS[Math.floor(rand() * IDS.length)];
      const r = cluster.get(actor);
      if (rand() < 0.7) emitted.push(r.add(`${INTEREST}:${step % 4}`));
      else emitted.push(r.retract(`${INTEREST}:${step % 4}`));

      // Sometimes sync a subset; sometimes collect.
      if (rand() < 0.35) {
        const target = IDS[Math.floor(rand() * IDS.length)];
        if (target !== actor) cluster.exchange(actor, target, 2);
      }
      reconcileMembership(cluster, membership);
      if (rand() < 0.4) {
        const gc = cluster.collectGarbage();
        // The core invariant: no active pair is stranded.
        assert.deepEqual(cluster.unsuppliableHistory(), []);
        void gc;
      }
    }

    // Final full sync then collect: still safe.
    syncAndCollect(cluster, membership);
    assert.deepEqual(cluster.unsuppliableHistory(), []);

    // Independent model over the emitted stream.
    const adds = new Set<string>();
    const interestOf = new Map<string, string>();
    const dead = new Set<string>();
    for (const op of emitted) {
      if (op.kind === "add") {
        adds.add(key(op.id));
        interestOf.set(key(op.id), op.interest);
      } else {
        for (const t of op.targets) dead.add(key(t));
      }
    }
    const visible = new Set<string>();
    for (const k of adds) if (!dead.has(k)) visible.add(interestOf.get(k)!);
    const expected = [...visible].sort();
    for (const id of IDS) {
      assert.deepEqual(cluster.get(id).interests(), expected, `${id} vs model`);
    }
  });
}

test("a replica that returns behind the floor needs a checkpoint", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  // Keep c off the active roster for now by retiring it.
  cluster.get("a").add(INTEREST);
  cluster.exchange("a", "b");
  cluster.get("a").retract(INTEREST);
  cluster.exchange("a", "b");
  // c is active but never synced; retire it so the floor can rise.
  const cSummary = cluster.get("c").summary();
  cluster.retire("c");
  cluster.collectGarbage();
  // Now bring c back and ask whether an increment suffices.
  const aSummary = cluster.get("a").summary();
  // Simulate c rejoining fresh with only its old (empty) summary.
  cluster.register("c");
  assert.equal(cluster.needsCheckpoint("a", "c"), true, "c is behind the floor");
  void cSummary;
  // A checkpoint, by contrast, carries materialized content.
  const checkpoint = cluster.get("a").checkpoint();
  const c2 = Replica.fromCheckpoint(checkpoint, "c2");
  assert.deepEqual(c2.interests(), []);
  assert.deepEqual(cluster.get("a").interests(), []);
});
