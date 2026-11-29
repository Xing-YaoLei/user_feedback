import { createPaginatedIterator, SyntheticAdapter } from '../src/index.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const page = (texts: string[], nextCursor: string | null) => ({
  records: texts.map(t => enc.encode(t)),
  nextCursor,
});

// 本地合成适配器：模拟一个分页 RPC 服务（含一个空页）。
const adapter = new SyntheticAdapter({
  snapshotId: 'snap-demo-1',
  start: page(['alpha', 'beta'], 'page-2'),
  pages: {
    'page-2': page(['gamma'], 'page-3'),
    'page-3': page([], 'page-4'),
    'page-4': page(['delta', 'epsilon'], null),
  },
});

const it = createPaginatedIterator(adapter, {
  maxRecordBytes: 1024,     // 单记录最大字节数
  prefetchPages: 2,         // 预取页数
  maxInFlight: 2,           // 实际在途调用数
  cacheBudgetBytes: 65536,  // 总缓存预算
  retryBudget: 3,           // 每页重试预算
});

for await (const rec of it) {
  console.log(`page=${rec.pageIndex} offset=${rec.offsetInPage} record=${dec.decode(rec.bytes)}`);
}

const state = it.state();
console.log('deliveredTotal =', state.deliveredTotal);
console.log('cleanup =', state.cleanup);
console.log('cursor ring =', state.completedRing.map(p => `${p.cursor ?? '<start>'} -> ${p.nextCursor ?? '<end>'} (${p.recordCount} records)`));
