import assert from "node:assert/strict";
import test from "node:test";

import { CausalDelivery, IntervalSet } from "../src/index.ts";
import type { DeliveredEvent } from "../src/index.ts";

interface Recorder {
  engine: CausalDelivery;
  seen: string[];
  payloads: Map<string, Uint8Array>;
}

function makeEngine(
  options: {
    publishers?: Parameters<typeof CausalDelivery>[0]["publishers"];
    capacityBytes?: number;
    deliver?: (event: DeliveredEvent) => void | Promise<void>;
  } = {},
): Recorder {
  const seen: string[] = [];
  const payloads = new Map<string, Uint8Array>();
  const engine = new CausalDelivery({
    publishers: options.publishers ?? ["alpha", "beta"],
    capacityBytes: options.capacityBytes,
    deliver:
      options.deliver ??
      ((event) => {
        seen.push(label(event));
        payloads.set(label(event), event.payload);
      }),
  });
  return { engine, seen, payloads };
}

function label(event: { publisher: string; seq: number }): string {
  return `${event.publisher}#${event.seq}`;
}

function labels(records: readonly { publisher: string; seq: number }[]): string[] {
  return records.map(label);
}

test("IntervalSet coalesces, reports prefix, and exposes holes", () => {
  const set = new IntervalSet();
  set.add(1, 2);
  set.add(3, 4);
  assert.deepEqual(set.ranges(), [{ from: 1, to: 4 }]);
  assert.equal(set.prefixLength(), 4);

  set.add(7, 9);
  assert.deepEqual(set.ranges(), [
    { from: 1, to: 4 },
    { from: 7, to: 9 },
  ]);
  // Maximum seen is 9 but the continuous prefix must stop at the hole at 5.
  assert.equal(set.prefixLength(), 4);
  assert.deepEqual(set.gaps(9), [{ from: 5, to: 6 }]);
  assert.equal(set.covers(5), false);
  assert.equal(set.covers(7), true);
  assert.deepEqual(set.gaps(12), [
    { from: 5, to: 6 },
    { from: 10, to: 12 },
  ]);
});

test("same-source gap blocks delivery until the prefix is covered", async () => {
  const { engine, seen } = makeEngine();

  assert.equal(engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" }).status, "queued");
  assert.equal(engine.ingest({ publisher: "alpha", seq: 3, payload: "a3" }).status, "queued");

  let result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#1"]);
  assert.deepEqual(seen, ["alpha#1"]);

  // seq 3 is blocked by the missing same-source position 2.
  const missing = engine.missingFor("alpha", 3);
  assert.deepEqual(missing, [{ source: "alpha", fromSeq: 2, toSeq: 2 }]);

  assert.equal(engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" }).status, "queued");
  result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#2", "alpha#3"]);
  assert.deepEqual(seen, ["alpha#1", "alpha#2", "alpha#3"]);
});

test("cross-publisher vector dependency blocks until that source is covered", async () => {
  const { engine, seen } = makeEngine();

  engine.ingest({ publisher: "beta", seq: 1, vector: { alpha: 2 }, payload: "b1" });
  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });

  let result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#1"]);
  assert.deepEqual(engine.missingFor("beta", 1), [{ source: "alpha", fromSeq: 2, toSeq: 2 }]);

  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });
  result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#2", "beta#1"]);
  assert.deepEqual(seen, ["alpha#1", "alpha#2", "beta#1"]);
});

test("filtered predecessor released by a skip proof, other sources unaffected", async () => {
  const { engine, seen } = makeEngine();

  // beta#1 depends on alpha up to 3; positions 1..2 of alpha were filtered out.
  engine.ingest({ publisher: "beta", seq: 1, vector: { alpha: 3 }, payload: "b1" });
  engine.ingest({ publisher: "alpha", seq: 3, payload: "a3" });

  await engine.drain();
  assert.deepEqual(seen, []);
  // alpha positions 1..3 are all uncovered: 1..2 are filtered (no proof yet)
  // and 3 is ingested but not yet delivered.
  assert.deepEqual(engine.missingFor("beta", 1), [{ source: "alpha", fromSeq: 1, toSeq: 3 }]);
  assert.deepEqual(engine.missingFor("alpha", 3), [{ source: "alpha", fromSeq: 1, toSeq: 2 }]);

  const proof = engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });
  assert.equal(proof.status, "applied");
  assert.equal(proof.coveredPrefix, 2);

  const result = await engine.drain();
  // The proof releases alpha#3; once alpha#3 confirms, beta#1's vector is
  // satisfied too, so the same drain reaches a fixpoint and releases it.
  assert.deepEqual(labels(result.delivered), ["alpha#3", "beta#1"]);
  assert.deepEqual(seen, ["alpha#3", "beta#1"]);
});

