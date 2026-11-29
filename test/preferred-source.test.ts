import test from "node:test";
import assert from "node:assert/strict";

import { DiscoverySynthesizer } from "../src/index.ts";
import type { InstanceResolution, SourceUpdate } from "../src/types.ts";
import { TOMBSTONE, batch, delta, snapshot, value } from "./helpers.ts";

type TimedUpdate = [number, SourceUpdate];

/**
 * The per-service preferred-source switch.
 *
 * Old registry = "registry-old" (highest configured priority, 0).
 * New registry = "registry-new" (lower configured priority, 10).
 *
 * A caller can move *one* service (here "settlement") from the old to the new
 * registry without disturbing the ordering any other service ("catalog") sees.
 */
function makeSynth(): DiscoverySynthesizer {
  return new DiscoverySynthesizer({
    sources: [
      { sourceId: "registry-old", priority: 0 },
      { sourceId: "registry-new", priority: 10 },
    ],
  });
}

/** Compact, comparable description of one resolution, including provenance. */
function describe(resolution: InstanceResolution | undefined): unknown {
  if (!resolution) return null;
  return {
    instanceId: resolution.instanceId,
    state: resolution.state,
    value: resolution.state === "available" ? resolution.value : undefined,
    source: resolution.source ? { ...resolution.source } : null,
    shadowed: resolution.shadowed.map((entry) => ({
      sourceId: entry.sourceId,
      priority: entry.priority,
      reason: entry.reason,
    })),
  };
}

function serviceView(synth: DiscoverySynthesizer, serviceId: string, now: number): unknown {
  return synth.query(now, { serviceId }).instances.map(describe);
}

const SETTLEMENT_OLD = {
  "s-1": value({ host: "old-1" }),
  "s-2": value({ host: "old-2" }),
};
const SETTLEMENT_NEW = {
  "s-1": value({ host: "new-1" }),
  "s-2": value({ host: "new-2" }),
};
const CATALOG_OLD = { "c-1": value({ host: "old-c1" }) };
const CATALOG_NEW = { "c-1": value({ host: "new-c1" }) };

function seedBothRegistries(synth: DiscoverySynthesizer): void {
  synth.apply(
    batch(
      [
        1_000,
        snapshot("registry-old", 1, 0, 120_000, {
          settlement: SETTLEMENT_OLD,
          catalog: CATALOG_OLD,
        }),
      ],
      [
        1_000,
        snapshot("registry-new", 1, 0, 120_000, {
          settlement: SETTLEMENT_NEW,
          catalog: CATALOG_NEW,
        }),
      ],
    ),
  );
}

