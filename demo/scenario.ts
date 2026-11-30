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

console.log("\nAll demonstrations passed.");
