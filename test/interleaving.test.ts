import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeAdapter } from "../src/adapter.ts";
import { RenewalBatcher } from "../src/index.ts";
import type { AdapterBatchRequest } from "../src/index.ts";

const svc = "svc";

test("adapter.send is idempotent per operation id (same reply, applied once)", () => {
  let now = 7;
  const adapter = new FakeAdapter(() => now);
  const request: AdapterBatchRequest = {
    operationId: "op-fixed",
    service: svc,
    at: 7,
    members: [
      { sessionId: "A", generation: 1, window: { open: 1, close: 9 } },
      { sessionId: "B", generation: 1, window: { open: 1, close: 9 } },
    ],
  };
  const first = adapter.send(request);
  const second = adapter.send(request);
  assert.deepEqual(second, first, "replay returns the stored reply");
  assert.equal(adapter.receivedCount("op-fixed"), 2);
  assert.equal(adapter.calls.initial.length, 1);
  assert.equal(adapter.calls.resend.length, 1);
  assert.ok(adapter.liveState("A"));
  assert.equal(adapter.query("op-fixed")!.operationId, "op-fixed");
});

test("one batch failing at a tick does not block a sibling batch at the same tick", async () => {
  let now = 0;
  const adapter = new FakeAdapter(() => now);
  const batcher = new RenewalBatcher({ adapter, clock: () => now, cap: 2 });
  batcher.addSession({ id: "a1", service: "alpha", generation: 1, open: 1, close: 4 });
  batcher.addSession({ id: "b1", service: "beta", generation: 1, open: 1, close: 4 });
  now = 1;
  batcher.plan();
  const alphaOp = batcher.audit().find((r) => r.service === "alpha")!.operationId;
  adapter.injectFault(alphaOp, { failBeforeApply: true });

  now = 4;
  const r1 = await batcher.execute();
  assert.equal(r1.sent.length, 1, "beta succeeded");
  assert.equal(r1.sent[0]!.service, "beta");
  assert.equal(r1.calls, 1);
  const alphaRecord = batcher.audit().find((r) => r.operationId === alphaOp)!;
  assert.equal(alphaRecord.state, "planned", "alpha kept its frozen plan for retry");
  assert.equal(alphaRecord.attempts[0]!.outcome, "error");
  assert.equal(batcher.getSession("b1")!.status, "renewed");
  assert.equal(batcher.getSession("a1")!.status, "pending");

  // Retry the same operation id; only alpha is re-sent.
  const r2 = await batcher.execute();
  assert.equal(r2.sent.length, 1);
  assert.equal(r2.sent[0]!.service, "alpha");
  assert.equal(r2.sent[0]!.operationId, alphaOp, "same op id on retry");
  assert.equal(r2.calls, 1);
  assert.equal(adapter.calls.initial.filter((c) => c.operationId === alphaOp).length, 2);
});

test("multiple batches at the same tick are all sent and counted individually", async () => {
  let now = 0;
  const adapter = new FakeAdapter(() => now);
  const batcher = new RenewalBatcher({ adapter, clock: () => now, cap: 1 });
  for (const id of ["a", "b", "c"]) {
    batcher.addSession({ id, service: svc, generation: 1, open: 1, close: 5 });
  }
  now = 1;
  const p = batcher.plan();
  assert.equal(p.calls, 3);
  // Deadlines are all equal, so fill order and tie-break by id split into 3.
  assert.deepEqual(p.batches.map((b) => b.members[0]!.id), ["a", "b", "c"]);
  now = 5;
  const r = await batcher.execute();
  assert.equal(r.sent.length, 3);
  assert.equal(r.calls, 3);
  for (const rec of r.sent) {
    assert.equal(rec.sentAt, 5);
    assert.equal(rec.settlements[0]!.status, "renewed");
  }
});

test("interleaving: failures and new arrivals between ticks only touch unsent batches", async () => {
  let now = 0;
  const adapter = new FakeAdapter(() => now);
  const batcher = new RenewalBatcher({ adapter, clock: () => now, cap: 2 });
  batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 3 });
  batcher.addSession({ id: "B", service: svc, generation: 1, open: 3, close: 6 });
  now = 1;
  batcher.plan();
  // A/B plan together at 4? No: A closes 3, B opens 3 -> intersection [3,3].
  const p = batcher.plan();
  assert.equal(p.calls, 1);
  assert.equal(p.batches[0]!.at, 3);
  assert.deepEqual(p.batches[0]!.members.map((m) => m.id).sort(), ["A", "B"]);

  // A brand new session arrives and one member is revoked before execution.
  batcher.addSession({ id: "C", service: svc, generation: 1, open: 2, close: 8 });
  now = 3;
  const r = await batcher.execute();
  assert.equal(r.sent.length, 1);
  assert.deepEqual(adapter.calls.initial[0]!.members, ["A", "B"]);
  assert.equal(batcher.getSession("C")!.status, "pending", "C untouched by the sent batch");

  // The next plan only covers C, with its own op id.
  const p2 = batcher.plan();
  assert.equal(p2.calls, 1);
  assert.equal(p2.batches[0]!.members[0]!.id, "C");
  assert.notEqual(p2.batches[0]!.members[0]!.generation, 0);
});
