import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  collectQuorum,
  type ReplicaBody,
  type ReplicaResult,
  type ReplicaSpec,
  type ReplicaSummary,
  type TwoPhaseReplicaAdapter,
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

// ---------------------------------------------------------------------------
// 两阶段适配器（先摘要、后按需要取回正文）
// ---------------------------------------------------------------------------

const sha256 = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(createHash('sha256').update(bytes).digest());

interface TwoPhaseGate {
  readonly summary: Deferred<ReplicaSummary>;
  readonly body: Deferred<ReplicaBody>;
}

function twoPhaseGates(replicas: readonly ReplicaSpec[]): Map<string, TwoPhaseGate> {
  return new Map(
    replicas.map((replica) => [
      replica.id,
      { summary: deferred<ReplicaSummary>(), body: deferred<ReplicaBody>() },
    ]),
  );
}

/** 记录每个阶段调用与信号的门控两阶段适配器。 */
function gatedTwoPhaseAdapter(
  gates: Map<string, TwoPhaseGate>,
  observed?: {
    readonly summaryCalls?: string[];
    readonly bodyCalls?: string[];
    readonly signals?: Map<string, AbortSignal[]>;
  },
): TwoPhaseReplicaAdapter {
  return {
    fetchSummary: (replica, signal) => {
      observed?.summaryCalls?.push(replica.id);
      if (observed?.signals) {
        const list = observed.signals.get(replica.id) ?? [];
        list.push(signal);
        observed.signals.set(replica.id, list);
      }
      return gates.get(replica.id)!.summary.promise;
    },
    fetchBody: (replica, _summary, signal) => {
      observed?.bodyCalls?.push(replica.id);
      if (observed?.signals) {
        const list = observed.signals.get(replica.id) ?? [];
        list.push(signal);
        observed.signals.set(replica.id, list);
      }
      return gates.get(replica.id)!.body.promise;
    },
    computeDigest: sha256,
  };
}

function summaryOf(version: number, text: string): ReplicaSummary {
  return { version, digest: sha256(enc(text)) };
}

test('two-phase: summary threshold alone does not settle; verification + identical bytes do', async () => {
  // 题述场景：候选组摘要先达到阈值，但一份取回的正文与承诺不符；
  // 汇集器不能提前成功，要继续等待仍有机会满足副本数与故障域条件的结果。
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const gates = twoPhaseGates(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 2,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    twoPhaseAdapter: gatedTwoPhaseAdapter(gates),
  });

  for (const id of ['r1', 'r2', 'r3']) {
    gates.get(id)!.summary.resolve(summaryOf(7, 'promised'));
  }
  await flush();
  assert.equal(handle.status().settled, false, 'summary threshold must not settle');
  assert.equal(handle.status().summariesReceived, 3);
  const candidates = handle.summaryGroups();
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].replicaIds, ['r1', 'r2', 'r3']);
  assert.equal(handle.groups().length, 0, 'nothing counted before body verification');

  // r1 正文核验通过；r2 取回的正文与摘要承诺不符（digest 不一致）。
  gates.get('r1')!.body.resolve({ version: 7, bytes: enc('promised') });
  gates.get('r2')!.body.resolve({ version: 7, bytes: enc('different-bytes') });
  await flush();
  assert.equal(handle.status().settled, false, 'one verified + one mismatch cannot win yet');
  assert.equal(handle.status().mismatches, 1);
  assert.equal(handle.status().failed, 1);
  assert.deepEqual(handle.groups()[0]?.replicaIds, ['r1']);

  // r3 的正文核验通过，同版本且逐字节相同，与 r1 成组并覆盖两个故障域。
  gates.get('r3')!.body.resolve({ version: 7, bytes: enc('promised') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind !== 'success') return;
  assert.equal(outcome.version, 7);
  assert.deepEqual([...outcome.bytes], [...enc('promised')]);
  assert.deepEqual(new Set(outcome.replicaIds), new Set(['r1', 'r3']));
  assert.deepEqual(new Set(outcome.faultDomains), new Set(['z1', 'z3']));
  await handle.whenIdle();
  assert.equal(handle.status().cleanupDone, true);
});

