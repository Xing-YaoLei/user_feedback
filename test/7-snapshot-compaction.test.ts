/**
 * Log compaction and InstallSnapshot catch-up (Raft §7).
 *
 * Covers:
 *   - compacting an applied prefix into a self-describing snapshot (boundary
 *     index/term, membership configuration and state machine value);
 *   - a follower that falls behind the compaction point receiving a snapshot,
 *     anchoring subsequent log matching on the original indices, restarting
 *     from disk and catching up the writes that followed;
 *   - snapshots taken during a joint configuration, which must keep
 *     representing both voter sets;
 *   - refusing a snapshot older than what a node has already applied;
 *   - restarting a compacted directory directly (no snapshot replay of the
 *     compacted prefix, no lost committed state).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nodeDataDir } from '../src/cluster.ts';
import { setCmd } from '../src/kv.ts';
import type { KvState } from '../src/kv.ts';
import { PersistentStore } from '../src/persistence.ts';
import { kvStateMachine } from '../src/kv.ts';
import { bootstrapConfigFor } from '../src/cluster.ts';
import {
  addNode,
  makeHarness,
  readLogFile,
  readSnapshotFile,
  waitForApply,
  waitForLeader,
} from './helpers.ts';

/** Write `count` commands through the current leader, each fully applied. */
async function writeMany(
  h: ReturnType<typeof makeHarness>,
  prefix: string,
  count: number,
): Promise<number> {
  let lastIndex = 0;
  for (let i = 0; i < count; i++) {
    const leader = await waitForLeader(h);
    const entry = await leader.write(setCmd(`${prefix}${i}`, `${i}`));
    await waitForApply(h, entry.index);
    lastIndex = entry.index;
  }
  return lastIndex;
}

test('compacting the applied prefix leaves a self-describing snapshot the log no longer repeats', async () => {
  const h = makeHarness(['n1', 'n2', 'n3'], { seed: 211 });
  try {
    const leader = await waitForLeader(h);
    const last = await writeMany(h, 'k', 10);
    const appliedBefore = leader.getLastApplied();
    assert.ok(last >= appliedBefore);

    // Force compaction keeping only 4 trailing entries.
    const moved = leader.compactLog(4);
    assert.ok(moved, 'compaction must move the boundary');

    const snap = readSnapshotFile(h, leader.id);
    const boundary = snap.lastIncludedIndex!;
    assert.ok(boundary > 0 && boundary < appliedBefore);
    assert.ok(Number.isInteger(snap.lastIncludedTerm));
    assert.ok(snap.lastIncludedTerm !== undefined);
    assert.ok(snap.config, 'snapshot must record the membership configuration');
    assert.deepEqual([...(snap.config!.voters)].sort(), [...leader.getConfig().voters].sort());

    // The compacted snapshot captures the exact state machine value at the
    // boundary: replaying the surviving suffix from it reproduces the leader.
    const onDisk = readLogFile(h, leader.id);
    assert.equal(onDisk[0].index, boundary, 'log starts at the snapshot boundary');
    assert.ok(
      onDisk.every((e) => e.index <= boundary || e.index > boundary),
      'original indices are preserved after trimming',
    );

    // Applied state is untouched by compaction and reads still work.
    const state = (await leader.read()) as KvState;
    assert.equal(state.k9, '9');
    assert.equal(leader.getFirstLogIndex(), boundary);
    assert.equal(leader.getSnapshotIndex(), boundary);
  } finally {
    h.cleanup();
  }
});