test("settlement moves from the old to the new registry, catalog keeps its ordering", () => {
  const synth = makeSynth();
  seedBothRegistries(synth);

  // --- Before: configured priority decides, so both services answer from the
  // old registry. The new registry's facts are shadowed as lower priority.
  const settlementBefore = serviceView(synth, "settlement", 5_000);
  const catalogBefore = serviceView(synth, "catalog", 5_000);
  assert.deepEqual(settlementBefore, [
    {
      instanceId: "s-1",
      state: "available",
      value: { host: "old-1" },
      source: { sourceId: "registry-old", generation: 1, sequence: 0 },
      shadowed: [{ sourceId: "registry-new", priority: 10, reason: "lower-priority" }],
    },
    {
      instanceId: "s-2",
      state: "available",
      value: { host: "old-2" },
      source: { sourceId: "registry-old", generation: 1, sequence: 0 },
      shadowed: [{ sourceId: "registry-new", priority: 10, reason: "lower-priority" }],
    },
  ]);
  assert.deepEqual(catalogBefore, [
    {
      instanceId: "c-1",
      state: "available",
      value: { host: "old-c1" },
      source: { sourceId: "registry-old", generation: 1, sequence: 0 },
      shadowed: [{ sourceId: "registry-new", priority: 10, reason: "lower-priority" }],
    },
  ]);

  // The target first delivers a delta with a gap (it skips sequence 1), which
  // knocks its whole view out of sync.
  synth.apply(
    batch([2_000, delta("registry-new", 1, 2, 120_000, "settlement", "s-1", value({ host: "new-gap" }))]),
  );
  assert.equal(synth.issueOf("registry-new", 2_500)?.reason, "gap");
  assert.equal(synth.status("registry-new", 2_500).blocked, true);

  // A switch now must fail, and for the concrete reason: the target's view is
  // gapped, not silently unavailable. Capture the view *since* the gap so we
  // compare the refusal's effect, not the gap's own side effects.
  const settlementSinceGap = serviceView(synth, "settlement", 2_500);
  const catalogSinceGap = serviceView(synth, "catalog", 2_500);
  const failed = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    2_500,
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.ok === false ? failed.reason : null, "gap");
  assert.equal(failed.ok === false ? failed.observed.blocked : null, true);
  assert.equal(synth.preferredSourceOf("settlement"), null);
  // The refusal itself changed nothing for either service.
  assert.deepEqual(serviceView(synth, "settlement", 2_500), settlementSinceGap);
  assert.deepEqual(serviceView(synth, "catalog", 2_500), catalogSinceGap);

  // The target then delivers a complete snapshot that satisfies the
  // conditions: same generation, at/after the declared minimum, no gap after
  // it, and still valid.
  synth.apply(
    batch([
      3_000,
      snapshot("registry-new", 1, 5, 120_000, {
        settlement: {
          "s-1": value({ host: "new-5-1" }),
          "s-2": value({ host: "new-5-2" }),
        },
        catalog: CATALOG_NEW,
      }),
    ]),
  );
  assert.equal(synth.issueOf("registry-new", 3_500), null);
  assert.equal(synth.status("registry-new", 3_500).usable, true);

  // Re-submitting the switch now succeeds against the concrete snapshot.
  const switched = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 5 },
    4_000,
  );
  assert.equal(switched.ok, true);
  if (switched.ok) {
    assert.deepEqual(switched.snapshot, { generation: 1, sequence: 5 });
    assert.equal(switched.previousSourceId, null);
  }
  assert.equal(synth.preferredSourceOf("settlement"), "registry-new");

  // --- After: settlement answers from the new registry even though it has the
  // worse configured priority; the old registry is now the shadowed evidence
  // and the reason names the preference, not plain priority.
  const settlementAfter = serviceView(synth, "settlement", 4_500);
  assert.deepEqual(settlementAfter, [
    {
      instanceId: "s-1",
      state: "available",
      value: { host: "new-5-1" },
      source: { sourceId: "registry-new", generation: 1, sequence: 5 },
      shadowed: [{ sourceId: "registry-old", priority: 0, reason: "preferred-source" }],
    },
    {
      instanceId: "s-2",
      state: "available",
      value: { host: "new-5-2" },
      source: { sourceId: "registry-new", generation: 1, sequence: 5 },
      shadowed: [{ sourceId: "registry-old", priority: 0, reason: "preferred-source" }],
    },
  ]);

  // --- Catalog is untouched by the settlement switch: still the old registry,
  // still explaining the new registry as merely lower priority.
  const catalogAfter = serviceView(synth, "catalog", 4_500);
  assert.deepEqual(catalogAfter, catalogBefore);
});

test("a tombstone in the preferred source still suppresses lower-priority data", () => {
  const synth = makeSynth();
  seedBothRegistries(synth);
  const switched = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    2_000,
  );
  assert.equal(switched.ok, true);

  synth.apply(batch([3_000, delta("registry-new", 1, 1, 120_000, "settlement", "s-2", TOMBSTONE)]));

  const deleted = synth.resolve("settlement", "s-2", 4_000);
  assert.equal(deleted.state, "deleted");
  assert.deepEqual(deleted.source, { sourceId: "registry-new", generation: 1, sequence: 1 });
  assert.deepEqual(
    deleted.shadowed.map((entry) => [entry.sourceId, entry.reason]),
    [["registry-old", "overridden-by-tombstone"]],
  );

  // The old registry's still-present value is not resurrected.
  assert.equal(synth.resolve("settlement", "s-2", 4_000).state, "deleted");
  // A sibling instance from the same preferred source is unaffected.
  assert.equal(synth.resolve("settlement", "s-1", 4_000).source?.sourceId, "registry-new");
});

