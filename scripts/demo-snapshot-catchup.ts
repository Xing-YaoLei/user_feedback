/**
 * End-to-end demonstration of the exact scenario in the task statement:
 *
 *   1. one replica stays offline while the leader compacts its applied log
 *      prefix past that replica's position,
 *   2. the replica comes back and receives the snapshot,
 *   3. it restarts from its (now snapshot-backed) directory,
 *   4. it catches up subsequent writes,
 *   5. its commit position, membership configuration and last-read state are
 *      checked against the leader.
 *
 * Run: node scripts/demo-snapshot-catchup.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ClusterNode, bootstrapConfigFor, nodeDataDir } from '../src/cluster.ts';
import { kvStateMachine, setCmd } from '../src/kv.ts';
import type { KvState } from '../src/kv.ts';
import { Network } from '../src/network.ts';
import { Scheduler } from '../src/scheduler.ts';

const baseDir = mkdtempSync(join(mkdtempSync('/tmp/raft-demo-'), 'data-'));
const scheduler = new Scheduler(4242);
const network = new Network(scheduler, { lossRate: 0.05, duplicateRate: 0.05, minDelay: 1, maxDelay: 3, reorder: true });
const ids = ['n1', 'n2', 'n3'];
const config = bootstrapConfigFor(ids);
const nodes = new Map(
  ids.map((id) => [
    id,
    new ClusterNode(id, kvStateMachine, scheduler, network, nodeDataDir(baseDir, id), config, {
      snapshotTrailingEntries: 2,
    }),
  ]),
);

const log = (msg: string): void => console.log(msg);

try {
  await scheduler.runUntil(() => [...nodes.values()].some((n) => n.api.getRole() === 'leader'));
  const leaderNode = [...nodes.values()].find((n) => n.api.getRole() === 'leader')!;
  const leader = leaderNode.api;
  log(`leader elected: ${leader.id} (term ${leader.getTerm()})`);

  const write = async (k: string, v: string): Promise<number> => {
    const e = await leader.write(setCmd(k, v));
    await scheduler.runUntil(
      () => [...nodes.values()].every((n) => !n.running || n.api.getLastApplied() >= e.index),
      3000,
    );
    return e.index;
  };

  for (let i = 0; i < 4; i++) await write(`base${i}`, `${i}`);

  const offlineId = ids.find((id) => id !== leader.id)!;
  const offline = nodes.get(offlineId)!;
  const offlineApplied = offline.api.getLastApplied();
  offline.shutdown();
  log(`\n${offlineId} goes offline at applied index ${offlineApplied}`);
  await scheduler.advance(300);

  // Write well past the offline replica; automatic compaction trims the log.
  for (let i = 0; i < 12; i++) await write(`mid${i}`, `${i}`);
  await scheduler.advance(300);
  const boundary = leader.getSnapshotIndex();
  log(`leader compacted: snapshot boundary ${boundary}, first log index ${leader.getFirstLogIndex()}`);
  if (boundary <= offlineApplied) throw new Error('offline replica is not behind the compaction point');

  // Reconnect: the leader must transfer a snapshot.
  offline.restart();
  const recovering = nodes.get(offlineId)!.api;
  await scheduler.runUntil(
    () => recovering.getSnapshotIndex() >= boundary && recovering.getLastApplied() >= leader.getLastApplied(),
    4000,
  );
  log(`${offlineId} installed a snapshot: boundary ${recovering.getSnapshotIndex()} (installs=${recovering.getSnapshotsInstalled()})`);

  // Restart from the snapshot-backed directory and keep catching up.
  log(`${offlineId} restarting from its compacted data directory...`);
  nodes.get(offlineId)!.restart();
  for (let i = 0; i < 4; i++) await write(`post${i}`, `${i}`);
  await scheduler.runUntil(
    () => nodes.get(offlineId)!.api.getLastApplied() >= leader.getLastApplied(),
    4000,
  );

  const lf = leader;
  const rf = nodes.get(offlineId)!.api;
  log('\n--- cross-checks against the leader ---');
  log(`commit index   leader=${lf.getCommitIndex()} replica=${rf.getCommitIndex()}  ${lf.getCommitIndex() === rf.getCommitIndex() ? 'OK' : 'MISMATCH'}`);
  log(`membership     leader=[${[...lf.getConfig().voters].sort()}] replica=[${[...rf.getConfig().voters].sort()}]  ${JSON.stringify([...lf.getConfig().voters].sort()) === JSON.stringify([...rf.getConfig().voters].sort()) ? 'OK' : 'MISMATCH'}`);
  const leaderState = (await lf.read()) as KvState;
  const replicaState = rf.getAppliedState() as KvState;
  log(`last read      leader keys=${Object.keys(leaderState).length} replica keys=${Object.keys(replicaState).length}`);
  const same = JSON.stringify(leaderState) === JSON.stringify(replicaState);
  log(`state equal    ${same ? 'OK' : 'MISMATCH'}`);
  if (!same) {
    console.log('leader', JSON.stringify(leaderState));
    console.log('replica', JSON.stringify(replicaState));
  }
} finally {
  for (const n of nodes.values()) n.shutdown();
  rmSync(baseDir, { recursive: true, force: true });
}
process.exit(0);