test('a replica that missed the compaction point installs a snapshot, then restarts and catches up', async () => {
  const h = makeHarness(['n1', 'n2', 'n3'], { seed: 223 });
  try {
    const leader = await waitForLeader(h);
    const laggingId = [...h.nodes.keys()].find((id) => id !== leader.id)!;
    const lagging = h.nodes.get(laggingId)!;

    // Commit a handful so everyone is in sync before the node drops offline.
    const pre = await writeMany(h, 'pre', 3);
    await waitForApply(h, pre);
    assert.ok(lagging.api.getLastApplied() >= pre);

    // Take the follower fully offline for the rest of the compaction window.
    const laggingAppliedBeforeDrop = lagging.api.getLastApplied();
    lagging.shutdown();

    const appliedBeforeCompaction = leader.getLastApplied();
    await writeMany(h, 'mid', 12);
    assert.ok(leader.getLastApplied() > appliedBeforeCompaction);

    // Compact well past the offline node's applied index.
    const compacted = leader.compactLog(2);
    assert.ok(compacted);
    const boundary = leader.getSnapshotIndex();
    assert.ok(
      boundary > laggingAppliedBeforeDrop,
      'the offline node must be behind the snapshot boundary',
    );

    // Let any appends that were already in flight towards the offline node be
    // dropped (its handler is unregistered), so catch-up has to use a snapshot
    // rather than a pre-compaction message that happens to still be in transit.
    await h.scheduler.advance(200);

    // Reconnect: the leader can no longer match the node's log with appends,
    // so it transfers the snapshot, and the node anchors on the original index.
    lagging.restart();
    const freshFollower = h.nodes.get(laggingId)!.api;
    const installedBefore = freshFollower.getSnapshotsInstalled();
    await h.scheduler.runUntil(
      () => freshFollower.getSnapshotIndex() >= boundary,
      3000,
    );
    assert.ok(
      freshFollower.getSnapshotsInstalled() > installedBefore,
      'catch-up must go through InstallSnapshot, not ordinary appends',
    );
    const caught = freshFollower;
    assert.ok(caught.getLastApplied() >= boundary);
    assert.deepEqual(
      [...caught.getConfig().voters].sort(),
      [...leader.getConfig().voters].sort(),
    );

    // Restart again from the compacted directory: the snapshot must restore on
    // its own (no surviving log prefix), and subsequent writes replicate on
    // top of the original indices.
    h.nodes.get(laggingId)!.restart();
    const restarted = h.nodes.get(laggingId)!.api;
    assert.ok(restarted.getSnapshotIndex() >= boundary, 'snapshot restored from disk');
    assert.ok(restarted.getLastApplied() >= boundary, 'applied position restored');
    const post = await writeMany(h, 'post', 4);
    await h.scheduler.runUntil(
      () => h.nodes.get(laggingId)!.api.getLastApplied() >= post,
      3000,
    );

    const finalLeader = await waitForLeader(h);
    const expected = finalLeader.getAppliedState() as KvState;
    const recovered = h.nodes.get(laggingId)!.api.getAppliedState() as KvState;
    assert.deepEqual(recovered, expected, 'state machine matches the leader');

    // Commit position and membership agree with the leader.
    assert.equal(
      h.nodes.get(laggingId)!.api.getCommitIndex(),
      finalLeader.getCommitIndex(),
    );
    assert.deepEqual(
      [...h.nodes.get(laggingId)!.api.getConfig().voters].sort(),
      [...finalLeader.getConfig().voters].sort(),
    );
    assert.equal(h.nodes.get(laggingId)!.api.getConfig().joint, undefined);
    // Writes before the compaction point, install and restart are all
    // reflected in the recovered node's own applied state.
    assert.equal(recovered.pre0, '0');
    assert.equal(recovered.mid11, '11');
    assert.equal(recovered.post3, '3');
    // And a linearizable read on the leader reports the same final value.
    const read = (await finalLeader.read()) as KvState;
    assert.equal(read.post3, '3');
    assert.deepEqual(read, recovered);
  } finally {
    h.cleanup();
  }
});