test("when the preferred source lapses, resolution falls back under the existing rules", () => {
  const synth = makeSynth();
  synth.apply(
    batch(
      [
        1_000,
        snapshot("registry-old", 1, 0, 120_000, {
          settlement: { "s-1": value({ host: "old-1" }) },
          catalog: CATALOG_OLD,
        }),
      ],
      [
        1_000,
        // The new registry's window opens now and closes at 1_000 + 2_000.
        snapshot("registry-new", 1, 0, 2_000, {
          settlement: { "s-1": value({ host: "new-1" }) },
          catalog: CATALOG_NEW,
        }),
      ],
    ),
  );
  assert.equal(
    synth.switchPreferredSource(
      "settlement",
      { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
      1_500,
    ).ok,
    true,
  );

  // While valid, the preferred source answers.
  assert.deepEqual(synth.resolve("settlement", "s-1", 2_999).source, {
    sourceId: "registry-new",
    generation: 1,
    sequence: 0,
  });

  // Once its declared window closes, the old registry answers again and the
  // lapsed preferred source is disclosed as unusable evidence.
  const after = synth.resolve("settlement", "s-1", 3_000);
  assert.equal(after.state, "available");
  assert.deepEqual(after.state === "available" ? after.value : null, { host: "old-1" });
  assert.deepEqual(after.source, { sourceId: "registry-old", generation: 1, sequence: 0 });
  assert.deepEqual(
    after.shadowed.map((entry) => [entry.sourceId, entry.reason]),
    [["registry-new", "source-unusable"]],
  );
});

test("after the switch, the preferred source's value outranks a higher-priority tombstone", () => {
  const synth = makeSynth();
  // The old registry (configured priority 0) publishes an explicit tombstone;
  // the new registry (priority 10) still holds a value.
  synth.apply(
    batch(
      [
        1_000,
        snapshot("registry-old", 1, 0, 120_000, { settlement: { "s-1": TOMBSTONE } }),
      ],
      [
        1_000,
        snapshot("registry-new", 1, 0, 120_000, { settlement: { "s-1": value({ host: "new-1" }) } }),
      ],
    ),
  );
  // Before the switch, deletion wins by priority.
  assert.equal(synth.resolve("settlement", "s-1", 2_000).state, "deleted");

  assert.equal(
    synth.switchPreferredSource(
      "settlement",
      { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
      2_000,
    ).ok,
    true,
  );

  // After the switch, the preferred source is the highest precedence for this
  // service, so its value answers and the old tombstone is disclosed.
  const after = synth.resolve("settlement", "s-1", 3_000);
  assert.equal(after.state, "available");
  assert.deepEqual(after.state === "available" ? after.value : null, { host: "new-1" });
  assert.deepEqual(after.source, { sourceId: "registry-new", generation: 1, sequence: 0 });
  assert.deepEqual(
    after.shadowed.map((entry) => [entry.sourceId, entry.reason]),
    [["registry-old", "preferred-source"]],
  );
});

test("when the preferred source stops holding an instance, the fallback answers", () => {
  const synth = makeSynth();
  seedBothRegistries(synth);
  synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    2_000,
  );

  // The new registry drops s-1 from its view (absence, not deletion).
  synth.apply(batch([3_000, delta("registry-new", 1, 1, 120_000, "settlement", "s-1", undefined)]));

  const fallback = synth.resolve("settlement", "s-1", 4_000);
  assert.equal(fallback.state, "available");
  assert.deepEqual(fallback.state === "available" ? fallback.value : null, { host: "old-1" });
  assert.deepEqual(fallback.source, { sourceId: "registry-old", generation: 1, sequence: 0 });
  assert.deepEqual(fallback.shadowed, []);
});

test("a gap after the switch also drops the preferred source under the existing rules", () => {
  const synth = makeSynth();
  seedBothRegistries(synth);
  synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    2_000,
  );

  // A gapped delta disables the preferred source's whole view.
  synth.apply(batch([3_000, delta("registry-new", 1, 2, 120_000, "settlement", "s-1", value("gap"))]));

  const after = synth.resolve("settlement", "s-1", 4_000);
  assert.equal(after.state, "available");
  assert.deepEqual(after.state === "available" ? after.value : null, { host: "old-1" });
  assert.equal(after.source?.sourceId, "registry-old");
  assert.deepEqual(
    after.shadowed.map((entry) => [entry.sourceId, entry.reason]),
    [["registry-new", "source-unusable"]],
  );
  assert.equal(synth.issueOf("registry-new", 4_000)?.reason, "gap");
});

