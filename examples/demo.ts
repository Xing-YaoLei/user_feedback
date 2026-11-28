/**
 * Runnable demo of the causal delivery engine.
 *
 *   npm run demo
 *
 * Scenario: `alpha` publishes events 1..4, `beta` publishes an event that
 * depends on `alpha` 1..3, and the filter layer proves that `alpha` 1..2 were
 * filtered out of this subscription revision.
 */
import { CausalDelivery } from "../src/index.ts";

const log: string[] = [];

const engine = new CausalDelivery({
  publishers: ["alpha", "beta"],
  capacityBytes: 1024,
  initialRevision: "sub-1",
  deliver: (event) => {
    log.push(`${event.publisher}#${event.seq} (${event.payloadBytes}B, vector=${JSON.stringify(event.vector)})`);
  },
});

console.log("-- ingest out of order; dependencies are not yet satisfied --");
engine.ingest({ publisher: "alpha", seq: 3, payload: "a3" });
engine.ingest({ publisher: "beta", seq: 1, vector: { alpha: 3 }, payload: "b1" });
engine.ingest({ publisher: "alpha", seq: 4, payload: "a4" });

console.log("pending requirements:");
for (const report of engine.pendingRequirements()) {
  console.log(`  ${report.publisher}#${report.seq} needs ${JSON.stringify(report.missing)}`);
}

console.log("\n-- backfill the filtered predecessor range 1..2 of alpha --");
engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });

const result = await engine.drain();
console.log("delivered:", result.delivered.map((record) => `${record.publisher}#${record.seq}`));
console.log("callback log:", log);
console.log("backlog bytes:", result.backlogBytes);
console.log("snapshot:", JSON.stringify(engine.snapshot(), null, 2));
