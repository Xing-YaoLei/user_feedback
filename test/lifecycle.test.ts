import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeAdapter } from "../src/adapter.ts";
import { RenewalBatcher } from "../src/index.ts";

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
  };
}

test("query distinguishes an initial planned batch from a fault resend", async () => {
  const h = harness(1);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 2 });
  h.setTime(1);
  h.batcher.plan();
  const op = h.batcher.audit()[0]!.operationId;

  const planned = h.batcher.query(op);
  assert.equal(planned.found, true);
  assert.equal(planned.kind, "initial-plan");
  assert.equal(planned.attempted, false);
  assert.equal(planned.state, "planned");
  assert.equal(planned.adapterApplied, false);
  assert.equal(planned.reply, undefined);

  // The send fails before apply; the retry is a fault resend.
  h.adapter.injectFault(op, { failBeforeApply: true });
  h.setTime(2);
  await h.batcher.execute();
  const failedAttempt = h.batcher.query(op);
  assert.equal(failedAttempt.kind, "fault-resend");
  assert.equal(failedAttempt.hasFaultHistory, true);
  assert.deepEqual(
    failedAttempt.attempts.map((a) => `${a.kind}:${a.outcome}`),
    ["initial:error"],
  );
  assert.equal(failedAttempt.adapterApplied, false);

  // Retry succeeds; now the adapter holds the applied reply.
  const r = await h.batcher.execute();
  assert.equal(r.sent.length, 1);
  const after = h.batcher.query(op);
  assert.equal(after.kind, "fault-resend");
  assert.equal(after.state, "sent");
  assert.equal(after.adapterApplied, true);
  assert.deepEqual(
    after.attempts.map((a) => `${a.kind}:${a.outcome}`),
    ["initial:error", "resend:applied"],
  );
});

test("query reports a recovered-via-query resend as a fault resend", async () => {
  const h = harness(1);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 2 });
  h.setTime(2);
  h.batcher.plan();
  const op = h.batcher.audit()[0]!.operationId;
  h.adapter.injectFault(op, { loseReplyAfterApply: true });
  await h.batcher.execute();
  assert.equal(h.batcher.query(op).hasFaultHistory, true);

  const r = await h.batcher.execute();
  assert.equal(r.sent.length, 1);
  const q = h.batcher.query(op);
  assert.equal(q.kind, "fault-resend");
  assert.equal(q.adapterApplied, true);
  assert.deepEqual(
    q.attempts.map((a) => `${a.kind}:${a.outcome}`),
    ["initial:error", "resend:recovered-via-query"],
  );
});

test("successful receipts feed the next cycle; sent batches stay frozen", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 2 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 1, close: 2 });
  h.setTime(2);
  h.batcher.plan();
  const r = await h.batcher.execute();
  assert.equal(r.sent.length, 1);
  const op = r.sent[0]!.operationId;

  // FakeAdapter returns window [at, at+10] = [2,12].
  assert.deepEqual(h.batcher.getSession("A")!.nextWindow, { open: 2, close: 12 });
  h.batcher.advanceRenewedToNextWindow();
  assert.equal(h.batcher.getSession("A")!.status, "pending");
  assert.equal(h.batcher.getSession("A")!.open, 2);
  assert.equal(h.batcher.getSession("A")!.close, 12);

  // The next plan covers the new cycle with the same two members.
  h.setTime(2);
  const next = h.batcher.plan();
  assert.equal(next.calls, 1);
  assert.equal(next.batches[0]!.at, 12);
  const audit = h.batcher.audit();
  assert.equal(audit.find((x) => x.operationId === op)!.state, "sent");
  assert.notEqual(audit.find((x) => x.state === "planned")!.operationId, op);
});

test("a new cycle gets a distinct operation id even for the same window", async () => {
  const h = harness(1);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 2, close: 5 });
  h.setTime(2);
  h.batcher.plan();
  h.setTime(5);
  const r1 = await h.batcher.execute();
  assert.equal(r1.sent.length, 1);
  const op1 = r1.sent[0]!.operationId;
  const firstRecord = h.batcher.audit()[0]!;

  // Roll the successful receipt into the next cycle. The FakeAdapter's reply
  // window is [5,15], so the next plan runs against [5,15].
  h.batcher.advanceRenewedToNextWindow();
  assert.equal(h.batcher.getSession("A")!.cycle, 1);

  h.setTime(5);
  h.batcher.plan();
  h.setTime(15);
  const r2 = await h.batcher.execute();
  assert.equal(r2.sent.length, 1);
  const op2 = r2.sent[0]!.operationId;
  assert.notEqual(op2, op1);
  assert.match(op2, /#1/, "cycle is part of the operation id");
  assert.doesNotMatch(op1, /#1/);
  assert.equal(firstRecord.state, "sent", "first cycle record untouched");
});