test("skip proof releases cross-source dependency without delivering the filtered payload", async () => {
  const { engine, seen, payloads } = makeEngine();

  engine.ingest({ publisher: "beta", seq: 1, vector: { alpha: 2 }, payload: "b1" });
  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });

  const result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["beta#1"]);
  assert.deepEqual(seen, ["beta#1"]);
  // Nothing fabricated for the filtered positions.
  assert.equal(payloads.has("alpha#1"), false);
  assert.equal(payloads.has("alpha#2"), false);

  const snapshot = engine.snapshot();
  const alpha = snapshot.sources.find((source) => source.publisher === "alpha")!;
  assert.deepEqual(alpha.skipRanges, [[1, 2]]);
  assert.equal(alpha.coveredPrefix, 2);
  assert.equal(alpha.deliveredFrontier, 0);
});

test("a hole below a higher sequence is never presented as contiguous progress", async () => {
  const { engine } = makeEngine();

  engine.ingest({ publisher: "alpha", seq: 5, payload: "a5" });
  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });

  const snapshot = engine.snapshot();
  const alpha = snapshot.sources.find((source) => source.publisher === "alpha")!;
  // Position 3..4 are still missing, so the covered prefix must be 2, not 5.
  assert.equal(alpha.coveredPrefix, 2);
  assert.deepEqual(alpha.skipRanges, [[1, 2]]);
  assert.deepEqual(engine.missingFor("alpha", 5), [{ source: "alpha", fromSeq: 3, toSeq: 4 }]);

  const result = await engine.drain();
  assert.deepEqual(result.delivered, []);

  engine.addSkipProof({ publisher: "alpha", fromSeq: 3, toSeq: 4 });
  const after = await engine.drain();
  assert.deepEqual(labels(after.delivered), ["alpha#5"]);
  assert.equal(
    engine.snapshot().sources.find((source) => source.publisher === "alpha")!.coveredPrefix,
    5,
  );
});

test("duplicate identity with identical bytes dedupes; differing bytes is an input error", () => {
  const { engine } = makeEngine();

  const first = engine.ingest({ publisher: "alpha", seq: 1, payload: "same" });
  assert.equal(first.status, "queued");

  const second = engine.ingest({ publisher: "alpha", seq: 1, payload: "same" });
  assert.equal(second.status, "duplicate");

  assert.throws(
    () => engine.ingest({ publisher: "alpha", seq: 1, payload: "different" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "DUPLICATE_CONFLICT");
      return true;
    },
  );

  // The conflicting payload was reported, not swallowed, and the original is intact.
  assert.equal(engine.backlogBytes, 4);
});

test("same-source self dependency must be strictly below the event's own seq", () => {
  const { engine } = makeEngine();

  assert.throws(
    () => engine.ingest({ publisher: "alpha", seq: 3, vector: { alpha: 3 }, payload: "x" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "INVALID_SELF_DEPENDENCY");
      return true;
    },
  );

  assert.throws(
    () => engine.ingest({ publisher: "alpha", seq: 3, vector: { alpha: 4 }, payload: "x" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "INVALID_SELF_DEPENDENCY");
      return true;
    },
  );

  assert.equal(
    engine.ingest({ publisher: "alpha", seq: 3, vector: { alpha: 2 }, payload: "x" }).status,
    "queued",
  );
});

test("proof conflicting with an accepted visible event is an input error", async () => {
  const { engine } = makeEngine();

  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });
  assert.throws(
    () => engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PROOF_CONFLICT");
      const details = (error as { details?: { conflictingSeq?: number } }).details;
      assert.equal(details?.conflictingSeq, 2);
      return true;
    },
  );

  // The visible payload is still pending and deliverable once 1 is proven.
  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 1 });
  const result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#2"]);
});

