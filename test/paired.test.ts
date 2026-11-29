import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BorrowAbortedError,
  BorrowTimeoutError,
  ConnectionCreateError,
  ConnectionLeasePool,
  InsufficientCapacityError,
  LeaseAlreadyReleasedError,
  PoolClosedError,
  PoolConfigurationError,
} from '../src/index.ts';
import type { ConnectionLease, ConnectionLeasePair } from '../src/index.ts';
import { FakeClock, TestAdapter, flush, observe, rejectionOf } from './helpers.ts';
import type { TestConnection } from './helpers.ts';

function setup(options: { capacity?: number; maxLifetimeMs?: number; acquireTimeoutMs?: number } = {}) {
  const clock = new FakeClock();
  const adapter = new TestAdapter();
  const pool = new ConnectionLeasePool<TestConnection>({
    capacity: options.capacity ?? 2,
    adapter,
    clock,
    maxLifetimeMs: options.maxLifetimeMs,
    acquireTimeoutMs: options.acquireTimeoutMs,
  });
  return { clock, adapter, pool };
}

/** Borrow one connection, creating it on demand. */
async function borrow(pool: ConnectionLeasePool<TestConnection>, adapter: TestAdapter) {
  const outcome = observe(pool.acquire({ timeoutMs: 10_000 }));
  await flush();
  adapter.fulfilCreate();
  await outcome.done;
  assert.equal(outcome.error, undefined, 'single borrow should succeed');
  return outcome.value!;
}

/** Return a lease and finish its reset. */
async function returnAndReset(adapter: TestAdapter, lease: ConnectionLease<TestConnection>) {
  const release = observe(lease.release());
  await flush();
  assert.equal(adapter.resetCount > 0, true);
  adapter.lastReset.deferred.resolve();
  await release.done;
  assert.equal(release.error, undefined);
}

test('capacity one rejects a paired borrow immediately with insufficient capacity', async () => {
  const { adapter, pool } = setup({ capacity: 1 });

  const error = await rejectionOf(pool.acquirePair({ timeoutMs: 10_000 }));
  assert.ok(error instanceof InsufficientCapacityError);
  assert.equal((error as InsufficientCapacityError).code, 'INSUFFICIENT_CAPACITY');
  assert.equal((error as InsufficientCapacityError).requiredCapacity, 2);
  assert.equal((error as InsufficientCapacityError).capacity, 1);
  assert.equal(adapter.createCount, 0, 'a pair that can never fit starts no work');
  assert.equal(pool.status().pendingBorrowers, 0, 'nothing is queued');

  // A single borrow is still served normally.
  const lease = await borrow(pool, adapter);
  assert.equal(adapter.createCount, 1);
  await returnAndReset(adapter, lease);

  const shutdown = pool.close();
  await flush();
  adapter.lastClose.deferred.resolve();
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
});

test('a pair is granted only when both connections can be handed over at once', async () => {
  const { adapter, pool } = setup({ capacity: 2 });

  // Borrow a connection, then return it and leave its reset in flight.
  const lease = await borrow(pool, adapter);
  const firstConnection = lease.connection;
  const creationsBefore = adapter.createCount;
  const release = observe(lease.release());
  await flush();
  assert.equal(pool.status().resetting, 1);

  const pair = observe(pool.acquirePair({ timeoutMs: 10_000 }));
  await flush();
  // Only one connection exists (resetting) and no idle one: the pair must have
  // started exactly one additional creation (the reset covers the other half)
  // but must not have taken a lone connection.
  assert.equal(pair.settled, false, 'a lone connection is never handed to a pair');
  assert.equal(pool.status().resetting, 1);
  assert.equal(pool.status().creating, 1);
  assert.equal(adapter.createCount - creationsBefore, 1, 'one creation covers the missing half');
  assert.equal(pool.status().leased, 0, 'neither half is parked with the caller');
  assert.equal(pool.status().used, 2);

  // The reset finishes: one idle connection exists, still not enough.
  adapter.lastReset.deferred.resolve();
  await release.done;
  await flush();
  assert.equal(pool.status().idle, 1);
  assert.equal(pair.settled, false, 'the pair waits for the second connection');

  // The second connection arrives: both idles can now be handed over together.
  const secondConnection = adapter.fulfilCreate();
  await pair.done;
  assert.equal(pair.error, undefined);
  const granted = pair.value!;
  assert.notEqual(granted.first.connection, granted.second.connection);
  assert.equal(granted.first.connection, firstConnection);
  assert.equal(granted.second.connection, secondConnection);
  assert.equal(pool.status().leased, 2);
  assert.equal(pool.status().peakUsed, 2);

  // Each half is its own credential.
  const firstRelease = observe(granted.first.release());
  await flush();
  adapter.lastReset.deferred.resolve();
  await firstRelease.done;
  assert.equal(granted.first.released, true);
  assert.equal(granted.second.released, false);
  const stale = await rejectionOf(granted.first.release());
  assert.ok(stale instanceof LeaseAlreadyReleasedError);
  assert.equal(pool.status().leased, 1);

  await returnAndReset(adapter, granted.second);
  const shutdown = pool.close();
  await flush();
  for (const call of [...adapter.closeCalls]) {
    call.deferred.resolve();
  }
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
});

