import test from "node:test";
import assert from "node:assert/strict";

import { Cluster } from "../src/sim.ts";
import { seededRandom } from "../src/transport.ts";
import { altValue, color } from "./fixtures.ts";

const MEMBERS = ["a", "b", "c", "d"];

/**
 * The requested controlled run, end to end:
 *
 *   Phase 1  the source forks: different payloads to different members, and
 *            then replays/duplicates evidence to fake a majority.
 *   Phase 2  a correct source broadcasts normally.
 *
 * The phase-1 instance may stay undelivered (a faulty source is allowed to
 * stall itself) but must never be delivered with two different values, and no
 * member may deliver it twice. Phase 2 must complete for every correct member.
 */
test("forked source plus duplicated majority, then a correct source", () => {
  const cluster = new Cluster({
    members: MEMBERS,
    byzantine: ["a"],
    random: seededRandom(2024),
    extraCopies: (from, to) => (from === "a" ? 3 : 0),
  });
  const adversary = cluster.adversary("a");
  const ref = { source: "a", seq: 0 };
  const x = { decision: "X" };
  const y = { decision: "Y" };

  // Fork: X to b, Y to c, nothing to d. Then support both sides, and blast
  // duplicates at everyone to try to look like a majority.
  adversary.propose(ref, x, ["b"]);
  adversary.propose(ref, y, ["c"]);
  adversary.relay(ref, x, ["b", "c", "d"]);
  adversary.relay(ref, y, ["b", "c", "d"]);
  for (let round = 0; round < 5; round += 1) {
    adversary.ready(ref, x);
    adversary.ready(ref, y);
  }
  cluster.drain("shuffle");

  // Safety first: correct members never disagree, and each delivers at most once.
  const agreement = cluster.agreement();
  assert.deepEqual(agreement.problems, []);
  const deliveredValues = new Set<string>();
  for (const member of ["b", "c", "d"]) {
    const forked = cluster.delivered(member).filter((record) => record.instance === "a@0");
    assert.ok(forked.length <= 1, `${member} delivered a@0 ${forked.length} times`);
    for (const record of forked) deliveredValues.add(JSON.stringify(record.value));
  }
  assert.ok(deliveredValues.size <= 1, `divergence: ${[...deliveredValues].join(", ")}`);

  // Phase 2: a correct source must still complete everywhere.
  const honest = cluster.get("b").node.broadcast({ decision: "honest" });
  cluster.drain("shuffle");
  for (const member of ["b", "c", "d"]) {
    const record = cluster.delivered(member).find((entry) => entry.instance === honest);
    assert.deepEqual(record, { instance: honest, value: { decision: "honest" }, count: 1 }, member);
  }
  assert.equal(cluster.get("b").node.hasDelivered(honest), true);
  const finalAgreement = cluster.agreement();
  assert.deepEqual(finalAgreement.problems, []);
  assert.deepEqual(finalAgreement.delivered.get(honest), { decision: "honest" });
});

/**
 * Liveness after delivery: a Byzantine source withholds its proposal from one
 * correct member. That member still ends up delivering, because READYs carry
 * the payload and f+1 matching READYs plus its own amplification form a
 * delivery quorum bound to the same value id.
 */
test("a member that never sees the proposal still delivers once peers do", () => {
  const cluster = new Cluster({ members: MEMBERS, byzantine: ["a"] });
  const adversary = cluster.adversary("a");
  const ref = { source: "a", seq: 0 };
  const value = { only: "some", see: "this" };

  // "d" gets nothing at all; b and c get the proposal and relay it.
  adversary.propose(ref, value, ["b", "c"]);
  adversary.relay(ref, value, ["b", "c"]);
  cluster.drain("shuffle");

  for (const member of ["b", "c", "d"]) {
    const records = cluster.delivered(member);
    assert.equal(records.length, 1, `${member} should deliver exactly once`);
    assert.equal(records[0].instance, "a@0");
    assert.deepEqual(records[0].value, value);
  }
  const agreement = cluster.agreement();
  assert.deepEqual(agreement.problems, []);
});

test("a silent source stalls only its own instance", () => {
  const cluster = new Cluster({ members: MEMBERS, byzantine: ["a"] });
  const adversary = cluster.adversary("a");
  // One member alone learns of the instance, from the faulty source itself.
  adversary.propose({ source: "a", seq: 0 }, { ghost: true }, ["b"]);
  const honest = cluster.get("c").node.broadcast(color);
  cluster.drain("shuffle");

  for (const member of ["b", "c", "d"]) {
    assert.deepEqual(
      cluster.delivered(member).map((record) => record.instance),
      [honest],
      `${member} delivered only the honest instance`,
    );
  }
  assert.equal(cluster.get("b").node.hasDelivered("a@0"), false);
});

test("a fault mid-run does not disturb the survivors' agreement", () => {
  const cluster = new Cluster({ members: MEMBERS, random: seededRandom(77) });
  const first = cluster.get("a").node.broadcast(color);
  cluster.stepTimes(4, "shuffle", seededRandom(3));
  cluster.crash("b");
  const second = cluster.get("c").node.broadcast(altValue);
  cluster.drain("shuffle");

  for (const member of ["a", "c", "d"]) {
    const ids = cluster.delivered(member).map((record) => record.instance).sort();
    assert.deepEqual(ids, [first, second].sort(), `${member}`);
  }
  const agreement = cluster.agreement();
  assert.deepEqual(agreement.problems, []);
});