test("a switch is refused with a concrete reason for each unmet condition, and can be retried", () => {
  const synth = makeSynth();

  // 1. Unknown source.
  const unknown = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-ghost", generation: 1, minimumSequence: 0 },
    1_000,
  );
  assert.equal(unknown.ok, false);
  assert.equal(unknown.ok === false ? unknown.reason : null, "unknown-source");

  // 2. No complete snapshot: only a delta arrived, so there is no baseline.
  synth.apply(batch([1_000, delta("registry-new", 1, 0, 120_000, "settlement", "s-1", value("v"))]));
  const noSnapshot = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    1_500,
  );
  assert.equal(noSnapshot.ok === false ? noSnapshot.reason : null, "no-snapshot");
  assert.equal(noSnapshot.ok === false ? noSnapshot.observed.snapshotSequence : null, null);

  // 3. Snapshot exists but is another generation.
  synth.apply(batch([2_000, snapshot("registry-new", 2, 0, 120_000, { settlement: { "s-1": value("g2") } })]));
  const genMismatch = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    2_500,
  );
  assert.equal(genMismatch.ok === false ? genMismatch.reason : null, "generation-mismatch");
  assert.equal(genMismatch.ok === false ? genMismatch.observed.generation : null, 2);

  // 4. The snapshot's sequence is below the declared minimum.
  const tooOld = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 2, minimumSequence: 1 },
    2_500,
  );
  assert.equal(tooOld.ok === false ? tooOld.reason : null, "snapshot-too-old");
  assert.equal(tooOld.ok === false ? tooOld.observed.snapshotSequence : null, 0);

  // 5. The declared moment is at/after the target's expiry.
  synth.apply(batch([2_600, snapshot("registry-new", 3, 0, 100, { settlement: { "s-1": value("brief") } })]));
  const expired = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 3, minimumSequence: 0 },
    2_700,
  );
  assert.equal(expired.ok === false ? expired.reason : null, "expired");
  assert.equal(expired.ok === false ? expired.observed.expiresAt : null, 2_700);

  // Every refusal left no preference behind.
  assert.equal(synth.preferredSourceOf("settlement"), null);

  // Retry once the target is genuinely ready: a fresh, valid, complete
  // snapshot in the declared generation at the declared minimum.
  synth.apply(batch([3_000, snapshot("registry-new", 4, 2, 120_000, { settlement: { "s-1": value("ready") } })]));
  const retried = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 4, minimumSequence: 2 },
    3_500,
  );
  assert.equal(retried.ok, true);
  assert.deepEqual(retried.ok ? retried.snapshot : null, { generation: 4, sequence: 2 });
  assert.equal(synth.preferredSourceOf("settlement"), "registry-new");
});

test("the minimum sequence boundary is inclusive and a delta-only view never qualifies", () => {
  const synth = makeSynth();
  // Snapshot at sequence 3, then a delta advances the live sequence to 4.
  synth.apply(
    batch(
      [1_000, snapshot("registry-new", 1, 3, 120_000, { settlement: { "s-1": value("snap") } })],
      [2_000, delta("registry-new", 1, 4, 120_000, "settlement", "s-2", value("delta"))],
    ),
  );

  // Verifying against the *delta* sequence (4) would hide that the snapshot
  // itself is only at 3; a minimum of 4 must therefore be refused.
  const tooOld = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 4 },
    2_500,
  );
  assert.equal(tooOld.ok === false ? tooOld.reason : null, "snapshot-too-old");
  assert.equal(tooOld.ok === false ? tooOld.observed.snapshotSequence : null, 3);

  // A minimum equal to the snapshot sequence is accepted.
  const exact = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 3 },
    2_500,
  );
  assert.equal(exact.ok, true);
  assert.deepEqual(exact.ok ? exact.snapshot : null, { generation: 1, sequence: 3 });
});

