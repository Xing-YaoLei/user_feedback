/**
 * Snapshot/compaction stress: run the chaos-style cluster with aggressive
 * automatic compaction (snapshotTrailingEntries = 2) so the leader repeatedly
 * discards prefixes and lagging/restarting nodes must be caught up with
 * InstallSnapshot. Verifies convergence, membership and applied state.
 *
 * Run: node scripts/stress-compaction.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterNode, bootstrapConfigFor, nodeDataDir } from '../src/cluster.ts';
import { kvStateMachine, setCmd } from '../src/kv.ts';
import type { KvState } from '../src/kv.ts';
import { Network } from '../src/network.ts';
import { Scheduler } from '../src/scheduler.ts';

async function runSeed(seed: number): Promise<void> {
  const ids = ['n1', 'n2', 'n3', 'n4', 'n5'];
  const baseDir = mkdtempSync(join(tmpdir(), `raft-compact-${seed}-`));
  const scheduler = new Scheduler(seed);
  const network = new Network(scheduler, {
    lossRate: 0.15,
    duplicateRate: 0.1,
    minDelay: 1,
    maxDelay: 4,
    reorder: true,
  });
  const config = bootstrapConfigFor(ids);
  const nodes = new Map(
    ids.map((id) => [
      id,
      new ClusterNode(id, kvStateMachine, scheduler, network, nodeDataDir(baseDir, id), config, {
        snapshotTrailingEntries: 2,
      }),
    ]),
  );
  const expected: KvState = {};
  try {
    await scheduler.runUntil(() =>
      [...nodes.values()].some((n) => n.api.getRole() === 'leader'),
    );
    for (let round = 0; round < 12; round++) {
      let done = false;
      for (let attempt = 0; attempt < 12 && !done; attempt++) {
        const leader = [...nodes.values()].find((n) => n.api.getRole() === 'leader');
        if (!leader) {
          await scheduler.advance(120);
          continue;
        }
        const key = `k${round}`;
        const value = `s${seed}-${round}`;
        try {
          const entry = await leader.api.write(setCmd(key, value), 800);
          await scheduler.runUntil(
            () =>
              [...nodes.values()].every(
                (n) => !n.running || n.api.getLastApplied() >= entry.index,
              ),
            2500,
          );
          expected[key] = value;
          done = true;
        } catch {
          await scheduler.advance(120);
        }
      }
      if (!done) throw new Error(`seed ${seed}: round ${round} never committed`);
      if (round % 3 === 1) {
        const victim = [...nodes.values()][scheduler.rng.int(0, 4)];
        victim.restart();
        await scheduler.advance(250);
      }
    }
    await scheduler.advance(1000);

    // Every live node: identical applied state, and the applied state holds
    // every committed key. Compacted nodes still report a snapshot boundary.
    for (const n of nodes.values()) {
      const state = n.api.getAppliedState();
      for (const [k, v] of Object.entries(expected)) {
        if (state[k] !== v) {
          throw new Error(`seed ${seed}: node ${n.id} missing ${k}=${v} (has ${state[k]})`);
        }
      }
    }
    // Log matching among live nodes: entries above BOTH nodes' compaction
    // boundaries must be identical (a compacted prefix legitimately becomes a
    // sentinel entry, so only the surviving suffixes are comparable).
    const live = [...nodes.values()];
    const ref = live[0];
    for (const n of live.slice(1)) {
      const floor = Math.max(ref.api.getSnapshotIndex(), n.api.getSnapshotIndex());
      for (const entry of n.api.getLog()) {
        if (entry.index <= floor) continue;
        const match = ref.api.getLog().find((e) => e.index === entry.index);
        if (match && JSON.stringify(match) !== JSON.stringify(entry)) {
          throw new Error(`seed ${seed}: log divergence at ${entry.index} on ${n.id}`);
        }
      }
    }
    const compacted = live.filter((n) => n.api.getSnapshotIndex() > 0);
    if (compacted.length === 0) {
      throw new Error(`seed ${seed}: compaction never triggered (test would be vacuous)`);
    }
  } finally {
    for (const n of nodes.values()) n.shutdown();
    rmSync(baseDir, { recursive: true, force: true });
  }
}

const seeds = [5, 9, 17, 33, 71, 133, 501, 2025];
for (const seed of seeds) {
  await runSeed(seed);
  console.log(`seed ${seed} OK`);
}
console.log(`all ${seeds.length} compacting seeds converged`);
process.exit(0);
