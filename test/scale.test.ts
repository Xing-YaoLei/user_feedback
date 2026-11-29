import { test } from "node:test";
import assert from "node:assert/strict";
import { previewBatches } from "../src/planner.ts";

test("a large session set plans without tick expansion and within one pass", () => {
  // 200k sessions on a service, each with a wide integer window. Planning is
  // O(n log n) on deadlines; if any code expanded by tick this would hang.
  const sessions = [];
  for (let i = 0; i < 200_000; i++) {
    sessions.push({
      id: `s${i}`,
      service: "svc",
      generation: 1,
      open: 10 + (i % 1000),
      close: 1_000_000_000 + (i % 1000),
    });
  }
  const start = performance.now();
  const preview = previewBatches(sessions, { cap: 1000, now: 10 });
  const elapsed = performance.now() - start;
  assert.ok(preview.calls > 0);
  assert.ok(preview.calls <= 200, `bounded calls, got ${preview.calls}`);
  for (const batch of preview.batches) {
    for (const m of batch.members) {
      assert.ok(batch.at >= m.open && batch.at <= m.close);
    }
  }
  // Generous bound; the point is that it completes at all.
  assert.ok(elapsed < 10_000, `planner took ${elapsed}ms`);
});
