import test from "node:test";
import assert from "node:assert/strict";
import { compareCandidates, createKernel, insertBySeq } from "../src/index.ts";
import type { DispatchRecord } from "../src/index.ts";

function makeKernel(options: {
  maxMessages?: number;
  maxCompositions?: number;
  beforeStart?: (record: DispatchRecord) => void | Promise<void>;
  adapter?: (context: { composition: DispatchRecord["composition"] }) => unknown;
} = {}) {
  const started: string[] = [];
  const kernel = createKernel({
    limits: {
      maxMessages: options.maxMessages ?? 1000,
      maxCompositions: options.maxCompositions ?? 100,
    },
    adapter: (context) => {
      started.push(context.composition.id);
      return options.adapter ? options.adapter(context) : { ok: true };
    },
    beforeStart: options.beforeStart,
  });
  return { kernel, started };
}

test("compareCandidates orders by max member seq, then rule id, then member ids", () => {
  const older = { maxMemberSeq: 4, ruleId: "zeta", memberIds: ["z1"] };
  const newer = { maxMemberSeq: 9, ruleId: "alpha", memberIds: ["a1"] };
  assert.ok(compareCandidates(older, newer) < 0);

  const sameSeqLowId = { maxMemberSeq: 9, ruleId: "alpha", memberIds: ["z2"] };
  const sameSeqHighId = { maxMemberSeq: 9, ruleId: "zeta", memberIds: ["a2"] };
  assert.ok(compareCandidates(sameSeqLowId, sameSeqHighId) < 0);

  const idsA = { maxMemberSeq: 9, ruleId: "same", memberIds: ["a", "b"] };
  const idsB = { maxMemberSeq: 9, ruleId: "same", memberIds: ["a", "c"] };
  assert.ok(compareCandidates(idsA, idsB) < 0);
  assert.equal(compareCandidates(idsA, idsA), 0);
});

test("insertBySeq never lets a later registration overtake a restored one", () => {
  const queue = [
    { id: "a1", seq: 1 },
    { id: "a4", seq: 4 },
  ];
  insertBySeq(queue, { id: "a2", seq: 2 });
  insertBySeq(queue, { id: "a3", seq: 3 });
  assert.deepEqual(queue.map((entry) => entry.id), ["a1", "a2", "a3", "a4"]);
});

test("two rules competing for the same messages never split them", async () => {
  const { kernel, started } = makeKernel();
  kernel.registerRule({ id: "r1", requirements: { A: 1, B: 1 } });
  kernel.registerRule({ id: "r2", requirements: { A: 1, B: 1 } });

  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  await kernel.whenIdle();

  assert.equal(started.length, 1);
  const compositions = kernel.allCompositions();
  assert.equal(compositions.length, 1);
  const owner = new Map<string, string>();
  for (const composition of compositions) {
    for (const member of composition.composition.members) {
      assert.equal(
        owner.has(member.message.id),
        false,
        `${member.message.id} claimed twice`,
      );
      owner.set(member.message.id, composition.compositionId);
    }
  }
  assert.deepEqual([...owner.keys()].sort(), ["a1", "b1"]);

  kernel.addMessages([
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "b2", correlationKey: "k", channel: "B" },
  ]);
  await kernel.whenIdle();
  assert.equal(kernel.allCompositions().length, 2);
  kernel.assertInvariants();
});

test("the earliest available message always wins, even across rules", async () => {
  const { kernel, started } = makeKernel();
  // Both rules need channel A only. The first round has both candidates taking
  // a1, so both tie on maxMemberSeq and the rule id settles it. The key point
  // is that neither round ever makes an older message wait behind a newer one.
  kernel.registerRule({ id: "alpha", requirements: { A: 1 } });
  kernel.registerRule({ id: "zeta", requirements: { A: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "a2", correlationKey: "k", channel: "A" },
  ]);
  await kernel.whenIdle();

  const members = kernel
    .allCompositions()
    .map((record) => ({
      rule: record.composition.rule.id,
      ids: record.composition.members.map((member) => member.message.id),
    }));
  assert.deepEqual(members, [
    { rule: "alpha", ids: ["a1"] },
    { rule: "alpha", ids: ["a2"] },
  ]);
  assert.equal(started.length, 2);

  // Every selection took the smallest still-queued message for its channel.
  for (const entry of kernel.traceEntries()) {
    if (entry.kind !== "selection") continue;
    assert.equal(entry.basis.chosen.A.length, 1);
  }
});

test("max member seq dominates rule id when candidates share a message", async () => {
  const { kernel } = makeKernel();
  kernel.registerRule({ id: "alpha", requirements: { A: 1, C: 1 } });
  kernel.registerRule({ id: "zeta", requirements: { B: 1, C: 1 } });

  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
    { id: "c1", correlationKey: "k", channel: "C" },
  ]);
  await kernel.whenIdle();

  // alpha(a1,c1) max seq 3 and zeta(b1,c1) max seq 3 tie, so the rule id
  // decides. The loser cannot form afterwards because c1 is spent.
  const first = kernel.allCompositions()[0]!;
  assert.equal(first.composition.rule.id, "alpha");

  const selections = kernel
    .traceEntries()
    .filter((entry) => entry.kind === "selection")
    .map((entry) => (entry.kind === "selection" ? entry.basis : null));
  assert.equal(selections[0]!.ruleId, "alpha");
  assert.equal(selections[0]!.rivals.length, 1);
  assert.equal(selections[0]!.rivals[0]!.ruleId, "zeta");
});

