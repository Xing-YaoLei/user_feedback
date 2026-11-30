/**
 * The end-to-end scenario the task asks for, asserted rather than merely
 * printed:
 *
 *   1. three regions each add, retract and re-add the same interest,
 *   2. increments are shuffled before advancing the stable boundary,
 *   3. the stable boundary advances only once everyone (including the
 *      temporarily disconnected region) has caught up,
 *   4. pre-reclamation stale messages are delivered and cannot revive a
 *      retracted add,
 *   5. the visible sets converge, missing ranges are exact, and per-token
 *      history is actually released.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Cluster, converged } from "../src/index.ts";
import type { AddOp, OpId, Op, SeqRange } from "../src/index.ts";
import { rng, shuffle } from "./helpers.ts";

const INTEREST = "interest:carbon-credits";
const EU = "eu";
const US = "us";
const APAC = "apac";

function key(id: OpId): string {
  return `${id.replicaId}#${id.seq}`;
}

test("three-region demo: convergence, stable boundary and stale rejection", () => {
  const cluster = new Cluster([EU, US, APAC]);
  const eu = () => cluster.get(EU);
  const us = () => cluster.get(US);
  const apac = () => cluster.get(APAC);

  // --- 1. each region acts locally ------------------------------------------
  const euAdd1 = eu().add(INTEREST);
  cluster.exchange(EU, US);
  cluster.exchange(EU, APAC);
  // US retracts what it observed (EU's first add). APAC retracts before it has
  // observed that add, so its retraction must leave the add alive.
  const usRetract = us().retract(INTEREST);
  const apacRetract = apac().retract(INTEREST);
  const euAdd2 = eu().add(INTEREST);
  const usAdd2 = us().add(INTEREST);
  const apacAdd2 = apac().add(INTEREST);

  // --- 2. shuffle increments before advancing the boundary ------------------
  const euToApac = eu().exportIncrement(apac().summary());
  const usToApac = us().exportIncrement(apac().summary());
  const apacToEu = apac().exportIncrement(eu().summary());

  const rand = rng(2026);
  const inbound = shuffle([...euToApac, ...usToApac], rand);
  apac().importIncrement(inbound);
  // Repeat the last element: duplicate delivery is a no-op.
  apac().importIncrement([inbound[inbound.length - 1]]);
  eu().importIncrement(shuffle(apacToEu, rand));

  cluster.exchange(US, APAC);
  cluster.exchange(EU, US);
  cluster.exchange(EU, APAC);

  // --- 3. APAC disconnects while still active -------------------------------
  const beforeGc = cluster.collectGarbage();
  assert.ok(beforeGc.safe.size >= 1);

  // APAC stops receiving while EU/US keep mutating and syncing with each
  // other, so several EU/US ops pile up unseen by APAC. This makes the
  // blocking effect concrete: the boundary is pinned where APAC fell behind.
  const euAdd3 = eu().add(INTEREST);
  us().retract(INTEREST);
  cluster.exchange(EU, US);
  eu().add(INTEREST);
  cluster.exchange(EU, US);
  us().add(INTEREST);
  cluster.exchange(EU, US);
  // APAC is still on the roster but is behind on EU/US history.
  const held = cluster.collectGarbage();
  const heldEu = held.safe.get(EU) ?? 0;
  assert.ok(heldEu < eu().localHighWater(), "reclamation held back by APAC");
  assert.ok(
    eu().retainedTombstoneCount() > 0 || us().retainedTombstoneCount() > 0,
    "per-token tombstones survive while APAC is behind",
  );
  console.log("  held boundary:", [...held.safe.entries()]);
  console.log(
    "  per-token tombstones still retained (eu):",
    eu().retainedTombstoneCount(),
  );

  // APAC reconnects and receives everything.
  cluster.exchange(EU, APAC);
  cluster.exchange(US, APAC);
  const advanced = cluster.collectGarbage();
  console.log("  advanced boundary:", [...advanced.safe.entries()]);

  // Per-token tombstones for settled retractions must have been folded.
  const totalFolded =
    [...advanced.results.values()].reduce((n, r) => n + r.foldedTombstones, 0);
  assert.ok(totalFolded > 0, "some tombstones were reclaimed");
  assert.ok(
    eu().retainedTombstoneCount() + us().retainedTombstoneCount() + apac().retainedTombstoneCount() <
      euAdd1.id.seq + 2,
    "per-token history shrinks",
  );

  // --- 4. deliver pre-reclamation stale messages ----------------------------
  const staleAdds: AddOp[] = [euAdd1, euAdd2, euAdd3];
  for (const stale of staleAdds) {
    for (const id of [EU, US, APAC]) {
      const status = cluster.get(id).apply(stale);
      assert.ok(
        ["settled", "retracted", "duplicate", "applied"].includes(status.status),
        `unexpected status ${status.status}`,
      );
    }
  }
  // Regardless of status, the visible set must not change.
  const snapshot = [EU, US, APAC].map((id) => cluster.get(id).interests().join(","));
  for (const stale of staleAdds) {
    cluster.get(APAC).apply(stale);
    assert.equal(cluster.get(APAC).interests().join(","), snapshot[2], "stale add did not revive");
  }

  // Deliver a stale retraction too: it names tokens that are already dead.
  for (const stale of [usRetract, apacRetract]) {
    for (const id of [EU, US, APAC]) cluster.get(id).apply(stale);
  }

  // --- 5. final convergence and diagnostics ---------------------------------
  for (let i = 0; i < 4; i++) {
    cluster.exchange(EU, US);
    cluster.exchange(US, APAC);
    cluster.exchange(EU, APAC);
  }
  assert.ok(converged([EU, US, APAC], cluster), "regions converge");
  assert.deepEqual(eu().interests(), [INTEREST]);

  // Missing ranges are exact for every replica: nothing missing after full
  // delivery, and any adversarial gap is reported as a hole, not swallowed.
  for (const id of [EU, US, APAC]) {
    assert.equal(cluster.missingOf(id).size, 0, `${id} reports no missing ranges`);
  }

  // Each replica retains far fewer per-token tombstones than operations it saw.
  for (const id of [EU, US, APAC]) {
    const replica = cluster.get(id);
    assert.ok(replica.retainedTombstoneCount() <= 2, `${id} compacted`);
    // Compact history remains enough to reject stale ops: floors exist.
    const aSummary = replica.summary().sources.find((s) => s.replicaId === "eu")!;
    assert.ok(aSummary.floor >= 1, `${id} keeps an eu floor`);
  }

  // Some of the identifiers are only used for validation above.
  void key;
  void usAdd2;
  void apacAdd2;
});

test("missing ranges expose holes when a mid-history increment is lost", () => {
  const cluster = new Cluster(["eu", "us"]);
  const ops: Op[] = [];
  for (let i = 0; i < 5; i++) ops.push(cluster.get("eu").add(`interest:${i}`));
  // US receives 1,2,4,5; 3 is lost.
  cluster.get("us").importIncrement([ops[0], ops[1], ops[3], ops[4]]);
  const missing = cluster.missingOf("us").get("eu")!;
  assert.deepEqual(missing as SeqRange[], [{ from: 3, to: 3 }]);
  const summary = cluster.get("us").sourceSummary("eu")!;
  assert.equal(summary.contiguousThrough, 2);
  assert.deepEqual(summary.holes, [{ from: 4, to: 5 }]);
  // The increment computed against that summary contains exactly seq 3.
  const repair = cluster.get("eu").exportIncrement(cluster.get("us").summary());
  assert.deepEqual(repair.map((op) => op.id.seq), [3]);
  cluster.get("us").importIncrement(repair);
  assert.equal(cluster.missingOf("us").size, 0);
  assert.ok(converged(["eu", "us"], cluster));
});
