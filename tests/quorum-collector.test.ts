import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  collectQuorum,
  type ReplicaResult,
  type ReplicaSpec,
} from '../src/quorum-collector.ts';

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeReplicas(entries: ReadonlyArray<readonly [string, string]>): ReplicaSpec[] {
  return entries.map(([id, faultDomain]) => ({ id, faultDomain }));
}

/** 让微任务与已排队的回调跑完，用于确定性的交错断言。 */
const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

function gatesFor(replicas: readonly ReplicaSpec[]): Map<string, Deferred<ReplicaResult>> {
  return new Map(replicas.map((replica) => [replica.id, deferred<ReplicaResult>()]));
}

function gatedAdapter(
  gates: Map<string, Deferred<ReplicaResult>>,
  signals?: Map<string, AbortSignal>,
) {
  return (replica: ReplicaSpec, signal: AbortSignal): Promise<ReplicaResult> => {
    signals?.set(replica.id, signal);
    const gate = gates.get(replica.id);
    assert.ok(gate, `no gate registered for ${replica.id}`);
    return gate.promise;
  };
}

test('quorum succeeds once count and fault-domain coverage are both met', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 2,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    adapter: async () => ({ version: 1, bytes: enc('payload') }),
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind !== 'success') return;
  assert.equal(outcome.version, 1);
  assert.deepEqual([...outcome.bytes], [...enc('payload')]);
  assert.equal(outcome.replicaIds.length, 2);
  assert.ok(new Set(outcome.faultDomains).size >= 2);
  await handle.whenIdle();
  assert.equal(handle.status().cleanupDone, true);
});

test('a group with enough count but not enough fault domains stays a candidate', async () => {
  // 题述场景：副本数量已够而故障域覆盖不够时，先到的结果只能进入候选组，继续等待其他地域的证据。
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z1'],
    ['r3', 'z2'],
  ]);
  const gates = gatesFor(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 2,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    adapter: gatedAdapter(gates),
  });

  gates.get('r1')!.resolve({ version: 1, bytes: enc('same') });
  gates.get('r2')!.resolve({ version: 1, bytes: enc('same') });
  await flush();
  assert.equal(handle.status().settled, false, 'count met but fault domains not covered');
  const candidate = handle.groups();
  assert.equal(candidate.length, 1);
  assert.equal(candidate[0].replicaIds.length, 2);
  assert.deepEqual(candidate[0].faultDomains, ['z1']);

  gates.get('r3')!.resolve({ version: 1, bytes: enc('same') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind !== 'success') return;
  assert.equal(outcome.replicaIds.length, 3);
  assert.deepEqual(new Set(outcome.faultDomains), new Set(['z1', 'z2']));
  await handle.whenIdle();
});

test('a higher version that never qualified cannot override a satisfied group', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
    ['r4', 'z4'],
  ]);
  const gates = gatesFor(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 2,
    concurrencyLimit: 4,
    deadlineMs: 5000,
    adapter: gatedAdapter(gates),
  });

  gates.get('r1')!.resolve({ version: 1, bytes: enc('old') });
  gates.get('r2')!.resolve({ version: 1, bytes: enc('old') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind === 'success') assert.equal(outcome.version, 1);

  // 更高版本在结果选定后才到达，不能覆盖已满足条件的组。
  gates.get('r3')!.resolve({ version: 2, bytes: enc('new') });
  gates.get('r4')!.resolve({ version: 2, bytes: enc('new') });
  await handle.whenIdle();
  assert.equal(handle.status().outcomeKind, 'success');
  assert.equal(handle.status().accepted, 2);
});

test('results are grouped by version and exact bytes', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
    ['r4', 'z4'],
  ]);
  const values = ['alpha', 'beta', 'beta', 'alpha'];
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 3,
    minFaultDomains: 1,
    concurrencyLimit: 4,
    deadlineMs: 5000,
    adapter: async (replica) => ({
      version: 9,
      bytes: enc(values[Number(replica.id.slice(1)) - 1]),
    }),
  });
  const outcome = await handle.outcome;
  // 同版本但字节不同 => 两组各 2 个，谁也到不了 3。
  assert.equal(outcome.kind, 'no-quorum');
  if (outcome.kind !== 'no-quorum') return;
  assert.equal(outcome.groups.length, 2);
  for (const group of outcome.groups) {
    assert.equal(group.version, 9);
    assert.equal(group.replicaIds.length, 2);
  }
});

