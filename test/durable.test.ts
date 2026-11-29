import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ClockEstimator } from "../src/index.ts";
import { Rational } from "../src/rational.ts";
import { DurableEstimator, parseDocument } from "./support/durable.ts";

const R = (value: string | number | bigint) => Rational.from(value);

let workspace: string;

beforeEach(async () => {
  // All scratch state stays inside the OS temp dir for this run only.
  workspace = await mkdtemp(join(tmpdir(), "clock-planner-"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const bounds = {
  minRate: "999/1000",
  maxRate: "1001/1000",
  minOffset: -2000,
  maxOffset: 2000,
};

/** Deterministic probe built from the true relation rate=1, offset=100. */
function probe(
  id: string,
  localSend: number,
  forward: number,
  backward: number,
  offset = 100,
): {
  id: string;
  localSend: number;
  remoteReceive: number;
  remoteSend: number;
  localReceive: number;
} {
  const remoteReceive = localSend + offset + forward;
  const remoteSend = remoteReceive + 1;
  const localReceive = remoteSend - offset + backward;
  return { id, localSend, remoteReceive, remoteSend, localReceive };
}

describe("interleaved probe ingestion with out-of-order arrival", () => {
  it("converges to the same state regardless of arrival order", async () => {
    const probes = [
      probe("p0", 0, 3, 7),
      probe("p1", 5_000, 1, 9),
      probe("p2", 12_000, 8, 2),
      probe("p3", 30_000, 4, 4),
    ];

    const sequential = new ClockEstimator({ generation: "g", ...bounds });
    for (const item of probes) assert.equal(sequential.addProbe(item).ok, true);

    const scrambled = new ClockEstimator({ generation: "g", ...bounds });
    for (const index of [2, 0, 3, 1]) assert.equal(scrambled.addProbe(probes[index]).ok, true);

    assert.deepEqual(scrambled.getRegionView(), sequential.getRegionView());
    assert.deepEqual(scrambled.getSnapshot(), sequential.getSnapshot());

    const remoteAfterSequential = sequential.queryRemoteRange(10_000);
    const remoteAfterScrambled = scrambled.queryRemoteRange(10_000);
    assert.deepEqual(remoteAfterSequential, remoteAfterScrambled);
  });

  it("handles revocation arriving before later probes", () => {
    const estimator = new ClockEstimator({ generation: "g", ...bounds });
    estimator.addProbe(probe("p0", 0, 3, 7));
    estimator.removeProbe("p0"); // revoked before p0's follow-up probe arrives
    estimator.addProbe(probe("p1", 1000, 5, 5));

    assert.equal(estimator.hasProbe("p0"), false);
    assert.equal(estimator.probeCount, 1);
    assert.ok(estimator.getRegionView().vertices.length >= 1);

    const replay = new ClockEstimator({ generation: "g", ...bounds });
    replay.addProbe(probe("p1", 1000, 5, 5));
    assert.deepEqual(replay.getSnapshot(), estimator.getSnapshot());
  });

  it("rejects a re-add of a revoked probe id only when it contradicts current state", () => {
    const estimator = new ClockEstimator({ generation: "g", ...bounds });
    estimator.addProbe(probe("p0", 0, 3, 7));
    estimator.removeProbe("p0");

    // Re-adding its original content is fine: the id is free again.
    const readd = estimator.addProbe(probe("p0", 0, 3, 7));
    assert.equal(readd.ok, true);
    if (!readd.ok) return;
    assert.equal(readd.status, "added");
  });
});

describe("crash / restart durability", () => {
  it("recovers an identical estimator and snapshot after a process restart", async () => {
    const path = join(workspace, "state.json");

    const first = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await first.durable.addProbe(probe("a", 0, 2, 9));
    await first.durable.addProbe(probe("b", 8_000, 6, 1));
    await first.durable.addProbe(probe("c", 40_000, 0, 0));
    const beforeCrash = first.estimator.getSnapshot();

    // "Process dies". A new instance reads the file from disk.
    const second = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    assert.equal(second.recoveredFromDisk, true);
    assert.deepEqual(second.snapshot, beforeCrash);
    assert.deepEqual(second.estimator.getRegionView(), first.estimator.getRegionView());

    const deadline = R("123456");
    const a = first.estimator.queryLatestSafeLocal(deadline, 0);
    const b = second.estimator.queryLatestSafeLocal(deadline, 0);
    assert.deepEqual(a, b);
  });

  it("preserves the widened uncertainty after a removal survives a restart", async () => {
    const path = join(workspace, "state.json");
    const session = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await session.durable.addProbe(probe("keep", 0, 1, 50));
    await session.durable.addProbe(probe("drop", 20_000, 0, 0));
    const tight = session.estimator.queryLatestSafeLocal(R("30000"), 0);
    await session.durable.removeProbe("drop");
    const loose = session.estimator.queryLatestSafeLocal(R("30000"), 0);
    if (!tight.ok || !loose.ok) throw new Error("unexpected query failure");
    assert.ok(R(loose.latestSafeLocalReal).lte(R(tight.latestSafeLocalReal)));

    const restarted = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    const afterRestart = restarted.estimator.queryLatestSafeLocal(R("30000"), 0);
    if (!afterRestart.ok) throw new Error(afterRestart.reason);
    assert.equal(afterRestart.latestSafeLocalReal, loose.latestSafeLocalReal);
    assert.equal(afterRestart.latestSafeLocalInstant, loose.latestSafeLocalInstant);
    assert.equal(restarted.snapshot.activeProbes.some((item) => item.id === "drop"), false);
  });

  it("does not persist a rejected probe", async () => {
    const path = join(workspace, "state.json");
    const session = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await session.durable.addProbe(probe("a", 0, 2, 2));

    const rejected = await session.durable.addProbe({
      id: "conflict",
      localSend: 0,
      remoteReceive: 5000,
      remoteSend: 5001,
      localReceive: 2,
    });
    assert.equal(rejected.ok, false);

    const persisted = parseDocument(await readFile(path, "utf8"));
    assert.equal(persisted.snapshot.activeProbes.length, 1);
    assert.equal(persisted.snapshot.activeProbes[0].id, "a");
  });

  it("persists a generation change and does not resurrect old probes after restart", async () => {
    const path = join(workspace, "state.json");
    const session = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await session.durable.addProbe(probe("old", 0, 2, 2));
    await session.durable.startGeneration("gen-2", {
      minRate: "1/2",
      maxRate: "3/2",
      minOffset: -10,
      maxOffset: 10,
    });

    const restarted = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    assert.equal(restarted.estimator.generation, "gen-2");
    assert.equal(restarted.snapshot.activeProbes.length, 0);
    assert.equal(restarted.estimator.bounds.minOffset.toString(), "-10");
    assert.equal(restarted.estimator.getSnapshot().activeProbes.length, 0);
  });

  it("detects a truncated (torn) state file instead of adopting it", async () => {
    const path = join(workspace, "state.json");
    const session = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await session.durable.addProbe(probe("a", 0, 2, 2));

    // Simulate a crash mid-write: replace the file with a truncated document.
    const full = await readFile(path, "utf8");
    await writeFile(path, full.slice(0, Math.floor(full.length / 2)), "utf8");

    await assert.rejects(
      () => DurableEstimator.open({ path, generation: "gen-1", ...bounds }),
      /not valid JSON/,
    );
  });

  it("rejects a state file written by an unsupported version", async () => {
    const path = join(workspace, "state.json");
    const session = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await session.durable.addProbe(probe("a", 0, 2, 2));

    const document = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    document.version = 999;
    await writeFile(path, JSON.stringify(document), "utf8");

    await assert.rejects(
      () => DurableEstimator.open({ path, generation: "gen-1", ...bounds }),
      /version 999 is not supported/,
    );
  });

  it("replays a state file whose recorded region disagrees with its probes", async () => {
    const path = join(workspace, "state.json");
    const session = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await session.durable.addProbe(probe("a", 0, 2, 2));

    const document = JSON.parse(await readFile(path, "utf8")) as {
      snapshot: { feasibleRegion: { kind: string; vertices: unknown[] } };
    };
    document.snapshot.feasibleRegion = { kind: "empty", vertices: [] };
    await writeFile(path, JSON.stringify(document), "utf8");

    await assert.rejects(() => DurableEstimator.open({ path, generation: "gen-1", ...bounds }));
  });
});

describe("crash during a mutation leaves the previous commit intact", () => {
  it("a partial temporary file never replaces the committed state", async () => {
    const path = join(workspace, "state.json");
    const session = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    await session.durable.addProbe(probe("a", 0, 2, 2));
    const committed = await readFile(path, "utf8");

    // A crash mid-write leaves a torn `.tmp` file behind; the committed target
    // must still be loadable.
    await writeFile(`${path}.tmp`, committed.slice(0, 10), "utf8");

    const restarted = await DurableEstimator.open({ path, generation: "gen-1", ...bounds });
    assert.equal(restarted.estimator.probeCount, 1);
    assert.equal(restarted.snapshot.activeProbes[0].id, "a");
  });
});
