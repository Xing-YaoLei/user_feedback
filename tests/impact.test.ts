import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LineageStore,
  InvalidLineageError,
  UnknownGenerationError,
  type RecordId,
  type Topology,
} from "../src/index.ts";

/**
 * The example from the brief:
 *
 *   sourceA ─┐
 *            ├─ mergeM ── splitX ─┬─ sinkL
 *   sourceB ─┘                    └─ sinkR
 *
 * A0 / B0 merge into M0, splitX duplicates M0 into sinkL0 and sinkR0.
 * Correcting A0 alone must report both terminals *and* list B0 as a source
 * position the recomputation additionally needs.
 */
const TOPOLOGY: Topology = {
  stages: [
    { name: "sourceA", kind: "source" },
    { name: "sourceB", kind: "source" },
    { name: "mergeM", kind: "intermediate" },
    { name: "splitX", kind: "intermediate" },
    { name: "sinkL", kind: "sink" },
    { name: "sinkR", kind: "sink" },
  ],
  edges: [
    { from: "sourceA", to: "mergeM" },
    { from: "sourceB", to: "mergeM" },
    { from: "mergeM", to: "splitX" },
    { from: "splitX", to: "sinkL" },
    { from: "splitX", to: "sinkR" },
  ],
};

/** A deeper topology where two branches reconverge (diamond) and one filters. */
const DIAMOND: Topology = {
  stages: [
    { name: "src", kind: "source" },
    { name: "left", kind: "intermediate" },
    { name: "right", kind: "intermediate" },
    { name: "join", kind: "intermediate" },
    { name: "out", kind: "sink" },
  ],
  edges: [
    { from: "src", to: "left" },
    { from: "src", to: "right" },
    { from: "left", to: "join" },
    { from: "right", to: "join" },
    { from: "join", to: "out" },
  ],
};

const id = (
  stage: string,
  offset: number,
  generation = 0,
  partition = 0,
): RecordId => ({ stage, partition, generation, offset });

const short = (r: RecordId): string => `${r.stage}${r.offset}`;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lineage-impact-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test("fan-in + fan-out: correcting one input lists both terminals and the co-input dependency", () => {
  const store = LineageStore.open(join(root, "a"), TOPOLOGY);

  store.registerRecord(id("sourceA", 0));
  store.registerRecord(id("sourceB", 0));
  store.registerOutput(id("mergeM", 0), [id("sourceA", 0), id("sourceB", 0)]);
  store.registerOutput(id("splitX", 0), [id("mergeM", 0)]);
  store.registerOutput(id("sinkL", 0), [id("splitX", 0)]);
  store.registerOutput(id("sinkR", 0), [id("splitX", 0)]);
  for (const r of [
    id("sourceA", 0),
    id("sourceB", 0),
    id("mergeM", 0),
    id("splitX", 0),
    id("sinkL", 0),
    id("sinkR", 0),
  ]) {
    store.seal(r);
  }

  const impact = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 1 },
  });

  assert.deepEqual(impact.terminals.map(short).sort(), ["sinkL0", "sinkR0"]);
  assert.deepEqual(impact.dependencies.map(short), ["sourceB0"]);
  assert.deepEqual(impact.filtered, []);
  assert.equal(impact.complete, true);
  assert.deepEqual(impact.positions.map((p) => p.status), ["expanded"]);
  assert.deepEqual(impact.gaps, []);

  // Querying the co-input the other way round mirrors the answer.
  const mirror = store.getSourceImpact({
    source: "sourceB",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 1 },
  });
  assert.deepEqual(mirror.terminals.map(short).sort(), ["sinkL0", "sinkR0"]);
  assert.deepEqual(mirror.dependencies.map(short), ["sourceA0"]);

  store.close();
});

test("diamond reconvergence: a terminal reached by several paths is listed once", () => {
  const store = LineageStore.open(join(root, "b"), DIAMOND);

  store.registerRecord(id("src", 0));
  // Both branches read the same source record, then reconverge in `join`.
  store.registerOutput(id("left", 0), [id("src", 0)]);
  store.registerOutput(id("right", 0), [id("src", 0)]);
  store.registerOutput(id("join", 0), [id("left", 0), id("right", 0)]);
  store.registerOutput(id("out", 0), [id("join", 0)]);
  for (const r of [id("src", 0), id("left", 0), id("right", 0), id("join", 0), id("out", 0)]) {
    store.seal(r);
  }

  const impact = store.getSourceImpact({
    source: "src",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 1 },
  });

  // sink `out0` is reachable via left and via right but appears exactly once.
  assert.deepEqual(impact.terminals.map(short), ["out0"]);
  // The reconvergence is purely internal here: no extra source co-inputs.
  assert.deepEqual(impact.dependencies, []);
  assert.equal(impact.complete, true);
  store.close();
});

