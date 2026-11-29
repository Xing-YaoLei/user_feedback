import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/index.ts";

test("a 2xA + 1xB rule never accepts a partial group", async () => {
  const calls: string[][] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: ({ composition }) => {
      calls.push(composition.members.map((member) => member.message.id));
      return { ok: true };
    },
  });
  kernel.registerRule({ id: "pair", requirements: { A: 2, B: 1 } });

  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  // One A short: nothing reserved, nothing dispatched.
  assert.equal(kernel.allCompositions().length, 0);
  await kernel.whenIdle();
  assert.deepEqual(calls, []);

  kernel.addMessages([
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "a3", correlationKey: "k", channel: "A" },
  ]);
  await kernel.whenIdle();
  // First group takes a1,a2; a3 is left waiting for a B.
  assert.deepEqual(calls, [["a1", "a2", "b1"]]);
  assert.deepEqual(kernel.queued("k", "A"), ["a3"]);
  assert.deepEqual(kernel.queued("k", "B"), []);
});

test("two rules competing for a 2xA+1xB pool get disjoint, complete groups", async () => {
  const groups: string[][] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: ({ composition }) => {
      groups.push(composition.members.map((member) => member.message.id));
      return { ok: true };
    },
  });
  kernel.registerRule({ id: "aaa-b", requirements: { A: 2, B: 1 } });
  kernel.registerRule({ id: "a-b", requirements: { A: 1, B: 1 } });

  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "a3", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
    { id: "b2", correlationKey: "k", channel: "B" },
  ]);
  await kernel.whenIdle();

  // Both groups formed exactly once, with no shared member.
  const seen = new Set<string>();
  for (const group of groups) {
    for (const id of group) {
      assert.equal(seen.has(id), false, `${id} appears in two groups`);
      seen.add(id);
    }
  }
  // Every formed group is a valid shape for some rule.
  for (const group of groups) {
    const aCount = group.filter((id) => id.startsWith("a")).length;
    const bCount = group.filter((id) => id.startsWith("b")).length;
    assert.ok(
      (aCount === 2 && bCount === 1) || (aCount === 1 && bCount === 1),
      `invalid group ${group.join(",")}`,
    );
  }
  assert.equal(seen.size, 4); // a1,a2,a3 + b1,b2 minus one leftover
  kernel.assertInvariants();
});

test("replacing a rule before start hands its reserved messages to the new revision", async () => {
  const dispatched: { revision: number; ids: string[] }[] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: ({ composition }) => {
      dispatched.push({
        revision: composition.rule.revision,
        ids: composition.members.map((member) => member.message.id),
      });
      return { ok: true };
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  // Reservation happened synchronously, dispatch is still a microtask away.
  const before = kernel.allCompositions();
  assert.equal(before.length, 1);
  assert.equal(before[0]!.status, "reserved");
  assert.equal(before[0]!.composition.rule.revision, 1);

  // Replace the rule before that microtask runs.
  const replacement = kernel.registerRule({
    id: "r",
    requirements: { A: 1, B: 1 },
  });
  assert.equal(replacement.previousRevision, 1);
  assert.equal(replacement.returned.length, 1);
  assert.equal(replacement.returned[0]!.compositionId, before[0]!.compositionId);

  await kernel.whenIdle();

  // Only the new revision ever reached the adapter, with the same messages.
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]!.revision, 2);
  assert.deepEqual(dispatched[0]!.ids, ["a1", "b1"]);

  // The old composition is recorded as returned, never started or fulfilled.
  const oldRecord = kernel.getComposition(before[0]!.compositionId);
  assert.equal(oldRecord?.status, "returned");
});

test("a rule that requires a channel no message ever uses stays idle", async () => {
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, Z: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "a2", correlationKey: "k", channel: "A" },
  ]);
  await kernel.whenIdle();
  assert.equal(kernel.allCompositions().length, 0);
  assert.deepEqual(kernel.queued("k", "A"), ["a1", "a2"]);
  kernel.assertInvariants();
});

test("requirements are normalized to a stable channel order", () => {
  const kernel = createKernel({
    limits: { maxMessages: 10, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  const registered = kernel.registerRule({
    id: "r",
    requirements: { Z: 1, A: 2, M: 1 },
  });
  assert.deepEqual(registered.rule.channels, ["A", "M", "Z"]);
  assert.deepEqual(registered.rule.requirements, { A: 2, M: 1, Z: 1 });
});

test("a composition's members are ordered by channel then registration", async () => {
  let captured: string[] = [];
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: ({ composition }) => {
      captured = composition.members.map(
        (member) => `${member.channel}:${member.message.id}`,
      );
      return { ok: true };
    },
  });
  kernel.registerRule({ id: "r", requirements: { B: 1, A: 2 } });
  kernel.addMessages([
    { id: "b1", correlationKey: "k", channel: "B" },
    { id: "a2", correlationKey: "k", channel: "A" },
    { id: "a1", correlationKey: "k", channel: "A" },
  ]);
  await kernel.whenIdle();
  assert.deepEqual(captured, ["A:a2", "A:a1", "B:b1"]);
});