test("resubmitting the same switch is idempotent and reports the previous source", () => {
  const synth = makeSynth();
  seedBothRegistries(synth);

  const first = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    2_000,
  );
  assert.equal(first.ok === true ? first.previousSourceId : "x", null);

  const second = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 1, minimumSequence: 0 },
    2_000,
  );
  assert.equal(second.ok, true);
  assert.equal(second.ok === true ? second.previousSourceId : null, "registry-new");

  // Switching back to the old registry works and reports the interim source.
  const back = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-old", generation: 1, minimumSequence: 0 },
    2_500,
  );
  assert.equal(back.ok, true);
  assert.equal(back.ok === true ? back.previousSourceId : null, "registry-new");
  assert.equal(synth.preferredSourceOf("settlement"), "registry-old");
  // Back to plain priority: the old registry wins and the new is lower-priority.
  const restored = synth.resolve("settlement", "s-1", 3_000);
  assert.equal(restored.source?.sourceId, "registry-old");
  assert.equal(restored.shadowed[0]?.reason, "lower-priority");
});

test("a switch to one service never changes any other service's resolution", () => {
  const synth = makeSynth();
  seedBothRegistries(synth);
  synth.apply(
    batch([
      2_000,
      snapshot("registry-new", 1, 1, 120_000, {
        settlement: SETTLEMENT_NEW,
        catalog: { "c-1": value({ host: "new-c1-2" }), "c-2": value({ host: "new-c2" }) },
      }),
    ]),
  );
  assert.equal(
    synth.switchPreferredSource(
      "settlement",
      { sourceId: "registry-new", generation: 1, minimumSequence: 1 },
      3_000,
    ).ok,
    true,
  );

  // Compare the merged view against an identical history with no switch at all.
  const untouched = makeSynth();
  seedBothRegistries(untouched);
  untouched.apply(
    batch([
      2_000,
      snapshot("registry-new", 1, 1, 120_000, {
        settlement: SETTLEMENT_NEW,
        catalog: { "c-1": value({ host: "new-c1-2" }), "c-2": value({ host: "new-c2" }) },
      }),
    ]),
  );

  const switchedCatalog = synth.query(3_500, { serviceId: "catalog" }).instances.map(describe);
  const plainCatalog = untouched.query(3_500, { serviceId: "catalog" }).instances.map(describe);
  assert.deepEqual(switchedCatalog, plainCatalog);

  // Every other service in the merged view is byte-identical, and only the
  // switched service differs.
  const switchedAll = synth.query(3_500).instances.map(describe) as Array<Record<string, unknown>>;
  const plainAll = untouched.query(3_500).instances.map(describe) as Array<Record<string, unknown>>;
  const others = (view: Array<Record<string, unknown>>) =>
    view.filter((entry) => entry.instanceId !== "s-1" && entry.instanceId !== "s-2");
  assert.deepEqual(others(switchedAll), others(plainAll));
});

test("a refused switch neither changes facts nor the source diagnostics", () => {
  const synth = makeSynth();
  seedBothRegistries(synth);
  const before = JSON.stringify(synth.query(2_000));

  const refused = synth.switchPreferredSource(
    "settlement",
    { sourceId: "registry-new", generation: 9, minimumSequence: 0 },
    2_000,
  );
  assert.equal(refused.ok, false);

  assert.equal(JSON.stringify(synth.query(2_000)), before);
  assert.equal(synth.preferredSourceOf("settlement"), null);
});

test("malformed switch requests are programmer errors and throw", () => {
  const synth = makeSynth();
  assert.throws(() => synth.switchPreferredSource("", { sourceId: "registry-new", generation: 1, minimumSequence: 0 }, 0));
  assert.throws(() => synth.switchPreferredSource("settlement", null as never, 0));
  assert.throws(
    () => synth.switchPreferredSource(
      "settlement",
      { sourceId: "registry-new", generation: -1, minimumSequence: 0 },
      0,
    ),
  );
  assert.throws(
    () => synth.switchPreferredSource(
      "settlement",
      { sourceId: "registry-new", generation: 1, minimumSequence: 1.5 },
      0,
    ),
  );
  assert.throws(() => synth.switchPreferredSource("settlement", { sourceId: "registry-new", generation: 1, minimumSequence: 0 }, Number.NaN));
});

test("source status exposes the snapshot sequence a switch pins, distinct from the live sequence", () => {
  const synth = makeSynth();
  synth.apply(
    batch(
      [1_000, snapshot("registry-new", 1, 2, 120_000, { settlement: { "s-1": value("snap") } })],
      [2_000, delta("registry-new", 1, 3, 120_000, "settlement", "s-2", value("delta"))],
    ),
  );
  const status = synth.status("registry-new", 2_500);
  assert.equal(status.sequence, 3);
  assert.equal(status.snapshotSequence, 2);
});

