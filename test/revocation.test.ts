import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/index.ts";
import type { DispatchRecord } from "../src/index.ts";

interface Gate {
  readonly entered: Promise<DispatchRecord>;
  release(): void;
}

/** A kernel whose dispatch start waits for an explicit release. */
function gatedKernel() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let firstEntered!: (record: DispatchRecord) => void;
  const entered = new Promise<DispatchRecord>((resolve) => {
    firstEntered = resolve;
  });
  const adapterCalls: string[] = [];
  const kernel = createKernel<{ ok: true }>({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: ({ composition }) => {
      adapterCalls.push(composition.id);
      return { ok: true };
    },
    beforeStart: async (record) => {
      firstEntered(record);
      await released;
    },
  });
  return { kernel, adapterCalls, gate: { entered, release } satisfies Gate };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("revocation before start returns the whole group at its original positions", async () => {
  const { kernel, adapterCalls, gate } = gatedKernel();
  const rule = kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  const [a1, b1] = kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);

  const pending = await gate.entered;
  assert.equal(pending.status, "reserved");

  // A message registered while the start barrier is pending must never jump
  // ahead of the messages that are about to be returned.
  kernel.addMessage({ id: "a-new", correlationKey: "k", channel: "A" });

  const revocation = kernel.revokeRule("r", rule.rule.revision);
  assert.equal(revocation.revoked, true);
  assert.equal(revocation.returned.length, 1);

  const [returned] = revocation.returned;
  assert.ok(returned);
  assert.equal(returned.complete, true);
  assert.equal(returned.reason, "rule-revoked");
  assert.deepEqual(
    returned.members.map((member) => member.messageId),
    ["a1", "b1"],
  );
  // a1 sits at position 0 even though a-new is already queued at position 1.
  assert.deepEqual(kernel.queued("k", "A"), ["a1", "a-new"]);
  assert.deepEqual(kernel.queued("k", "B"), ["b1"]);
  assert.deepEqual(
    returned.members.map((member) => member.position),
    [0, 0],
  );

  gate.release();
  await kernel.whenIdle();
  // The composition never started, so the adapter must never have seen it.
  assert.deepEqual(adapterCalls, []);
  assert.equal(kernel.usage().messages.reserved, 0);
  assert.equal(kernel.usage().messages.executing, 0);

  const traceKinds = kernel.traceEntries().map((entry) => entry.kind);
  assert.ok(traceKinds.includes("return"));
  assert.ok(!traceKinds.includes("started"));

  const composition = kernel.getComposition(returned.compositionId);
  assert.equal(composition?.status, "returned");
  kernel.assertInvariants();
});

test("revocation after start does not return work that already began", async () => {
  const gate = deferred<void>();
  const adapterCalls: string[] = [];
  let startNotified: (record: DispatchRecord) => void = () => {};
  const started = new Promise<DispatchRecord>((resolve) => {
    startNotified = resolve;
  });
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: ({ composition }) => {
      adapterCalls.push(composition.id);
      return gate.promise.then(() => ({ ok: true }));
    },
    notify: (event) => {
      if (event.type === "composition-started") startNotified(event.record);
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);

  const record = await started;
  assert.equal(record.status, "started");
  const revocation = kernel.revokeRule("r");
  assert.equal(revocation.revoked, true);
  assert.deepEqual(revocation.returned, []);
  assert.deepEqual(revocation.draining, [record.compositionId]);
  assert.equal(kernel.queued("k", "A").length, 0);
  assert.equal(kernel.getComposition(record.compositionId)?.status, "started");

  gate.resolve();
  await kernel.whenIdle();
  assert.equal(kernel.getComposition(record.compositionId)?.status, "fulfilled");
  assert.deepEqual(adapterCalls, [record.compositionId]);
});

test("a revoked composition's messages are consumed exactly once by a later rule", async () => {
  const { kernel, adapterCalls, gate } = gatedKernel();
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);

  await gate.entered;
  kernel.revokeRule("r");
  gate.release();

  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  await kernel.whenIdle();

  assert.equal(adapterCalls.length, 1);
  const composition = kernel.allCompositions().at(-1)!;
  assert.deepEqual(
    composition.composition.members.map((member) => member.message.id),
    ["a1", "b1"],
  );
  assert.equal(composition.status, "fulfilled");

  const consumed = kernel
    .traceEntries()
    .filter((entry) => entry.kind === "selection")
    .map((entry) => entry.kind);
  assert.equal(consumed.length, 2); // one selection per rule attempt
  assert.equal(kernel.usage().messages.total, 0);
  kernel.assertInvariants();
});

test("replacing a rule creates a new revision and returns only unstarted work", async () => {
  const gate = deferred<void>();
  const starts: DispatchRecord[] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => gate.promise.then(() => ({ ok: true })),
    beforeStart: () => gate.promise,
    notify: (event) => {
      if (event.type === "composition-started") starts.push(event.record);
    },
  });

  const first = kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  assert.equal(first.rule.revision, 1);
  assert.equal(first.previousRevision, undefined);

  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  // A second full group is reserved while the first is still behind the start
  // barrier. Both belong to revision 1.
  kernel.addMessages([
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "b2", correlationKey: "k", channel: "B" },
  ]);
  assert.equal(kernel.allCompositions().length, 2);
  assert.equal(starts.length, 0);

  const second = kernel.registerRule({ id: "r", requirements: { A: 1, B: 1, C: 1 } });
  assert.equal(second.rule.revision, 2);
  assert.equal(second.previousRevision, 1);
  const returnedIds = second.returned
    .flatMap((basis) => basis.members.map((member) => member.messageId))
    .sort();
  // Both unstarted revision-1 groups are returned whole; nothing started, so
  // nothing drains.
  assert.deepEqual(returnedIds, ["a1", "a2", "b1", "b2"]);
  assert.deepEqual(second.draining, []);
  assert.deepEqual(kernel.queued("k", "A"), ["a1", "a2"]);
  assert.deepEqual(kernel.queued("k", "B"), ["b1", "b2"]);
  assert.equal(kernel.getRule("r")?.revision, 2);

  // Revision 2 needs a C that never arrives, so nothing else is reserved.
  assert.equal(kernel.allCompositions().filter((c) => c.status === "reserved").length, 0);
  gate.resolve();
  await kernel.whenIdle();
  assert.equal(starts.length, 0);
  kernel.assertInvariants();
});

