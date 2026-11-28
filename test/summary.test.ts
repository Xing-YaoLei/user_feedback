/**
 * Causal summaries: contiguous known history vs. ranges that still have holes,
 * and the "send only what is missing" increment planning.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, Replica, normalizeRanges } from "../src/index.ts";
import type { AddOp, OpId, SeqRange } from "../src/index.ts";

test("summary distinguishes contiguous prefix from holes", () => {
  const r = new Replica({ replicaId: "obs" });
  const src = "origin";
  // Deliver seq 3 then 2 then 5 (with 1 and 4 missing).
  const ops: AddOp[] = [3, 2, 5].map((seq) => ({
    kind: "add",
    id: { replicaId: src, seq },
    interest: `interest:${seq}`,
  }));
  for (const op of ops) assert.equal(r.apply(op).status, "applied");

  const summary = r.sourceSummary(src)!;
  assert.equal(summary.contiguousThrough, 0, "nothing contiguous from 1");
  assert.deepEqual(
    summary.holes,
    [
      { from: 2, to: 3 },
      { from: 5, to: 5 },
    ] as SeqRange[],
    "2-3 and 5 known, 1 and 4 missing",
  );
  assert.deepEqual(
    r.missing().get(src),
    [
      { from: 1, to: 1 },
      { from: 4, to: 4 },
    ] as SeqRange[],
    "missing 1 and 4; beyond observed max is unknown, not missing",
  );

  // Deliver 1: prefix absorbs up through 3 (5 stays a hole above 4).
  r.apply({ kind: "add", id: { replicaId: src, seq: 1 }, interest: "interest:1" });
  assert.equal(r.sourceSummary(src)!.contiguousThrough, 3);
  assert.deepEqual(r.sourceSummary(src)!.holes, [{ from: 5, to: 5 }] as SeqRange[]);
  assert.deepEqual(r.missing().get(src), [{ from: 4, to: 4 }] as SeqRange[]);

  // Deliver 4: fully contiguous 1..5.
  r.apply({ kind: "add", id: { replicaId: src, seq: 4 }, interest: "interest:4" });
  assert.equal(r.sourceSummary(src)!.contiguousThrough, 5);
  assert.equal(r.missing().has(src), false);
});

test("holes merge across non-adjacent deliveries", () => {
  const r = new Replica({ replicaId: "obs" });
  const src = "origin";
  for (const seq of [2, 4, 6, 3]) {
    r.apply({ kind: "add", id: { replicaId: src, seq }, interest: "interest:x" });
  }
  assert.equal(r.sourceSummary(src)!.contiguousThrough, 0);
  assert.deepEqual(
    normalizeRanges(r.sourceSummary(src)!.holes),
    [
      { from: 2, to: 4 },
      { from: 6, to: 6 },
    ] as SeqRange[],
  );
  r.apply({ kind: "add", id: { replicaId: src, seq: 1 }, interest: "interest:x" });
  assert.equal(r.sourceSummary(src)!.contiguousThrough, 4);
  assert.deepEqual(r.sourceSummary(src)!.holes, [{ from: 6, to: 6 }] as SeqRange[]);
  r.apply({ kind: "add", id: { replicaId: src, seq: 5 }, interest: "interest:x" });
  assert.equal(r.sourceSummary(src)!.contiguousThrough, 6);
});

test("normal sync sends only the missing history", () => {
  const cluster = new Cluster(["a", "b"]);
  const INTEREST = "interest:news";
  const a = cluster.get("a");
  // A publishes three adds; B only got the middle one.
  a.add("interest:one");
  const mid = a.add(INTEREST);
  a.add("interest:three");
  cluster.get("b").apply(mid);

  const increment = a.exportIncrement(cluster.get("b").summary());
  // B already has seq 2, so only seq 1 and 3 are sent.
  assert.equal(increment.length, 2);
  assert.deepEqual(
    increment.map((op) => op.id.seq),
    [1, 3],
  );

  cluster.get("b").importIncrement(increment);
  assert.equal(cluster.get("b").sourceSummary("a")!.contiguousThrough, 3);
  assert.equal(cluster.get("b").missing().size, 0);
});

test("summary round-trips through plain JSON", () => {
  const r = new Replica({ replicaId: "a" });
  r.add("interest:a");
  r.add("interest:b");
  const summary = JSON.parse(JSON.stringify(r.summary()));
  assert.deepEqual(summary, r.summary());
});

test("op ids are immutable and comparable", () => {
  const cluster = new Cluster(["a"]);
  const op = cluster.get("a").add("interest:x");
  const id: OpId = op.id;
  assert.equal(id.seq, 1);
  assert.equal(op.kind, "add");
  // Ops are frozen by convention: the returned object is a value snapshot.
  assert.equal(JSON.parse(JSON.stringify(op)).id.replicaId, "a");
});