test("filtered branches are proven to produce no output", () => {
  const store = LineageStore.open(join(root, "c"), TOPOLOGY);

  for (const off of [0, 1]) store.registerRecord(id("sourceA", off));
  // A0 fans out to two split records; both filter out. A1 filters directly.
  store.registerOutput(id("mergeM", 0), [id("sourceA", 0)]);
  store.registerOutput(id("mergeM", 1), [id("sourceA", 0)]);
  store.registerOutput(id("splitX", 0), [id("mergeM", 0)]);
  store.registerOutput(id("splitX", 1), [id("mergeM", 1)]);
  store.seal(id("splitX", 0)); // zero successors → filtered
  store.seal(id("splitX", 1));
  store.seal(id("mergeM", 0));
  store.seal(id("mergeM", 1));
  store.seal(id("sourceA", 0));
  store.seal(id("sourceA", 1)); // zero successors → filtered

  const impact = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 2 },
  });

  assert.deepEqual(impact.terminals, []);
  assert.deepEqual(impact.dependencies, []);
  assert.equal(impact.complete, true);
  // A0's two filtered split branches and A1 itself are all proven dead ends.
  assert.deepEqual(impact.filtered.map(short).sort(), ["sourceA1", "splitX0", "splitX1"]);
  assert.deepEqual(
    impact.positions.map((p) => p.status),
    ["expanded", "filtered"],
  );
  assert.deepEqual(impact.gaps, []);
  store.close();
});

test("unsealed branches report a confirmed scope together with the evidence gap", () => {
  const store = LineageStore.open(join(root, "d"), TOPOLOGY);

  store.registerRecord(id("sourceA", 0));
  store.registerRecord(id("sourceB", 0));
  store.registerOutput(id("mergeM", 0), [id("sourceA", 0), id("sourceB", 0)]);
  store.registerOutput(id("splitX", 0), [id("mergeM", 0)]);
  store.registerOutput(id("sinkL", 0), [id("splitX", 0)]);
  store.registerOutput(id("sinkR", 0), [id("splitX", 0)]);
  // Seal everything *except* splitX: more successors of splitX may still
  // arrive, so sinkL0/sinkR0 are a lower bound on the affected terminals.
  for (const r of [
    id("sourceA", 0),
    id("sourceB", 0),
    id("mergeM", 0),
    id("sinkL", 0),
    id("sinkR", 0),
  ]) {
    store.seal(r);
  }

  const impact = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 1 },
  });

  // Confirmed part of the answer is still delivered.
  assert.deepEqual(impact.terminals.map(short).sort(), ["sinkL0", "sinkR0"]);
  assert.deepEqual(impact.dependencies.map(short), ["sourceB0"]);
  // ... but it is explicitly marked as not final.
  assert.equal(impact.complete, false);
  assert.deepEqual(impact.positions.map((p) => p.status), ["incomplete"]);
  assert.equal(impact.gaps.length, 1);
  assert.equal(impact.gaps[0].reason, "unsealed");
  assert.equal(short(impact.gaps[0].record), "splitX0");

  // A requested position with no successors that is *not* sealed must not be
  // claimed as a proven filter — successors may still be declared later.
  store.registerRecord(id("sourceA", 1));
  const open = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 1, end: 2 },
  });
  assert.deepEqual(open.filtered, []);
  assert.deepEqual(open.positions.map((p) => p.status), ["incomplete"]);
  assert.equal(open.complete, false);
  assert.equal(open.gaps[0].reason, "unsealed");
  store.close();
});

test("compacted lineage reports both the surviving scope and the lost evidence", () => {
  const store = LineageStore.open(join(root, "e"), TOPOLOGY);

  for (const off of [0, 1]) {
    store.registerRecord(id("sourceA", off));
    store.registerRecord(id("sourceB", off));
    store.registerOutput(id("mergeM", off), [id("sourceA", off), id("sourceB", off)]);
    store.registerOutput(id("splitX", off), [id("mergeM", off)]);
    store.registerOutput(id("sinkL", off), [id("splitX", off)]);
    store.registerOutput(id("sinkR", off), [id("splitX", off)]);
    for (const r of [
      id("sourceA", off),
      id("sourceB", off),
      id("mergeM", off),
      id("splitX", off),
      id("sinkL", off),
      id("sinkR", off),
    ]) {
      store.seal(r);
    }
    store.confirm(id("sinkL", off));
  }
  // Offset 1's other terminal stays unconfirmed, so its lineage remains live
  // and offset 1 cannot enter the complete prefix.
  store.confirm(id("sinkR", 0));

  const stats = store.compact();
  assert.ok(stats.evictedRecords > 0);

  // Request spans the compacted offset 0 and the still-live offset 1.
  const impact = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 2 },
  });

  // Offset 1's terminals survive; offset 0's identity is gone.
  assert.deepEqual(impact.terminals.map(short).sort(), ["sinkL1", "sinkR1"]);
  assert.deepEqual(impact.dependencies.map(short), ["sourceB1"]);
  assert.deepEqual(
    impact.positions.map((p) => p.status),
    ["compacted", "expanded"],
  );
  assert.equal(impact.complete, false);
  assert.ok(impact.gaps.some((g) => g.reason === "compacted" && g.record.offset === 0));
  store.close();
});