test('paired and single borrowers share one FIFO queue', async () => {
  const { adapter, pool } = setup({ capacity: 2 });

  // Fill both slots with idle connections.
  const a = await borrow(pool, adapter);
  const b = await borrow(pool, adapter);
  await returnAndReset(adapter, a);
  await returnAndReset(adapter, b);
  assert.deepEqual([pool.status().idle, pool.status().used], [2, 2]);

  const order: string[] = [];
  const pair = observe(pool.acquirePair({ timeoutMs: 10_000 }));
  const single = observe(pool.acquire({ timeoutMs: 10_000 }));
  pair.done.then(() => order.push('pair'));
  single.done.then(() => order.push('single'));
  await flush();

  // The pair is at the head, so it takes both idle connections and the single
  // borrower must wait even though a connection was free a moment ago.
  await pair.done;
  assert.equal(pair.error, undefined);
  assert.equal(single.settled, false, 'the later single waits behind the pair');
  assert.equal(pool.status().leased, 2);
  assert.deepEqual(order, ['pair']);

  // Returning one half frees exactly one connection for the single.
  const firstRelease = observe(pair.value!.first.release());
  await flush();
  adapter.lastReset.deferred.resolve();
  await firstRelease.done;
  await single.done;
  assert.equal(single.error, undefined);
  assert.equal(single.value?.connection, pair.value!.first.connection);
  assert.equal(pool.status().leased, 2, 'the pair keeps one half while the single borrows the other');
  assert.equal(adapter.createCount, 2, 'no extra creations were needed');
  assert.deepEqual(order, ['pair', 'single']);

  await returnAndReset(adapter, single.value!);
  await returnAndReset(adapter, pair.value!.second);
  const shutdown = pool.close();
  await flush();
  for (const call of [...adapter.closeCalls]) {
    call.deferred.resolve();
  }
  await shutdown;
  assert.equal(adapter.openCount, 2);
});

