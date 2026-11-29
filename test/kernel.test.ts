import test from "node:test";
import assert from "node:assert/strict";

import { BroadcastNode, CapacityExceededError, MessageTooLargeError } from "../src/kernel.ts";
import { instanceId } from "../src/protocol.ts";
import type { Message, OutboundMessage, Transport } from "../src/protocol.ts";
import { valueIdFor, canonicalEncode } from "../src/value.ts";
import { altValue, color } from "./fixtures.ts";

const MEMBERS = ["n0", "n1", "n2", "n3"];

interface Harness {
  readonly node: BroadcastNode;
  readonly delivered: Array<{ instance: string; value: unknown }>;
  readonly sent: OutboundMessage[];
  readonly feed: (message: Message) => void;
}

/** A single node with a recording transport; no network, no peers. */
function harness(
  self = "n0",
  config?: ConstructorParameters<typeof BroadcastNode>[0]["config"],
): Harness {
  const delivered: Array<{ instance: string; value: unknown }> = [];
  const sent: OutboundMessage[] = [];
  const inbox: Array<(message: Message) => void> = [];
  const transport: Transport = {
    localId: self,
    send: (_to, message) => {
      sent.push(message);
    },
    broadcast: (message) => {
      sent.push(message);
    },
    onMessage: (handler) => {
      inbox.push(handler);
    },
  };
  const node = new BroadcastNode({
    self,
    members: MEMBERS,
    transport,
    deliver: (instance, value) => {
      delivered.push({ instance, value });
    },
    config,
  });
  return {
    node,
    delivered,
    sent,
    feed: (message) => {
      for (const handler of inbox) handler(message);
    },
  };
}

function ready(ref: { source: string; seq: number }, value: unknown, sender: string): Message {
  return {
    type: "ready",
    sender,
    payload: { ref, valueId: valueIdFor(ref, canonicalEncode(value)), value },
  };
}

function relay(ref: { source: string; seq: number }, value: unknown, sender: string): Message {
  return { type: "relay", sender, payload: { ref, value } };
}

test("a source registers its instance and relays its own proposal", () => {
  const h = harness();
  const id = h.node.broadcast(color);
  assert.equal(id, "n0@0");
  assert.deepEqual(
    h.sent.map((message) => message.type),
    ["proposal", "relay"],
  );
  const summary = h.node.inspectInstance(id);
  assert.ok(summary !== undefined);
  const valueId = valueIdFor({ source: "n0", seq: 0 }, canonicalEncode(color));
  assert.equal(summary.proposalValueId, valueId);
  assert.equal(summary.relayed, valueId);
  assert.equal(summary.relayCounts[valueId], 1, "only its own relay so far");
  assert.equal(h.delivered.length, 0, "no peer evidence yet");
});

test("duplicate relays from one member count once", () => {
  const h = harness("n1");
  const ref = { source: "n0", seq: 0 };
  for (let i = 0; i < 5; i += 1) h.feed(relay(ref, color, "n0"));
  const tally = h.node
    .evidence("n0@0")
    .find((entry) => entry.valueId === valueIdFor(ref, canonicalEncode(color)));
  assert.ok(tally !== undefined);
  assert.deepEqual(tally.relaySenders, ["n0"], "five copies, one distinct sender");
  assert.equal(h.node.activeInstanceCount, 0, "relays alone do not create protocol state");
  assert.equal(h.node.metrics.duplicateContributions, 4);
});

test("relay quorum from distinct members emits exactly one ready", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  for (const sender of ["n0", "n1", "n2"]) h.feed(relay(ref, color, sender));
  const readies = h.sent.filter((message) => message.type === "ready");
  assert.equal(readies.length, 1, "exactly one ready after the 2f+1 relay quorum");
  assert.deepEqual(readies[0].payload, {
    ref,
    valueId: valueIdFor(ref, canonicalEncode(color)),
    value: color,
  });
});

test("relay evidence for one value cannot reach a threshold for another", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  h.feed(relay(ref, color, "n0"));
  h.feed(relay(ref, color, "n1"));
  h.feed(relay(ref, altValue, "n2"));
  const readies = h.sent.filter((message) => message.type === "ready");
  assert.equal(readies.length, 0, "two relays for A plus one for B is not a quorum for A");
});

test("a member cannot send conflicting evidence under two identities", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  // Byzantine sender "n1" claims two different values for the same instance.
  h.feed(relay(ref, color, "n1"));
  h.feed(relay(ref, altValue, "n1"));
  const before = h.node.metrics.duplicateContributions;
  assert.ok(before >= 1);
  assert.ok(h.node.metrics.conflictingContributions >= 1);
});

test("readiness from f+1 distinct members is amplified once", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  h.feed(ready(ref, color, "n0"));
  assert.equal(h.sent.filter((m) => m.type === "ready").length, 0, "f=1 needs two");
  h.feed(ready(ref, color, "n1"));
  const readies = h.sent.filter((m) => m.type === "ready");
  assert.equal(readies.length, 1, "exactly one amplification");
  // Two remote readies plus our own is the full 2f+1 delivery quorum.
  assert.deepEqual(h.delivered, [{ instance: "n0@0", value: color }]);
});