test("proof conflicting with an already delivered event is an input error", async () => {
  const { engine } = makeEngine();

  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  await engine.drain();

  assert.throws(
    () => engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 1 }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PROOF_CONFLICT");
      return true;
    },
  );
});

test("payload already inside a filtered range is an input error, not silent drop", () => {
  const { engine } = makeEngine();

  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 3 });
  assert.throws(
    () => engine.ingest({ publisher: "alpha", seq: 2, payload: "late" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "PROOF_CONFLICT");
      return true;
    },
  );
  assert.equal(engine.backlogBytes, 0);
});

test("vectors referencing unknown publishers or bad generations are input errors", () => {
  const { engine } = makeEngine({ publishers: [{ id: "alpha", generation: 2 }, "beta"] });

  assert.throws(
    () => engine.ingest({ publisher: "alpha", generation: 1, seq: 1, payload: "x" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "GENERATION_MISMATCH");
      return true;
    },
  );

  assert.throws(
    () => engine.ingest({ publisher: "gamma", seq: 1, payload: "x" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "UNKNOWN_PUBLISHER");
      return true;
    },
  );

  assert.throws(
    () => engine.ingest({ publisher: "alpha", seq: 1, vector: { ghost: 1 }, payload: "x" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "INVALID_VECTOR");
      return true;
    },
  );

  assert.equal(engine.generationOf("alpha"), 2);
  assert.equal(engine.ingest({ publisher: "alpha", seq: 1, payload: "x" }).status, "queued");
});

test("revision switch isolates state; old proof cannot unlock new revision", async () => {
  const { engine, seen } = makeEngine();

  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 1 });
  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });
  let result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#2"]);

  engine.switchRevision("rev-2");

  // Same identity in a fresh revision is a new message, not a duplicate.
  const requeued = engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });
  assert.equal(requeued.status, "queued");
  assert.equal(requeued.revision, "rev-2");

  // Without proof in rev-2, position 1 is missing again.
  assert.deepEqual(engine.missingFor("alpha", 2), [{ source: "alpha", fromSeq: 1, toSeq: 1 }]);
  result = await engine.drain();
  assert.deepEqual(result.delivered, []);

  // A proof explicitly bound to the retired revision is recorded there only.
  const stale = engine.addSkipProof({ revision: "rev-1", publisher: "alpha", fromSeq: 1, toSeq: 1 });
  assert.equal(stale.status, "stale");
  assert.equal(stale.revision, "rev-1");
  result = await engine.drain();
  assert.deepEqual(result.delivered, []);

  // A proof for the active revision does unlock it.
  const applied = engine.addSkipProof({ revision: "rev-2", publisher: "alpha", fromSeq: 1, toSeq: 1 });
  assert.equal(applied.status, "applied");
  result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#2"]);

  // rev-1's snapshot is unaffected by rev-2 activity.
  const revOne = engine.snapshot("rev-1");
  assert.equal(revOne.isCurrent, false);
  assert.equal(revOne.confirmedDeliveries, 1);
  assert.equal(engine.snapshot("rev-2").confirmedDeliveries, 1);
});

test("re-selecting an existing revision id is rejected (immutable revisions)", () => {
  const { engine } = makeEngine();
  engine.switchRevision("rev-2");
  assert.throws(
    () => engine.switchRevision("rev-1"),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "REVISION_EXISTS");
      return true;
    },
  );
});

