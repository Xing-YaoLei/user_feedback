import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeAdapter } from "../src/adapter.ts";
import { RenewalBatcher, previewBatches } from "../src/index.ts";

const svc = "svc";

function harness(cap = 2) {
  let now = 0;
  const adapter = new FakeAdapter(() => now);
  const batcher = new RenewalBatcher({ adapter, clock: () => now, cap });
  return {
    adapter,
    batcher,
    setTime(t: number) {
      now = t;
    },
    get now() {
      return now;
    },
  };
}

test("end-to-end: A=[1,4], B=[3,6] send one batch at 4 (not 1), both renewed", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 4 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 3, close: 6 });
  h.setTime(1);

  const preview = h.batcher.plan();
  assert.equal(preview.calls, 1);

  // At tick 1 the batch is deferred: A is sendable but B is not yet, and batching
  // at 1 would strand B. The plan tick is 4.
  const r1 = await h.batcher.execute();
  assert.equal(r1.sent.length, 0);
  assert.equal(r1.deferred.length, 1);
  assert.equal(h.adapter.calls.initial.length, 0, "nothing sent at tick 1");

  h.setTime(4);
  const r2 = await h.batcher.execute();
  assert.equal(r2.sent.length, 1);
  assert.equal(r2.sent[0]!.sentAt, 4);
  assert.deepEqual(
    r2.sent[0]!.settlements.map((s) => `${s.sessionId}:${s.status}`).sort(),
    ["A:renewed", "B:renewed"],
  );
  assert.equal(h.adapter.calls.initial.length, 1);
  assert.equal(h.adapter.calls.initial[0]!.at, 4);
  assert.equal(h.batcher.getSession("A")!.status, "renewed");
  assert.equal(h.batcher.getSession("B")!.status, "renewed");
});

test("new sessions / revocations / new windows only re-plan the unsent set", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 4 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 1, close: 4 });
  h.setTime(2);
  const preview0 = h.batcher.plan();
  assert.equal(preview0.calls, 1);
  assert.equal(preview0.batches[0]!.at, 4, "A/B planned for their common deadline 4");

  h.setTime(4);
  const r1 = await h.batcher.execute();
  assert.equal(r1.sent.length, 1);
  const frozenId = r1.sent[0]!.operationId;
  const frozenMembers = r1.sent[0]!.plannedMembers.map((m) => m.sessionId).sort();

  // New session plus a revocation of a deferred one.
  h.batcher.addSession({ id: "C", service: svc, generation: 1, open: 2, close: 9 });
  h.batcher.addSession({ id: "D", service: svc, generation: 1, open: 2, close: 9 });
  h.batcher.addSession({ id: "E", service: svc, generation: 1, open: 5, close: 9 });
  h.batcher.revoke("E");

  const preview = h.batcher.plan();
  assert.equal(preview.batches.some((b) => b.members.some((m) => m.id === "E")), false);
  assert.equal(preview.calls, 1, "C and D share one call");
  assert.equal(preview.batches[0]!.at, 9);

  const audit = h.batcher.audit();
  const sentRecord = audit.find((r) => r.operationId === frozenId)!;
  assert.equal(sentRecord.state, "sent");
  assert.deepEqual(
    sentRecord.plannedMembers.map((m) => m.sessionId).sort(),
    frozenMembers,
    "frozen batch membership unchanged",
  );

  h.setTime(9);
  const r2 = await h.batcher.execute();
  const sentNow = r2.sent.map((r) => r.operationId);
  assert.equal(sentNow.includes(frozenId), false, "frozen batch never re-sent");
  assert.equal(r2.calls, 1, "C and D share one call");
});

test("pre-send recheck drops stale-generation and revoked members from the request", async () => {
  const h = harness(3);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 5 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 1, close: 5 });
  h.batcher.addSession({ id: "C", service: svc, generation: 1, open: 1, close: 5 });
  h.setTime(1);
  h.batcher.plan();
  h.setTime(5);

  // A got a newer generation (e.g. an external re-handshake); B was revoked.
  h.batcher.addSession({ id: "A", service: svc, generation: 2, open: 1, close: 5 });
  h.batcher.revoke("B");

  const r = await h.batcher.execute();
  assert.equal(r.calls, 1);
  assert.deepEqual(h.adapter.calls.initial[0]!.members, ["C"]);
  assert.ok(r.droppedMembers.some((d) => d.sessionId === "A" && d.reason === "generation-changed"));
  assert.ok(r.droppedMembers.some((d) => d.sessionId === "B" && d.reason === "revoked"));
});

test("a member revoked by the reply does not cancel a sibling's success", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 3 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 1, close: 3 });
  h.setTime(3);
  h.batcher.plan();
  const preview = h.batcher.preview();
  const op = h.batcher.audit()[0]!.operationId;
  void preview;
  h.adapter.injectFault(op, { members: { B: { status: "revoked" } } });

  const r = await h.batcher.execute();
  assert.equal(r.sent.length, 1);
  const byId = Object.fromEntries(r.sent[0]!.settlements.map((s) => [s.sessionId, s.status]));
  assert.equal(byId.A, "renewed");
  assert.equal(byId.B, "revoked");
  assert.equal(h.batcher.getSession("A")!.status, "renewed");
  assert.equal(h.batcher.getSession("B")!.status, "revoked");
});

