import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { recoverGroup } from '../src/group-recovery.ts';
import type { PartitionRecoverySpec } from '../src/group-recovery.ts';
import { FileTicketStore, InMemoryTicketStore } from '../src/ticket-store.ts';
import { SimulatedBroker } from '../src/simulated-broker.ts';
import type { BrokerAdapter, FetchBatch, LogSnapshot } from '../src/types.ts';

const tmpRoot = join(import.meta.dirname, 'tmp-group');
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 调用方侧适配器：把 SimulatedBroker 包一层，在“首次读取”时注入集群动作，
 * 用来精确模拟“B 分区在首次读取前换主”。
 */
class FirstFetchHookAdapter implements BrokerAdapter {
  readonly inner: SimulatedBroker;
  private readonly onFirstFetch: () => void | Promise<void>;
  private readonly always: boolean;
  private readonly timeline: string[] | undefined;
  private readonly tag: string;
  private armed = true;
  constructor(
    inner: SimulatedBroker,
    onFirstFetch: () => void | Promise<void>,
    options: { always?: boolean; timeline?: string[]; tag?: string } = {},
  ) {
    this.inner = inner;
    this.onFirstFetch = onFirstFetch;
    this.always = options.always ?? false;
    this.timeline = options.timeline;
    this.tag = options.tag ?? 'hook';
  }
  getLogSnapshot(): Promise<LogSnapshot> {
    return this.inner.getLogSnapshot();
  }
  queryEpoch(leaderEpoch: number, expectedToken: string) {
    return this.inner.queryEpoch(leaderEpoch, expectedToken);
  }
  waitForTokenChange(token: string): Promise<string> {
    return this.inner.waitForTokenChange(token);
  }
  async fetch(offset: number, expectedToken: string): Promise<FetchBatch> {
    if (this.armed) {
      if (!this.always) this.armed = false;
      await this.onFirstFetch();
    }
    const batch = await this.inner.fetch(offset, expectedToken);
    this.timeline?.push(`${this.tag}:fetch`);
    return batch;
  }
}

before(async () => {
  await mkdir(tmpRoot, { recursive: true });
});

after(async () => {
  await rm(tmpRoot, { recursive: true, force: true });
});

function healthyPartition(name: string, nextOffset: number) {
  const broker = new SimulatedBroker();
  broker.append(0, 100); // epoch 0: 0-99
  broker.append(1, 150); // epoch 1: 100-249
  const spec: PartitionRecoverySpec = {
    partition: name,
    store: new InMemoryTicketStore([
      { leaderEpoch: 0, nextOffset: 100 },
      { leaderEpoch: 1, nextOffset },
    ]),
    adapter: broker,
    queryBudget: 10,
  };
  return { broker, spec };
}

test('全组恢复：每个分区各自票据 / 预算 / 适配器，一次拿到各自首次读取', async () => {
  const a = healthyPartition('A', 180);
  const b = healthyPartition('B', 200);

  const result = await recoverGroup([a.spec, b.spec]);

  assert.equal(result.kind, 'recovered');
  assert.deepEqual(
    result.partitions.map((p) => p.partition),
    ['A', 'B'],
  );
  assert.equal(result.stats.recoveredPartitions, 2);
  assert.equal(result.stats.failedPartitions, 0);
  assert.equal(result.stats.reverifications, 0);
  // 各分区只查了自己的 broker：一个分区一条 epoch 查询
  assert.equal(result.stats.epochQueries, 2);
  assert.equal(a.broker.queryCount, 1);
  assert.equal(b.broker.queryCount, 1);

  for (const [index, nextOffset] of [180, 200].entries()) {
    const part = result.partitions[index];
    assert.equal(part.kind, 'recovered');
    if (part.kind !== 'recovered') return;
    assert.equal(part.attempts, 1);
    assert.equal(part.outcome.position, nextOffset);
    // 首次读取绑定的是该分区恢复证明里的日志凭证
    assert.equal(part.batch.token, part.outcome.token);
    assert.equal(part.batch.records[0].offset, nextOffset);
  }
});