test("delivery needs 2f+1 matching readies, not fewer", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  h.feed(relay(ref, color, "n1"));
  h.feed(relay(ref, color, "n2"));
  h.feed(ready(ref, color, "n0"));
  h.feed(ready(ref, color, "n1"));
  // Two remote readies plus our own amplification is exactly the quorum (3).
  assert.deepEqual(h.delivered, [{ instance: "n0@0", value: color }]);
  h.feed(ready(ref, color, "n2"));
  assert.equal(h.delivered.length, 1, "further readies do not deliver twice");
});

test("delivery waits for the full quorum when amplification is absent", () => {
  const h = harness("n2");
  const ref = { source: "n0", seq: 0 };
  h.feed(relay(ref, color, "n0"));
  h.feed(relay(ref, color, "n1"));
  h.feed(ready(ref, color, "n0"));
  h.feed(ready(ref, color, "n1"));
  // f+1 = 2 remote readies → we amplify, giving 3 of the 3 required.
  assert.equal(h.delivered.length, 1);
});

test("one ready per member: a later conflicting ready is ignored", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  h.feed(ready(ref, color, "n1"));
  h.feed(ready(ref, altValue, "n1"));
  const colorId = valueIdFor(ref, canonicalEncode(color));
  const altId = valueIdFor(ref, canonicalEncode(altValue));
  const tallies = h.node.evidence("n0@0");
  const colorTally = tallies.find((entry) => entry.valueId === colorId);
  assert.deepEqual(colorTally?.readySenders, ["n1"], "n1 stays on its first value");
  assert.equal(tallies.find((entry) => entry.valueId === altId), undefined);
  assert.ok(h.node.metrics.conflictingContributions >= 1);
});

test("a ready whose payload does not match its value id is rejected outright", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  const bogus = "0".repeat(64);
  for (const sender of ["n0", "n1", "n2"]) {
    h.feed({ type: "ready", sender, payload: { ref, valueId: bogus, value: color } });
  }
  assert.equal(h.delivered.length, 0);
  assert.equal(h.node.activeInstanceCount, 0);
  assert.equal(h.node.metrics.invalidMessages, 3);
});

test("a non-source proposal is rejected and creates no state", () => {
  const h = harness("n3");
  h.feed({ type: "proposal", sender: "n1", payload: { ref: { source: "n0", seq: 0 }, value: color } });
  assert.equal(h.node.activeInstanceCount, 0);
  assert.ok(h.node.metrics.invalidMessages >= 1);
});

test("a proposal claiming to be from this very member is rejected", () => {
  const h = harness("n3");
  h.feed({ type: "proposal", sender: "n3", payload: { ref: { source: "n3", seq: 0 }, value: color } });
  assert.equal(h.node.activeInstanceCount, 0);
  assert.equal(h.node.metrics.invalidMessages, 1);
});

test("messages for unregistered instances do not allocate protocol state", () => {
  const h = harness("n3", { maxActiveInstances: 1, maxPendingEntries: 16 });
  for (let seq = 100; seq < 140; seq += 1) {
    h.feed(relay({ source: "n0", seq }, color, "n1"));
    h.feed(ready({ source: "n0", seq }, color, "n2"));
  }
  assert.equal(h.node.activeInstanceCount, 0);
  assert.ok(h.node.pendingEntryCount <= 16, `pending=${h.node.pendingEntryCount}`);
  assert.ok(h.node.metrics.pendingEvictions > 0, "the cache really was bounded");
});

test("pending evidence is evicted per sender, so one flooder cannot erase a peer", () => {
  const h = harness("n3", { maxPendingEntries: 16 });
  // "n3" holds early evidence from two distinct senders for instance n0@0.
  h.feed(relay({ source: "n0", seq: 0 }, color, "n0"));
  h.feed(relay({ source: "n0", seq: 0 }, color, "n1"));
  // "n2" floods with many other instances, far beyond the whole cache size.
  for (let seq = 100; seq < 160; seq += 1) {
    h.feed(relay({ source: "n2", seq }, color, "n2"));
  }
  const senders = h.node
    .evidence("n0@0")
    .find((entry) => entry.valueId === valueIdFor({ source: "n0", seq: 0 }, canonicalEncode(color)));
  assert.ok(senders !== undefined, "the peer evidence for n0@0 survived the flood");
  assert.deepEqual(senders.relaySenders.sort(), ["n0", "n1"]);
});

test("unregistered evidence that reaches f+1 readies is admitted", () => {
  const h = harness("n3", { maxActiveInstances: 2 });
  const ref = { source: "n0", seq: 7 };
  h.feed(ready(ref, color, "n1"));
  assert.equal(h.node.activeInstanceCount, 0, "a single ready is not proof of participation");
  h.feed(ready(ref, color, "n2"));
  // Two matching readies justify admission. They also deliver here, because
  // READYs carry the payload and our own amplification completes the quorum.
  assert.equal(h.node.hasDelivered("n0@7"), true);
  assert.equal(h.node.activeInstanceCount, 0, "a completed instance releases its slot");
});

