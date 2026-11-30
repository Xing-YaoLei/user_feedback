#!/usr/bin/env node
/**
 * End-to-end demonstration of the replicated interest set.
 *
 * Three geographic regions — eu, us, apac — each add, retract and re-add the
 * same interest. The script then:
 *
 *   1. shows the raw increments and deliberately reorders + duplicates one,
 *   2. lets APAC fall behind while it stays *active* (disconnected) and shows
 *      that the stable boundary cannot pass it: per-token tombstones are kept,
 *   3. reconnects APAC, shows both missing ranges repaired by a minimal
 *      increment, and shows the boundary advance plus per-token tombstone
 *      reclamation,
 *   4. delivers a pre-reclamation stale message and confirms it cannot revive
 *      the retracted add,
 *   5. converges everyone and asserts identical visible sets.
 *
 * Run with:  npm run demo
 */
import assert from "node:assert/strict";
import { Cluster, converged } from "../src/index.ts";
import type { Op, OpId } from "../src/index.ts";

const INTEREST = "interest:carbon-credits";
const EU = "eu";
const US = "us";
const APAC = "apac";

function heading(text: string): void {
  console.log(`\n=== ${text} ===`);
}

function show(label: string, cluster: Cluster, ids: readonly string[]): void {
  console.log(label);
  for (const id of ids) {
    const r = cluster.get(id);
    console.log(
      `  ${id.padEnd(5)} visible=[${r.interests().join(", ")}] ` +
        `liveTokens=${r.liveTokenCount()} tombstones=${r.retainedTombstoneCount()} ` +
        `retainedOps=${r.retainedOpCount()}`,
    );
  }
}

function key(id: OpId): string {
  return `${id.replicaId}#${id.seq}`;
}

function renderRanges(ranges: readonly { from: number; to: number }[]): string {
  if (ranges.length === 0) return "-";
  return ranges.map((r) => (r.from === r.to ? `${r.from}` : `${r.from}-${r.to}`)).join(",");
}

function renderSafe(safe: ReadonlyMap<string, number>): string {
  return `{${[...safe.entries()].map(([k, v]) => `${k}=${v}`).join(", ")}}`;
}

const cluster = new Cluster([EU, US, APAC]);
const eu = () => cluster.get(EU);
const us = () => cluster.get(US);
const apac = () => cluster.get(APAC);

heading("1. Each region adds, retracts and re-adds the same interest");
const euAdd1 = eu().add(INTEREST);
cluster.exchange(EU, US);
cluster.exchange(EU, APAC);
// US retracts what it observed (EU's first add). APAC retracts *before* it has
// seen EU's first add, so that retraction leaves the add alive.
const usRetract = us().retract(INTEREST);
const apacRetract = apac().retract(INTEREST);
const euAdd2 = eu().add(INTEREST);
const usAdd2 = us().add(INTEREST);
const apacAdd2 = apac().add(INTEREST);
show("after local operations (not yet exchanged)", cluster, [EU, US, APAC]);

heading("2. Exchange increments; reorder and repeat one before applying");
const euToApac = eu().exportIncrement(apac().summary());
console.log(`  EU->APAC increment carries ${euToApac.length} op(s):`);
for (const op of euToApac) {
  console.log(
    `    ${op.kind} ${key(op.id)}` +
      (op.kind === "retract" ? ` targets=[${op.targets.map(key).join(", ")}]` : ""),
  );
}
apac().importIncrement([...euToApac].reverse());
apac().importIncrement([euToApac[euToApac.length - 1]]);
console.log(`  APAC after reversed + duplicated delivery: visible=[${apac().interests().join(", ")}]`);
cluster.exchange(US, APAC);
cluster.exchange(EU, US);
cluster.exchange(EU, APAC);
show("after full exchange", cluster, [EU, US, APAC]);

