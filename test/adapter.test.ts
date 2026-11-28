/**
 * The caller-side adapter: authoritative active roster plus explicit
 * retirement notices. Reclamation progress must follow exactly that roster,
 * so a replica that is active but disconnected still blocks forgetting.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, StaticMembership, planSync, reconcileMembership, syncAndCollect } from "../src/index.ts";
import type { Op, ReplicaId } from "../src/index.ts";

const INTEREST = "interest:adapter";

test("planSync only exchanges increments that are actually needed", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  cluster.get("a").add(INTEREST);
  cluster.get("a").add("interest:second");
  cluster.exchange("a", "b");
  const membership = new StaticMembership(["a", "b", "c"]);
  const plan = planSync(cluster, membership);
  // a -> c needs 2 ops, b -> c needs 2 ops, nothing else.
  const byPair = plan.map((d) => `${d.from}->${d.to}:${d.ops.length}`);
  assert.ok(byPair.includes("a->c:2"), byPair.join(" "));
  assert.ok(byPair.includes("b->c:2"), byPair.join(" "));
  assert.ok(!byPair.some((p) => p.startsWith("a->b")), "a and b are settled");
});

test("syncAndCollect converges and uses the active roster only", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  const membership = new StaticMembership(["a", "b", "c"]);
  cluster.get("a").add(INTEREST);
  reconcileMembership(cluster, membership);
  const result = syncAndCollect(cluster, membership);
  assert.ok(result.rounds >= 1);
  assert.deepEqual(cluster.get("c").interests(), [INTEREST]);
  assert.deepEqual(cluster.get("b").interests(), [INTEREST]);
  assert.ok(result.gc.safe.size >= 1);
});

test("active-but-disconnected member blocks reclamation via adapter", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  const membership = new StaticMembership(["a", "b", "c"]);
  cluster.get("a").add(INTEREST);
  cluster.get("a").retract(INTEREST);
  // b and c both receive it, so first sync settles.
  syncAndCollect(cluster, membership);
  // Now a mutates while c is still active but has not been synced.
  cluster.get("a").add(INTEREST);
  const gc = cluster.collectGarbage();
  const safeA = gc.safe.get("a") ?? 0;
  assert.ok(safeA <= 2, "c's lag holds a's history at 2");
  // c catches up; the boundary can advance.
  syncAndCollect(cluster, membership);
  assert.deepEqual(cluster.get("c").interests(), [INTEREST]);
});

test("explicit retirement lets the boundary pass a dead member", () => {
  const cluster = new Cluster(["a", "b", "c"]);
  const membership = new StaticMembership(["a", "b", "c"]);
  cluster.get("a").add(INTEREST);
  cluster.get("a").retract(INTEREST);
  // Only b receives a's history; c never does.
  cluster.exchange("a", "b");
  const before = cluster.collectGarbage();
  assert.equal(before.safe.get("a") ?? 0, 0, "c holds it back");
  // The caller now retires c explicitly with its final high-water (0 op).
  const hw = cluster.get("c").localHighWater();
  membership.retire("c", hw);
  reconcileMembership(cluster, membership);
  const after = cluster.collectGarbage();
  assert.ok((after.safe.get("a") ?? 0) >= 1, "reclamation may now advance");
});

test("reconcileMembership never re-activates a retired identity", () => {
  const cluster = new Cluster(["a", "b"]);
  const membership = new StaticMembership(["a", "b"]);
  cluster.get("a").add(INTEREST);
  cluster.retire("a");
  // A stale roster still lists a: reconcile must not resurrect it.
  membership.retire("a", cluster.retirements().get("a") ?? 0);
  reconcileMembership(cluster, membership);
  assert.ok(!cluster.isActive("a"));
});

test("adapter retirements propagate to replicas that never saw the identity", () => {
  const cluster = new Cluster(["x"]);
  const membership = new StaticMembership(["x"]);
  membership.retire("ghost", 5);
  reconcileMembership(cluster, membership);
  const staleOp: Op = {
    kind: "add",
    id: { replicaId: "ghost", seq: 3 },
    interest: INTEREST,
  };
  assert.equal(cluster.get("x").apply(staleOp).status, "retired-identity");
  assert.deepEqual(cluster.get("x").interests(), []);
});

test("SyncPlan op counts match summaries exactly", () => {
  const cluster = new Cluster(["a", "b"]);
  const membership = new StaticMembership(["a", "b"]);
  const ops: Op[] = [];
  for (let i = 0; i < 4; i++) ops.push(cluster.get("a").add(`interest:${i}`));
  // b gets 1,2,4 by hand.
  cluster.get("b").importIncrement([ops[0], ops[1], ops[3]]);
  const plan = planSync(cluster, membership);
  const aToB = plan.find((d) => d.from === "a" && d.to === "b")!;
  assert.deepEqual(aToB.ops.map((op) => op.id.seq), [3]);
  const ids: ReplicaId[] = ["a", "b"];
  void ids;
});