// ---------------------------------------------------------------------
// Interleaving and crash recovery for the preferred-source switch
// ---------------------------------------------------------------------

const OLD_SEED = snapshot("registry-old", 1, 0, 120_000, {
  settlement: { "s-1": value({ host: "old-1" }), "s-2": value({ host: "old-2" }) },
  catalog: CATALOG_OLD,
});
const NEW_SEED = snapshot("registry-new", 1, 0, 120_000, {
  settlement: { "s-1": value({ host: "new-0-1" }), "s-2": value({ host: "new-0-2" }) },
  catalog: CATALOG_NEW,
});
// Out-of-sync delta: skips sequence 1, so the new registry's view is gapped.
const NEW_GAP_DELTA = delta("registry-new", 1, 2, 120_000, "settlement", "s-1", value({ host: "gap" }));
// The complete snapshot that repairs the gap and satisfies the switch.
const NEW_REPAIR = snapshot("registry-new", 1, 5, 120_000, {
  settlement: { "s-1": value({ host: "new-5-1" }), "s-2": value({ host: "new-5-2" }) },
  catalog: CATALOG_NEW,
});
const OLD_LATER = snapshot("registry-old", 1, 1, 120_000, {
  settlement: { "s-1": value({ host: "old-1b" }), "s-2": value({ host: "old-2b" }) },
  catalog: CATALOG_OLD,
});

const SWITCH_REQUEST = { sourceId: "registry-new", generation: 1, minimumSequence: 5 } as const;
const SWITCH_NOW = 10_000;
const VIEW_NOW = 10_500;

function fullView(synth: DiscoverySynthesizer, now: number): string {
  return JSON.stringify(synth.query(now));
}

test("cross-source interleavings of the gap then snapshot repair give the same switched view", () => {
  const interleavings: TimedUpdate[][] = [
    // New registry first gapped, then repaired; old in between.
    [[1_000, OLD_SEED], [1_000, NEW_SEED], [2_000, NEW_GAP_DELTA], [1_500, OLD_LATER], [4_000, NEW_REPAIR]],
    // Old races ahead, then new registry gap/repair arrive.
    [[1_000, OLD_SEED], [1_500, OLD_LATER], [1_000, NEW_SEED], [2_000, NEW_GAP_DELTA], [4_000, NEW_REPAIR]],
    // Repair sandwiched between the two old-registry snapshots.
    [[1_000, NEW_SEED], [1_000, OLD_SEED], [2_000, NEW_GAP_DELTA], [4_000, NEW_REPAIR], [1_500, OLD_LATER]],
  ];

  // Each order is per-source monotonic, so all must converge to one view.
  const outcomes = interleavings.map((stream) => {
    const synth = makeSynth();
    synth.apply(batch(...stream));
    const result = synth.switchPreferredSource("settlement", SWITCH_REQUEST, SWITCH_NOW);
    return { view: fullView(synth, VIEW_NOW), switched: result.ok };
  });
  for (const outcome of outcomes) {
    assert.equal(outcome.switched, true);
    assert.equal(outcome.view, outcomes[0]!.view);
  }
});

test("a crash at every point of the stream resumes to the same switched view", () => {
  const stream: TimedUpdate[] = [
    [1_000, OLD_SEED],
    [1_000, NEW_SEED],
    [2_000, NEW_GAP_DELTA],
    [3_000, OLD_LATER],
    [4_000, NEW_REPAIR],
  ];
  const reference = makeSynth();
  reference.apply(batch(...stream));
  assert.equal(reference.switchPreferredSource("settlement", SWITCH_REQUEST, SWITCH_NOW).ok, true);
  const expected = fullView(reference, VIEW_NOW);

  // Replaying the committed prefix on a fresh instance, then the remainder,
  // then re-issuing the switch at the same instant, reproduces the view.
  for (let cut = 0; cut <= stream.length; cut += 1) {
    const resumed = makeSynth();
    resumed.apply(batch(...stream.slice(0, cut)));
    resumed.apply(batch(...stream.slice(cut)));
    const switched = resumed.switchPreferredSource("settlement", SWITCH_REQUEST, SWITCH_NOW);
    assert.equal(switched.ok, true, `crash at ${cut}`);
    assert.equal(fullView(resumed, VIEW_NOW), expected, `resumed view at ${cut}`);
  }
});

