/**
 * Runnable demo: the exact scenario requested for this exercise.
 *
 * Phase 1 — a Byzantine source forks (different payloads to different members)
 *           and then replays evidence to fake a majority.
 * Phase 2 — a correct source broadcasts; every correct member must deliver it.
 *
 * Run with `npm run demo`.
 */

import { Cluster } from "../src/index.ts";
import { seededRandom } from "../src/index.ts";

const MEMBERS = ["a", "b", "c", "d"];

function show(label: string, cluster: Cluster, members: readonly string[]): void {
  console.log(`\n== ${label} ==`);
  for (const member of members) {
    const records = cluster.delivered(member);
    const rendered = records.map((record) => `${record.instance}=${JSON.stringify(record.value)}`);
    console.log(`  ${member}: ${rendered.length === 0 ? "<nothing>" : rendered.join(", ")}`);
  }
  const agreement = cluster.agreement();
  console.log(`  agreement: ${agreement.ok ? "OK" : `VIOLATED (${agreement.problems.join("; ")})`}`);
}

const cluster = new Cluster({
  members: MEMBERS,
  byzantine: ["a"],
  random: seededRandom(2024),
  extraCopies: (from) => (from === "a" ? 3 : 0),
});
const adversary = cluster.adversary("a");
const correct = ["b", "c", "d"];

// Phase 1: fork the same instance id with two payloads (X to b and c, Y to d),
// support both sides, then flood duplicates to imitate a majority.
const forked = { source: "a", seq: 0 } as const;
adversary.propose(forked, { decision: "X" }, ["b", "c"]);
adversary.propose(forked, { decision: "Y" }, ["d"]);
adversary.relay(forked, { decision: "X" }, ["b", "c", "d"]);
adversary.relay(forked, { decision: "Y" }, ["b", "c", "d"]);
for (let i = 0; i < 5; i += 1) {
  adversary.ready(forked, { decision: "X" });
  adversary.ready(forked, { decision: "Y" });
}
cluster.drain("shuffle");
show("phase 1: forking source, duplicated majority", cluster, correct);

// Phase 1b: a source that only ever whispers to one member stalls its own
// instance — allowed — without disturbing anything else.
const stalled = { source: "a", seq: 1 } as const;
adversary.propose(stalled, { decision: "Z" }, ["b"]);
cluster.drain("shuffle");
show("phase 1b: source stalled its own instance", cluster, correct);

// Phase 2: a correct source, in the same run.
const honest = cluster.get("b").node.broadcast({ decision: "honest" });
cluster.drain("shuffle");
show("phase 2: correct source", cluster, correct);

const delivered = cluster.delivered("c").find((record) => record.instance === honest);
console.log(`\nhonest instance ${honest} delivered by c: ${delivered ? JSON.stringify(delivered.value) : "NO"}`);
const agreement = cluster.agreement();
if (!agreement.ok) {
  console.error("agreement violated", agreement.problems);
  process.exitCode = 1;
}