test("backlog is metered in payload bytes and rejects only new payloads at capacity", async () => {
  const { engine, seen } = makeEngine({ capacityBytes: 10 });

  // beta#1 depends on alpha#1..2; it occupies 6 bytes.
  const beta = engine.ingest({ publisher: "beta", seq: 1, vector: { alpha: 2 }, payload: "123456" });
  assert.equal(beta.status, "queued");
  assert.equal(engine.backlogBytes, 6);

  // alpha#1 is 5 bytes -> 6 + 5 = 11 > 10 -> rejected on real payload bytes.
  const big = engine.ingest({ publisher: "alpha", seq: 1, payload: "abcde" });
  assert.equal(big.status, "rejected");
  if (big.status === "rejected") {
    assert.equal(big.reason, "capacity");
    assert.equal(big.capacityBytes, 10);
    assert.equal(big.payloadBytes, 5);
    assert.equal(big.backlogBytes, 6);
  }
  assert.equal(engine.backlogBytes, 6);

  // A proof is not a payload and must still be accepted while at capacity.
  const proof = engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });
  assert.equal(proof.status, "applied");

  // Delivery confirmations still flow and free capacity.
  const result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["beta#1"]);
  assert.equal(engine.backlogBytes, 0);
  assert.deepEqual(seen, ["beta#1"]);

  // Now a new payload fits; position 3 is outside the filtered 1..2 range.
  const retry = engine.ingest({ publisher: "alpha", seq: 3, payload: "abcde" });
  assert.equal(retry.status, "queued");
  assert.equal(engine.backlogBytes, 5);
});

test("capacity rejects multi-byte payloads by UTF-8 byte length, not characters", () => {
  const { engine } = makeEngine({ capacityBytes: 3 });
  // "中" is 3 UTF-8 bytes; "中文" is 6.
  const rejected = engine.ingest({ publisher: "alpha", seq: 1, payload: "中文" });
  assert.equal(rejected.status, "rejected");
  if (rejected.status === "rejected") {
    assert.equal(rejected.payloadBytes, 6);
  }
  assert.equal(engine.ingest({ publisher: "alpha", seq: 1, payload: "中" }).status, "queued");
  assert.equal(engine.backlogBytes, 3);
});

test("a failing callback leaves the event pending and keeps its bytes counted", async () => {
  let shouldFail = true;
  const seen: string[] = [];
  const engine = new CausalDelivery({
    publishers: ["alpha"],
    deliver: (event) => {
      if (shouldFail) {
        throw new Error("app down");
      }
      seen.push(label(event));
    },
  });

  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  const first = await engine.drain();
  assert.deepEqual(first.delivered, []);
  assert.equal(first.failed.length, 1);
  assert.equal(engine.backlogBytes, 2);
  assert.equal(engine.snapshot().sources[0]!.deliveredFrontier, 0);
  assert.deepEqual(engine.missingFor("alpha", 1), []);

  shouldFail = false;
  const second = await engine.drain();
  assert.deepEqual(labels(second.delivered), ["alpha#1"]);
  assert.deepEqual(seen, ["alpha#1"]);
  assert.equal(engine.backlogBytes, 0);
});

test("async callback confirmation advances frontiers only after it resolves", async () => {
  const gates: (() => void)[] = [];
  const seen: string[] = [];
  const engine = new CausalDelivery({
    publishers: ["alpha"],
    deliver: (event) =>
      new Promise<void>((resolve) => {
        gates.push(() => {
          seen.push(label(event));
          resolve();
        });
      }),
  });

  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });

  const pendingDrain = engine.drain();
  await Promise.resolve();
  // Callback started but has not confirmed: nothing advanced yet.
  assert.equal(engine.snapshot().sources[0]!.deliveredFrontier, 0);
  assert.equal(engine.backlogBytes, 4);

  const inFlight = await engine.drain();
  assert.equal(inFlight.skipped, "drain-in-progress");

  gates.shift()!();
  await new Promise((resolve) => setTimeout(resolve, 0));
  gates.shift()!();
  const result = await pendingDrain;

  assert.deepEqual(labels(result.delivered), ["alpha#1", "alpha#2"]);
  assert.deepEqual(seen, ["alpha#1", "alpha#2"]);
  assert.equal(engine.snapshot().sources[0]!.deliveredFrontier, 2);
});

test("deterministic roster ordering with mixed pending sources", async () => {
  const { engine, seen } = makeEngine({ publishers: ["alpha", "beta", "gamma"] });

  engine.ingest({ publisher: "gamma", seq: 1, payload: "g1" });
  engine.ingest({ publisher: "beta", seq: 1, payload: "b1" });
  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });

  await engine.drain();
  assert.deepEqual(seen, ["alpha#1", "beta#1", "gamma#1"]);
});

