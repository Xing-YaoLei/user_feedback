import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/index.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Deterministic scheduler: lets a test step the kernel turn by turn instead of
 * relying on microtask counting. Every `settle()` yields until the adapter has
 * been invoked for all currently reserved compositions.
 */
async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

test("many interleavings of revocation and start never lose or duplicate a message", async () => {
  // A tiny deterministic pseudo-random source keeps the sweep reproducible.
  let seed = 0x5eed;
  const random = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };

  for (let run = 0; run < 60; run++) {
    const gates = new Map<string, ReturnType<typeof deferred<void>>>();
    const consumed: string[] = [];
    const started: string[] = [];
    const failures: string[] = [];
    let revoked = false;

    const kernel = createKernel({
      limits: { maxMessages: 64, maxCompositions: 4 },
      adapter: ({ composition }) => {
        started.push(composition.id);
        const gate = deferred<void>();
        gates.set(composition.id, gate);
        return gate.promise.then(() => ({ ok: true }));
      },
      notify: (event) => {
        if (event.type === "message-consumed") consumed.push(event.messageId);
        if (event.type === "composition-failed") failures.push(event.failure.compositionId);
      },
    });

    kernel.registerRule({ id: "ab", requirements: { A: 1, B: 1 } });
    kernel.registerRule({ id: "bc", requirements: { B: 1, C: 1 } });
    kernel.addMessages([
      { id: `a${run}-1`, correlationKey: "k", channel: "A" },
      { id: `b${run}-1`, correlationKey: "k", channel: "B" },
      { id: `c${run}-1`, correlationKey: "k", channel: "C" },
    ]);

    const steps = Math.floor(random() * 8);
    for (let step = 0; step < steps; step++) {
      switch (Math.floor(random() * 4)) {
        case 0:
          await Promise.resolve();
          break;
        case 1:
          for (const gate of gates.values()) gate.resolve();
          break;
        case 2:
          if (!revoked) {
            revoked = kernel.revokeRule("bc").revoked;
          }
          break;
        case 3:
          if (!kernel.getRule("bc")) {
            kernel.registerRule({ id: "bc", requirements: { B: 1, C: 1 } });
          }
          break;
      }
      kernel.assertInvariants();
    }

    // Drain deterministically to the end.
    for (let turn = 0; turn < 12; turn++) {
      for (const gate of gates.values()) gate.resolve();
      await settle(2);
      if (kernel.usage().compositions.total === 0) break;
    }
    await kernel.whenIdle();
    kernel.assertInvariants();

    const counts = new Map<string, number>();
    for (const id of consumed) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const [id, count] of counts) {
      assert.equal(count, 1, `run ${run}: ${id} consumed ${count} times`);
    }

    // Every message still outstanding is either queued and untouched, or held
    // by a live composition. Nothing vanished silently.
    const usage = kernel.usage();
    const outstanding = usage.messages.total;
    const queued =
      kernel.queued("k", "A").length +
      kernel.queued("k", "B").length +
      kernel.queued("k", "C").length;
    assert.equal(usage.messages.queued, queued);
    assert.equal(outstanding, usage.messages.queued + usage.messages.executing);

    // A message that was consumed was never returned afterwards.
    const returned = kernel
      .traceEntries()
      .filter((entry) => entry.kind === "return")
      .flatMap((entry) =>
        entry.kind === "return"
          ? entry.basis.members.map((member) => member.messageId)
          : [],
      );
    for (const id of returned) {
      assert.equal(counts.get(id) ?? 0, 0, `run ${run}: ${id} returned then consumed`);
    }
    assert.deepEqual(failures, []);
  }
});

test("repeated replace/revoke churn keeps the kernel consistent", async () => {
  const kernel = createKernel({
    limits: { maxMessages: 500, maxCompositions: 8 },
    adapter: () => ({ ok: true }),
  });

  for (let i = 0; i < 200; i++) {
    kernel.registerRule({ id: `r${i % 3}`, requirements: { A: 1, B: 1 } });
    kernel.addMessage({
      id: `a${i}`,
      correlationKey: `k${i % 4}`,
      channel: "A",
    });
    kernel.addMessage({
      id: `b${i}`,
      correlationKey: `k${i % 4}`,
      channel: "B",
    });
    if (i % 7 === 0) kernel.revokeRule(`r${(i + 1) % 3}`);
    if (i % 11 === 0) await settle(2);
    kernel.assertInvariants();
  }
  await settle(20);
  await kernel.whenIdle();
  kernel.assertInvariants();

  const consumed = new Set<string>();
  for (const record of kernel.allCompositions()) {
    // A returned composition gives its messages back, so only compositions that
    // actually started or are still holding messages claim them.
    if (record.status === "returned") continue;
    for (const member of record.composition.members) {
      assert.equal(
        consumed.has(member.message.id),
        false,
        `${member.message.id} held by two live compositions`,
      );
      consumed.add(member.message.id);
    }
  }
});

test("a message can appear in only one started composition across a full run", async () => {
  const startedMembers = new Map<string, string>();
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: ({ composition }) => {
      for (const member of composition.members) {
        const previous = startedMembers.get(member.message.id);
        assert.equal(
          previous,
          undefined,
          `${member.message.id} started in ${previous} and ${composition.id}`,
        );
        startedMembers.set(member.message.id, composition.id);
      }
      return { ok: true };
    },
  });
  kernel.registerRule({ id: "wide", requirements: { A: 2, B: 1 } });
  kernel.registerRule({ id: "narrow", requirements: { B: 1, C: 1 } });

  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "a3", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
    { id: "b2", correlationKey: "k", channel: "B" },
    { id: "c1", correlationKey: "k", channel: "C" },
  ]);
  await settle();
  await kernel.whenIdle();

  // Every consumed message was claimed exactly once by the in-adapter check,
  // and every message still outstanding is either queued or executing.
  const usage = kernel.usage();
  const queued =
    kernel.queued("k", "A").length +
    kernel.queued("k", "B").length +
    kernel.queued("k", "C").length;
  assert.equal(usage.messages.queued, queued);
  assert.equal(
    usage.messages.total,
    usage.messages.queued + usage.messages.executing,
  );
  assert.ok(startedMembers.size > 0);
  const fulfilledMembers = kernel
    .allCompositions()
    .filter((record) => record.status === "fulfilled")
    .flatMap((record) =>
      record.composition.members.map((member) => member.message.id),
    );
  assert.deepEqual(
    [...startedMembers.keys()].sort(),
    [...fulfilledMembers].sort(),
  );
  kernel.assertInvariants();
});
