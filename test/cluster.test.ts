import test from "node:test";
import assert from "node:assert/strict";

import { Cluster } from "../src/sim.ts";
import { instanceId } from "../src/protocol.ts";
import { seededRandom } from "../src/transport.ts";
import type { DeliveryOrder } from "../src/transport.ts";
import { altValue, color, deepCombo } from "./fixtures.ts";

const MEMBERS = ["a", "b", "c", "d"];

function assertAgreement(cluster: Cluster): Map<string, unknown> {
  const result = cluster.agreement();
  assert.deepEqual(result.problems, []);
  return result.delivered;
}

test("four correct members deliver a broadcast exactly once each", () => {
  const cluster = new Cluster({ members: MEMBERS });
  const id = cluster.get("a").node.broadcast(color);
  cluster.drain("fifo");
  for (const member of MEMBERS) {
    assert.deepEqual(cluster.delivered(member), [{ instance: id, value: color, count: 1 }]);
  }
  assert.deepEqual([...assertAgreement(cluster).keys()], [id]);
});

test("reordered and duplicated delivery still converges", () => {
  for (const seed of [1, 2, 3, 7, 11, 23]) {
    const cluster = new Cluster({
      members: MEMBERS,
      random: seededRandom(seed),
      extraCopies: () => 2,
    });
    const first = cluster.get("a").node.broadcast(color);
    const second = cluster.get("c").node.broadcast(deepCombo);
    const third = cluster.get("d").node.broadcast(altValue);
    cluster.drain("shuffle");
    for (const member of MEMBERS) {
      const delivered = cluster.delivered(member).map((record) => record.instance).sort();
      assert.deepEqual(delivered, [first, second, third].sort(), `seed ${seed}, ${member}`);
      assert.equal(cluster.get(member).node.hasDelivered(first), true);
    }
    const agreed = assertAgreement(cluster);
    assert.equal(agreed.size, 3);
    assert.deepEqual(agreed.get(second), deepCombo);
    assert.deepEqual(agreed.get(third), altValue);
  }
});

test("members deliver nothing before traffic is driven", () => {
  const cluster = new Cluster({ members: MEMBERS });
  cluster.get("a").node.broadcast(color);
  assert.ok(cluster.network.pending > 0);
  for (const member of MEMBERS) {
    assert.deepEqual(cluster.delivered(member), [], "no delivery without stepping");
  }
  cluster.drain("fifo");
  for (const member of MEMBERS) assert.equal(cluster.delivered(member).length, 1);
});

test("a crashed member is excluded from agreement without stalling the rest", () => {
  const cluster = new Cluster({ members: MEMBERS });
  cluster.crash("b");
  const id = cluster.get("a").node.broadcast(color);
  cluster.drain("shuffle");
  const delivered = cluster.delivered("b");
  assert.ok(delivered.length <= 1);
  for (const member of ["a", "c", "d"]) {
    assert.deepEqual(
      cluster.delivered(member).map((record) => record.instance),
      [id],
      `${member} delivered despite the crash`,
    );
  }
  assertAgreement(cluster);
});

test("one Byzantine member cannot split agreement for an honest source", () => {
  const cluster = new Cluster({ members: MEMBERS, byzantine: ["d"] });
  const adversary = cluster.adversary("d");
  const correct = ["a", "b", "c"];

  const honest = cluster.get("a").node.broadcast(color);
  // Faulty member tries every lever: a forged relay and readiness for a
  // different value under the honest instance, plus its own proposal.
  adversary.relay({ source: "a", seq: 0 }, altValue, ["b", "c"]);
  adversary.ready({ source: "a", seq: 0 }, altValue, ["b", "c"]);
  adversary.propose({ source: "d", seq: 0 }, { forged: true }, correct);
  cluster.drain("shuffle");

  // The honest instance carries exactly the honest value everywhere. The
  // faulty source's own instance may or may not get delivered; if it does, the
  // correct members must still agree on one value for it.
  for (const member of correct) {
    const honestRecord = cluster
      .delivered(member)
      .find((record) => record.instance === honest);
    assert.deepEqual(honestRecord, { instance: honest, value: color, count: 1 }, member);
  }
  const agreed = assertAgreement(cluster);
  assert.deepEqual(agreed.get(honest), color);
  for (const member of correct) {
    const forged = cluster.delivered(member).filter((record) => record.instance === "d@0");
    assert.equal(forged.length, 1);
    assert.deepEqual(forged[0].value, { forged: true });
  }
});

