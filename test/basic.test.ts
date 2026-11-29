import test from "node:test";
import assert from "node:assert/strict";
import { createKernel, DuplicateMessageError, InvalidRuleError, LimitExceededError } from "../src/index.ts";
import type { DispatchRecord } from "../src/index.ts";

function harness(limits = { maxMessages: 100, maxCompositions: 10 }) {
  const calls: DispatchRecord[] = [];
  const kernel = createKernel<{ ok: true }>({
    limits,
    adapter: ({ composition }) => {
      calls.push({
        compositionId: composition.id,
        composition,
        correlationKey: composition.correlationKey,
        status: "started",
      });
      return { ok: true };
    },
  });
  return { kernel, calls };
}

test("one rule consumes the earliest messages from every required channel", async () => {
  const { kernel, calls } = harness();
  kernel.registerRule({ id: "r1", requirements: { B: 1, A: 2 } });

  kernel.addMessages([
    { id: "b1", correlationKey: "k", channel: "B" },
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "a1", correlationKey: "k", channel: "A" },
  ]);

  // Reservation is synchronous and precedes the async dispatch.
  assert.equal(kernel.usage().messages.reserved, 3);
  assert.deepEqual(kernel.queued("k", "A"), []);
  assert.deepEqual(kernel.queued("k", "B"), []);

  await kernel.whenIdle();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0]!.composition.members.map((member) => member.message.id),
    ["a2", "a1", "b1"],
  );
  assert.deepEqual(kernel.usage().messages, {
    total: 0,
    queued: 0,
    reserved: 0,
    executing: 0,
  });
});

test("messages only meet inside the same correlation key", async () => {
  const { kernel, calls } = harness();
  kernel.registerRule({ id: "r1", requirements: { A: 1, B: 1 } });

  kernel.addMessage({ id: "a-k1", correlationKey: "k1", channel: "A" });
  kernel.addMessage({ id: "b-k2", correlationKey: "k2", channel: "B" });
  assert.equal(kernel.allCompositions().length, 0);

  kernel.addMessage({ id: "b-k1", correlationKey: "k1", channel: "B" });
  await kernel.whenIdle();

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.composition.correlationKey, "k1");
  assert.deepEqual(kernel.queued("k2", "B"), ["b-k2"]);
});

test("an accept predicate filters without consuming filtered messages", async () => {
  const { kernel, calls } = harness();
  kernel.registerRule({
    id: "priority",
    requirements: { A: 1, B: 1 },
    accept: (message) => message.payload !== "hold",
  });

  kernel.addMessages([
    { id: "a-hold", correlationKey: "k", channel: "A", payload: "hold" },
    { id: "a-go", correlationKey: "k", channel: "A", payload: "go" },
    { id: "b-go", correlationKey: "k", channel: "B", payload: "go" },
  ]);
  await kernel.whenIdle();

  assert.equal(calls.length, 1);
  const ids = calls[0]!.composition.members.map((member) => member.message.id);
  assert.deepEqual(ids, ["a-go", "b-go"]);
  assert.deepEqual(kernel.queued("k", "A"), ["a-hold"]);

  const selection = kernel
    .traceEntries()
    .find((entry) => entry.kind === "selection");
  assert.ok(selection && selection.kind === "selection");
  assert.deepEqual(selection.basis.filteredOut.A, ["a-hold"]);
  assert.deepEqual(selection.basis.considered.A, ["a-hold", "a-go"]);
});

test("a throwing accept predicate is treated as not eligible", async () => {
  const { kernel, calls } = harness();
  kernel.registerRule({
    id: "r",
    requirements: { A: 1 },
    accept: (message) => {
      if (message.id === "bad") throw new Error("nope");
      return true;
    },
  });
  kernel.addMessages([
    { id: "bad", correlationKey: "k", channel: "A" },
    { id: "good", correlationKey: "k", channel: "A" },
  ]);
  await kernel.whenIdle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.composition.members[0]!.message.id, "good");
});

test("duplicate message ids are rejected", () => {
  const { kernel } = harness();
  kernel.addMessage({ id: "a", correlationKey: "k", channel: "A" });
  assert.throws(
    () => kernel.addMessage({ id: "a", correlationKey: "k", channel: "B" }),
    DuplicateMessageError,
  );
  // Batch duplicates are rejected before anything is committed.
  assert.throws(
    () =>
      kernel.addMessages([
        { id: "x", correlationKey: "k", channel: "A" },
        { id: "x", correlationKey: "k", channel: "A" },
      ]),
    DuplicateMessageError,
  );
  assert.equal(kernel.usage().messages.total, 1);
});

test("invalid rules are rejected", () => {
  const { kernel } = harness();
  assert.throws(() => kernel.registerRule({ id: "r", requirements: {} }), InvalidRuleError);
  assert.throws(
    () => kernel.registerRule({ id: "r", requirements: { A: 0 } }),
    InvalidRuleError,
  );
  assert.throws(
    () => kernel.registerRule({ id: "r", requirements: { A: 1.5 } }),
    InvalidRuleError,
  );
  assert.throws(
    () => kernel.registerRule({ id: "", requirements: { A: 1 } }),
    InvalidRuleError,
  );
});

test("limits reject work instead of queueing it", () => {
  const { kernel } = harness({ maxMessages: 2, maxCompositions: 10 });
  kernel.addMessages([
    { id: "a", correlationKey: "k", channel: "A" },
    { id: "b", correlationKey: "k", channel: "B" },
  ]);
  assert.throws(
    () => kernel.addMessage({ id: "c", correlationKey: "k", channel: "A" }),
    LimitExceededError,
  );
  assert.equal(kernel.usage().messages.total, 2);
});