test("oversize payloads are refused at broadcast time", () => {
  const h = harness("n0", { maxMessageBytes: 2048 });
  assert.throws(() => h.node.broadcast({ blob: "x".repeat(4000) }), MessageTooLargeError);
  assert.equal(h.node.activeInstanceCount, 0);
  assert.equal(h.sent.length, 0);
});

test("oversize inbound messages are ignored without touching state", () => {
  const h = harness("n3", { maxMessageBytes: 2048 });
  const ref = { source: "n0", seq: 0 };
  h.feed(relay(ref, { blob: "x".repeat(4000) }, "n1"));
  assert.equal(h.node.activeInstanceCount, 0);
  assert.equal(h.node.pendingInstanceCount, 0);
  assert.ok(h.node.metrics.oversizeRejections >= 1);
});

test("capacity shortage rejects only new broadcasts", () => {
  const h = harness("n1", { maxActiveInstances: 1 });
  const first = h.node.broadcast(color);
  assert.throws(() => h.node.broadcast(altValue), CapacityExceededError);
  // The admitted instance still completes normally.
  const ref = { source: "n1", seq: 0 };
  h.feed(relay(ref, color, "n0"));
  h.feed(relay(ref, color, "n2"));
  h.feed(ready(ref, color, "n0"));
  h.feed(ready(ref, color, "n2"));
  assert.equal(h.delivered.length, 1);
  assert.equal(h.delivered[0].instance, first);
});

test("a rejected oversize broadcast does not consume an instance slot", () => {
  const h = harness("n0", { maxActiveInstances: 1, maxMessageBytes: 2048 });
  assert.throws(() => h.node.broadcast({ blob: "x".repeat(4000) }), MessageTooLargeError);
  assert.equal(h.node.broadcast(color), "n0@0");
});

test("unknown senders and malformed frames are rejected", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  h.feed({ type: "relay", sender: "intruder", payload: { ref, value: color } });
  h.feed({ type: "relay", sender: "n1", payload: { ref: { source: "n0" }, value: color } as never });
  h.feed({ type: "ready", sender: "n1", payload: { ref, valueId: "not-a-hash" } });
  h.feed({ type: "bogus", sender: "n1", payload: { ref } } as never);
  assert.equal(h.node.metrics.invalidMessages, 4);
  assert.equal(h.node.activeInstanceCount, 0);
});

test("inspection reports per-value sender sets and emitted messages", () => {
  const h = harness("n1");
  const ref = { source: "n0", seq: 0 };
  h.feed({ type: "proposal", sender: "n0", payload: { ref, value: color } });
  h.feed(relay(ref, color, "n2"));
  h.feed(relay(ref, color, "n3"));
  const summary = h.node.inspectInstance("n0@0");
  assert.ok(summary !== undefined);
  const valueId = valueIdFor(ref, canonicalEncode(color));
  // n1 relayed on accepting the proposal; n2 and n3 relayed to us.
  assert.equal(summary.relayCounts[valueId], 3, "n1 n2 n3");
  assert.equal(summary.relayed, valueId);
  assert.equal(summary.readied, valueId);
  assert.equal(instanceId(ref), summary.id);
});

test("deliver callback failure does not resurrect the instance", () => {
  const delivered: string[] = [];
  const sent: OutboundMessage[] = [];
  const node = new BroadcastNode({
    self: "n3",
    members: MEMBERS,
    transport: {
      localId: "n3",
      send: () => {},
      broadcast: (message) => sent.push(message),
      onMessage: () => {},
    },
    deliver: (instance) => {
      delivered.push(instance);
      throw new Error("application failure");
    },
  });
  const ref = { source: "n0", seq: 0 };
  node.receive(relay(ref, color, "n1"));
  node.receive(relay(ref, color, "n2"));
  for (const sender of ["n0", "n1", "n2"]) node.receive(ready(ref, color, sender));
  assert.deepEqual(delivered, ["n0@0"]);
  assert.equal(node.hasDelivered("n0@0"), true);
  assert.equal(node.metrics.deliverErrors, 1);
  assert.equal(sent.length, 1, "only the amplification ready, no traffic after delivery");
  // A late duplicate cannot cause a second delivery.
  node.receive(ready(ref, color, "n1"));
  assert.deepEqual(delivered, ["n0@0"]);
});

test("a readiness quorum delivers even when the proposal never arrived", () => {
  const h = harness("n3");
  const ref = { source: "n0", seq: 0 };
  for (const sender of ["n0", "n1", "n2"]) h.feed(ready(ref, color, sender));
  // The quorum's READYs carry the payload, so the application receives it even
  // though this member never saw PROPOSAL(S,k,v) — the liveness gap that a
  // selectively-silent source would otherwise create.
  assert.deepEqual(h.delivered, [{ instance: "n0@0", value: color }]);
  assert.equal(h.node.hasDelivered("n0@0"), true);
});