test('A 先读到数据、B 首次读取前换主：B 取得新凭证并通过首次读取后一次拿到 A 和 B', async () => {
  const a = healthyPartition('A', 180);
  const b = healthyPartition('B', 200);
  const timeline: string[] = [];

  const aAdapter = wrapLogging(a.broker, timeline, 'A');

  const bAdapter = new FirstFetchHookAdapter(
    b.broker,
    () => {
      // B 的首次读取前换主：在 150 处截断，epoch 1 只剩 100-149，epoch 2 复用 150 起
      b.broker.truncateAndReassign(150);
      b.broker.append(2, 70); // epoch 2: 150-219
      timeline.push('B:leader-change');
    },
    { timeline, tag: 'B' },
  );

  const result = await recoverGroup([
    { ...a.spec, adapter: aAdapter },
    { ...b.spec, adapter: bAdapter },
  ]);

  assert.equal(result.kind, 'recovered');
  // 顺序推进：A 的首次读取发生在 B 换主之前，A 的批次不被 B 的换主影响
  assert.deepEqual(timeline, ['A:fetch', 'B:leader-change', 'B:fetch']);

  const partA = result.partitions[0];
  const partB = result.partitions[1];
  assert.equal(partA.kind, 'recovered');
  assert.equal(partB.kind, 'recovered');
  if (partA.kind !== 'recovered' || partB.kind !== 'recovered') return;

  // A：原凭证、原批次，未被作废
  assert.equal(partA.attempts, 1);
  assert.equal(partA.outcome.token, a.broker.currentToken());
  assert.equal(partA.batch.records[0].offset, 180);
  assert.equal(partA.batch.records[0].leaderEpoch, 1);

  // B：只在 B 自己的分区上重新求证，取得新凭证并通过首次读取
  assert.equal(partB.attempts, 2);
  assert.equal(partB.outcome.token, b.broker.currentToken());
  assert.notEqual(partB.outcome.token, 'token-0');
  assert.equal(partB.outcome.position, 150); // min(本地 200, 新分支 epoch 1 有效末端 150)
  assert.equal(partB.batch.token, partB.outcome.token);
  assert.equal(partB.batch.records[0].offset, 150);
  assert.equal(partB.batch.records[0].leaderEpoch, 2); // 读到的是新分支数据

  assert.equal(result.stats.reverifications, 1);
  // 重试只消费了 B 自己剩余的预算，没有动 A 的预算
  assert.equal(a.broker.queryCount, 1);
  assert.equal(b.broker.queryCount, 2);
});

test('凭证变化后重新求证沿用该分区剩余查询预算', async () => {
  const broker = new SimulatedBroker();
  broker.append(0, 100);
  broker.append(1, 150);
  const adapter = new FirstFetchHookAdapter(broker, () => {
    broker.truncateAndReassign(150);
    broker.append(2, 70);
  });

  const result = await recoverGroup([
    {
      partition: 'B',
      store: new InMemoryTicketStore([
        { leaderEpoch: 0, nextOffset: 100 },
        { leaderEpoch: 1, nextOffset: 200 },
      ]),
      adapter,
      queryBudget: 2, // 首次求证 1 次 + 重试 1 次，恰好用完
    },
  ]);

  assert.equal(result.kind, 'recovered');
  const part = result.partitions[0];
  assert.equal(part.kind, 'recovered');
  if (part.kind !== 'recovered') return;
  assert.equal(part.attempts, 2);
  assert.equal(part.stats.epochQueries, 2);
  assert.equal(result.stats.epochQueries, 2);
  // 适配器实际收到的查询次数等于分区统计，预算没有跨分区或跨轮次重置
  assert.equal(broker.queryCount, 2);
});

test('预算不足以重新求证时返回该分区未定，已核验分区批次保留', async () => {
  const a = healthyPartition('A', 180);
  const broker = new SimulatedBroker();
  broker.append(0, 100);
  broker.append(1, 150);
  const adapter = new FirstFetchHookAdapter(broker, () => {
    broker.truncateAndReassign(150);
    broker.append(2, 70);
  });

  const result = await recoverGroup([
    a.spec,
    {
      partition: 'B',
      store: new InMemoryTicketStore([
        { leaderEpoch: 0, nextOffset: 100 },
        { leaderEpoch: 1, nextOffset: 200 },
      ]),
      adapter,
      queryBudget: 1, // 首次求证用掉 1，重试时剩余 0
    },
  ]);

  assert.equal(result.kind, 'failed');
  const partA = result.partitions[0];
  const partB = result.partitions[1];
  assert.equal(partA.kind, 'recovered');
  assert.equal(partB.kind, 'undetermined');
  if (partB.kind !== 'undetermined') return;
  assert.equal(partB.reason, 'query-budget-exhausted');
  assert.equal(partB.attempts, 2);
  assert.equal(partB.stats.epochQueries, 1);

  // 其他分区已核验的批次先保留
  if (partA.kind !== 'recovered') return;
  assert.equal(partA.batch.records[0].offset, 180);
  assert.equal(result.stats.failedPartitions, 1);
  assert.equal(result.stats.recoveredPartitions, 1);
});