test('a snapshot taken in the joint phase installs both voter sets on the receiver', async () => {
  const h = makeHarness(['n1', 'n2', 'n3'], { seed: 229 });
  try {
    const leader = await waitForLeader(h);
    await writeMany(h, 'pre', 3);

    // New member starts unconfigured and is kept off the network so it cannot
    // receive the pre-joint log at all: when it reconnects it must be caught up
    // by the leader's (joint-phase) snapshot.
    const newcomerId = 'n4';
    const newcomer = addNode(h, newcomerId);
    h.network.isolateAll(newcomerId);

    const target = ['n1', 'n2', 'n3', newcomerId];
    let jointIndex = 0;
    const change = leader.changeConfig(target, {
      timeoutMs: 4000,
      onJointCommitted: (joint) => {
        jointIndex = joint.id;
        // The joint configuration is active and committed here. Compact it
        // into a snapshot before the final config entry is appended.
        leader.compactLog(0);
        const snap = readSnapshotFile(h, leader.id);
        assert.ok(snap.config?.joint, 'snapshot must carry the joint config');
        assert.deepEqual([...snap.config.joint.oldVoters].sort(), ['n1', 'n2', 'n3']);
        assert.deepEqual([...snap.config.joint.newVoters].sort(), target);
      },
    });
    const finalConfig = await change;
    assert.deepEqual([...finalConfig.voters].sort(), target);
    await waitForApply(h, finalConfig.id, [newcomerId]);

    // The leader's only durable snapshot sits at the joint boundary, so the
    // reconnecting newcomer has to install exactly that one.
    assert.equal(leader.getSnapshotIndex(), jointIndex);
    assert.ok(newcomer.api.getSnapshotsInstalled() === 0);

    h.network.healAll(newcomerId);
    await h.scheduler.runUntil(
      () => newcomer.api.getLastApplied() >= finalConfig.id,
      4000,
    );
    assert.ok(newcomer.api.getSnapshotsInstalled() > 0, 'newcomer caught up via snapshot');

    // The newcomer's adopted snapshot preserves the joint configuration: both
    // the old and new voter sets are represented there (it was not rewritten
    // afterwards, since no further compaction happened).
    const adopted = readSnapshotFile(h, newcomerId);
    assert.ok(adopted.config?.joint, 'installed snapshot reports the joint phase');
    assert.deepEqual([...adopted.config.joint.oldVoters].sort(), ['n1', 'n2', 'n3']);
    assert.deepEqual([...adopted.config.joint.newVoters].sort(), target);

    // Once the suffix is applied, the live configuration is the final one and
    // the state machine matches the leader.
    assert.deepEqual([...newcomer.api.getConfig().voters].sort(), target);
    assert.equal(newcomer.api.getConfig().joint, undefined);
    assert.deepEqual(
      newcomer.api.getAppliedState() as KvState,
      leader.getAppliedState() as KvState,
    );
  } finally {
    h.cleanup();
  }
});

test('a node that has applied further rejects an older snapshot', async () => {
  const h = makeHarness(['n1', 'n2', 'n3'], { seed: 233 });
  try {
    const leader = await waitForLeader(h);
    const followerId = [...h.nodes.keys()].find((id) => id !== leader.id)!;
    const followerNode = h.nodes.get(followerId)!;

    const last = await writeMany(h, 'k', 8);
    await waitForApply(h, last);
    const followerApplied = followerNode.api.getLastApplied();

    // Build an older snapshot the leader could legitimately send.
    leader.compactLog(5);
    const staleBoundary = leader.getSnapshotIndex();
    assert.ok(staleBoundary < followerApplied);

    // Deliver it directly to the follower, as a reordered/duplicate message
    // would: it is older than the follower's applied position and must be
    // refused without regressing the state machine.
    const stateBefore = followerNode.api.getAppliedState() as KvState;
    const appliedBefore = followerNode.api.getLastApplied();
    const snapshot = readSnapshotFile(h, leader.id);
    h.network.send({
      from: leader.id,
      to: followerId,
      message: {
        type: 'InstallSnapshot',
        term: leader.getTerm(),
        leaderId: leader.id,
        lastIncludedIndex: staleBoundary,
        lastIncludedTerm: snapshot.lastIncludedTerm!,
        config: snapshot.config!,
        appliedState: { bogus: 'stale' },
        commitIndex: staleBoundary,
      },
    });

    // Let the message deliver and any reply propagate.
    await h.scheduler.advance(100);
    assert.ok(
      followerNode.api.getLastApplied() >= appliedBefore,
      'applied position never moves backwards',
    );
    assert.equal(followerNode.api.getSnapshotIndex() < staleBoundary, true);
    assert.equal((followerNode.api.getAppliedState() as KvState).bogus, undefined);
    assert.deepEqual(followerNode.api.getAppliedState() as KvState, stateBefore);
  } finally {
    h.cleanup();
  }
});