test("payload bytes are preserved exactly and copies are handed out", async () => {
  const received: Uint8Array[] = [];
  const engine = new CausalDelivery({
    publishers: ["alpha"],
    deliver: (event) => {
      received.push(new Uint8Array(event.payload));
      // The callback may scribble on the buffer it was handed; the engine's
      // stored copy must be unaffected.
      event.payload[0] = 0xff;
    },
  });

  const source = new Uint8Array([1, 2, 250]);
  engine.ingest({ publisher: "alpha", seq: 1, payload: source });
  source[0] = 9; // mutating the caller's buffer must not affect the backlog
  await engine.drain();

  assert.deepEqual([...received[0]!], [1, 2, 250]);
  assert.equal(engine.snapshot().confirmedDeliveries, 1);
});

test("only truly satisfied messages are released when a filtered predecessor range arrives", async () => {
  const { engine, seen } = makeEngine({ publishers: ["alpha", "beta", "gamma"] });

  // gamma depends on alpha 1..3 and beta 1..2.
  engine.ingest({ publisher: "gamma", seq: 1, vector: { alpha: 3, beta: 2 }, payload: "g1" });
  // alpha's real event 3 depends on its own 1..2 (filtered) and beta 1.
  engine.ingest({ publisher: "alpha", seq: 3, vector: { beta: 1 }, payload: "a3" });
  engine.ingest({ publisher: "beta", seq: 1, payload: "b1" });

  await engine.drain();
  // beta#1 is free; alpha#3 waits on alpha#1..2; gamma waits on everything.
  assert.deepEqual(seen, ["beta#1"]);

  let requirements = engine.pendingRequirements();
  assert.deepEqual(
    requirements.map((report) => [label(report), report.missing]),
    [
      [
        "alpha#3",
        [
          { source: "alpha", fromSeq: 1, toSeq: 2 },
        ],
      ],
      [
        "gamma#1",
        [
          { source: "alpha", fromSeq: 1, toSeq: 3 },
          { source: "beta", fromSeq: 2, toSeq: 2 },
        ],
      ],
    ],
  );

  // Backfill the filtered alpha predecessor range only.
  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });

  const result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#3"]);

  // gamma still needs beta#2, so it must NOT be released yet.
  assert.deepEqual(engine.missingFor("gamma", 1), [{ source: "beta", fromSeq: 2, toSeq: 2 }]);
  assert.deepEqual(seen, ["beta#1", "alpha#3"]);

  // beta can continue independently.
  assert.equal(engine.ingest({ publisher: "beta", seq: 2, payload: "b2" }).status, "queued");
  const final = await engine.drain();
  assert.deepEqual(labels(final.delivered), ["beta#2", "gamma#1"]);
  assert.deepEqual(seen, ["beta#1", "alpha#3", "beta#2", "gamma#1"]);
});

test("a same-source vector smaller than a real gap does not excuse the gap", async () => {
  const { engine, seen } = makeEngine();

  // seq 4 declares only alpha:1, but positions 2..3 are still missing locally.
  engine.ingest({ publisher: "alpha", seq: 4, vector: { alpha: 1 }, payload: "a4" });
  await engine.drain();
  assert.deepEqual(seen, []);
  assert.deepEqual(engine.missingFor("alpha", 4), [
    { source: "alpha", fromSeq: 1, toSeq: 3 },
  ]);

  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 3 });
  const result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#4"]);
});

test("vector entries of zero are treated as no dependency", async () => {
  const { engine, seen } = makeEngine();
  engine.ingest({ publisher: "beta", seq: 1, vector: { alpha: 0 }, payload: "b1" });
  const result = await engine.drain();
  assert.equal(result.delivered.length, 1);
  assert.deepEqual(seen, ["beta#1"]);
});

test("invalid proof ranges are rejected with INVALID_PROOF", () => {
  const { engine } = makeEngine();
  for (const proof of [
    { publisher: "alpha", fromSeq: 0, toSeq: 1 },
    { publisher: "alpha", fromSeq: 3, toSeq: 2 },
    { publisher: "alpha", fromSeq: 1.5, toSeq: 2 },
    { publisher: "alpha", fromSeq: -1, toSeq: 2 },
  ]) {
    assert.throws(
      () => engine.addSkipProof(proof),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, "INVALID_PROOF");
        return true;
      },
    );
  }
});