test("an old revision's dispatch reply cannot undo the new revision's composition", async () => {
  const firstOutcome = deferred<{ ok: true }>();
  const secondOutcome = deferred<{ ok: true }>();
  const pendingAdapters: Array<ReturnType<typeof deferred<{ ok: true }>>> = [];
  const failures: Array<{ compositionId: string; revision: number }> = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => {
      const outcome = pendingAdapters.length === 0 ? firstOutcome : secondOutcome;
      pendingAdapters.push(outcome);
      return outcome.promise;
    },
    notify: (event) => {
      if (event.type === "composition-failed") {
        failures.push({
          compositionId: event.failure.compositionId,
          revision: event.failure.revision,
        });
      }
    },
  });

  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  const firstComposition = kernel.allCompositions()[0]!;
  assert.equal(firstComposition.status, "started");

  // Replacing the rule must not disturb work that already started.
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  assert.equal(kernel.getComposition(firstComposition.compositionId)?.status, "started");

  kernel.addMessages([
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "b2", correlationKey: "k", channel: "B" },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  const secondComposition = kernel.allCompositions()[1]!;
  assert.equal(secondComposition.composition.rule.revision, 2);
  assert.equal(secondComposition.status, "started");

  // The old revision's dispatch fails after the new revision is under way.
  firstOutcome.reject(new Error("old revision broke"));
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.revision, 1);
  assert.deepEqual(kernel.queued("k", "A"), []);
  assert.equal(
    kernel.getComposition(secondComposition.compositionId)?.status,
    "started",
  );
  assert.equal(kernel.getRule("r")?.revision, 2);

  secondOutcome.resolve({ ok: true });
  await kernel.whenIdle();
  assert.equal(
    kernel.getComposition(secondComposition.compositionId)?.status,
    "fulfilled",
  );
  kernel.assertInvariants();
});

test("a stale revocation handle cannot revoke a newer revision", async () => {
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });

  const stale = kernel.revokeRule("r", 1);
  assert.equal(stale.revoked, false);
  assert.equal(stale.reason, "revision-not-active");
  assert.equal(kernel.getRule("r")?.revision, 2);

  const unknown = kernel.revokeRule("never-existed");
  assert.equal(unknown.revoked, false);
  assert.equal(unknown.reason, "unknown-rule");

  const fresh = kernel.revokeRule("r", 2);
  assert.equal(fresh.revoked, true);
  assert.equal(kernel.getRule("r"), undefined);
});

test("revocation racing dispatch start never loses or duplicates a message", async () => {
  // Sweep the point at which the revocation lands across the start barrier.
  for (let releaseAfterRevoke = 0; releaseAfterRevoke < 3; releaseAfterRevoke++) {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const consumed: string[] = [];
    const startedCompositions: string[] = [];
    const kernel = createKernel({
      limits: { maxMessages: 100, maxCompositions: 10 },
      adapter: ({ composition }) => {
        startedCompositions.push(composition.id);
        return { ok: true };
      },
      beforeStart: () => barrier,
      notify: (event) => {
        if (event.type === "message-consumed") consumed.push(event.messageId);
      },
    });

    kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
    kernel.addMessages([
      { id: "a1", correlationKey: "k", channel: "A" },
      { id: "b1", correlationKey: "k", channel: "B" },
    ]);

    for (let turn = 0; turn < releaseAfterRevoke; turn++) await Promise.resolve();
    const revocation = kernel.revokeRule("r");
    for (let turn = 0; turn < releaseAfterRevoke; turn++) await Promise.resolve();
    release();
    await kernel.whenIdle();

    // Either the group started (startedCompositions has it, messages consumed
    // once) or it was returned and no work was consumed. Never both.
    if (startedCompositions.length > 0) {
      assert.equal(revocation.returned.length, 0);
      assert.deepEqual([...consumed].sort(), ["a1", "b1"]);
    } else {
      assert.equal(revocation.returned.length, 1);
      assert.deepEqual(consumed, []);
      assert.deepEqual(kernel.queued("k", "A"), ["a1"]);
      assert.deepEqual(kernel.queued("k", "B"), ["b1"]);
    }
    kernel.assertInvariants();
  }
});

test("every message is consumed at most once over an interleaved run", async () => {
  const gate = deferred<void>();
  const consumed: string[] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => gate.promise.then(() => ({ ok: true })),
    notify: (event) => {
      if (event.type === "message-consumed") consumed.push(event.messageId);
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  await Promise.resolve();
  await Promise.resolve();

  kernel.revokeRule("r"); // started: drains
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "b2", correlationKey: "k", channel: "B" },
  ]);
  await Promise.resolve();
  gate.resolve();
  await kernel.whenIdle();

  const counts = new Map<string, number>();
  for (const id of consumed) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [id, count] of counts) {
    assert.equal(count, 1, `${id} consumed ${count} times`);
  }
  assert.equal(counts.size, 4);
  kernel.assertInvariants();
});