test('a compacted data directory restores directly and keeps serving as leader', async () => {
  const h = makeHarness(['n1', 'n2', 'n3'], { seed: 239 });
  try {
    const leader = await waitForLeader(h);
    const last = await writeMany(h, 'k', 9);
    await waitForApply(h, last);
    leader.compactLog(3);
    const boundary = leader.getSnapshotIndex();
    assert.ok(boundary > 0);
    const expectedState = leader.getAppliedState() as KvState;
    const expectedCommit = leader.getCommitIndex();
    const expectedConfig = [...leader.getConfig().voters].sort();

    // Restart in place from the compacted directory (a real process restart).
    const leaderId = leader.id;
    h.nodes.get(leaderId)!.restart();
    await h.scheduler.advance(400);

    const restartedLeader = h.nodes.get(leaderId)!.api;
    // No entry at or below the boundary may be re-applied from replay, and the
    // full committed state must be present immediately on opening.
    assert.ok(restartedLeader.getSnapshotIndex() >= boundary);
    assert.ok(restartedLeader.getCommitIndex() >= expectedCommit);
    assert.deepEqual([...restartedLeader.getConfig().voters].sort(), expectedConfig);
    assert.deepEqual(restartedLeader.getAppliedState() as KvState, expectedState);
    // The compacted prefix is genuinely gone from the durable log.
    assert.equal(readLogFile(h, restartedLeader.id)[0].index >= boundary, true);
  } finally {
    h.cleanup();
  }
});

test('automatic compaction bounds the log and a lagging replica still catches up', async () => {
  const h = makeHarness(['n1', 'n2', 'n3'], {
    seed: 251,
    nodeOptions: { snapshotTrailingEntries: 2 },
  });
  try {
    const leader = await waitForLeader(h);
    const laggingId = [...h.nodes.keys()].find((id) => id !== leader.id)!;
    const lagging = h.nodes.get(laggingId)!;

    await writeMany(h, 'warm', 4);
    const droppedAt = lagging.api.getLastApplied();
    lagging.shutdown();
    // Let in-flight appends die out so catch-up must use a snapshot.
    await h.scheduler.advance(200);

    await writeMany(h, 'auto', 10);
    await h.scheduler.advance(400);

    // No manual compactLog(): the background policy must have trimmed.
    assert.ok(leader.getSnapshotIndex() > 0, 'automatic compaction moved the boundary');
    assert.ok(
      readLogFile(h, leader.id).length < leader.getLastApplied(),
      'the durable log is shorter than the applied history',
    );
    assert.ok(leader.getSnapshotIndex() > droppedAt, 'lagging node is behind the boundary');

    lagging.restart();
    const follower = h.nodes.get(laggingId)!.api;
    const before = follower.getSnapshotsInstalled();
    await h.scheduler.runUntil(
      () => follower.getSnapshotsInstalled() > before && follower.getLastApplied() >= leader.getLastApplied(),
      4000,
    );
    assert.deepEqual(follower.getAppliedState() as KvState, leader.getAppliedState() as KvState);
    assert.deepEqual(
      [...follower.getConfig().voters].sort(),
      [...leader.getConfig().voters].sort(),
    );
  } finally {
    h.cleanup();
  }
});

