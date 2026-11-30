/**
 * 演示：消费组接管 A、B 两个分区。
 * A 先完成首次读取；B 在首次读取前换主（截断并复用 offset），
 * B 只在自己的分区上重新求证、拿新凭证并通过首次读取，调用方一次拿到 A 与 B。
 */
import { InMemoryTicketStore } from '../src/ticket-store.ts';
import { recoverGroup } from '../src/group-recovery.ts';
import type { BrokerAdapter, FetchBatch } from '../src/types.ts';
import { SimulatedBroker } from '../src/simulated-broker.ts';

function makePartition(tag: string, nextOffset: number) {
  const broker = new SimulatedBroker();
  broker.append(0, 100); // epoch 0: 0-99
  broker.append(1, 150); // epoch 1: 100-249
  const store = new InMemoryTicketStore([
    { leaderEpoch: 0, nextOffset: 100 },
    { leaderEpoch: 1, nextOffset },
  ]);
  return { tag, broker, store };
}

const a = makePartition('A', 180);
const b = makePartition('B', 200);

// 调用方侧适配器：给 B 的首次读取注入“换主”。
let bFirstFetchHooked = false;
const bAdapter: BrokerAdapter = {
  getLogSnapshot: () => b.broker.getLogSnapshot(),
  queryEpoch: (epoch, token) => b.broker.queryEpoch(epoch, token),
  waitForTokenChange: (token) => b.broker.waitForTokenChange(token),
  async fetch(offset: number, token: string): Promise<FetchBatch> {
    if (!bFirstFetchHooked) {
      bFirstFetchHooked = true;
      // B 恢复结论已确定，但首次读取前换主：在 150 截断，epoch 2 复用 150 起的 offset。
      b.broker.truncateAndReassign(150);
      b.broker.append(2, 70);
      console.log('B: leader changed before first fetch');
    }
    return b.broker.fetch(offset, token);
  },
};

const result = await recoverGroup([
  { partition: 'A', store: a.store, adapter: a.broker, queryBudget: 10 },
  { partition: 'B', store: b.store, adapter: bAdapter, queryBudget: 10 },
]);

console.log('group kind:', result.kind);
// 展开 getter，打印可读的数值快照。
console.log('group stats:', { ...result.stats });
for (const part of result.partitions) {
  if (part.kind === 'recovered') {
    const first = part.batch.records[0];
    console.log(
      `${part.partition}: recovered position ${part.outcome.position} ` +
        `(epoch ${part.outcome.leaderEpoch}, token ${part.outcome.token}) ` +
        `after ${part.attempts} attempt(s); first read offset ${first?.offset} ` +
        `(epoch ${first?.leaderEpoch})`,
    );
  } else {
    console.log(`${part.partition}: ${part.kind} (${part.reason}) — ${part.detail}`);
  }
}
