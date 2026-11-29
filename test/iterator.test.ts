import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPaginatedIterator, type IteratorRecord } from '../src/index.ts';
import { SyntheticAdapter, type SyntheticPage } from '../src/adapter.ts';
import {
  ProtocolError,
  RetryExhaustedError,
  SnapshotExpiredError,
  SnapshotInconsistencyError,
} from '../src/errors.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const recs = (...parts: string[]): Uint8Array[] => parts.map(p => enc.encode(p));
const text = (b: Uint8Array): string => dec.decode(b);
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

async function waitFor(cond: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for: ${label}`);
    await sleep(5);
  }
}

test('iterates pages in order, advances cursor across empty pages, exposes cursor ring', async () => {
  const adapter = new SyntheticAdapter({
    snapshotId: 'snap-A',
    start: { records: recs('a', 'b'), nextCursor: 'c1' },
    pages: {
      c1: { records: recs('c'), nextCursor: 'c2' },
      c2: { records: [], nextCursor: 'c3' }, // 空页也要推进游标
      c3: { records: recs('d', 'e'), nextCursor: null },
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 2, maxInFlight: 3, cacheBudgetBytes: 4096, retryBudget: 2,
  });
  const seen: Array<[number, number, string, string]> = [];
  for await (const r of it) seen.push([r.pageIndex, r.offsetInPage, text(r.bytes), r.snapshotId]);
  assert.deepEqual(seen, [
    [0, 0, 'a', 'snap-A'],
    [0, 1, 'b', 'snap-A'],
    [1, 0, 'c', 'snap-A'],
    [3, 0, 'd', 'snap-A'],
    [3, 1, 'e', 'snap-A'],
  ]);
  assert.deepEqual(adapter.opens.map(o => o.cursor), [null, 'c1', 'c2', 'c3']);
  const st = it.state();
  assert.equal(st.deliveredTotal, 5);
  assert.equal(st.bytesBuffered, 0);
  assert.deepEqual(st.completedRing.map(p => [p.cursor, p.recordCount]), [
    [null, 2], ['c1', 1], ['c2', 0], ['c3', 2],
  ]);
  assert.match(st.completedRing[0].digestHex, /^[0-9a-f]{64}$/);
  assert.equal(it.position().deliveredTotal, 5);
});

test('prefetches later pages without overtaking the front page', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: recs('a', 'b', 'c'), nextCursor: 'c1' },
    pages: { c1: { records: recs('d', 'e'), nextCursor: null } },
    hooks: { readDelayMs: cursor => (cursor === null ? 20 : 0) },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 1, maxInFlight: 2, cacheBudgetBytes: 4096, retryBudget: 1,
  });
  const iter = it[Symbol.asyncIterator]();
  const first = await iter.next();
  if (first.done) assert.fail('expected record');
  assert.equal(text(first.value.bytes), 'a');
  // 前页尚未读完，响应头中的下一游标已经让后页开始预取
  assert.ok(adapter.opens.some(o => o.cursor === 'c1'));
  await waitFor(() => adapter.reads.filter(r => r.cursor === 'c1').length === 2, 'page 1 prefetched');
  const rest: string[] = [];
  while (true) {
    const r = await iter.next();
    if (r.done) break;
    rest.push(text(r.value.bytes));
  }
  // 后页已到达但不越过前页：递交顺序仍然严格按页
  assert.deepEqual(rest, ['b', 'c', 'd', 'e']);
});

test('resumes after mid-page crash while a prefetched page has already arrived', async () => {
  let releaseFault: () => void = () => {};
  const faultGate = new Promise<void>(resolve => { releaseFault = resolve; });
  const adapter = new SyntheticAdapter({
    snapshotId: 'snap-crash',
    start: { records: recs('a', 'b', 'c', 'd'), nextCursor: 'c1' },
    pages: { c1: { records: recs('e', 'f'), nextCursor: null } },
    hooks: {
      beforeRecord: async (cursor, attempt, index) => {
        if (cursor === null && attempt === 1 && index === 2) {
          await faultGate; // 等应用已收到 a、b 后断流
          throw new Error('connection dropped');
        }
      },
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 1, maxInFlight: 2, cacheBudgetBytes: 4096, retryBudget: 3,
  });
  const iter = it[Symbol.asyncIterator]();
  const r1 = await iter.next();
  const r2 = await iter.next();
  if (r1.done || r2.done) assert.fail('expected records');
  assert.equal(text(r1.value.bytes), 'a');
  assert.equal(text(r2.value.bytes), 'b');
  // 前页已输出 2 条，后页已经到达（预取完成）
  await waitFor(() => it.state().pages.some(p => p.index === 1 && p.bufferedRecords === 2), 'page 1 buffered');
  const mid = it.position();
  assert.equal(mid.pageIndex, 0);
  assert.equal(mid.deliveredInPage, 2);
  assert.equal(mid.cursor, null);
  assert.equal(mid.nextCursor, 'c1');
  releaseFault();
  const rest: string[] = [];
  while (true) {
    const r = await iter.next();
    if (r.done) break;
    rest.push(text(r.value.bytes));
  }
  // 已递交的记录不再出现，后页不越过前页
  assert.deepEqual(rest, ['c', 'd', 'e', 'f']);
  // 失败页从页首重开并完整重播（前 2 条用于核对前缀后跳过）
  assert.deepEqual(
    adapter.reads.filter(r => r.cursor === null && r.attempt === 2).map(r => r.index),
    [0, 1, 2, 3]);
  assert.equal(it.state().deliveredTotal, 6);
  assert.equal(it.state().cleanup, 'active');
});

test('reports snapshot inconsistency when the delivered prefix changes on retry', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: recs('a', 'b', 'c', 'd'), nextCursor: 'c1' },
    pages: { c1: { records: recs('e'), nextCursor: null } },
    hooks: {
      beforeRecord: (cursor, attempt, index) => {
        if (cursor === null && attempt === 1 && index === 2) throw new Error('boom');
      },
      pageOverride: (cursor, attempt) =>
        cursor === null && attempt >= 2
          ? { records: recs('a', 'X', 'c', 'd'), nextCursor: 'c1' } // 重读时前缀被改变
          : undefined,
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 1, maxInFlight: 2, cacheBudgetBytes: 4096, retryBudget: 3,
  });
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const r of it) received.push(text(r.bytes));
  }, SnapshotInconsistencyError);
  // 不继续拼接：应用只观察到原快照的一段有序前缀
  assert.deepEqual(received, ['a', 'b']);
  assert.match(it.state().failed ?? '', /digest/);
});

test('reports snapshot inconsistency when the next cursor changes on retry', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: recs('a', 'b'), nextCursor: 'c1' },
    pages: { c1: { records: recs('c'), nextCursor: null } },
    hooks: {
      beforeRecord: (cursor, attempt, index) => {
        if (cursor === null && attempt === 1 && index === 1) throw new Error('boom');
      },
      headerOverride: (cursor, attempt) =>
        cursor === null && attempt >= 2 ? { nextCursor: 'cZ' } : undefined,
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 0, maxInFlight: 1, cacheBudgetBytes: 1024, retryBudget: 3,
  });
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const r of it) received.push(text(r.bytes));
  }, SnapshotInconsistencyError);
  assert.deepEqual(received, ['a']);
  assert.match(it.state().failed ?? '', /next cursor/);
});

test('terminates explicitly on snapshot expiry and never switches snapshot', async () => {
  const adapter = new SyntheticAdapter({
    snapshotId: 'snap-ttl',
    start: { records: recs('a', 'b', 'c'), nextCursor: null },
    hooks: {
      beforeRecord: (cursor, _attempt, index) => {
        if (cursor === null && index === 1) throw new SnapshotExpiredError('snapshot snap-ttl expired');
      },
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 0, maxInFlight: 1, cacheBudgetBytes: 1024, retryBudget: 3,
  });
  const first = await it.next();
  if (first.done) assert.fail('expected record');
  assert.equal(text(first.value.bytes), 'a');
  await assert.rejects(() => it.next(), SnapshotExpiredError);
  // 明确终止：没有重试、没有自动换新快照
  assert.equal(adapter.opens.length, 1);
  await it.close();
  assert.equal(it.state().cleanup, 'closed');
});

test('detects snapshot identity change across pages', async () => {
  const adapter = new SyntheticAdapter({
    snapshotId: 'snap-1',
    start: { records: recs('a'), nextCursor: 'c1' },
    pages: { c1: { records: recs('b'), nextCursor: null } },
    hooks: {
      headerOverride: cursor => (cursor === 'c1' ? { snapshotId: 'snap-2' } : undefined),
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 0, maxInFlight: 1, cacheBudgetBytes: 1024, retryBudget: 1,
  });
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const r of it) received.push(text(r.bytes));
  }, SnapshotInconsistencyError);
  assert.deepEqual(received, ['a']);
});

test('rejects records larger than maxRecordBytes', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: [enc.encode('ok'), enc.encode('x'.repeat(100))], nextCursor: null },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 10, prefetchPages: 0, maxInFlight: 1, cacheBudgetBytes: 1024, retryBudget: 1,
  });
  const first = await it.next();
  if (first.done) assert.fail('expected record');
  assert.equal(text(first.value.bytes), 'ok');
  await assert.rejects(() => it.next(), ProtocolError);
});

test('prefetch cannot starve the cache space the front page needs', async () => {
  let releaseFront: () => void = () => {};
  const gate = new Promise<void>(resolve => { releaseFront = resolve; });
  const ten = (ch: string): Uint8Array => enc.encode(ch.repeat(10));
  const adapter = new SyntheticAdapter({
    start: { records: [ten('a'), ten('b'), ten('c'), ten('d')], nextCursor: 'c1' },
    pages: { c1: { records: [ten('1'), ten('2'), ten('3'), ten('4'), ten('5')], nextCursor: null } },
    hooks: {
      beforeRecord: async (cursor, _attempt, index) => {
        if (cursor === null && index === 0) await gate; // 前页首条读取被卡住
      },
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 10, prefetchPages: 1, maxInFlight: 2, cacheBudgetBytes: 35, retryBudget: 1,
  });
  const iter = it[Symbol.asyncIterator]();
  const firstP = iter.next();
  // 前页在途读取预占 10B，后页只能用到 预算-前页保留-在途预占 = 35-10-10 = 15，即只能缓冲 1 条
  await waitFor(() => it.state().pages.some(p => p.index === 1 && p.bufferedRecords === 1), 'page 1 buffered 1');
  await sleep(60);
  const stalled = it.state();
  assert.equal(stalled.pages.find(p => p.index === 1)?.bufferedRecords, 1);
  assert.equal(stalled.bytesBuffered, 10);
  releaseFront();
  const first = await firstP;
  if (first.done) assert.fail('expected record');
  const all = [text(first.value.bytes)];
  while (true) {
    const r = await iter.next();
    if (r.done) break;
    all.push(text(r.value.bytes));
  }
  assert.deepEqual(all, [
    'aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd',
    '1111111111', '2222222222', '3333333333', '4444444444', '5555555555',
  ]);
});

test('caps actual in-flight calls at maxInFlight', async () => {
  const pages: Record<string, SyntheticPage> = {};
  for (let i = 1; i < 5; i++)
    pages[`c${i}`] = { records: recs(`p${i}a`, `p${i}b`), nextCursor: i === 4 ? null : `c${i + 1}` };
  const adapter = new SyntheticAdapter({
    start: { records: recs('p0a', 'p0b'), nextCursor: 'c1' },
    pages,
    hooks: { readDelayMs: () => 5 },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 4, maxInFlight: 2, cacheBudgetBytes: 1 << 20, retryBudget: 1,
  });
  const out: string[] = [];
  for await (const r of it) out.push(text(r.bytes));
  assert.deepEqual(out, ['p0a', 'p0b', 'p1a', 'p1b', 'p2a', 'p2b', 'p3a', 'p3b', 'p4a', 'p4b']);
  assert.equal(adapter.maxActiveStreams, 2);
});

test('exhausts retry budget then fails without delivering anything twice', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: recs('a', 'b'), nextCursor: null },
    hooks: {
      beforeRecord: (cursor, _attempt, index) => {
        if (cursor === null && index === 0) throw new Error('always broken');
      },
    },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 0, maxInFlight: 1, cacheBudgetBytes: 1024, retryBudget: 2,
  });
  await assert.rejects(() => it.next(), RetryExhaustedError);
  // 首次打开 + 2 次预算内重试，均从页首重读
  assert.equal(adapter.opens.filter(o => o.cursor === null).length, 3);
  await it.close();
  assert.equal(adapter.activeStreams, 0);
});

test('close cancels all unfinished streams and retains occupancy until exit', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: recs('aa', 'bb', 'cc', 'dd', 'ee'), nextCursor: 'c1' },
    pages: { c1: { records: recs('ff', 'gg'), nextCursor: null } },
    hooks: { readDelayMs: cursor => (cursor === 'c1' ? 30 : 0) },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 1, maxInFlight: 2, cacheBudgetBytes: 4096, retryBudget: 1,
  });
  const first = await it.next();
  if (first.done) assert.fail('expected record');
  await waitFor(() => it.state().pages.some(p => p.index === 1 && p.status === 'reading'), 'page 1 reading');
  await waitFor(() => it.state().bytesBuffered > 0, 'buffered bytes');
  const closing = it.close();
  const mid = it.state();
  assert.equal(mid.cleanup, 'closing');
  assert.ok(mid.bytesBuffered > 0, 'occupancy retained while closing');
  await closing;
  const st = it.state();
  assert.equal(st.cleanup, 'closed');
  assert.equal(st.bytesBuffered, 0);
  assert.equal(adapter.activeStreams, 0);
  assert.ok(adapter.cancelledStreams >= 1, 'unfinished streams were cancelled');
  const after = await it.next();
  assert.equal(after.done, true);
});

test('adapter replays identical records for the same cursor within a snapshot', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: recs('x'), nextCursor: 'c1' },
    pages: { c1: { records: recs('p', 'q'), nextCursor: null } },
  });
  const readAll = async (cursor: string | null): Promise<{ header: unknown; out: string[] }> => {
    const s = await adapter.open(cursor);
    const header = await s.header();
    const out: string[] = [];
    while (true) {
      const r = await s.read();
      if (r.done) break;
      out.push(text(r.bytes));
    }
    return { header, out };
  };
  const first = await readAll('c1');
  const second = await readAll('c1');
  assert.deepEqual(second.out, first.out);
  assert.deepEqual(second.header, first.header);
});

test('delivered records are tagged with page and offset within page', async () => {
  const adapter = new SyntheticAdapter({
    start: { records: recs('a'), nextCursor: 'c1' },
    pages: { c1: { records: recs('b', 'c'), nextCursor: null } },
  });
  const it = createPaginatedIterator(adapter, {
    maxRecordBytes: 64, prefetchPages: 1, maxInFlight: 2, cacheBudgetBytes: 1024, retryBudget: 1,
  });
  const tags: Array<[number, number]> = [];
  for await (const r of it as AsyncIterable<IteratorRecord>) tags.push([r.pageIndex, r.offsetInPage]);
  assert.deepEqual(tags, [[0, 0], [1, 0], [1, 1]]);
});