test("a late receipt for an old generation cannot revive a newer session", async () => {
  // A custom adapter that lets the session advance while the request is in
  // flight, then answers for the generation it actually received.
  let now = 3;
  const batcher = new RenewalBatcher({
    clock: () => now,
    cap: 1,
    adapter: {
      send(request) {
        // In-flight: the session advances to generation 2 before the reply lands.
        batcher.addSession({ id: "A", service: svc, generation: 2, open: 4, close: 12 });
        return {
          operationId: request.operationId,
          service: request.service,
          members: request.members.map((m) => ({
            sessionId: m.sessionId,
            generation: m.generation,
            status: "renewed" as const,
            window: { open: m.generation === 1 ? 5 : 20, close: 30 },
          })),
        };
      },
      query() {
        return undefined;
      },
    },
  });

  batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 3 });
  now = 1;
  batcher.plan();
  now = 3;

  const r = await batcher.execute();
  assert.equal(r.sent.length, 1);
  const settlement = r.sent[0]!.settlements[0]!;
  assert.equal(settlement.status, "stale-ignored");
  assert.equal(settlement.generation, 1, "the older receipt generation is reported");

  const session = batcher.getSession("A")!;
  assert.equal(session.generation, 2, "newer generation survives");
  assert.equal(session.status, "pending", "not marked renewed by the stale receipt");
  assert.equal(session.open, 4, "newer window untouched");
  assert.equal(session.close, 12);
});

test("a lost reply is recovered by query with the same operation id (no double apply)", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 3 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 1, close: 3 });
  h.setTime(3);
  h.batcher.plan();
  const op = h.batcher.audit()[0]!.operationId;
  h.adapter.injectFault(op, { loseReplyAfterApply: true });

  const r1 = await h.batcher.execute();
  assert.equal(r1.sent.length, 0, "first attempt threw");
  assert.equal(h.batcher.audit()[0]!.attempts[0]!.outcome, "error");
  // The adapter did apply it, though the caller never saw the reply.
  assert.equal(h.adapter.calls.initial.length, 1);

  const r2 = await h.batcher.execute();
  assert.equal(r2.sent.length, 1);
  const record = h.batcher.audit()[0]!;
  assert.deepEqual(
    record.attempts.map((a) => `${a.kind}:${a.outcome}`),
    ["initial:error", "resend:recovered-via-query"],
  );
  assert.equal(r2.calls, 0, "query recovery does not issue another send");
  assert.equal(h.adapter.calls.initial.length, 1);
  assert.deepEqual(
    record.settlements.map((s) => `${s.sessionId}:${s.status}`).sort(),
    ["A:renewed", "B:renewed"],
  );

  // A genuine resend (nothing applied) reuses the id and the adapter dedupes.
  const h2 = harness(2);
  h2.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 3 });
  h2.setTime(3);
  h2.batcher.plan();
  const op2 = h2.batcher.audit()[0]!.operationId;
  h2.adapter.injectFault(op2, { failBeforeApply: true });
  const e1 = await h2.batcher.execute();
  assert.equal(e1.sent.length, 0);
  const e2 = await h2.batcher.execute();
  assert.equal(e2.sent.length, 1);
  const rec = h2.batcher.audit()[0]!;
  // The executor's ledger distinguishes the initial plan attempt from the resend,
  // even though the adapter never stored a reply for the failed first send.
  assert.equal(rec.attempts.length, 2);
  assert.equal(rec.attempts[0]!.kind, "initial");
  assert.equal(rec.attempts[0]!.outcome, "error");
  assert.equal(rec.attempts[1]!.kind, "resend");
  assert.equal(rec.attempts[1]!.outcome, "applied");
  assert.equal(rec.operationId, op2, "resend reuses the frozen operation id");
  assert.equal(h2.adapter.receivedCount(op2), 2, "same id received twice");
  assert.equal(h2.adapter.has(op2), true, "applied once");
  assert.equal(h2.batcher.callCount(), 2);
});

test("past the last tick fails explicitly and sends nothing", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 4 });
  h.setTime(1);
  h.batcher.plan();
  h.setTime(5);
  const r = await h.batcher.execute();
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0]!.state, "expired");
  assert.match(r.failed[0]!.failureReason ?? "", /last send tick 4 passed; actual tick 5/);
  assert.equal(r.calls, 0);
  assert.equal(h.adapter.calls.initial.length, 0);
});

test("same-tick multi-service calls and per-record window intersection are auditable", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "a1", service: "alpha", generation: 1, open: 1, close: 4 });
  h.batcher.addSession({ id: "a2", service: "alpha", generation: 1, open: 3, close: 6 });
  h.batcher.addSession({ id: "b1", service: "beta", generation: 1, open: 1, close: 4 });
  h.setTime(4);
  h.batcher.plan();
  const r = await h.batcher.execute();
  assert.equal(r.sent.length, 2);
  assert.equal(r.calls, 2);
  for (const rec of r.sent) {
    assert.equal(rec.sentAt, 4);
    assert.equal(rec.plannedAt, 4);
  }
  const alpha = r.sent.find((r) => r.service === "alpha")!;
  assert.deepEqual(alpha.window, { open: 3, close: 4 });
  assert.equal(alpha.operationId, h.batcher.audit().find((a) => a.service === "alpha")!.operationId);
});

test("preview and plan agree on call count; no wall clock used", () => {
  let now = 0;
  const adapter = new FakeAdapter(() => now);
  const batcher = new RenewalBatcher({ adapter, clock: () => now, cap: 3 });
  for (let i = 0; i < 20; i++) {
    batcher.addSession({ id: `s${i}`, service: svc, generation: 1, open: 10 + i, close: 30 + i });
  }
  now = 10;
  const preview = previewBatches(
    [...Array(20)].map((_, i) => ({ id: `s${i}`, service: svc, generation: 1, open: 10 + i, close: 30 + i })),
    { cap: 3, now: 10 },
  );
  assert.equal(batcher.preview().calls, preview.calls);
  assert.ok(preview.calls >= 7 && preview.calls <= 8);
});