test('two-phase: a version mismatch on fetch also fails the replica and collection continues', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const gates = twoPhaseGates(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    twoPhaseAdapter: gatedTwoPhaseAdapter(gates),
  });

  for (const id of ['r1', 'r2', 'r3']) {
    gates.get(id)!.summary.resolve(summaryOf(4, 'v4-payload'));
  }
  await flush();
  // r2 取回了更高版本的正文：版本核验不过，记为失败副本。
  gates.get('r2')!.body.resolve({ version: 5, bytes: enc('v4-payload') });
  gates.get('r1')!.body.resolve({ version: 4, bytes: enc('v4-payload') });
  await flush();
  assert.equal(handle.status().settled, false);
  assert.equal(handle.status().mismatches, 1);

  gates.get('r3')!.body.resolve({ version: 4, bytes: enc('v4-payload') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind === 'success') assert.equal(outcome.version, 4);
  await handle.whenIdle();
});

test('two-phase: bodies are only fetched for groups that can still reach the quorum', async () => {
  // r1/r2 摘要互异；r3 与 r1 同摘要后，r2 的候选组（仅 1 票、无未知副本）已确定无望，
  // 不会再为无望候选发起新的取回；已在途的取回会被主动中止以腾出共享传输名额。
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const gates = twoPhaseGates(replicas);
  const bodyCalls: string[] = [];
  const abortedBodies = new Set<string>();
  const base = gatedTwoPhaseAdapter(gates, { bodyCalls });
  const adapter: TwoPhaseReplicaAdapter = {
    ...base,
    // r2 的取回在被中止时实际退出（拒绝），名额才会释放。
    fetchBody: (replica, summary, signal) => {
      const promise = base.fetchBody(replica, summary, signal);
      if (replica.id === 'r2') {
        if (signal.aborted) return Promise.reject(new Error('aborted'));
        signal.addEventListener(
          'abort',
          () => {
            abortedBodies.add(replica.id);
            gates.get(replica.id)!.body.reject(new Error('aborted'));
          },
          { once: true },
        );
      }
      return promise;
    },
  };
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    twoPhaseAdapter: adapter,
  });

  gates.get('r1')!.summary.resolve(summaryOf(1, 'alpha'));
  gates.get('r2')!.summary.resolve(summaryOf(1, 'beta'));
  await flush();
  // 两个候选组都仍有未知副本 r3，各自都还有机会，因此先取回 r1/r2 的正文。
  assert.deepEqual([...bodyCalls].sort(), ['r1', 'r2']);

  gates.get('r3')!.summary.resolve(summaryOf(1, 'alpha'));
  await flush();
  assert.deepEqual(
    handle.summaryGroups().map((group) => group.replicaIds).sort(),
    [['r1', 'r3'], ['r2']],
  );
  // r2 候选组已无望（1 票 + 0 未知 < 阈值 2）：在途取回被中止且不重复发起，r3 被取回。
  const r2BodyFetches = bodyCalls.filter((id) => id === 'r2').length;
  assert.ok(bodyCalls.includes('r3'));
  assert.equal(r2BodyFetches, 1, 'r2 body was only fetched while its group was still viable');
  assert.ok(abortedBodies.has('r2'), 'the hopeless in-flight body fetch is aborted');
  await flush();
  assert.equal(handle.status().failed, 1, 'r2 fails once its aborted fetch exits');

  gates.get('r1')!.body.resolve({ version: 1, bytes: enc('alpha') });
  gates.get('r3')!.body.resolve({ version: 1, bytes: enc('alpha') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind === 'success') {
    assert.deepEqual(new Set(outcome.replicaIds), new Set(['r1', 'r3']));
  }
  await handle.whenIdle();
});

