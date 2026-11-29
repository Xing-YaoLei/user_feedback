import test from "node:test";
import assert from "node:assert/strict";

import { BroadcastNode, CapacityExceededError } from "../src/kernel.ts";
import { Cluster } from "../src/sim.ts";
import { instanceId } from "../src/protocol.ts";
import type { Message } from "../src/protocol.ts";
import { canonicalEncode, valueIdFor } from "../src/value.ts";
import { seededRandom } from "../src/transport.ts";
import { altValue, color } from "./fixtures.ts";

const MEMBERS = ["a", "b", "c", "d"];

test("a flood of new-instance traffic cannot displace an admitted instance", () => {
  const cluster = new Cluster({ members: MEMBERS, byzantine: ["d"] });
  const adversary = cluster.adversary("d");
  const honest = cluster.get("a").node.broadcast(color);
  // Before any draining, the faulty member floods evidence for thousands of
  // instances that nobody admitted.
  for (let seq = 0; seq < 500; seq += 1) {
    adversary.relay({ source: "d", seq }, { junk: seq });
    adversary.ready({ source: "d", seq }, { junk: seq });
  }
  cluster.drain("shuffle");
  for (const member of ["a", "b", "c"]) {
    assert.deepEqual(
      cluster.delivered(member).map((record) => record.instance),
      [honest],
      `${member} completed the admitted instance despite the flood`,
    );
  }
  for (const member of ["a", "b", "c"]) {
    const node = cluster.get(member).node;
    assert.ok(node.activeInstanceCount <= 64, "active state stays bounded");
    assert.ok(node.pendingEntryCount <= 256, "pending evidence stays bounded");
  }
});

test("one sender contributes at most once per value, however many copies", () => {
  const handlers: Array<(message: Message) => void> = [];
  const node = new BroadcastNode({
    self: "d",
    members: MEMBERS,
    transport: {
      localId: "d",
      send: () => {},
      broadcast: () => {},
      onMessage: (handler) => handlers.push(handler),
    },
    deliver: () => {},
  });
  const ref = { source: "a", seq: 0 };
  const valueId = valueIdFor(ref, canonicalEncode(color));
  for (let i = 0; i < 1000; i += 1) {
    node.receive({
      type: "ready",
      sender: "a",
      payload: { ref, valueId, value: color },
    });
  }
  const tally = node.evidence(instanceId(ref)).find((entry) => entry.valueId === valueId);
  assert.ok(tally !== undefined);
  assert.deepEqual(tally.readySenders, ["a"]);
  assert.equal(node.metrics.duplicateContributions, 999);
  assert.equal(node.activeInstanceCount, 0, "one sender never forms a quorum");
});

test("one sender cannot fill an admitted instance's evidence with variants", () => {
  const h = new Cluster({ members: MEMBERS, byzantine: ["d"] });
  const adversary = h.adversary("d");
  const honest = h.get("a").node.broadcast(color);
  for (let i = 0; i < 200; i += 1) {
    adversary.ready({ source: "a", seq: 0 }, { variant: i });
  }
  h.drain("shuffle");
  for (const member of ["a", "b", "c"]) {
    const tallies = h.get(member).node.evidence(honest);
    for (const tally of tallies) {
      assert.ok(
        tally.readySenders.length <= MEMBERS.length,
        `ready senders ${tally.readySenders.length} exceeds member count`,
      );
    }
  }
});

test("capacity is per member: a busy source still accepts traffic for admitted work", () => {
  const cluster = new Cluster({ members: MEMBERS, config: { maxActiveInstances: 1 } });
  // "a" admits one instance and keeps it open (no drain yet).
  const first = cluster.get("a").node.broadcast(color);
  assert.throws(() => cluster.get("a").node.broadcast(altValue), CapacityExceededError);
  // "b" is not at capacity and broadcasts its own instance; both must finish.
  const second = cluster.get("b").node.broadcast(altValue);
  cluster.drain("fifo");
  for (const member of MEMBERS) {
    const ids = cluster.delivered(member).map((record) => record.instance).sort();
    assert.deepEqual(ids, [first, second].sort(), `${member}`);
  }
});

test("an admitted instance keeps processing even when the pending cache is full", () => {
  const cluster = new Cluster({
    members: MEMBERS,
    config: { maxPendingEntries: 8, maxActiveInstances: 8 },
    byzantine: ["d"],
  });
  const adversary = cluster.adversary("d");
  const honest = cluster.get("c").node.broadcast(color);
  // Fill the pending cache with traffic for instances nobody registered.
  for (let seq = 0; seq < 200; seq += 1) {
    adversary.relay({ source: "d", seq }, { noise: seq });
  }
  cluster.drain("shuffle");
  for (const member of ["a", "b", "c"]) {
    assert.equal(cluster.get(member).node.hasDelivered(honest), true, `${member}`);
  }
});

test("randomized operations keep agreement and the resource bounds", () => {
  for (const seed of [11, 29, 31, 47, 53, 97]) {
    const rng = seededRandom(seed);
    const cluster = new Cluster({
      members: MEMBERS,
      byzantine: ["d"],
      random: rng,
      config: { maxActiveInstances: 4, maxPendingEntries: 32 },
      extraCopies: () => (rng() < 0.3 ? 1 : 0),
    });
    const adversary = cluster.adversary("d");
    const correct = ["a", "b", "c"];
    const started: string[] = [];

    for (let step = 0; step < 60; step += 1) {
      const roll = rng();
      if (roll < 0.2) {
        const source = correct[Math.floor(rng() * correct.length)];
        const value = { seed, step, payload: Math.floor(rng() * 1000) };
        try {
          started.push(cluster.get(source).node.broadcast(value));
        } catch (error) {
          assert.ok(error instanceof CapacityExceededError, String(error));
        }
      } else if (roll < 0.35) {
        const ref = { source: "d", seq: Math.floor(rng() * 10) };
        if (rng() < 0.5) adversary.propose(ref, { forged: step }, correct);
        else adversary.relay(ref, { forged: step }, correct);
      } else {
        cluster.stepTimes(1 + Math.floor(rng() * 4), "shuffle", rng);
      }
    }
    cluster.drain("shuffle");

    const agreement = cluster.agreement();
    assert.deepEqual(agreement.problems, [], `seed ${seed}`);

    // Every honest broadcast that was admitted must be delivered by every
    // surviving correct member.
    const delivered = new Set(
      correct.flatMap((member) => cluster.delivered(member).map((record) => record.instance)),
    );
    for (const id of started) {
      assert.equal(delivered.has(id), true, `seed ${seed}: ${id} never delivered`);
      for (const member of correct) {
        assert.equal(cluster.get(member).node.hasDelivered(id), true, `seed ${seed}: ${member} missing ${id}`);
      }
    }

    for (const member of correct) {
      const node = cluster.get(member).node;
      assert.ok(node.activeInstanceCount <= 4);
      assert.ok(node.pendingEntryCount <= 32);
      assert.equal(node.inspect().length, node.activeInstanceCount);
    }
  }
});
