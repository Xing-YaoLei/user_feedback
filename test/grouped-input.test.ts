import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeAdapter } from "../src/adapter.ts";
import { RenewalBatcher, previewServiceGroups } from "../src/index.ts";

test("grouped-by-service input plans each service independently", () => {
  const preview = previewServiceGroups(
    {
      alpha: [
        { id: "a1", generation: 1, open: 1, close: 4 },
        { id: "a2", generation: 1, open: 3, close: 6 },
      ],
      beta: [{ id: "b1", generation: 1, open: 1, close: 4 }],
    },
    { cap: 2, now: 1 },
  );
  assert.equal(preview.calls, 2);
  const alpha = preview.batches.find((b) => b.service === "alpha")!;
  assert.equal(alpha.at, 4);
  assert.deepEqual(alpha.members.map((m) => m.id).sort(), ["a1", "a2"]);
  assert.deepEqual(alpha.window, { open: 3, close: 4 });
  const beta = preview.batches.find((b) => b.service === "beta")!;
  assert.equal(beta.at, 4, "beta shares the tick");
  assert.deepEqual(beta.members.map((m) => m.id), ["b1"]);
});

test("addServiceGroup feeds the same per-service batching", async () => {
  let now = 1;
  const adapter = new FakeAdapter(() => now);
  const batcher = new RenewalBatcher({ adapter, clock: () => now, cap: 2 });
  batcher.addServiceGroup("alpha", [
    { id: "a1", generation: 1, open: 1, close: 4 },
    { id: "a2", generation: 1, open: 3, close: 6 },
  ]);
  batcher.addServiceGroup("beta", [{ id: "b1", generation: 1, open: 1, close: 4 }]);

  const preview = batcher.plan();
  assert.equal(preview.calls, 2);
  now = 4;
  const r = await batcher.execute();
  assert.equal(r.sent.length, 2);
  assert.equal(r.calls, 2);
  assert.deepEqual(
    r.sent.map((x) => `${x.service}@${x.sentAt}`).sort(),
    ["alpha@4", "beta@4"],
  );
});