test('某分区最终需要重置时返回分区及原因，其他分区批次保留', async () => {
  const a = healthyPartition('A', 180);
  const diverged = new SimulatedBroker();
  diverged.append(9, 50); // 与票据没有共同 epoch

  const result = await recoverGroup([
    a.spec,
    {
      partition: 'C',
      store: new InMemoryTicketStore([
        { leaderEpoch: 5, nextOffset: 10 },
        { leaderEpoch: 6, nextOffset: 20 },
      ]),
      adapter: diverged,
      queryBudget: 10,
    },
  ]);

  assert.equal(result.kind, 'failed');
  const partC = result.partitions[1];
  assert.equal(partC.kind, 'reset-required');
  if (partC.kind !== 'reset-required') return;
  assert.equal(partC.partition, 'C');
  assert.equal(partC.reason, 'no-common-epoch');
  assert.equal(partC.attempts, 1);

  const partA = result.partitions[0];
  assert.equal(partA.kind, 'recovered');
  if (partA.kind !== 'recovered') return;
  assert.equal(partA.batch.records[0].offset, 180);
});

test('持续换主超过重试上限时返回该分区未定，不死循环', async () => {
  const broker = new SimulatedBroker();
  broker.append(0, 100);
  broker.append(1, 150);
  const adapter = new FirstFetchHookAdapter(
    broker,
    () => {
      broker.truncateAndReassign(150); // 每次首次读取前都换 token
    },
    { always: true }, // 每次 fetch 都触发
  );

  const result = await recoverGroup(
    [
      {
        partition: 'B',
        store: new InMemoryTicketStore([
          { leaderEpoch: 0, nextOffset: 100 },
          { leaderEpoch: 1, nextOffset: 200 },
        ]),
        adapter,
        queryBudget: 100,
        maxAttempts: 3,
      },
    ],
    { maxAttemptsPerPartition: 8 },
  );

  assert.equal(result.kind, 'failed');
  const part = result.partitions[0];
  assert.equal(part.kind, 'undetermined');
  if (part.kind !== 'undetermined') return;
  assert.equal(part.reason, 'token-unstable');
  assert.equal(part.attempts, 3);
  assert.equal(part.stats.epochQueries, 3);
});

test('各分区可使用自己的文件票据，崩溃后按组恢复', async () => {
  const dir = await mkdtemp(join(tmpRoot, 'group-'));

  const brokerA = new SimulatedBroker();
  brokerA.append(0, 100);
  brokerA.append(1, 150);
  const storeA = new FileTicketStore(join(dir, 'A.json'));
  await storeA.save([
    { leaderEpoch: 0, nextOffset: 100 },
    { leaderEpoch: 1, nextOffset: 180 },
  ]);
  brokerA.truncateAndReassign(150);
  brokerA.append(2, 70);

  const brokerB = new SimulatedBroker();
  brokerB.append(0, 100);
  brokerB.append(1, 150);
  const storeB = new FileTicketStore(join(dir, 'B.json'));
  await storeB.save([{ leaderEpoch: 0, nextOffset: 100 }]);

  const result = await recoverGroup([
    { partition: 'A', store: new FileTicketStore(join(dir, 'A.json')), adapter: brokerA, queryBudget: 5 },
    { partition: 'B', store: new FileTicketStore(join(dir, 'B.json')), adapter: brokerB, queryBudget: 5 },
  ]);

  assert.equal(result.kind, 'recovered');
  const partA = result.partitions[0];
  const partB = result.partitions[1];
  assert.equal(partA.kind, 'recovered');
  assert.equal(partB.kind, 'recovered');
  if (partA.kind !== 'recovered' || partB.kind !== 'recovered') return;
  assert.equal(partA.outcome.position, 150); // min(180, epoch1 有效末端 150)
  assert.equal(partA.batch.records[0].leaderEpoch, 2);
  assert.equal(partB.outcome.position, 100); // epoch 0 结束处
});

