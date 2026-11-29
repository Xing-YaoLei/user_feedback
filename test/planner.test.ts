import { test } from "node:test";
import assert from "node:assert/strict";
import { previewBatches } from "../src/planner.ts";

const svc = "svc";
const s = (id: string, open: number, close: number, generation = 1, service = svc) => ({
  id,
  service,
  generation,
  open,
  close,
});

test("A=[1,4], B=[3,6] with cap>=2 batches at tick 4, not tick 1", () => {
  const p = previewBatches([s("A", 1, 4), s("B", 3, 6)], { cap: 2, now: 1 });
  assert.equal(p.calls, 1, "one call suffices");
  assert.equal(p.batches.length, 1);
  const batch = p.batches[0]!;
  assert.equal(batch.at, 4, "common tick is A's deadline 4 (B still open)");
  assert.equal(batch.window.open, 3);
  assert.equal(batch.window.close, 4);
  assert.deepEqual(batch.members.map((m) => m.id).sort(), ["A", "B"]);
});

test("earliest deadline drives the tick; earlier-closing ready members fill first", () => {
  // A miss window [1,2], B [1,5], C [1,5], cap 2.
  const p = previewBatches([s("B", 1, 5), s("C", 1, 5), s("A", 1, 2)], { cap: 2, now: 1 });
  assert.equal(p.calls, 2);
  const first = p.batches[0]!;
  assert.equal(first.at, 2);
  assert.deepEqual(first.members.map((m) => m.id).sort(), ["A", "B"]);
  const second = p.batches[1]!;
  assert.deepEqual(second.members.map((m) => m.id), ["C"]);
  assert.equal(second.at, 5);
});

test("same deadline orders by id", () => {
  const p = previewBatches([s("z", 1, 3), s("a", 1, 3), s("m", 1, 3)], { cap: 2, now: 1 });
  assert.deepEqual(p.batches[0]!.members.map((m) => m.id), ["a", "m"]);
  assert.deepEqual(p.batches[1]!.members.map((m) => m.id), ["z"]);
});

test("missed windows are reported before any plan", () => {
  const p = previewBatches([s("old", 1, 2), s("live", 4, 9)], { cap: 2, now: 5 });
  assert.equal(p.missed.length, 1);
  assert.equal(p.missed[0]!.id, "old");
  assert.equal(p.missed[0]!.reason, "window closed before preview tick");
  assert.equal(p.calls, 1);
  assert.equal(p.batches[0]!.members[0]!.id, "live");
});

test("cancelled sessions never enter a batch", () => {
  const p = previewBatches(
    [{ ...s("c", 1, 9), cancelled: true }, s("ok", 1, 9)],
    { cap: 2, now: 1 },
  );
  assert.ok(p.missed.some((m) => m.id === "c" && m.reason === "cancelled"));
  assert.deepEqual(p.batches[0]!.members.map((m) => m.id), ["ok"]);
});

test("services are planned independently and may share a tick", () => {
  const p = previewBatches(
    [s("a1", 1, 4, 1, "alpha"), s("a2", 3, 6, 1, "alpha"), s("b1", 1, 4, 1, "beta")],
    { cap: 2, now: 1 },
  );
  assert.equal(p.calls, 2);
  assert.equal(p.batches.filter((b) => b.at === 4).length, 2);
});

test("planning never expands tick by tick: a huge integer window is one batch", () => {
  const p = previewBatches([s("x", 5, 1_000_000_000), s("y", 999_999_999, 1_000_000_000)], {
    cap: 2,
    now: 5,
  });
  assert.equal(p.calls, 1);
  assert.equal(p.batches[0]!.at, 1_000_000_000);
  assert.equal(p.batches[0]!.window.open, 999_999_999);
});

test("minimum batch count equals the greedy nesting result", () => {
  // [1,3],[2,4] share tick 3; [5,6],[5,6] share tick 6; [7,9] alone.
  // [1,3] cannot share with [5,6] or [7,9], and [5,6] cannot share with [7,9],
  // so with cap 3 two calls are impossible -> 3 calls.
  const p = previewBatches(
    [s("i1", 1, 3), s("i2", 2, 4), s("i3", 5, 6), s("i4", 5, 6), s("i5", 7, 9)],
    { cap: 3, now: 1 },
  );
  assert.equal(p.calls, 3);
  assert.deepEqual(p.batches[0]!.members.map((m) => m.id), ["i1", "i2"]);
  assert.deepEqual(p.batches[1]!.members.map((m) => m.id), ["i3", "i4"]);
  for (const b of p.batches) {
    for (const m of b.members) {
      assert.ok(b.at >= m.open && b.at <= m.close, `${m.id} sendable at ${b.at}`);
    }
  }
});

test("invalid cap is rejected", () => {
  assert.throws(() => previewBatches([s("a", 1, 3)], { cap: 0 }), RangeError);
  assert.throws(() => previewBatches([s("a", 1, 3)], { cap: 1.5 }), RangeError);
});
