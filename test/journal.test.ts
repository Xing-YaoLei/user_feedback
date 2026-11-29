import test from "node:test";
import assert from "node:assert/strict";
import { createKernel } from "../src/index.ts";
import { MemoryJournal, recoverKernel } from "../src/journal.ts";
import type { JournalEntry } from "../src/index.ts";

test("the journal records every committed transition before it is notified", async () => {
  const journal = new MemoryJournal();
  const seen: string[] = [];
  let journalLengthAtNotify = -1;
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    journal: journal.sink,
    notify: (event) => {
      seen.push(event.type);
      if (event.type === "composition-reserved") {
        journalLengthAtNotify = journal.all().length;
      }
    },
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  await kernel.whenIdle();

  const types = journal.all().map((entry) => entry.type);
  assert.deepEqual(types, [
    "rule",
    "message",
    "message",
    "reserved",
    "started",
    "fulfilled",
  ]);
  // The reservation was already durable when the notification fired.
  assert.equal(journalLengthAtNotify, 4);
  assert.ok(seen.includes("composition-fulfilled"));
});

test("a crashed-before-start reservation is replayed without its messages", async () => {
  // Build a journal, then truncate it right after the reservation to simulate a
  // crash before dispatch started.
  const journal = new MemoryJournal();
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => new Promise(() => {}), // never resolves: process "dies" here
    beforeStart: () => new Promise(() => {}),
    journal: journal.sink,
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  assert.equal(journal.all().at(-1)!.type, "reserved");

  const recovered = recoverKernel(journal.all(), {
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  assert.deepEqual(recovered.unresolved, []);
  assert.deepEqual(recovered.interruptedReservations, ["c1"]);
  assert.deepEqual(
    recovered.restoredMessages.map((message) => message.id),
    ["a1", "b1"],
  );
  await recovered.kernel.whenIdle();
  // The group is rebuilt and dispatched in the new process.
  assert.equal(recovered.kernel.allCompositions().length, 1);
  assert.deepEqual(
    recovered.kernel
      .allCompositions()[0]!
      .composition.members.map((member) => member.message.id),
    ["a1", "b1"],
  );
});

test("a crash after start withholds started messages from automatic retry", async () => {
  const journal = new MemoryJournal();
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => new Promise(() => {}),
    journal: journal.sink,
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(journal.all().at(-1)!.type, "started");

  const recovered = recoverKernel(journal.all(), {
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  assert.deepEqual(
    recovered.unresolved.map((entry) => entry.compositionId),
    ["c1"],
  );
  assert.equal(recovered.unresolved[0]!.retried, false);
  assert.deepEqual(
    recovered.unresolved[0]!.memberIds,
    ["a1", "b1"],
  );
  // Withheld: no composition is re-formed for messages that may have run.
  assert.deepEqual(recovered.restoredMessages, []);
  await recovered.kernel.whenIdle();
  assert.equal(recovered.kernel.allCompositions().length, 0);
});

test("fulfilled messages are not replayed", async () => {
  const journal = new MemoryJournal();
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    journal: journal.sink,
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
    { id: "a2", correlationKey: "k", channel: "A" },
  ]);
  await kernel.whenIdle();

  const recovered = recoverKernel(journal.all(), {
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  assert.deepEqual(recovered.unresolved, []);
  assert.deepEqual(recovered.interruptedReservations, []);
  assert.deepEqual(
    recovered.restoredMessages.map((message) => message.id),
    ["a2"],
  );
  assert.deepEqual(recovered.kernel.queued("k", "A"), ["a2"]);
});

test("recovery re-registers only the active revision of a replaced rule", async () => {
  const journal = new MemoryJournal();
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    journal: journal.sink,
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.registerRule({ id: "r", requirements: { A: 2 } });
  await kernel.whenIdle();

  const recovered = recoverKernel(journal.all(), {
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  assert.deepEqual(recovered.activeRules, [
    { id: "r", revision: 1, journalRevision: 2 },
  ]);
  assert.deepEqual(recovered.kernel.getRule("r")?.requirements, { A: 2 });
});

test("recovery drops a revoked rule and frees its unstarted messages", async () => {
  const journal = new MemoryJournal();
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => new Promise(() => {}),
    beforeStart: () => new Promise(() => {}),
    journal: journal.sink,
  });
  kernel.registerRule({ id: "r", requirements: { A: 1, B: 1 } });
  kernel.addMessages([
    { id: "a1", correlationKey: "k", channel: "A" },
    { id: "b1", correlationKey: "k", channel: "B" },
  ]);
  kernel.revokeRule("r");

  const recovered = recoverKernel(journal.all(), {
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  assert.deepEqual(recovered.activeRules, []);
  assert.deepEqual(recovered.unresolved, []);
  assert.deepEqual(recovered.interruptedReservations, []);
  // Returned messages are queued again, and with no rules nothing consumes them.
  assert.deepEqual(recovered.kernel.queued("k", "A"), ["a1"]);
  assert.deepEqual(recovered.kernel.queued("k", "B"), ["b1"]);
});

test("journal entries are plain data that can be serialized and replayed", async () => {
  const journal = new MemoryJournal();
  const kernel = createKernel({
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
    journal: journal.sink,
  });
  kernel.registerRule({ id: "r", requirements: { A: 1 } });
  kernel.addMessage({ id: "a1", correlationKey: "k", channel: "A" });
  await kernel.whenIdle();

  const stringified = JSON.stringify(journal.all());
  const parsed = JSON.parse(stringified) as JournalEntry[];
  const recovered = recoverKernel(parsed, {
    limits: { maxMessages: 100, maxCompositions: 10 },
    adapter: () => ({ ok: true }),
  });
  assert.deepEqual(recovered.activeRules, [
    { id: "r", revision: 1, journalRevision: 1 },
  ]);
  assert.equal(recovered.kernel.getRule("r")?.id, "r");
});
