import test from "node:test";
import assert from "node:assert/strict";
import { createKernel, LimitExceededError } from "../src/index.ts";
import type { KernelEvent } from "../src/index.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("queued, reserved and executing messages all occupy message slots", async () => {
  const gate = deferred<void>();
  const kernel = createKernel({
    limits: { maxMessages: 3, maxCompositions: 10 },
    adapter: () => gate.promise.then(() => ({ ok: true })),
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });

  kernel.addMessage({ id: "a1", correlationKey: "k", channel: "A" });
  kernel.addMessage({ id: "b1", correlationKey: "k", channel: "B" });
  // Reservation already happened synchronously; both are "reserved".
  assert.equal(kernel.usage().messages.reserved, 2);
  // The third slot is free.
  kernel.addMessage({ id: "a2", correlationKey: "k", channel: "A" });
  assert.equal(kernel.usage().messages.queued, 1);

  // A fourth message would exceed the cap even though one slot is "queued".
  assert.throws(
    () => kernel.addMessage({ id: "a3", correlationKey: "k", channel: "A" }),
    LimitExceededError,
  );

  await Promise.resolve();
  await Promise.resolve();
  // After start the two reserved messages are executing, still counted.
  assert.equal(kernel.usage().messages.executing, 2);
  assert.throws(
    () => kernel.addMessage({ id: "b3", correlationKey: "k", channel: "B" }),
    LimitExceededError,
  );

  gate.resolve();
  await kernel.whenIdle();
  assert.equal(kernel.usage().messages.total, 1); // only a2 remains
  kernel.addMessage({ id: "c1", correlationKey: "k", channel: "C" });
  assert.equal(kernel.usage().messages.total, 2);
});

test("an unexited dispatch keeps its composition slot", async () => {
  const gates: Array<ReturnType<typeof deferred<void>>> = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 1 },
    adapter: () => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise.then(() => ({ ok: true }));
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });

  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "a2", correlationKey: "k", channel: "A" },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  // The first composition occupies the only slot, so the second stays queued.
  assert.equal(kernel.usage().compositions.started, 1);
  assert.deepEqual(kernel.queued("k", "A"), ["a2"]);

  const skipped = kernel
    .traceEntries()
    .filter((entry) => entry.kind === "reserve")
    .map((entry) => (entry.kind === "reserve" ? entry.basis : null))
    .filter((basis) => basis?.kind === "skipped");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0]!.reason, "composition-limit");
  assert.equal(skipped[0]!.usage, 1);
  assert.equal(skipped[0]!.allowed, 1);

  gates[0]!.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  // When the slot frees, the blocked message is selected without another nudge.
  assert.equal(kernel.allCompositions().length, 2);
  assert.equal(kernel.queued("k", "A").length, 0);

  gates[1]!.resolve();
  await kernel.whenIdle();
  assert.equal(kernel.allCompositions()[1]!.status, "fulfilled");
});