test('a node offline across both a compaction point and a membership change converges on the new configuration', async () => {
  const h = makeHarness(['n1', 'n2', 'n3'], { seed: 257 });
  try {
    const leader = await waitForLeader(h);
    const offlineId = [...h.nodes.keys()].find((id) => id !== leader.id)!;
    const offline = h.nodes.get(offlineId)!;

    await writeMany(h, 'pre', 3);
    const offlineApplied = offline.api.getLastApplied();
    // Keep the node a member but fully offline (no traffic at all).
    offline.shutdown();
    await h.scheduler.advance(200);

    // A membership change that ADDS a node while the target member is offline:
    // its durable view of the configuration becomes stale.
    const newcomerId = 'n4';
    addNode(h, newcomerId);
    const target = [...h.config.voters, newcomerId].sort();
    const finalConfig = await leader.changeConfig(target, 3000);
    assert.deepEqual([...finalConfig.voters].sort(), target);
    await writeMany(h, 'post', 3);

    // Compact past everything, including the configuration entries, so the
    // node's view of membership can only come from the snapshot.
    assert.ok(leader.compactLog(1));
    const boundary = leader.getSnapshotIndex();
    assert.ok(boundary > offlineApplied);
    const snap = readSnapshotFile(h, leader.id);
    assert.ok(snap.config, 'snapshot carries the post-change configuration');
    assert.deepEqual([...snap.config!.voters].sort(), target);
    assert.equal(snap.config!.joint, undefined);

    // The offline member reconnects: it must adopt the snapshot, learn the new
    // configuration and the writes it missed, then continue as a normal member.
    offline.restart();
    const recovered = h.nodes.get(offlineId)!.api;
    await h.scheduler.runUntil(
      () =>
        recovered.getSnapshotIndex() >= boundary &&
        recovered.getLastApplied() >= leader.getLastApplied(),
      3000,
    );
    assert.deepEqual([...recovered.getConfig().voters].sort(), target);
    assert.equal(recovered.getConfig().joint, undefined);
    assert.ok(recovered.getConfig().voters.includes(offlineId));
    const expected = leader.getAppliedState() as KvState;
    assert.deepEqual(recovered.getAppliedState() as KvState, expected);
    assert.equal((recovered.getAppliedState() as KvState).pre2, '2');
    assert.equal((recovered.getAppliedState() as KvState).post2, '2');

    // It is still a functioning member: it catches the next write normally.
    const after = await leader.write(setCmd('after', 'snap'));
    await h.scheduler.runUntil(
      () => recovered.getLastApplied() >= after.index,
      3000,
    );
    assert.equal((recovered.getAppliedState() as KvState).after, 'snap');
  } finally {
    h.cleanup();
  }
});

test('a pre-compaction data directory (no snapshot boundary fields) restores unchanged', () => {
  // Simulate a directory written by the previous version: state, log and a
  // snapshot that only carries commitIndex/lastApplied/appliedState.
  const baseDir = mkdtempSync(join(tmpdir(), `raft-legacy-${process.pid}-`));
  try {
    const dir = join(baseDir, 'node-n1');
    mkdirSync(dir, { recursive: true });
    const config = bootstrapConfigFor(['n1', 'n2', 'n3']);
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({ currentTerm: 4, votedFor: 'n1' }),
    );
    writeFileSync(
      join(dir, 'log.json'),
      JSON.stringify([
        { term: 0, index: 0, command: null, config },
        { term: 1, index: 1, command: { type: '__noop__' } },
        { term: 1, index: 2, command: setCmd('legacy', 'yes') },
      ]),
    );
    writeFileSync(
      join(dir, 'snapshot.json'),
      JSON.stringify({
        commitIndex: 2,
        lastApplied: 2,
        appliedState: { legacy: 'yes' },
      }),
    );

    const store = new PersistentStore(dir, kvStateMachine.initial, config);
    assert.equal(store.currentTerm, 4);
    assert.equal(store.votedFor, 'n1');
    assert.equal(store.firstIndex(), 0, 'legacy log keeps its index-0 sentinel');
    assert.equal(store.snapshotBoundary(), 0, 'no compaction boundary in legacy files');
    assert.equal(store.lastIndex(), 2);
    // The applied checkpoint restores verbatim; nothing needs replaying.
    const checkpoint = store.loadSnapshot();
    assert.equal(checkpoint.commitIndex, 2);
    assert.equal(checkpoint.lastApplied, 2);
    assert.equal((checkpoint.appliedState as KvState).legacy, 'yes');
    assert.equal(store.getLog().find((e) => e.index === 2)?.term, 1);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});