test('组内某分区的迟到回包只计入该分区统计，不影响其他分区已核验批次', async () => {
  const a = healthyPartition('A', 180);
  const brokerB = new SimulatedBroker();
  brokerB.append(0, 100);
  brokerB.append(1, 150);
  brokerB.validateTokenAtResponse = false; // 滞后副本：按请求时快照迟到应答
  brokerB.queryDelayMs = 40;

  setTimeout(() => {
    brokerB.truncateAndReassign(120); // epoch 1 只剩 100-119
    brokerB.append(2, 80); // epoch 2: 120-199
  }, 10);

  const result = await recoverGroup([
    a.spec,
    {
      partition: 'B',
      store: new InMemoryTicketStore([
        { leaderEpoch: 0, nextOffset: 100 },
        { leaderEpoch: 1, nextOffset: 200 },
      ]),
      adapter: brokerB,
      queryBudget: 10,
    },
  ]);

  assert.equal(result.kind, 'recovered');
  const partA = result.partitions[0];
  const partB = result.partitions[1];
  assert.equal(partA.kind, 'recovered');
  assert.equal(partB.kind, 'recovered');
  if (partA.kind !== 'recovered' || partB.kind !== 'recovered') return;

  assert.equal(partB.outcome.position, 120); // min(200, epoch1 有效末端 120)
  assert.equal(partB.outcome.token, brokerB.currentToken());

  // 等迟到回包落地：计入 B 的轮次统计，结果与 A 的批次都不变
  await delay(100);
  assert.ok(
    partB.stats.discardedLateReplies >= 1,
    `expected B late replies counted, got ${partB.stats.discardedLateReplies}`,
  );
  assert.equal(result.stats.discardedLateReplies, partB.stats.discardedLateReplies);
  assert.equal(partB.outcome.position, 120);
  assert.equal(partA.batch.records[0].offset, 180);
});

test('中间分区失败不阻断后续分区完成首次读取', async () => {
  const a = healthyPartition('A', 180);
  const c = healthyPartition('C', 200);
  const diverged = new SimulatedBroker();
  diverged.append(9, 50);

  const result = await recoverGroup([
    a.spec,
    {
      partition: 'B',
      store: new InMemoryTicketStore([{ leaderEpoch: 5, nextOffset: 10 }]),
      adapter: diverged,
      queryBudget: 10,
    },
    c.spec,
  ]);

  assert.equal(result.kind, 'failed');
  assert.deepEqual(
    result.partitions.map((p) => `${p.partition}:${p.kind}`),
    ['A:recovered', 'B:reset-required', 'C:recovered'],
  );
  const partC = result.partitions[2];
  if (partC.kind !== 'recovered') return;
  assert.equal(partC.batch.records[0].offset, 200);
  assert.equal(result.stats.recoveredPartitions, 2);
  assert.equal(result.stats.failedPartitions, 1);
});

test('非法组输入被拒绝：重复分区名、非法预算', async () => {
  const a = healthyPartition('A', 180);
  await assert.rejects(
    recoverGroup([a.spec, { ...a.spec }]),
    /duplicate partition A/,
  );
  await assert.rejects(
    recoverGroup([{ ...a.spec, queryBudget: -1 }]),
    /queryBudget must be a non-negative integer/,
  );
  await assert.rejects(
    recoverGroup([{ ...a.spec, maxAttempts: 0 }]),
    /maxAttempts must be a positive integer/,
  );
});

/** 只读包装：记录 A 分区 fetch 的发生顺序，其余原样委托。 */
function wrapLogging(
  inner: SimulatedBroker,
  timeline: string[],
  tag: string,
): BrokerAdapter {
  return {
    getLogSnapshot: () => inner.getLogSnapshot(),
    queryEpoch: (epoch, token) => inner.queryEpoch(epoch, token),
    waitForTokenChange: (token) => inner.waitForTokenChange(token),
    fetch: async (offset, token) => {
      const batch = await inner.fetch(offset, token);
      timeline.push(`${tag}:fetch`);
      return batch;
    },
  };
}