test('two-phase: both phases share one concurrency limit and slots free on actual exit', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
    ['r4', 'z4'],
  ]);
  const gates = twoPhaseGates(replicas);
  const summaryCalls: string[] = [];
  const bodyCalls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const adapter = gatedTwoPhaseAdapter(gates, { summaryCalls, bodyCalls });
  const wrapped: TwoPhaseReplicaAdapter = {
    fetchSummary: (replica, signal) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return adapter.fetchSummary(replica, signal).finally(() => {
        inFlight -= 1;
      });
    },
    fetchBody: (replica, summary, signal) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return adapter.fetchBody(replica, summary, signal).finally(() => {
        inFlight -= 1;
      });
    },
    computeDigest: adapter.computeDigest,
  };

  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 2,
    deadlineMs: 5000,
    twoPhaseAdapter: wrapped,
  });

  await flush();
  assert.deepEqual(summaryCalls, ['r1', 'r2'], 'summary attempts start in replica order');
  assert.equal(maxInFlight, 2);
  assert.equal(handle.status().inFlight, 2, 'no slot freed before an attempt actually exits');

  // r1 摘要退出，释放一个名额：r1 的取回与 r3 的摘要竞争，取回优先（候选组仍有机会），
  // 因此先发起 r1 正文取回，r3 摘要继续排队。两个阶段共用同一名额池。
  gates.get('r1')!.summary.resolve(summaryOf(1, 'same'));
  await flush();
  assert.deepEqual(bodyCalls, ['r1']);
  assert.deepEqual(summaryCalls, ['r1', 'r2'], 'r3 summary waits for a free shared slot');
  assert.equal(handle.status().inFlight, 2);

  // r1 取回仍在途，r2 摘要退出又释放一个名额：r2 自身的取回优先于 r3 摘要（同组仍有机会）。
  gates.get('r2')!.summary.resolve(summaryOf(1, 'same'));
  await flush();
  assert.deepEqual(bodyCalls, ['r1', 'r2']);
  assert.deepEqual(summaryCalls, ['r1', 'r2'], 'r3 summary still waits behind body fetches');
  assert.equal(handle.status().inFlight, 2, 'slot freed only when the summary attempt exited');

  // r1 取回实际退出后名额才释放：r3 摘要启动；r2 取回仍占用另一个名额。
  gates.get('r1')!.body.resolve({ version: 1, bytes: enc('same') });
  await flush();
  assert.deepEqual(summaryCalls, ['r1', 'r2', 'r3']);
  assert.equal(maxInFlight, 2, 'phases share one concurrency pool');

  // r2 取回退出后只剩 r3 摘要一个在途尝试（取回队列暂无就绪成员）。
  gates.get('r2')!.body.resolve({ version: 1, bytes: enc('same') });
  await flush();
  assert.deepEqual(summaryCalls, ['r1', 'r2', 'r3']);
  assert.deepEqual(bodyCalls, ['r1', 'r2'], 'no body fetch before r3 has produced a summary');
  assert.equal(handle.status().inFlight, 1);

  // r3 摘要到达时，r1/r2 两个已核验副本已满足阈值，立即成功：r3 不再需要取回正文，r4 也不再启动。
  gates.get('r3')!.summary.resolve(summaryOf(1, 'same'));
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  assert.deepEqual(bodyCalls, ['r1', 'r2'], 'no extra body fetch once the verified quorum is reached');
  assert.deepEqual(summaryCalls, ['r1', 'r2', 'r3']);
  assert.equal(maxInFlight, 2);
  await handle.whenIdle();
});

test('two-phase: aborting a fetch only releases its slot once that attempt actually exits', async () => {
  // 取消后在途的摘要/取回尝试收到 abort，但名额必须等尝试真正退出才释放。
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
  ]);
  const gates = twoPhaseGates(replicas);
  const signals = new Map<string, AbortSignal[]>();
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 2,
    deadlineMs: 5000,
    twoPhaseAdapter: gatedTwoPhaseAdapter(gates, { signals }),
  });

  gates.get('r1')!.summary.resolve(summaryOf(1, 'payload'));
  await flush();
  // r1 取回在途，r2 摘要在途，两个名额均被占用。
  assert.equal(handle.status().inFlight, 2);
  const r1BodySignal = signals.get('r1')![1];
  assert.equal(r1BodySignal.aborted, false);

  handle.cancel();
  assert.equal(handle.status().outcomeKind, 'cancelled');
  assert.equal(r1BodySignal.aborted, true);
  assert.equal(signals.get('r2')![0].aborted, true);
  assert.equal(handle.status().inFlight, 2, 'abort alone does not free slots');

  // 两个尝试随后才实际退出。
  gates.get('r2')!.summary.resolve(summaryOf(1, 'payload'));
  gates.get('r1')!.body.resolve({ version: 1, bytes: enc('payload') });
  await handle.whenIdle();
  assert.equal(handle.status().inFlight, 0);
  assert.equal(handle.status().cleanupDone, true);
  assert.equal(handle.status().accepted, 0, 'late bodies after cancel are not counted');
});