test("requested offsets outside the registered range are reported as gaps", () => {
  const store = LineageStore.open(join(root, "f"), TOPOLOGY);
  store.registerRecord(id("sourceA", 0));
  store.registerOutput(id("mergeM", 0), [id("sourceA", 0)]);
  store.registerOutput(id("splitX", 0), [id("mergeM", 0)]);
  store.registerOutput(id("sinkL", 0), [id("splitX", 0)]);
  for (const r of [id("sourceA", 0), id("mergeM", 0), id("splitX", 0), id("sinkL", 0)]) {
    store.seal(r);
  }

  const impact = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 2 },
  });
  assert.deepEqual(impact.terminals.map(short), ["sinkL0"]);
  assert.deepEqual(
    impact.positions.map((p) => p.status),
    ["expanded", "not-registered"],
  );
  assert.equal(impact.complete, false);
  assert.ok(impact.gaps.some((g) => g.reason === "not-registered" && g.record.offset === 1));

  // Empty request range is valid and trivially complete.
  const empty = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 5, end: 5 },
  });
  assert.deepEqual(empty.terminals, []);
  assert.equal(empty.complete, true);
  store.close();
});

test("multi-offset requests de-duplicate shared terminals and trace fused co-inputs to sources", () => {
  // sourceA → leftBranch; sourceB → rightBranch; both → joinM → sink
  // Correcting two sourceA offsets that both feed the same join must list the
  // terminal once, and must list both sourceB co-inputs.
  const topology: Topology = {
    stages: [
      { name: "sourceA", kind: "source" },
      { name: "sourceB", kind: "source" },
      { name: "leftBranch", kind: "intermediate" },
      { name: "joinM", kind: "intermediate" },
      { name: "sink", kind: "sink" },
    ],
    edges: [
      { from: "sourceA", to: "leftBranch" },
      { from: "leftBranch", to: "joinM" },
      { from: "sourceB", to: "joinM" },
      { from: "joinM", to: "sink" },
    ],
  };
  const store = LineageStore.open(join(root, "h"), topology);
  for (const off of [0, 1]) {
    store.registerRecord(id("sourceA", off));
    store.registerRecord(id("sourceB", off));
    store.registerOutput(id("leftBranch", off), [id("sourceA", off)]);
    // Each leftBranch offset merges with sourceB's same offset into one join.
    store.registerOutput(id("joinM", off), [id("leftBranch", off), id("sourceB", off)]);
    store.registerOutput(id("sink", off), [id("joinM", off)]);
  }
  for (const off of [0, 1]) {
    for (const r of [
      id("sourceA", off),
      id("sourceB", off),
      id("leftBranch", off),
      id("joinM", off),
      id("sink", off),
    ]) {
      store.seal(r);
    }
  }

  const impact = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 2 },
  });

  assert.deepEqual(impact.terminals.map(short), ["sink0", "sink1"]);
  // Co-inputs are traced back to source positions (sourceB, not leftBranch).
  assert.deepEqual(impact.dependencies.map(short), ["sourceB0", "sourceB1"]);
  assert.equal(impact.complete, true);
  store.close();
});

test("invalid queries are rejected and lineage survives a restart", () => {
  const dir = join(root, "g");
  const store = LineageStore.open(dir, TOPOLOGY);
  store.registerRecord(id("sourceA", 0));
  store.registerRecord(id("sourceB", 0));
  store.registerOutput(id("mergeM", 0), [id("sourceA", 0), id("sourceB", 0)]);
  store.registerOutput(id("splitX", 0), [id("mergeM", 0)]);
  store.registerOutput(id("sinkL", 0), [id("splitX", 0)]);
  store.registerOutput(id("sinkR", 0), [id("splitX", 0)]);
  for (const r of [
    id("sourceA", 0),
    id("sourceB", 0),
    id("mergeM", 0),
    id("splitX", 0),
    id("sinkL", 0),
    id("sinkR", 0),
  ]) {
    store.seal(r);
  }

  const before = store.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 1 },
  });

  // Non-source stages and unknown generations are rejected.
  assert.throws(
    () =>
      store.getSourceImpact({
        source: "mergeM",
        partition: 0,
        generation: 0,
        offsets: { start: 0, end: 1 },
      }),
    InvalidLineageError,
  );
  assert.throws(
    () =>
      store.getSourceImpact({
        source: "sourceA",
        partition: 0,
        generation: 9,
        offsets: { start: 0, end: 1 },
      }),
    UnknownGenerationError,
  );
  assert.throws(
    () =>
      store.getSourceImpact({
        source: "sourceA",
        partition: 0,
        generation: 0,
        offsets: { start: 3, end: 1 },
      }),
    InvalidLineageError,
  );

  store.close();
  const reopened = LineageStore.open(dir);
  const after = reopened.getSourceImpact({
    source: "sourceA",
    partition: 0,
    generation: 0,
    offsets: { start: 0, end: 1 },
  });
  assert.deepEqual(after, before);
  reopened.close();
});