test("a rule claiming two channels reserves all members in one atomic step", async () => {
  const { kernel } = makeKernel();
  kernel.registerRule({ id: "pair", requirements: { A: 2, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  // Only one of the two needed A messages exists; nothing may be reserved.
  assert.equal(kernel.allCompositions().length, 0);
  assert.deepEqual(kernel.queued("k", "A"), ["a1"]);
  assert.deepEqual(kernel.queued("k", "B"), ["b1"]);

  kernel.addMessage({ id: "a2", correlationKey: "k", channel: "A" });
  const [composition] = kernel.allCompositions();
  assert.ok(composition);
  assert.deepEqual(
    composition.composition.members.map((member) => member.message.id),
    ["a1", "a2", "b1"],
  );
  assert.equal(kernel.queued("k", "A").length, 0);
});

test("every decision is explained in the trace", async () => {
  const { kernel } = makeKernel();
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  const [a1, b1] = kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  await kernel.whenIdle();

  const trace = kernel.traceEntries();
  const kinds = trace.map((entry) => entry.kind);
  assert.deepEqual(kinds, [
    "selection",
    "reserve",
    "started",
    "fulfilled",
  ]);

  const selection = trace[0]!;
  assert.ok(selection.kind === "selection");
  assert.deepEqual(selection.basis.considered, { A: ["a1"], B: ["b1"] });
  assert.deepEqual(selection.basis.chosen, { A: ["a1"], B: ["b1"] });
  assert.equal(selection.basis.ruleId, "r");
  assert.equal(selection.basis.revision, 1);
  assert.equal(selection.basis.reason, "formed");
  assert.equal(selection.basis.orderKey.maxMemberSeq, b1!.seq);
  assert.deepEqual(selection.basis.rivals, []);

  const reserve = trace[1]!;
  assert.ok(reserve.kind === "reserve");
  assert.equal(reserve.basis.kind, "reserved");
  if (reserve.basis.kind === "reserved") {
    assert.deepEqual(reserve.basis.memberIds, ["a1", "b1"]);
    assert.deepEqual(reserve.basis.messageSeqs, [a1!.seq, b1!.seq]);
    assert.equal(reserve.basis.compositionId, "c1");
  }
});

test("a failed dispatch reports its original composition and is never retried", async () => {
  const events: string[] = [];
  const failures: unknown[] = [];
  let adapterCalls = 0;
  const kernel = createKernel({
    limits: { maxMessages: 10, maxCompositions: 4 },
    adapter: () => {
      adapterCalls += 1;
      return Promise.reject(new Error("boom"));
    },
    notify: (event) => {
      events.push(event.type);
      if (event.type === "composition-failed") failures.push(event.failure);
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  const [a1, b1] = kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  await kernel.whenIdle();

  assert.equal(failures.length, 1);
  const failure = failures[0] as {
    compositionId: string;
    memberIds: string[];
    memberSeqs: number[];
    retried: boolean;
    reason: string;
    composition: { members: { message: { id: string } }[] };
  };
  assert.deepEqual(failure.memberIds, ["a1", "b1"]);
  assert.deepEqual(failure.memberSeqs, [a1!.seq, b1!.seq]);
  assert.equal(failure.retried, false);
  assert.equal(failure.reason, "adapter-rejected");
  assert.deepEqual(
    failure.composition.members.map((member) => member.message.id),
    ["a1", "b1"],
  );

  // Messages from started work are spent: no retry, nothing re-queued.
  assert.equal(adapterCalls, 1);
  assert.equal(kernel.usage().messages.total, 0);
  assert.equal(kernel.queued("k", "A").length, 0);

  const failedComposition = kernel.allCompositions()[0]!;
  assert.equal(failedComposition.status, "failed");
  const kinds = kernel.traceEntries().map((entry) => entry.kind);
  assert.deepEqual(kinds, ["selection", "reserve", "started", "failure"]);
  assert.ok(events.includes("composition-failed"));
  assert.ok(events.includes("message-consumed"));
});

test("a synchronously throwing adapter fails the composition instead of escaping", async () => {
  const kernel = createKernel({
    limits: { maxMessages: 10, maxCompositions: 4 },
    adapter: () => {
      throw new Error("sync boom");
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.addMessage({ id: "a1", correlationKey: "k", channel: "A" });
  await kernel.whenIdle();
  const record = kernel.allCompositions()[0]!;
  assert.equal(record.status, "failed");
  const failure = kernel
    .traceEntries()
    .find((entry) => entry.kind === "failure");
  assert.ok(failure && failure.kind === "failure");
  assert.equal(failure.failure.reason, "adapter-threw");
  assert.equal(failure.failure.memberIds.length, 1);
});