test("proof for an unknown revision is reported, and existing revisions are enumerable", () => {
  const { engine } = makeEngine();
  assert.throws(
    () => engine.addSkipProof({ revision: "nope", publisher: "alpha", fromSeq: 1, toSeq: 1 }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "UNKNOWN_REVISION");
      return true;
    },
  );
  assert.equal(engine.snapshot().revision, "rev-1");
  assert.equal(engine.snapshot().isCurrent, true);
});

test("generations are fixed: the same publisher id at another generation is rejected", () => {
  const { engine } = makeEngine({ publishers: [{ id: "alpha", generation: 7 }, "beta"] });

  assert.equal(engine.generationOf("alpha"), 7);
  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });

  assert.throws(
    () => engine.ingest({ publisher: "alpha", generation: 8, seq: 2, payload: "a2" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "GENERATION_MISMATCH");
      return true;
    },
  );
  assert.throws(
    () => engine.addSkipProof({ publisher: "alpha", generation: 8, fromSeq: 1, toSeq: 1 }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "GENERATION_MISMATCH");
      return true;
    },
  );
  assert.equal(engine.pendingRequirements()[0]?.generation, 7);
});

test("a filtered range abutting a delivered position coalesces into one continuous prefix", async () => {
  const { engine } = makeEngine();

  engine.ingest({ publisher: "alpha", seq: 3, payload: "a3" });
  engine.ingest({ publisher: "alpha", seq: 4, payload: "a4" });
  engine.addSkipProof({ publisher: "alpha", fromSeq: 1, toSeq: 2 });

  let result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#3", "alpha#4"]);

  const alpha = engine.snapshot().sources.find((source) => source.publisher === "alpha")!;
  // Delivered {3,4} plus filtered {1,2} is one continuous covered run.
  assert.equal(alpha.coveredPrefix, 4);
  // Delivered frontier is only 0..0: 1 and 2 were never actually delivered.
  assert.equal(alpha.deliveredFrontier, 0);
  assert.deepEqual(alpha.deliveredRanges, [[3, 4]]);
  assert.deepEqual(alpha.skipRanges, [[1, 2]]);
});

test("switching revision inside the callback halts further delivery to the retired one", async () => {
  const seen: string[] = [];
  let engineRef: CausalDelivery | undefined;
  const engine = new CausalDelivery({
    publishers: ["alpha"],
    deliver: (event) => {
      seen.push(label(event));
      if (label(event) === "alpha#1") {
        engineRef!.switchRevision("rev-2");
      }
    },
  });
  engineRef = engine;

  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  engine.ingest({ publisher: "alpha", seq: 2, payload: "a2" });

  const result = await engine.drain();
  assert.deepEqual(labels(result.delivered), ["alpha#1"]);
  assert.equal(result.halted, "revision-switched");
  assert.deepEqual(seen, ["alpha#1"]);

  // alpha#2 stays pending (and its bytes counted) on the retired revision.
  const retired = engine.snapshot("rev-1");
  assert.equal(retired.pendingEvents, 1);
  assert.equal(retired.backlogBytes, 2);
  // It is not visible in the new revision.
  assert.equal(engine.snapshot().pendingEvents, 0);
  assert.equal(engine.missingFor("alpha", 2), undefined);
});

test("replay after a simulated crash re-delivers nothing already confirmed", async () => {
  // Simulates a crash-and-restart replay of the same event stream against the
  // same subscription revision: re-ingesting an already confirmed identity
  // with identical bytes is deduped, not re-queued, so nothing is delivered
  // twice. Replaying the same identity with different bytes is an input error.
  const { engine, seen } = makeEngine();
  engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  await engine.drain();
  assert.deepEqual(seen, ["alpha#1"]);

  const replay = engine.ingest({ publisher: "alpha", seq: 1, payload: "a1" });
  assert.equal(replay.status, "duplicate");

  const afterReplay = await engine.drain();
  assert.deepEqual(afterReplay.delivered, []);
  assert.deepEqual(seen, ["alpha#1"]);

  assert.throws(
    () => engine.ingest({ publisher: "alpha", seq: 1, payload: "a1-tampered" }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, "DUPLICATE_CONFLICT");
      return true;
    },
  );
  assert.equal(engine.snapshot().confirmedDeliveries, 1);
});