test("a frozen batch from an earlier cycle is voided, not sent twice", async () => {
  const h = harness(1);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 6 });
  h.setTime(1);
  h.batcher.plan();
  const op = h.batcher.audit()[0]!.operationId;
  // A fails before apply, leaving the batch frozen for a retry.
  h.adapter.injectFault(op, { failBeforeApply: true });
  h.setTime(6);
  await h.batcher.execute();
  assert.equal(h.batcher.audit()[0]!.state, "planned");

  // A newer generation arrives before the retry, inside the same old window.
  h.batcher.addSession({ id: "A", service: svc, generation: 2, open: 4, close: 9 });
  const r = await h.batcher.execute();
  assert.equal(r.calls, 0);
  assert.equal(r.voided.length, 1);
  const voidRecord = r.voided[0]!;
  assert.equal(voidRecord.operationId, op);
  assert.equal(voidRecord.settlements[0]!.status, "invalid-member");
  assert.equal(voidRecord.settlements[0]!.reason, "generation-changed");

  // The newer generation is planned afresh, under a different op id.
  const p = h.batcher.plan();
  assert.equal(p.calls, 1);
  const fresh = h.batcher.audit().find((x) => x.state === "planned")!;
  assert.notEqual(fresh.operationId, op);
  assert.equal(fresh.plannedMembers[0]!.generation, 2);
});

test("a plan computed before a revocation drops the revoked member at send time", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 4 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 1, close: 4 });
  h.setTime(1);
  h.batcher.plan();
  h.batcher.revoke("B");
  h.setTime(4);
  const r = await h.batcher.execute();
  assert.equal(r.calls, 1);
  assert.deepEqual(h.adapter.calls.initial[0]!.members, ["A"]);
  const settlements = r.sent[0]!.settlements;
  assert.equal(settlements.find((s) => s.sessionId === "A")!.status, "renewed");
  assert.equal(settlements.find((s) => s.sessionId === "B")!.status, "invalid-member");
  assert.equal(h.batcher.getSession("B")!.status, "revoked", "revocation preserved");
});

test("an unsent plan that runs past its window expires and blocks its members", async () => {
  const h = harness(1);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 3 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 4, close: 8 });
  h.setTime(1);
  h.batcher.plan();
  assert.equal(h.batcher.audit().length, 2);

  h.setTime(9);
  // No open planned batch is deferred into the past? Both windows closed.
  const r = await h.batcher.execute();
  assert.equal(r.failed.length, 2);
  for (const rec of r.failed) {
    assert.equal(rec.state, "expired");
    assert.match(rec.failureReason ?? "", /last send tick \d+ passed; actual tick 9/);
  }
  assert.equal(r.calls, 0);
});

test("summary lists every planned batch with its actual send tick and window", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "A", service: svc, generation: 1, open: 1, close: 4 });
  h.batcher.addSession({ id: "B", service: svc, generation: 1, open: 3, close: 6 });
  h.setTime(1);
  h.batcher.plan();
  h.setTime(4);
  await h.batcher.execute();
  const lines = h.batcher.summary();
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /\[sent\] svc op=.* plannedAt=4 window=\[3,4\] sentAt=4 members=\{A@1,B@1\}/);
});

test("multiple services and sessions send at the same tick in one execution", async () => {
  const h = harness(2);
  h.batcher.addSession({ id: "a1", service: "alpha", generation: 1, open: 1, close: 4 });
  h.batcher.addSession({ id: "a2", service: "alpha", generation: 1, open: 1, close: 4 });
  h.batcher.addSession({ id: "b1", service: "beta", generation: 1, open: 2, close: 4 });
  h.setTime(1);
  const p = h.batcher.plan();
  assert.equal(p.calls, 2);
  assert.equal(p.batches.filter((b) => b.at === 4).length, 2);

  h.setTime(4);
  const r = await h.batcher.execute();
  assert.equal(r.sent.length, 2);
  assert.equal(r.calls, 2);
  assert.deepEqual(
    r.sent.map((x) => `${x.service}@${x.sentAt}`).sort(),
    ["alpha@4", "beta@4"],
  );
});