test("fork outcome may favour either side, but never both", () => {
  // A faulty source has exactly one relay and one ready to spend. Whichever
  // value it spends them on can collect a 2f+1 relay quorum (2 correct relays
  // + its own); the other value has only 2 relays and must stay undelivered.
  // Either side can win depending on targeting, but never both.
  const allocations: Array<{
    x: string[];
    y: string[];
    xRelayTo: string[];
    yRelayTo: string[];
    expected: string;
  }> = [
    {
      x: ["b", "c"],
      y: ["d"],
      xRelayTo: ["b", "c", "d"],
      yRelayTo: [],
      expected: "X",
    },
    {
      x: ["b"],
      y: ["c", "d"],
      xRelayTo: [],
      yRelayTo: ["b", "c", "d"],
      expected: "Y",
    },
  ];
  for (const allocation of allocations) {
    const cluster = new Cluster({ members: MEMBERS, byzantine: ["a"], random: seededRandom(5) });
    const adversary = cluster.adversary("a");
    const ref = { source: "a", seq: 0 };
    const x = { decision: "X" };
    const y = { decision: "Y" };
    adversary.propose(ref, x, allocation.x);
    adversary.propose(ref, y, allocation.y);
    if (allocation.xRelayTo.length > 0) adversary.relay(ref, x, allocation.xRelayTo);
    if (allocation.yRelayTo.length > 0) adversary.relay(ref, y, allocation.yRelayTo);
    adversary.ready(ref, x);
    adversary.ready(ref, y);
    cluster.drain("shuffle");

    const agreement = cluster.agreement();
    assert.deepEqual(agreement.problems, [], JSON.stringify(allocation));
    const values = new Set(
      ["b", "c", "d"]
        .flatMap((member) => cluster.delivered(member))
        .filter((record) => record.instance === "a@0")
        .map((record) => JSON.stringify(record.value)),
    );
    assert.deepEqual(
      [...values],
      [JSON.stringify({ decision: allocation.expected })],
      JSON.stringify(allocation),
    );
  }
});

test("when the source spreads its single vote, nothing can be delivered", () => {
  const cluster = new Cluster({ members: MEMBERS, byzantine: ["a"], random: seededRandom(6) });
  const adversary = cluster.adversary("a");
  const ref = { source: "a", seq: 0 };
  // Fork: X to b, Y to c and d. The faulty source's single relay goes to b for
  // X and to c for Y, so each side sees only two relays (its own correct member
  // plus the faulty one). Neither side reaches 2f+1, so nothing can be
  // delivered. This is the permitted "stall your own instance" outcome.
  adversary.propose(ref, { decision: "X" }, ["b"]);
  adversary.propose(ref, { decision: "Y" }, ["c", "d"]);
  adversary.relay(ref, { decision: "X" }, ["b"]);
  adversary.relay(ref, { decision: "Y" }, ["c"]);
  adversary.ready(ref, { decision: "X" }, ["b"]);
  adversary.ready(ref, { decision: "Y" }, ["c"]);
  cluster.drain("shuffle");

  for (const member of ["b", "c", "d"]) {
    assert.deepEqual(
      cluster.delivered(member).filter((record) => record.instance === "a@0"),
      [],
      `${member} should not deliver a stalled fork`,
    );
  }
  assert.deepEqual(cluster.agreement().problems, []);
});

test("randomized fork attempts over many trials never diverge", () => {
  const rng = seededRandom(424242);
  for (let trial = 0; trial < 40; trial += 1) {
    const cluster = new Cluster({
      members: MEMBERS,
      byzantine: ["a"],
      random: rng,
      extraCopies: () => (rng() < 0.25 ? 2 : 0),
    });
    const adversary = cluster.adversary("a");
    const ref = { source: "a", seq: trial };
    const values = [
      { trial, side: 0 },
      { trial, side: 1 },
      { trial, side: 2 },
    ];
    for (const value of values) {
      const targets = ["b", "c", "d"].filter(() => rng() < 0.6);
      if (targets.length > 0) adversary.propose(ref, value, targets);
      if (rng() < 0.7) adversary.relay(ref, value, targets.length > 0 ? targets : ["b", "c", "d"]);
      if (rng() < 0.7) adversary.ready(ref, value);
    }
    cluster.stepTimes(Math.floor(rng() * 12), "shuffle", rng);
    cluster.drain("shuffle");

    const agreement = cluster.agreement();
    assert.deepEqual(agreement.problems, [], `trial ${trial}`);
    const delivered = ["b", "c", "d"].flatMap((member) => cluster.delivered(member));
    const forkedValues = new Set(
      delivered
        .filter((record) => record.instance === `a@${trial}`)
        .map((record) => JSON.stringify(record.value)),
    );
    assert.ok(forkedValues.size <= 1, `trial ${trial}: ${[...forkedValues].join(" vs ")}`);
    for (const member of ["b", "c", "d"]) {
      const count = cluster.delivered(member).filter((record) => record.instance === `a@${trial}`).length;
      assert.ok(count <= 1, `trial ${trial}: ${member} delivered ${count} times`);
    }
  }
});
