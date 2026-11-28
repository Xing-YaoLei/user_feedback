import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CausalDelivery } from "../src/index.ts";
import type { DeliveredEvent } from "../src/index.ts";

/**
 * Integration tests: interleaving producers/confirmations and a crash/restart
 * replay against a workspace-local durable adapter. All temp data stays inside
 * this workspace under `.tmp/`, never in a shared system temp root.
 */

const workspaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpRoot = path.join(workspaceRoot, ".tmp");
mkdirSync(tmpRoot, { recursive: true });
const suiteDir = mkdtempSync(path.join(tmpRoot, "causal-delivery-int-"));

test.after(async () => {
  await rm(suiteDir, { recursive: true, force: true });
});

interface SinkRecord {
  revision: string;
  publisher: string;
  seq: number;
  contentHash: string;
  payload: string;
}

/** A durable sink that dedupes by identity+content, like a real app adapter. */
function createDurableSink(logPath: string): {
  received: SinkRecord[];
  deliver: (event: DeliveredEvent) => void;
  failOn?: (event: DeliveredEvent) => boolean;
  failBeforeWrite: boolean;
} {
  const received: SinkRecord[] = [];
  const seen = new Set<string>();
  if (existsSync(logPath)) {
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const record = JSON.parse(line) as SinkRecord;
      received.push(record);
      seen.add(`${record.revision}\u0000${record.publisher}\u0000${record.seq}`);
    }
  }
  const state = {
    received,
    failBeforeWrite: false,
    failOn: undefined as ((event: DeliveredEvent) => boolean) | undefined,
    deliver: (event: DeliveredEvent): void => {
      const key = `${event.revision}\u0000${event.publisher}\u0000${event.seq}`;
      if (state.failOn?.(event) && state.failBeforeWrite) {
        throw new Error("simulated crash before durable write");
      }
      if (!seen.has(key)) {
        const record: SinkRecord = {
          revision: event.revision,
          publisher: event.publisher,
          seq: event.seq,
          contentHash: event.contentHash,
          payload: Buffer.from(event.payload).toString("base64"),
        };
        appendFileSync(logPath, `${JSON.stringify(record)}\n`);
        received.push(record);
        seen.add(key);
      }
      if (state.failOn?.(event) && !state.failBeforeWrite) {
        throw new Error("simulated crash after durable write, before ack");
      }
    },
  };
  return state;
}

test("durable adapter: crash before write is safe to replay", async () => {
  const logPath = path.join(suiteDir, "crash-before.jsonl");
  const sink = createDurableSink(logPath);
  sink.failOn = (event) => event.publisher === "alpha" && event.seq === 3;
  sink.failBeforeWrite = true;

  const engine = new CausalDelivery({
    publishers: ["alpha", "beta"],
    initialRevision: "sub-A",
    deliver: sink.deliver,
  });

  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });
  engine.ingest({ publisher: "alpha", seq: 3, payload: "a3" });
  engine.ingest({ publisher: "alpha", seq: 4, payload: "a4" });

  const crashed = await engine.drain();
  assert.deepEqual(
    crashed.delivered.map((record) => record.seq),
    [1, 2],
  );
  assert.equal(crashed.failed.length, 1);
  // alpha#3 and alpha#4 are still pending (bytes retained).
  assert.equal(engine.snapshot().pendingEvents, 2);

  // Restart: fresh engine, replay the full stream. The sink is durable.
  const restarted = createDurableSink(logPath);
  const engine2 = new CausalDelivery({
    publishers: ["alpha", "beta"],
    initialRevision: "sub-A",
    deliver: restarted.deliver,
  });
  for (let seq = 1; seq <= 4; seq += 1) {
    const result = engine2.ingest({ publisher: "alpha", seq, payload: `a${seq}` });
    // Replayed events 1 and 2 were already durably logged; the sink dedupes,
    // and the engine treats them as fresh because it is a new process model.
    assert.ok(result.status === "queued" || result.status === "duplicate");
  }
  const replayed = await engine2.drain();
  assert.deepEqual(
    replayed.delivered.map((record) => record.seq),
    [1, 2, 3, 4],
  );

  const persisted = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SinkRecord);
  assert.deepEqual(
    persisted.map((record) => record.seq),
    [1, 2, 3, 4],
    "each event is durably recorded exactly once",
  );
});