heading("3. APAC falls behind while still active (disconnected)");
// APAC stops receiving. EU and US keep mutating and sync with each other, so
// several EU/US ops pile up that APAC has never seen.
const euAdd3 = eu().add(INTEREST);
us().retract(INTEREST);
cluster.exchange(EU, US);
eu().add(INTEREST);
cluster.exchange(EU, US);
us().add(INTEREST);
cluster.exchange(EU, US);
show("after EU/US activity while APAC is unreachable", cluster, [EU, US, APAC]);
const held = cluster.collectGarbage();
console.log(`  APAC is active but behind; stable boundary = ${renderSafe(held.safe)}`);
console.log(
  `  folded tombstones this pass: eu=${held.results.get(EU)?.foldedTombstones} ` +
    `us=${held.results.get(US)?.foldedTombstones} apac=${held.results.get(APAC)?.foldedTombstones}`,
);
console.log(
  `  per-token tombstones retained (should stay > 0): eu=${eu().retainedTombstoneCount()} ` +
    `us=${us().retainedTombstoneCount()}`,
);
show("after held GC attempt", cluster, [EU, US, APAC]);
assert.ok(
  (held.safe.get(EU) ?? 0) < eu().localHighWater(),
  "APAC must hold reclamation of EU history back",
);
assert.ok(
  eu().retainedTombstoneCount() > 0 || us().retainedTombstoneCount() > 0,
  "per-token tombstones survive while APAC is behind",
);

heading("4. APAC reconnects: minimal increments, then the boundary moves");
const toApac = {
  eu: eu().exportIncrement(apac().summary()),
  us: us().exportIncrement(apac().summary()),
};
console.log(
  `  minimal increments to APAC: eu=${toApac.eu.length} op(s), us=${toApac.us.length} op(s)`,
);
apac().importIncrement([...toApac.eu, ...toApac.us]);
console.log(
  `  APAC missing after repair: ${renderRanges(
    [...cluster.missingOf(APAC).values()].flatMap((r) => r),
  )}`,
);
cluster.exchange(EU, APAC);
cluster.exchange(US, APAC);
const advanced = cluster.collectGarbage();
console.log(`  stable boundary now = ${renderSafe(advanced.safe)}`);
show("after advanced GC", cluster, [EU, US, APAC]);
const foldedTotal = [...advanced.results.values()].reduce((n, r) => n + r.foldedTombstones, 0);
assert.ok(foldedTotal > 0, "reclamation folded per-token tombstones");

heading("5. Deliver pre-reclamation stale messages");
const staleAdds = [euAdd1, euAdd2, euAdd3];
for (const stale of staleAdds) {
  for (const id of [EU, US, APAC]) {
    const before = cluster.get(id).interests().join(",");
    const outcome = cluster.get(id).apply(stale);
    const after = cluster.get(id).interests().join(",");
    assert.equal(after, before, `${id}: stale add ${key(stale.id)} must not change state`);
    console.log(
      `  ${id}: replay add ${key(stale.id)} -> ${outcome.status}, visible unchanged`,
    );
  }
}
for (const stale of [usRetract, apacRetract]) {
  for (const id of [EU, US, APAC]) cluster.get(id).apply(stale as Op);
}

heading("6. Final convergence and missing-range check");
for (let i = 0; i < 4; i++) {
  cluster.exchange(EU, US);
  cluster.exchange(US, APAC);
  cluster.exchange(EU, APAC);
}
show("final", cluster, [EU, US, APAC]);
assert.ok(converged([EU, US, APAC], cluster), "regions converge");
assert.deepEqual(eu().interests(), [INTEREST], "the interest is visible everywhere");
for (const id of [EU, US, APAC]) {
  assert.equal(cluster.missingOf(id).size, 0, `${id} has no missing ranges`);
  console.log(
    `  ${id} deadRanges(eu)=[${renderRanges(eu().deadRanges(EU))}] ` +
      `tombstones=${cluster.get(id).retainedTombstoneCount()}`,
  );
}

// Unused locals are referenced to keep the scenario self-documenting.
void usAdd2;
void apacAdd2;