test('only complete terminal results are accepted; malformed deliveries fail the replica', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    adapter: async (replica) => {
      if (replica.id === 'r1') {
        // 不完整的终态（缺 bytes）：不接纳，记为失败副本。
        return { version: 1 } as unknown as ReplicaResult;
      }
      return { version: 1, bytes: enc('ok') };
    },
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  assert.equal(handle.status().failed, 1);
  assert.equal(handle.status().accepted, 2);
});

test('replicas start in given order and a slot frees only when an attempt exits', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
    ['r4', 'z4'],
    ['r5', 'z5'],
    ['r6', 'z6'],
  ]);
  const gates = gatesFor(replicas);
  const started: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 6,
    minFaultDomains: 1,
    concurrencyLimit: 2,
    deadlineMs: 5000,
    adapter: (replica) => {
      started.push(replica.id);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return gates.get(replica.id)!.promise.finally(() => {
        inFlight -= 1;
      });
    },
  });

  assert.deepEqual(started, ['r1', 'r2']);
  await flush();
  assert.deepEqual(started, ['r1', 'r2'], 'no slot freed before an attempt actually exits');

  gates.get('r1')!.resolve({ version: 1, bytes: enc('x') });
  await flush();
  assert.deepEqual(started, ['r1', 'r2', 'r3']);

  gates.get('r2')!.resolve({ version: 1, bytes: enc('x') });
  await flush();
  assert.deepEqual(started, ['r1', 'r2', 'r3', 'r4']);

  for (const id of ['r3', 'r4', 'r5', 'r6']) {
    gates.get(id)!.resolve({ version: 1, bytes: enc('x') });
  }
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  assert.deepEqual(started, ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']);
  assert.equal(maxInFlight, 2);
  await handle.whenIdle();
});

test('minority disagreement keeps collecting until a legal quorum forms', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
    ['r4', 'z4'],
    ['r5', 'z5'],
  ]);
  const gates = gatesFor(replicas);
  const signals = new Map<string, AbortSignal>();
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 3,
    minFaultDomains: 2,
    concurrencyLimit: 5,
    deadlineMs: 5000,
    adapter: gatedAdapter(gates, signals),
  });

  gates.get('r1')!.resolve({ version: 1, bytes: enc('A') });
  gates.get('r2')!.resolve({ version: 1, bytes: enc('B') }); // 少数派
  gates.get('r3')!.resolve({ version: 1, bytes: enc('A') });
  await flush();
  assert.equal(handle.status().settled, false, 'still collecting while quorum is reachable');

  gates.get('r4')!.resolve({ version: 1, bytes: enc('A') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind === 'success') {
    assert.deepEqual([...outcome.bytes], [...enc('A')]);
    assert.equal(outcome.replicaIds.length, 3);
  }
  assert.equal(signals.get('r5')!.aborted, true, 'in-flight attempt aborted after success');
  gates.get('r5')!.resolve({ version: 1, bytes: enc('A') });
  await handle.whenIdle();
});

test('fails early only when no existing or future group can form a quorum', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
    ['r4', 'z4'],
    ['r5', 'z5'],
    ['r6', 'z6'],
  ]);
  const gates = gatesFor(replicas);
  const signals = new Map<string, AbortSignal>();
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 4,
    minFaultDomains: 1,
    concurrencyLimit: 6,
    deadlineMs: 5000,
    adapter: gatedAdapter(gates, signals),
  });

  gates.get('r1')!.resolve({ version: 1, bytes: enc('A') });
  gates.get('r2')!.resolve({ version: 1, bytes: enc('B') });
  gates.get('r3')!.resolve({ version: 1, bytes: enc('C') });
  await flush();
  // 已有组 1 + 剩余 3 = 4，仍可能凑出仲裁，不能提前失败。
  assert.equal(handle.status().settled, false, 'a group can still reach 4 with 3 remaining');

  gates.get('r4')!.resolve({ version: 1, bytes: enc('D') });
  const outcome = await handle.outcome;
  // 4 个组各 1 票 + 剩余 2：任何已有组最多 3，假想新组也只有 2，确定无法仲裁。
  assert.equal(outcome.kind, 'no-quorum');
  assert.equal(signals.get('r5')!.aborted, true);
  assert.equal(signals.get('r6')!.aborted, true);
  assert.equal(handle.status().inFlight, 2, 'attempts still cleaning up in background');
  assert.equal(handle.status().cleanupDone, false);

  gates.get('r5')!.resolve({ version: 1, bytes: enc('E') });
  gates.get('r6')!.resolve({ version: 1, bytes: enc('F') });
  await handle.whenIdle();
  assert.equal(handle.status().cleanupDone, true);
});