test("a switch attempted mid-stream fails identically before and after a crash-resume", () => {
  const stream: TimedUpdate[] = [
    [1_000, OLD_SEED],
    [1_000, NEW_SEED],
    [2_000, NEW_GAP_DELTA],
  ];

  // Attempt the switch while the new registry is gapped: it must be refused.
  const live = makeSynth();
  live.apply(batch(...stream));
  const liveRefusal = live.switchPreferredSource("settlement", SWITCH_REQUEST, 2_500);
  assert.equal(liveRefusal.ok, false);
  assert.equal(liveRefusal.ok === false ? liveRefusal.reason : null, "gap");

  // A fresh instance that replays a crash-interrupted prefix and the tail
  // reaches the identical state, so the identical refusal is reproducible.
  for (let cut = 0; cut <= stream.length; cut += 1) {
    const resumed = makeSynth();
    resumed.apply(batch(...stream.slice(0, cut)));
    resumed.apply(batch(...stream.slice(cut)));
    const refusal = resumed.switchPreferredSource("settlement", SWITCH_REQUEST, 2_500);
    assert.deepEqual(refusal, liveRefusal, `refusal at cut ${cut}`);
    assert.equal(resumed.preferredSourceOf("settlement"), null);
  }

  // Repairing the source afterwards lets the very same request through.
  const healed = makeSynth();
  healed.apply(batch(...stream));
  healed.apply(batch([4_000, NEW_REPAIR]));
  const success = healed.switchPreferredSource("settlement", SWITCH_REQUEST, 4_500);
  assert.equal(success.ok, true);
});

test("the receipt log can be JSON round-tripped and the switch verified against the restored state", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const log: Array<{ receivedAt: number; update: SourceUpdate }> = [
    { receivedAt: 1_000, update: OLD_SEED },
    { receivedAt: 1_000, update: NEW_SEED },
    { receivedAt: 2_000, update: NEW_GAP_DELTA },
    { receivedAt: 3_000, update: OLD_LATER },
    { receivedAt: 4_000, update: NEW_REPAIR },
  ];

  const dir = await mkdtemp(join(tmpdir(), "preferred-source-"));
  try {
    const path = join(dir, "receipts.json");
    const serialisable = log.map(({ receivedAt, update }) => ({
      receivedAt,
      update:
        update.kind === "snapshot"
          ? {
              kind: "snapshot",
              sourceId: update.sourceId,
              generation: update.generation,
              sequence: update.sequence,
              ttlMs: update.ttlMs,
              records: Object.fromEntries(
                [...update.records].map(([service, byInstance]) => [
                  service,
                  Object.fromEntries(byInstance),
                ]),
              ),
            }
          : update,
    }));
    await writeFile(path, JSON.stringify(serialisable), "utf8");

    const raw = JSON.parse(await readFile(path, "utf8")) as Array<{
      receivedAt: number;
      update: { kind: "snapshot" | "delta"; records?: Record<string, Record<string, unknown>> } & Record<string, unknown>;
    }>;

    const restored = makeSynth();
    const receipts = raw.map(({ receivedAt, update }) => {
      if (update.kind === "snapshot" && update.records) {
        const records = new Map(
          Object.entries(update.records).map(([service, byInstance]) => [
            service,
            new Map(Object.entries(byInstance)),
          ]),
        ) as never;
        return { receivedAt, update: { ...update, records } as never };
      }
      return { receivedAt, update: update as never };
    });
    restored.apply(receipts);

    const reference = makeSynth();
    reference.apply(batch(...(log.map((entry) => [entry.receivedAt, entry.update]) as TimedUpdate[])));

    const restoredSwitch = restored.switchPreferredSource("settlement", SWITCH_REQUEST, SWITCH_NOW);
    const referenceSwitch = reference.switchPreferredSource("settlement", SWITCH_REQUEST, SWITCH_NOW);
    assert.deepEqual(restoredSwitch, referenceSwitch);
    assert.equal(restoredSwitch.ok, true);
    assert.equal(fullView(restored, VIEW_NOW), fullView(reference, VIEW_NOW));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