heading("7. Two disconnected regions rebind one subscription; a laggard reintegrates");
const SUBSCRIPTION = "subscription:analyst-42";
const OTHER_SUBSCRIPTION = "subscription:analyst-43";
const TOPIC_OLD = "interest:legacy";
const TOPIC_EAST = "interest:east";
const TOPIC_WEST = "interest:west";

// A fresh cluster keeps this narrative independent of the token scenario.
const rebound = new Cluster([EU, US, APAC]);
rebound.get(EU).bind(SUBSCRIPTION, TOPIC_OLD);
// A second subscription keeps the old topic alive by a distinct identity.
rebound.get(EU).bind(OTHER_SUBSCRIPTION, TOPIC_OLD);
rebound.exchange(EU, US);
rebound.exchange(EU, APAC);
console.log(`  all regions select: [${rebound.get(EU).selectedTopics().join(", ")}]`);

// EU and US are partitioned and each rebinds the same subscription from the
// same old topic to a *different* new topic, at the same revision.
const eastBind = rebound.get(EU).bind(SUBSCRIPTION, TOPIC_EAST);
const westBind = rebound.get(US).bind(SUBSCRIPTION, TOPIC_WEST);
console.log(
  `  concurrent rebinds: eu -> ${eastBind.interest} (rev ${eastBind.revision}), ` +
    `us -> ${westBind.interest} (rev ${westBind.revision})`,
);
// They exchange operations; both converge on the replica-id tie-break winner.
rebound.exchange(EU, US);
const chosen = rebound.get(EU).topicOf(SUBSCRIPTION)!;
console.log(`  after exchange both regions select ${chosen} for ${SUBSCRIPTION}`);
assert.equal(rebound.get(US).topicOf(SUBSCRIPTION), chosen);
assert.ok(rebound.get(EU).selects(TOPIC_OLD), "old topic still referenced by the other subscription");

// APAC never saw the rebinds. Retire it so reclamation can fold clean history,
// then translate the now-reclaimable log into compact dead ranges/floors.
const apacHighWater = rebound.get(APAC).localHighWater();
rebound.retire(APAC);
const reGc = rebound.collectGarbage();
console.log(
  `  retired laggard apac (hw ${apacHighWater}); reclamation advanced: [${[
    ...reGc.safe.entries(),
  ]
    .map(([k, v]) => `${k}=${v}`)
    .join(", ")}]`,
);
assert.ok(reGc.safe.size >= 1, "reclamation advanced past the retired laggard");

// APAC re-joins under a brand-new identity from a full checkpoint.
const apac2 = rebound.reviveFromCheckpoint("apac2", EU);
const apac2Topics = apac2.selectedTopics();
console.log(`  apac2 from checkpoint selects: [${apac2Topics.join(", ")}]`);
assert.equal(apac2.topicOf(SUBSCRIPTION), chosen, "checkpoint picks the same winner");
assert.equal(apac2.topicOf(OTHER_SUBSCRIPTION), TOPIC_OLD, "checkpoint keeps the old topic's other reference");

// Everyone, including the laggard, selects the same new topic.
rebound.exchange(EU, US);
rebound.exchange(EU, "apac2");
rebound.exchange(US, "apac2");
const views = [EU, US, "apac2"].map((id) => rebound.selectedTopicsOf(id).join(","));
assert.equal(new Set(views).size, 1, "all three views agree");
assert.deepEqual(rebound.selectedTopicsOf("apac2"), [TOPIC_OLD, chosen].sort(), "old topic visible only via the other identity");

// Once the last other identity moves away, the old topic disappears.
rebound.get(EU).bind(OTHER_SUBSCRIPTION, TOPIC_EAST);
rebound.exchange(EU, US);
rebound.exchange(EU, "apac2");
rebound.exchange(US, "apac2");
assert.ok(!rebound.get("apac2").selects(TOPIC_OLD), "old topic vanishes with its last reference");
console.log(`  apac2 after the last other identity moves: [${rebound.selectedTopicsOf("apac2").join(", ")}]`);

console.log("\nAll demonstrations passed.");