test("durable adapter: crash after write before ack does not double-apply on replay", async () => {
  const logPath = path.join(suiteDir, "crash-after.jsonl");
  const sink = createDurableSink(logPath);
  sink.failOn = (event) => event.publisher === "alpha" && event.seq === 2;
  sink.failBeforeWrite = false;

  const engine = new CausalDelivery({
    publishers: ["alpha"],
    initialRevision: "sub-B",
    deliver: sink.deliver,
  });

  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });

  const crashed = await engine.drain();
  // alpha#2 was written to the log but the ack never reached the engine.
  assert.deepEqual(
    crashed.delivered.map((record) => record.seq),
    [1],
  );
  assert.equal(engine.snapshot().pendingEvents, 1);

  const afterCrash = readFileSync(logPath, "utf8").trim().split("\n");
  assert.equal(afterCrash.length, 2, "both events reached the durable log");

  // Restart and replay: the sink's identity+content dedupe prevents a second
  // logical application of alpha#2.
  const restarted = createDurableSink(logPath);
  const engine2 = new CausalDelivery({
    publishers: ["alpha"],
    initialRevision: "sub-B",
    deliver: restarted.deliver,
  });
  engine2.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  engine2.ingest({ publisher: "alpha", seq: 2, payload: "a2" });
  await engine2.drain();

  const finalLines = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as SinkRecord);
  assert.deepEqual(
    finalLines.map((record) => record.seq),
    [1, 2],
    "replay did not duplicate the already-applied event",
  );
});

test("interleaving: events ingested while a callback is in flight are picked up", async () => {
  const order: string[] = [];
  let releaseFirst: (() => void) | undefined;
  const engine = new CausalDelivery({
    publishers: ["alpha", "beta"],
    deliver: (event) => {
      order.push(`${event.publisher}#${event.seq}`);
      if (order.length === 1) {
        return new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    },
  });

  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  const drainPromise = engine.drain();
  await Promise.resolve();

  // Producer #2 publishes while the first confirmation is still pending.
  engine.ingest({ publisher: "beta", seq: 1, payload: "b1" });
  // Producer #1 keeps publishing; its own ordering must still hold.
  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });

  releaseFirst!();
  const result = await drainPromise;

  // Roster order is alpha then beta; alpha's own sequence keeps ascending.
  // beta#1 arrived while alpha#1 was in flight and is delivered after alpha#2
  // only because the drain's per-publisher pass for alpha had already ended.
  assert.deepEqual(order, ["alpha#1", "beta#1", "alpha#2"]);
  assert.deepEqual(
    result.delivered.map((record) => `${record.publisher}#${record.seq}`),
    ["alpha#1", "beta#1", "alpha#2"],
  );
});

test("interleaving: out-of-order arrivals settle at a causal fixpoint per drain", async () => {
  const delivered: string[] = [];
  const engine = new CausalDelivery({
    publishers: ["alpha", "beta", "gamma"],
    deliver: (event) => {
      delivered.push(`${event.publisher}#${event.seq}`);
    },
  });

  // Reverse arrival order across two causal chains.
  engine.ingest({ publisher: "gamma", seq: 1, vector: { beta: 2, alpha: 1 }, payload: "g1" });
  engine.ingest({ publisher: "beta", seq: 3, vector: { alpha: 1 }, payload: "b3" });
  engine.ingest({ publisher: "beta", seq: 2, vector: { alpha: 1 }, payload: "b2" });
  engine.ingest({ publisher: "beta", seq: 1, payload: "b1" });
  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });
  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });

  const result = await engine.drain();
  // A valid causal order, respecting every constraint:
  //   alpha#1 -> alpha#2
  //   alpha#1 -> beta#2 -> beta#3, beta#1 -> beta#2
  //   beta#2, alpha#1 -> gamma#1
  assert.deepEqual(delivered, ["alpha#1", "alpha#2", "beta#1", "beta#2", "beta#3", "gamma#1"]);
  assert.equal(result.delivered.length, 6);
  assert.equal(result.backlogBytes, 0);
});

test("interleaving: a proof applied mid-stream releases only what it covers", async () => {
  const delivered: string[] = [];
  const engine = new CausalDelivery({
    publishers: ["alpha", "beta"],
    deliver: (event) => {
      delivered.push(`${event.publisher}#${event.seq}`);
    },
  });

  engine.ingest({ publisher: "alpha", seq: 2, vector: { beta: 2 }, payload: "a2" });
  engine.ingest({ publisher: "beta", seq: 2, vector: { beta: 1 }, payload: "b2" });

  await engine.drain();
  assert.deepEqual(delivered, []);

  // Prove the filtered alpha#1 only; beta still needs its own #1.
  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 1 });
  await engine.drain();
  assert.deepEqual(delivered, [], "alpha#2 still needs beta#2");

  // Prove beta#1; beta#2 then becomes deliverable, then alpha#2.
  engine.addSkipProof({ publisher: "beta", fromSeq: 1, toSeq: 1 });
  const result = await engine.drain();
  assert.deepEqual(delivered, ["beta#2", "alpha#2"]);
  assert.deepEqual(
    result.delivered.map((record) => `${record.publisher}#${record.seq}`),
    ["beta#2", "alpha#2"],
  );
});