test('two-phase: malformed summaries and crashed body fetches fail the replica', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z3'],
  ]);
  const gates = twoPhaseGates(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    twoPhaseAdapter: gatedTwoPhaseAdapter(gates),
  });

  gates.get('r1')!.summary.resolve({ version: 1 } as unknown as ReplicaSummary); // 畸形摘要
  gates.get('r2')!.summary.resolve(summaryOf(1, 'ok'));
  gates.get('r3')!.summary.resolve(summaryOf(1, 'ok'));
  await flush();
  assert.equal(handle.status().failed, 1);

  gates.get('r2')!.body.reject(new Error('body fetch crashed'));
  gates.get('r3')!.body.resolve({ version: 1, bytes: enc('ok') });
  await flush();
  assert.equal(handle.status().failed, 2);
  // 两个副本失败后只剩一个已核验副本，阈值 2 确定无法达到，立即 no-quorum 而非空等期限。
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'no-quorum');
  await handle.whenIdle();
});

test('two-phase: deadline covers both phases and aborts whichever attempt is in flight', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
  ]);
  const gates = twoPhaseGates(replicas);
  const signals = new Map<string, AbortSignal[]>();
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 1,
    concurrencyLimit: 2,
    deadlineMs: 30,
    twoPhaseAdapter: gatedTwoPhaseAdapter(gates, { signals }),
  });

  // r1 摘要退出后进入正文取回，r2 的摘要仍在途：期限到达时两个阶段各有一个在途尝试。
  gates.get('r1')!.summary.resolve(summaryOf(1, 'x'));
  await flush();
  assert.equal(signals.get('r1')!.length, 2, 'r1 moved from summary into a body fetch');
  assert.equal(handle.status().inFlight, 2, 'r1 body + r2 summary share the two slots');

  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'deadline');
  // 期限到达时仍在途的两个尝试（r1 取回、r2 摘要）都被中止；已退出的 r1 摘要不再在途。
  const r1BodySignal = signals.get('r1')![1];
  const r2SummarySignal = signals.get('r2')![0];
  assert.equal(r1BodySignal.aborted, true, 'the in-flight body fetch is aborted by the deadline');
  assert.equal(r2SummarySignal.aborted, true, 'the in-flight summary fetch is aborted by the deadline');
  assert.equal(handle.status().cleanupDone, false, 'attempts have not exited yet');

  gates.get('r2')!.summary.resolve(summaryOf(1, 'x'));
  gates.get('r1')!.body.resolve({ version: 1, bytes: enc('x') });
  await handle.whenIdle();
  assert.equal(handle.status().cleanupDone, true);
});

test('two-phase: summary groups with enough count but too few fault domains keep waiting', async () => {
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z1'],
    ['r3', 'z2'],
  ]);
  const gates = twoPhaseGates(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 2,
    minFaultDomains: 2,
    concurrencyLimit: 3,
    deadlineMs: 5000,
    twoPhaseAdapter: gatedTwoPhaseAdapter(gates),
  });

  gates.get('r1')!.summary.resolve(summaryOf(3, 'same'));
  gates.get('r2')!.summary.resolve(summaryOf(3, 'same'));
  await flush();
  assert.equal(handle.status().settled, false, 'candidate count met but fault domains missing');
  const candidate = handle.summaryGroups();
  assert.equal(candidate.length, 1);
  assert.deepEqual(candidate[0].faultDomains, ['z1']);

  gates.get('r1')!.body.resolve({ version: 3, bytes: enc('same') });
  gates.get('r2')!.body.resolve({ version: 3, bytes: enc('same') });
  await flush();
  assert.equal(handle.status().settled, false, 'verified count still lacks the second fault domain');

  gates.get('r3')!.summary.resolve(summaryOf(3, 'same'));
  await flush();
  gates.get('r3')!.body.resolve({ version: 3, bytes: enc('same') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind === 'success') {
    assert.deepEqual(new Set(outcome.faultDomains), new Set(['z1', 'z2']));
  }
  await handle.whenIdle();
});