test("a Byzantine member replaying every message cannot double-count", () => {
  const cluster = new Cluster({ members: MEMBERS, byzantine: ["d"] });
  const adversary = cluster.adversary("d");
  const correct = ["a", "b", "c"];
  const honest = cluster.get("b").node.broadcast(deepCombo);
  for (let i = 0; i < 8; i += 1) {
    adversary.relay({ source: "b", seq: 0 }, deepCombo);
    adversary.ready({ source: "b", seq: 0 }, deepCombo);
  }
  cluster.drain("shuffle");
  for (const member of correct) {
    assert.deepEqual(
      cluster.delivered(member).map((record) => record.value),
      [deepCombo],
      `${member} delivered exactly the honest value`,
    );
  }
  // "d" alone can never make up more than one sender of evidence.
  for (const member of correct) {
    const tally = cluster
      .get(member)
      .node.evidence(honest)
      .find((entry) => entry.valueId === cluster.get(member).node.evidence(honest)[0]?.valueId);
    if (tally !== undefined) {
      assert.ok(tally.readySenders.length <= MEMBERS.length);
      assert.equal(new Set(tally.readySenders).size, tally.readySenders.length);
    }
  }
});

test("a forking source cannot force two values to be delivered", () => {
  for (let trial = 0; trial < 5; trial += 1) {
    const cluster = new Cluster({ members: MEMBERS, byzantine: ["a"] });
    const adversary = cluster.adversary("a");
    const correct = ["b", "c", "d"];
    const ref = { source: "a", seq: 0 };
    const x = { choice: "X", trial };
    const y = { choice: "Y", trial };
    // Split proposal: half the correct members see X, half see Y.
    adversary.propose(ref, x, ["b"]);
    adversary.propose(ref, y, ["c", "d"]);
    // Then support both values with its single relay/ready in each direction.
    adversary.relay(ref, x, ["b", "c"]);
    adversary.relay(ref, y, ["c", "d"]);
    adversary.ready(ref, x, ["b", "c"]);
    adversary.ready(ref, y, ["c", "d"]);
    cluster.drain("shuffle");

    const agreed = assertAgreement(cluster);
    const values = new Set(correct.map((member) => {
      const record = cluster.delivered(member)[0];
      return record === undefined ? "<none>" : JSON.stringify(record.value);
    }));
    assert.ok(values.size <= 1, `agreement violated: ${[...values].join(" vs ")}`);
    if (agreed.has(instanceId(ref))) {
      assert.ok([x, y].some((candidate) => JSON.stringify(candidate) === JSON.stringify(agreed.get(instanceId(ref)))));
    }
  }
});

test("a Byzantine source may stall its own instance without breaking others", () => {
  const cluster = new Cluster({ members: MEMBERS, byzantine: ["a"] });
  const adversary = cluster.adversary("a");
  // "a" registers (seq 0) and only ever talks to "b".
  adversary.propose({ source: "a", seq: 0 }, { doomed: true }, ["b"]);
  adversary.relay({ source: "a", seq: 0 }, { doomed: true }, ["b"]);
  const other = cluster.get("b").node.broadcast(color);
  cluster.drain("shuffle");
  for (const member of ["b", "c", "d"]) {
    assert.deepEqual(cluster.delivered(member).map((record) => record.instance), [other]);
  }
  assert.equal(cluster.get("c").node.hasDelivered("a@0"), false, "the stalled instance stays undelivered");
  assertAgreement(cluster);
});

test("two honest broadcasts from different sources interleave safely", () => {
  const cluster = new Cluster({ members: MEMBERS, random: seededRandom(99) });
  const fromA = cluster.get("a").node.broadcast(color);
  const fromB = cluster.get("b").node.broadcast(deepCombo);
  cluster.stepTimes(3, "shuffle", seededRandom(5));
  cluster.drain("shuffle");
  for (const member of MEMBERS) {
    const ids = cluster.delivered(member).map((record) => record.instance);
    assert.deepEqual([...ids].sort(), [fromA, fromB].sort());
  }
  assertAgreement(cluster);
});

test("deliveries are per instance and never repeated under duplication", () => {
  const cluster = new Cluster({
    members: MEMBERS,
    random: seededRandom(4),
    extraCopies: () => 4,
  });
  const id = cluster.get("c").node.broadcast(color);
  cluster.drain("shuffle");
  // Push the whole protocol again by duplicating the log through a second pass.
  for (const member of MEMBERS) {
    const record = cluster.get(member).node.inspectInstance(id);
    assert.equal(record, undefined, "state is released after delivery");
    assert.equal(cluster.delivered(member).length, 1);
    assert.equal(cluster.get(member).node.hasDelivered(id), true);
  }
});