test('capacity two, one connection resetting: cancelling a pending pair lets later borrows continue', async () => {
  const { adapter, pool } = setup({ capacity: 2 });
  const observedUsed: number[] = [];
  const recordUsed = () => observedUsed.push(pool.status().used);

  // A connection is still resetting while the pair is requested.
  const lease = await borrow(pool, adapter);
  const firstConnection = lease.connection;
  const release = observe(lease.release());
  await flush();
  recordUsed();
  assert.deepEqual(
    [pool.status().resetting, pool.status().leased, pool.status().used],
    [1, 0, 1],
  );

  const controller = new AbortController();
  const pair = observe(pool.acquirePair({ signal: controller.signal, timeoutMs: 60_000 }));
  await flush();
  // The pair's demand starts the "other" creation while the first connection
  // is still resetting; the pair itself stays pending.
  assert.equal(pool.status().creating, 1);
  assert.equal(pool.status().pendingBorrowers, 1);
  assert.equal(pool.status().leased, 0);
  assert.equal(pair.settled, false);
  recordUsed();
  assert.equal(pool.status().used, 2);

  controller.abort('caller no longer needs the pair');
  await pair.done;
  assert.ok(pair.error instanceof BorrowAbortedError);
  assert.equal((pair.error as BorrowAbortedError).reason, 'caller no longer needs the pair');
  assert.equal(pool.status().pendingBorrowers, 0);
  assert.equal(pool.status().creating, 1, 'the started creation is not abandoned');
  assert.equal(pool.value, undefined, 'no half credential escaped');

  // The old single lease is already returned; its credential stays invalid.
  const stale = await rejectionOf(lease.release());
  assert.ok(stale instanceof LeaseAlreadyReleasedError);

  // Both in-flight operations reach their normal terminal states: the reset
  // makes its connection idle, and the creation's late connection becomes idle.
  adapter.lastReset.deferred.resolve();
  await release.done;
  const secondConnection = adapter.fulfilCreate();
  await flush();
  recordUsed();
  assert.deepEqual([pool.status().idle, pool.status().used], [2, 2]);

  // Follow-up borrows continue: two singles take the two idle connections.
  const followA = observe(pool.acquire({ timeoutMs: 10_000 }));
  const followB = observe(pool.acquire({ timeoutMs: 10_000 }));
  await flush();
  assert.equal(followA.settled, true);
  assert.equal(followB.settled, true);
  assert.notEqual(followA.value?.connection, followB.value?.connection);
  const connections = new Set([followA.value!.connection, followB.value!.connection]);
  assert.deepEqual(connections, new Set([firstConnection, secondConnection]));
  assert.equal(adapter.createCount, 2, 'the idle connections are reused, not recreated');

  // Release the follow-up borrows and confirm peak occupancy can be recomputed.
  await returnAndReset(adapter, followA.value!);
  await returnAndReset(adapter, followB.value!);
  recordUsed();

  const status = pool.status();
  assert.equal(status.peakUsed, Math.max(...observedUsed));
  assert.equal(status.peakUsed, 2);
  assert.equal(status.peakUsed, status.capacity - status.available, 'peak equals capacity minus the final availability');

  const shutdown = pool.close();
  await flush();
  for (const call of [...adapter.closeCalls]) {
    call.deferred.resolve();
  }
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
  assert.equal(adapter.openCount, 2);
});

test('capacity two, one connection resetting: the other creation failing rejects the pair and later borrows continue', async () => {
  const { adapter, pool } = setup({ capacity: 2 });
  const observedUsed: number[] = [];
  const recordUsed = () => observedUsed.push(pool.status().used);

  const lease = await borrow(pool, adapter);
  const resettingConnection = lease.connection;
  const release = observe(lease.release());
  await flush();
  recordUsed();

  const pair = observe(pool.acquirePair({ timeoutMs: 60_000 }));
  await flush();
  assert.equal(pool.status().resetting, 1);
  assert.equal(pool.status().creating, 1, 'a creation was started for the pair');
  assert.equal(pair.settled, false);
  recordUsed();
  assert.equal(pool.status().used, 2);

  // The creation started for the pair fails while the other connection is
  // still resetting. The pair is settled as one group.
  adapter.lastCreate.reject(new Error('control-plane dial failed'));
  await pair.done;
  assert.ok(pair.error instanceof ConnectionCreateError);
  assert.equal((pair.error as ConnectionCreateError).code, 'CREATE_FAILED');
  assert.equal(pool.status().createFailures, 1);
  assert.equal(pool.status().pendingBorrowers, 0);
  assert.equal(pool.status().used, 1, 'the failed creation released its slot');
  assert.equal(pool.status().resetting, 1);

  const stale = await rejectionOf(lease.release());
  assert.ok(stale instanceof LeaseAlreadyReleasedError);

  // The resetting connection finishes normally and serves the next single.
  adapter.lastReset.deferred.resolve();
  await release.done;
  await flush();
  recordUsed();
  assert.deepEqual([pool.status().idle, pool.status().used], [1, 1]);

  const follow = observe(pool.acquire({ timeoutMs: 10_000 }));
  await flush();
  await follow.done;
  assert.equal(follow.error, undefined);
  assert.equal(follow.value?.connection, resettingConnection, 'the reset connection is reused');
  assert.equal(adapter.createCount, 2, 'no fresh creation was needed for the follow-up');

  await returnAndReset(adapter, follow.value!);
  const status = pool.status();
  assert.equal(status.peakUsed, Math.max(...observedUsed));
  assert.equal(status.peakUsed, 2);

  const shutdown = pool.close();
  await flush();
  adapter.lastClose.deferred.resolve();
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
});