test("composition slots are freed by failure as well as success", async () => {
  const outcomes: Array<ReturnType<typeof deferred<string>>> = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 1 },
    adapter: () => {
      const outcome = deferred<string>();
      outcomes.push(outcome);
      return outcome.promise;
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "a2", correlationKey: "k", channel: "A" },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(outcomes.length, 1);

  outcomes[0]!.reject(new Error("nope"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(outcomes.length, 2, "freed slot should admit the next message");
  assert.equal(
    kernel.queued("k", "A").length,
    0,
    "the blocked message is selected once the slot frees",
  );
  outcomes[1]!.resolve("ok");
  await kernel.whenIdle();
  assert.equal(kernel.allCompositions().length, 2);
});

test("message usage is reported per correlation key for observability", () => {
  const kernel = createKernel({
    limits: { maxMessages: 3, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  kernel.addMessage({ id: "a1", correlationKey: "k1", channel: "A" });
  kernel.addMessage({ id: "a2", correlationKey: "k1", channel: "A" });
  kernel.addMessage({ id: "b1", correlationKey: "k2", channel: "A" });
  // Caps are global, but usage is still broken out per key.
  assert.throws(
    () => kernel.addMessage({ id: "b2", correlationKey: "k2", channel: "A" }),
    LimitExceededError,
  );
  const usage = kernel.usage();
  assert.equal(usage.perKey.k1!.messages, 2);
  assert.equal(usage.perKey.k2!.messages, 1);
});

test("a blocked head-of-line candidate is not overtaken by newer work", async () => {
  const gates: Array<ReturnType<typeof deferred<void>>> = [];
  const order: string[] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 1 },
    adapter: ({ composition }) => {
      order.push(composition.members[0]!.message.id);
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise.then(() => ({ ok: true }));
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k1", channel: "A" },
    { id: "a2", correlationKey: "k2", channel: "A" },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  // a1 holds the only slot; a2 is older than anything added later.
  assert.deepEqual(order, ["a1"]);
  assert.deepEqual(kernel.queued("k2", "A"), ["a2"]);

  gates[0]!.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(order, ["a1", "a2"], "the blocked candidate took the freed slot");
  gates[1]!.resolve();
  await kernel.whenIdle();
});

test("notifications observe committed state and may register messages", async () => {
  const observations: string[] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    notify: (event) => {
      if (event.type === "message-registered" && event.message.id === "seed") {
        // The seed message is already queued when this fires.
        observations.push(`queued=${kernel.queued("k", "A").join(",")}`);
        // Registering from a notification is legal.
        kernel.addMessage({
          id: "echo",
          correlationKey: "k",
          channel: "A",
        });
      }
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 2 } });
  kernel.addMessage({ id: "seed", correlationKey: "k", channel: "A" });
  await kernel.whenIdle();

  assert.deepEqual(observations, ["queued=seed"]);
  const composition = kernel.allCompositions()[0]!;
  assert.deepEqual(
    composition.composition.members.map((member) => member.message.id),
    ["seed", "echo"],
  );
});

test("a notification may register a rule, and the message is picked up", async () => {
  const seen: KernelEvent["type"][] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    notify: (event) => {
      seen.push(event.type);
      if (event.type === "message-registered" && !kernel.getRule("late")) {
        kernel.registerRule({ id: "late", requirements: { A: 1 } });
      }
    },
  });
  kernel.addMessage({ id: "a1", correlationKey: "k", channel: "A" });
  await kernel.whenIdle();

  assert.ok(seen.includes("rule-registered"));
  assert.equal(kernel.allCompositions().length, 1);
  // Notification for the reservation happens after the rule was committed.
  assert.ok(seen.indexOf("rule-registered") < seen.indexOf("composition-reserved"));
});

test("notification errors are captured without corrupting state", async () => {
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    notify: (event) => {
      if (event.type === "composition-started") throw new Error("listener broke");
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.addMessage({ id: "a1", correlationKey: "k", channel: "A" });
  await kernel.whenIdle();

  assert.equal(kernel.notificationErrors.length, 1);
  assert.equal(kernel.getComposition("c1")?.status, "fulfilled");
  kernel.assertInvariants();
});

test("notifications are delivered in commit order", async () => {
  const order: string[] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    notify: (event) => {
      if (event.type === "composition-reserved") order.push("reserved");
      if (event.type === "composition-started") order.push("started");
      if (event.type === "composition-fulfilled") order.push("fulfilled");
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.addMessage({ id: "a1", correlationKey: "k", channel: "A" });
  await kernel.whenIdle();
  assert.deepEqual(order, ["reserved", "started", "fulfilled"]);
});

test("a limit event is emitted before the registration is rejected", () => {
  const events: Array<{ type: string; limit?: string }> = [];
  const kernel = createKernel({
    limits: { maxMessages: 1, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    notify: (event) => events.push(event),
  });
  kernel.addMessage({ id: "a1", correlationKey: "k", channel: "A" });
  assert.throws(
    () => kernel.addMessage({ id: "a2", correlationKey: "k", channel: "A" }),
    LimitExceededError,
  );
  const limitEvent = events.find((event) => event.type === "limit-exceeded");
  assert.ok(limitEvent);
  assert.equal(
    (limitEvent as { limit: string }).limit,
    "messages",
  );
  assert.equal(kernel.usage().messages.total, 1);
});

test("trace retention bounds memory and reports drops", async () => {
  const kernel = createKernel({
    limits: { maxMessages: 1000, maxCompositions: 200 },
    traceRetention: 3,
    adapter: () => ({ ok: true }),
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  for (let i = 0; i < 10; i++) {
    kernel.addMessage({ id: `a${i}`, correlationKey: "k", channel: "A" });
  }
  await kernel.whenIdle();
  assert.ok(kernel.traceEntries().length <= 3);
  assert.ok(kernel.snapshot().traceDropped > 0);
});