test('crashed and rejected adapters count as failed replicas', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
    ['r4', 'z4'],
  ]);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 4,
    deadlineMs: 5000,
    adapter: (replica) => {
      if (replica.id === 'r1') throw new Error('sync crash');
      if (replica.id === 'r2') return Promise.reject(new Error('async crash'));
      return Promise.resolve({ version: 3, bytes: enc('stable') });
    },
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  assert.equal(handle.status().failed, 2);
});

test('when every replica fails the collector reports no-quorum', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
  ]);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 2,
    deadlineMs: 5000,
    adapter: () => Promise.reject(new Error('boom')),
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'no-quorum');
  await handle.whenIdle();
});

test('deadline settles once, aborts in-flight attempts, cleanup stays queryable', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const signals = new Map<string, AbortSignal>();
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 3,
    deadlineMs: 40,
    adapter: (replica, signal) => {
      signals.set(replica.id, signal);
      if (replica.id === 'r3') {
        // 响应中止、随后退出的尝试。
        return new Promise<ReplicaResult>((resolve) => {
          signal.addEventListener(
            'abort',
            () => resolve({ version: 1, bytes: enc('late') }),
            { once: true },
          );
        });
      }
      return new Promise<ReplicaResult>(() => {}); // r1/r2 永不退出
    },
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'deadline');
  assert.equal(signals.get('r1')!.aborted, true);
  assert.equal(signals.get('r3')!.aborted, true);
  await flush();
  const status = handle.status();
  assert.equal(status.settled, true);
  assert.equal(status.inFlight, 2, 'r1/r2 still have not exited');
  assert.equal(status.cleanupDone, false);
});

test('cancel settles once and late agreement cannot change the outcome', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const gates = gatesFor(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    adapter: gatedAdapter(gates),
  });
  handle.cancel();
  handle.cancel(); // 幂等
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'cancelled');

  for (const replica of replicas) {
    gates.get(replica.id)!.resolve({ version: 1, bytes: enc('agree') });
  }
  await handle.whenIdle();
  assert.equal(handle.status().outcomeKind, 'cancelled');
  assert.equal(handle.status().accepted, 0, 'late results are not accepted after settling');
});

test('the first terminal outcome wins (success beats later cancel)', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
  ]);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 2,
    deadlineMs: 5000,
    adapter: async () => ({ version: 5, bytes: enc('final') }),
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  handle.cancel();
  assert.equal(handle.status().outcomeKind, 'success');
});

test('an unreachable threshold fails fast without waiting for the deadline', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
  ]);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 3,
    minFaultDomains: 1,
    concurrencyLimit: 2,
    deadlineMs: 60000,
    adapter: () => new Promise<ReplicaResult>(() => {}),
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'no-quorum');
});

test('invalid options are rejected up front', () => {
  const base = {
    replicas: makeReplicas([['r1', 'z1']]),
    majorityThreshold: 1,
    minFaultDomains: 1,
    concurrencyLimit: 1,
    deadlineMs: 1000,
    adapter: async () => ({ version: 1, bytes: enc('x') }),
  };
  assert.throws(() => collectQuorum({ ...base, replicas: [] }), /replicas/);
  assert.throws(() => collectQuorum({ ...base, majorityThreshold: 0 }), /majorityThreshold/);
  assert.throws(() => collectQuorum({ ...base, minFaultDomains: 0 }), /minFaultDomains/);
  assert.throws(() => collectQuorum({ ...base, concurrencyLimit: 0 }), /concurrencyLimit/);
  assert.throws(() => collectQuorum({ ...base, deadlineMs: 0 }), /deadlineMs/);
  assert.throws(
    () =>
      collectQuorum({
        ...base,
        replicas: makeReplicas([
          ['r1', 'z1'],
          ['r1', 'z2'],
        ]),
      }),
    /duplicate/,
  );
});