test('a queued pair held by one idle connection starts only the missing creation', async () => {
  const { adapter, pool } = setup({ capacity: 2 });

  // Produce one idle connection: borrow once and return it, leaving it idle.
  const lease = await borrow(pool, adapter);
  await returnAndReset(adapter, lease);
  assert.equal(pool.status().idle, 1);
  const creationsBefore = adapter.createCount;

  const pair = observe(pool.acquirePair({ timeoutMs: 10_000 }));
  await flush();
  // One idle connection is supply for the head pair, so exactly one more
  // connection is created rather than two.
  assert.equal(adapter.createCount - creationsBefore, 1);
  assert.equal(pool.status().idle, 1, 'the idle half stays available, untouched');
  assert.equal(pool.status().creating, 1);
  assert.equal(pair.settled, false, 'the pair waits for the second connection');

  const secondConnection = adapter.fulfilCreate();
  await pair.done;
  assert.equal(pair.error, undefined);
  const connections = new Set([pair.value!.first.connection, pair.value!.second.connection]);
  assert.deepEqual(connections, new Set([lease.connection, secondConnection]));
  assert.equal(pool.status().peakUsed, 2);

  await returnAndReset(adapter, pair.value!.first);
  await returnAndReset(adapter, pair.value!.second);
  const shutdown = pool.close();
  await flush();
  for (const call of [...adapter.closeCalls]) {
    call.deferred.resolve();
  }
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
});

test('one creation succeeding while the other fails still rejects the pair as a group', async () => {
  const { adapter, pool } = setup({ capacity: 2 });

  const pair = observe(pool.acquirePair({ timeoutMs: 10_000 }));
  await flush();
  assert.equal(adapter.createCount, 2, 'a pair creates both halves it needs');

  // The first connection arrives and becomes idle; the second creation fails.
  const firstConnection = adapter.makeConnection();
  adapter.createRequests[0].resolve(firstConnection);
  await flush();
  assert.equal(pool.status().idle, 1);
  assert.equal(pair.settled, false, 'one connection is never a pair');

  adapter.createRequests[1].reject(new Error('data-plane dial failed'));
  await pair.done;
  assert.ok(pair.error instanceof ConnectionCreateError);
  assert.equal(pair.value, undefined, 'no half credential escapes');
  assert.equal(pool.status().createFailures, 1);
  assert.equal(pool.status().pendingBorrowers, 0);

  // The surviving connection is not lost: a later single borrow reuses it.
  const follow = observe(pool.acquire({ timeoutMs: 10_000 }));
  await flush();
  await follow.done;
  assert.equal(follow.error, undefined);
  assert.equal(follow.value?.connection, firstConnection, 'the successful half serves a later borrow');

  await returnAndReset(adapter, follow.value!);
  const shutdown = pool.close();
  await flush();
  adapter.lastClose.deferred.resolve();
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
  assert.equal(adapter.openCount, 1, 'only the connection that really opened was ever closed');
});

test('a paired borrow deadline settles the whole group without stranding connections', async () => {
  const { clock, adapter, pool } = setup({ capacity: 2 });

  // Both connections are leased to somebody else, so the pair can never fit.
  const a = await borrow(pool, adapter);
  const b = await borrow(pool, adapter);
  assert.equal(pool.status().leased, 2);

  const pair = observe(pool.acquirePair({ timeoutMs: 50 }));
  await flush();
  assert.equal(pair.settled, false);

  clock.advance(50);
  await pair.done;
  assert.ok(pair.error instanceof BorrowTimeoutError);
  assert.equal(pool.status().pendingBorrowers, 0);
  assert.equal(pool.status().leased, 2, 'the timeout must not disturb the existing leases');
  assert.equal(pool.status().used, 2);

  // Both leases are still individually returnable and the pool keeps working.
  await returnAndReset(adapter, a);
  await returnAndReset(adapter, b);
  assert.equal(pool.status().idle, 2);
  assert.equal(pool.status().peakUsed, 2);

  const shutdown = pool.close();
  await flush();
  for (const call of [...adapter.closeCalls]) {
    call.deferred.resolve();
  }
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
});