test('two-phase: a summary quorum with a broken promise keeps waiting for a domain-valid result', async () => {
  // 完整复现题述：某候选组摘要先达到阈值（含足够故障域），但一份取回正文与承诺不符；
  // 汇集器不能据此成功，要继续等待仍有机会同时满足副本数与故障域条件的结果。
  const replicas = makeReplicas([
    ['r1', 'z1'],
    ['r2', 'z2'],
    ['r3', 'z2'],
    ['r4', 'z3'],
  ]);
  const gates = twoPhaseGates(replicas);
  const handle = collectQuorum({
    replicas,
    majorityThreshold: 3,
    minFaultDomains: 2,
    concurrencyLimit: 4,
    deadlineMs: 5000,
    twoPhaseAdapter: gatedTwoPhaseAdapter(gates),
  });

  // r1/r2/r3 给出同一摘要：3 票已达阈值且覆盖 z1/z2——但这只是摘要层面的“假仲裁”。
  for (const id of ['r1', 'r2', 'r3']) {
    gates.get(id)!.summary.resolve(summaryOf(9, 'promised'));
  }
  await flush();
  assert.equal(handle.status().settled, false, 'a summary-level quorum must never settle');
  assert.equal(handle.summaryGroups()[0]!.replicaIds.length, 3);

  // r1、r2 正文核验通过；r3 取回的正文与承诺不符 -> r3 失败，正文组只剩 2 票。
  gates.get('r1')!.body.resolve({ version: 9, bytes: enc('promised') });
  gates.get('r2')!.body.resolve({ version: 9, bytes: enc('promised') });
  gates.get('r3')!.body.resolve({ version: 9, bytes: enc('tampered') });
  await flush();
  assert.equal(handle.status().mismatches, 1);
  assert.equal(handle.status().settled, false, '2 verified replicas are still below the threshold');
  assert.equal(handle.groups()[0]!.replicaIds.length, 2);

  // r4（新故障域 z3）仍有机会补齐第 3 票；其摘要与正文都核验通过后才真正成功。
  gates.get('r4')!.summary.resolve(summaryOf(9, 'promised'));
  await flush();
  assert.equal(handle.status().settled, false, 'summary alone still does not count');
  gates.get('r4')!.body.resolve({ version: 9, bytes: enc('promised') });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, 'success');
  if (outcome.kind !== 'success') return;
  assert.equal(outcome.version, 9);
  assert.deepEqual(new Set(outcome.replicaIds), new Set(['r1', 'r2', 'r4']));
  assert.deepEqual(new Set(outcome.faultDomains), new Set(['z1', 'z2', 'z3']));
  await handle.whenIdle();
});

test('two-phase: adapter options are validated', () => {
  const replicas = makeReplicas([['r1', 'z1']]);
  const base = {
    replicas,
    majorityThreshold: 1,
    minFaultDomains: 1,
    concurrencyLimit: 1,
    deadlineMs: 1000,
  };
  assert.throws(() => collectQuorum(base), /either adapter/);
  assert.throws(
    () =>
      collectQuorum({
        ...base,
        adapter: async () => ({ version: 1, bytes: enc('x') }),
        twoPhaseAdapter: gatedTwoPhaseAdapter(twoPhaseGates(replicas)),
      }),
    /mutually exclusive/,
  );
  assert.throws(
    () =>
      collectQuorum({
        ...base,
        twoPhaseAdapter: { fetchSummary: async () => summaryOf(1, 'x') } as never,
      }),
    /fetchSummary, fetchBody/,
  );
});