test('each half of a granted pair is independently returnable with its own credential', async () => {
  const { adapter, pool } = setup({ capacity: 2 });

  const a = await borrow(pool, adapter);
  const b = await borrow(pool, adapter);
  await returnAndReset(adapter, a);
  await returnAndReset(adapter, b);

  const pair = observe(pool.acquirePair({ timeoutMs: 10_000 }));
  await flush();
  await pair.done;
  const granted: ConnectionLeasePair<TestConnection> = pair.value!;
  assert.equal(granted.first.released, false);
  assert.equal(granted.second.released, false);
  assert.notEqual(granted.first.id, granted.second.id);

  // Returning only the second half leaves the first half untouched.
  const secondRelease = observe(granted.second.release());
  await flush();
  adapter.lastReset.deferred.resolve();
  await secondRelease.done;
  assert.equal(granted.second.released, true);
  assert.equal(granted.first.released, false);
  assert.equal(pool.status().idle, 1);
  assert.equal(pool.status().leased, 1);

  const secondAgain = await rejectionOf(granted.second.release());
  assert.ok(secondAgain instanceof LeaseAlreadyReleasedError);

  // The pool can hand the idle connection to a new single borrower while the
  // first half is still leased.
  const other = observe(pool.acquire({ timeoutMs: 10_000 }));
  await flush();
  assert.equal(other.settled, true);
  assert.equal(other.value?.connection, granted.second.connection);

  await returnAndReset(adapter, other.value!);
  await returnAndReset(adapter, granted.first);
  const shutdown = pool.close();
  await flush();
  for (const call of [...adapter.closeCalls]) {
    call.deferred.resolve();
  }
  await shutdown;
  assert.equal(pool.status().allResourcesClosed, true);
});

test('paired borrows respect cancellation before queueing and pool shutdown', async () => {
  const { adapter, pool } = setup({ capacity: 2 });

  const preAborted = new AbortController();
  preAborted.abort();
  const rejected = await rejectionOf(pool.acquirePair({ signal: preAborted.signal }));
  assert.ok(rejected instanceof BorrowAbortedError);
  assert.equal(adapter.createCount, 0, 'an already-aborted pair starts no work');

  const invalid = await rejectionOf(pool.acquirePair({ timeoutMs: -1 }));
  assert.ok(invalid instanceof PoolConfigurationError);
  assert.equal(adapter.createCount, 0);

  const pending = observe(pool.acquirePair({ timeoutMs: 10_000 }));
  await flush();
  // The pair needs two connections and nothing is available, so two creations
  // start in parallel (both fit within the capacity).
  assert.equal(adapter.createCount, 2, 'both connections the pair needs are being created');

  const shutdown = observe(pool.close());
  await flush();
  await pending.done;
  assert.ok(pending.error instanceof PoolClosedError);
  assert.equal(shutdown.settled, false, 'the in-flight creations must finish first');

  const lateOne = adapter.makeConnection();
  const lateTwo = adapter.makeConnection();
  adapter.createRequests[0].resolve(lateOne);
  adapter.createRequests[1].resolve(lateTwo);
  await flush();
  assert.equal(adapter.closeCount, 2);
  const closedConnections = new Set(adapter.closeCalls.map((call) => call.connection));
  assert.deepEqual(closedConnections, new Set([lateOne, lateTwo]), 'both late connections are closed, never lent');

  for (const call of [...adapter.closeCalls]) {
    call.deferred.resolve();
  }
  await shutdown.done;
  assert.equal(pool.status().allResourcesClosed, true);

  const afterClose = await rejectionOf(pool.acquirePair());
  assert.ok(afterClose instanceof PoolClosedError);
});
