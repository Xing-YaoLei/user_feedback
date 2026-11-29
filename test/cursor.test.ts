import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TransactionalLog, type TxnId } from '../src/index.ts';
import {
  InvalidArgumentError,
  InvalidOffsetError,
  StaleEpochError,
  TransactionAlreadyFinalizedError,
  TransactionNotFoundError,
} from '../src/index.ts';

const txn = (producer: string, epoch: number, txnId: string): TxnId => ({ producer, epoch, txnId });

const payloads = <T>(result: { records: { payload: T }[] }): T[] =>
  result.records.map((record) => record.payload);

test('游标更新是控制记录：不返回给消费者，但计入扫描位置，且随事务提交生效', () => {
  const log = new TransactionalLog<string>();
  const writer = txn('p1', 0, 'W');

  log.appendData('w1', writer); // fence(0) w1(1)
  const cursor = log.appendCursorUpdate(writer, 'g1', 4); // offset 2
  assert.equal(cursor.offset, 2);
  assert.equal(cursor.firstForTxn, true);

  // 未提交：组游标尚不可见。
  assert.equal(log.getGroupCursor('g1').committedOffset, 0);
  assert.equal(log.getGroupCursor('g1').pendingUpdates, 1);

  // 读取不返回游标控制记录，但下一次扫描位置越过它。
  const dirty = log.readUncommitted(0);
  assert.deepEqual(payloads(dirty), ['w1']);
  assert.equal(dirty.nextOffset, 3);

  log.appendCommit(writer); // offset 3
  const status = log.getGroupCursor('g1');
  assert.equal(status.committedOffset, 4);
  assert.equal(status.pendingUpdates, 0);
  assert.equal(status.awaitingBoundary, 0);

  // 已提交后仍不返回给消费者。
  const committed = log.readCommitted(0);
  assert.deepEqual(payloads(committed), ['w1']);
  assert.equal(committed.nextOffset, 4);
});

test('同组可见位置只前进：较旧/较小的已提交游标不会让组位置回退', () => {
  const log = new TransactionalLog<string>();
  const first = txn('p1', 0, 'A');
  const second = txn('p1', 0, 'B');

  log.appendData('a', first);
  log.appendCursorUpdate(first, 'g1', 10); // offset 2
  log.appendData('b', second);
  log.appendCursorUpdate(second, 'g1', 5); // offset 4，数值更小

  log.appendCommit(first);
  // B 仍未决，卡住稳定边界：A 的提交标记尚未被覆盖，游标暂不可见。
  assert.equal(log.getGroupCursor('g1').committedOffset, 0);
  assert.equal(log.getGroupCursor('g1').awaitingBoundary, 1);

  log.appendCommit(second);
  // 两个更新同时可见，取最大值 10；第二个事务的更新数值更小，不能回退组位置。
  assert.equal(log.getGroupCursor('g1').committedOffset, 10);

  const third = txn('p2', 0, 'C');
  log.appendData('c', third);
  log.appendCursorUpdate(third, 'g1', 12);
  log.appendCommit(third);
  assert.equal(log.getGroupCursor('g1').committedOffset, 12);
});

test('不同消费组的游标互相独立', () => {
  const log = new TransactionalLog<string>();
  const t = txn('p1', 0, 'T');
  log.appendData('t', t);
  log.appendCursorUpdate(t, 'g1', 7);
  log.appendCursorUpdate(t, 'g2', 3);
  log.appendCommit(t);

  assert.equal(log.getGroupCursor('g1').committedOffset, 7);
  assert.equal(log.getGroupCursor('g2').committedOffset, 3);
  assert.equal(log.getGroupCursor('g3').committedOffset, 0);
});

test('事务中止时其游标更新一并作废，不推进组游标', () => {
  const log = new TransactionalLog<string>();
  const t = txn('p1', 0, 'T');
  log.appendData('t', t);
  log.appendCursorUpdate(t, 'g1', 9);
  log.appendAbort(t);

  const status = log.getGroupCursor('g1');
  assert.equal(status.committedOffset, 0);
  assert.equal(status.discardedUpdates, 1);
  assert.equal(status.pendingUpdates, 0);
});

test('生产者切代次时旧代次未决事务的游标更新随事务一起作废', () => {
  const log = new TransactionalLog<string>();
  const old = txn('p1', 0, 'T');
  log.appendData('old', old);
  log.appendCursorUpdate(old, 'g1', 99);

  log.appendFence('p1', 1);
  const status = log.getGroupCursor('g1');
  assert.equal(status.committedOffset, 0);
  assert.equal(status.discardedUpdates, 1);
  assert.equal(log.getTxnStatus(old)?.state, 'aborted');

  // 旧代次再登记游标更新被按陈旧代次拒绝。
  assert.throws(() => log.appendCursorUpdate(old, 'g1', 100), StaleEpochError);
});

test('游标更新参数校验：未知事务、已终结事务、非法组名与非法位置', () => {
  const log = new TransactionalLog<string>();
  const t = txn('p1', 0, 'T');

  assert.throws(() => log.appendCursorUpdate(txn('p1', 0, 'ghost'), 'g1', 1), TransactionNotFoundError);

  log.appendData('t', t);
  log.appendCommit(t);
  assert.throws(() => log.appendCursorUpdate(t, 'g1', 1), TransactionAlreadyFinalizedError);

  const fresh = txn('p2', 0, 'F');
  log.appendData('f', fresh);
  assert.throws(() => log.appendCursorUpdate(fresh, '', 1), InvalidArgumentError);
  assert.throws(() => log.appendCursorUpdate(fresh, 'g', -1), InvalidOffsetError);
  assert.throws(() => log.appendCursorUpdate(fresh, 'g', 1.5), InvalidOffsetError);
});

test('题目场景：先写的事务已收到提交标记，但后续事务卡住稳定边界——数据与组游标都不能单独可见', () => {
  const log = new TransactionalLog<string>();
  const early = txn('p1', 0, 'EARLY');
  const late = txn('p1', 0, 'LATE');

  // early 先写数据 + 游标更新；late 随后写数据卡住稳定边界。
  const earlyData = log.appendData('early', early); // fence(0) early(1)
  log.appendCursorUpdate(early, 'g1', 4); // offset 2
  const lateOffset = log.appendData('late', late); // offset 3
  const earlyCommit = log.appendCommit(early); // offset 4

  assert.equal(earlyData, 1);
  assert.equal(lateOffset, 3);
  assert.equal(earlyCommit.offset, 4);

  // 未决事务 late 把边界挡在 offset 3；early 的提交标记在 offset 4 已在边界之外。
  assert.equal(log.committedHighWatermark(), 3);
  // 稳定前缀必须同时覆盖 early 的数据、游标更新与提交标记，因此收窄到 early 首条数据。
  assert.equal(log.stablePrefixEnd(), 1);

  // 读者不能只看见 early 的数据：读请求停在 early 首条数据之前。
  const blocked = log.readCommitted(0);
  assert.deepEqual(blocked.records, []);
  assert.equal(blocked.nextOffset, 1);
  assert.equal(blocked.wait, true);

  const blockedAgain = log.readCommitted(blocked.nextOffset);
  assert.deepEqual(blockedAgain.records, []);
  assert.equal(blockedAgain.nextOffset, 1);
  assert.equal(blockedAgain.wait, true);

  // 也不能只推进组游标：仍为 0，且标记为“等待边界”。
  const cursorBlocked = log.getGroupCursor('g1');
  assert.equal(cursorBlocked.committedOffset, 0);
  assert.equal(cursorBlocked.awaitingBoundary, 1);

  // 边界放开：late 提交后稳定前缀覆盖到日志末尾，两者的数据与游标一起可见。
  log.appendCommit(late); // offset 5
  assert.equal(log.stablePrefixEnd(), log.logEndOffset);

  const released = log.readCommitted(0);
  assert.deepEqual(payloads(released), ['early', 'late']);
  assert.equal(released.nextOffset, log.logEndOffset);
  assert.equal(released.wait, true);

  const cursorReleased = log.getGroupCursor('g1');
  assert.equal(cursorReleased.committedOffset, 4);
  assert.equal(cursorReleased.awaitingBoundary, 0);
});

test('边界放开前，从不带游标的等待位置继续读也不会越过障碍', () => {
  const log = new TransactionalLog<string>();
  const early = txn('p1', 0, 'EARLY');
  const late = txn('p1', 0, 'LATE');

  log.appendData('early', early);
  log.appendCursorUpdate(early, 'g1', 2);
  log.appendData('late', late);
  log.appendCommit(early);

  assert.equal(log.stablePrefixEnd(), 1);
  // 从任意位置读取：都在稳定前缀末尾原位等待，不会把 early 数据当作可见。
  for (const offset of [0, 1, 2, 3]) {
    const result = log.readCommitted(offset);
    assert.deepEqual(result.records, []);
    assert.equal(result.wait, true);
    if (offset >= 1) assert.equal(result.nextOffset, offset);
  }
  assert.equal(log.getGroupCursor('g1').committedOffset, 0);
});

test('中止下面的事务放开边界后，游标随提交生效且只前进', () => {
  const log = new TransactionalLog<string>();
  const early = txn('p1', 0, 'EARLY');
  const obstacle = txn('p1', 0, 'OBSTACLE');

  log.appendData('early', early);
  log.appendCursorUpdate(early, 'g1', 4);
  log.appendData('obstacle', obstacle);
  log.appendCommit(early);

  assert.equal(log.stablePrefixEnd(), 1);
  assert.equal(log.getGroupCursor('g1').committedOffset, 0);

  // 障碍事务中止：边界放开，early 的提交标记进入稳定前缀，游标生效。
  log.appendAbort(obstacle);
  assert.equal(log.stablePrefixEnd(), log.logEndOffset);
  assert.equal(log.getGroupCursor('g1').committedOffset, 4);
  assert.deepEqual(payloads(log.readCommitted(0)), ['early']);
});

test('重放带游标更新的日志：组游标与稳定前缀结果完全一致', () => {
  const log = new TransactionalLog<string>();
  const early = txn('p1', 0, 'EARLY');
  const late = txn('p1', 0, 'LATE');
  const aborted = txn('p2', 0, 'ABORTED');

  log.appendData('early', early);
  log.appendCursorUpdate(early, 'g1', 4);
  log.appendData('late', late);
  log.appendCursorUpdate(late, 'g2', 6);
  log.appendCommit(early);
  log.appendData('aborted', aborted);
  log.appendCursorUpdate(aborted, 'g1', 99);
  log.appendAbort(aborted);

  const replayed = TransactionalLog.replay(log.snapshot());

  assert.deepEqual(replayed.snapshot(), log.snapshot());
  assert.equal(replayed.stablePrefixEnd(), log.stablePrefixEnd());
  assert.deepEqual(replayed.getGroupCursor('g1'), log.getGroupCursor('g1'));
  assert.deepEqual(replayed.getGroupCursor('g2'), log.getGroupCursor('g2'));
  assert.deepEqual(replayed.readCommitted(0), log.readCommitted(0));

  // 边界放开后两种日志得到相同的游标与相同可见数据。
  log.appendCommit(late);
  replayed.appendCommit(late);
  assert.deepEqual(replayed.getGroupCursor('g1'), log.getGroupCursor('g1'));
  assert.deepEqual(replayed.readCommitted(0), log.readCommitted(0));
});

test('snapshot 深拷贝游标控制记录，修改快照不影响原日志', () => {
  const log = new TransactionalLog<string>();
  const t = txn('p1', 0, 'T');
  log.appendData('t', t);
  log.appendCursorUpdate(t, 'g1', 5);

  const snapshot = log.snapshot();
  const record = snapshot[2]!;
  assert.equal(record.kind, 'cursor');
  if (record.kind === 'cursor') record.nextOffset = 123;

  assert.equal(log.getGroupCursor('g1').committedOffset, 0); // 未提交，不受影响
  log.appendCommit(t);
  assert.equal(log.getGroupCursor('g1').committedOffset, 5);
});

test('稳定前缀收窄逐级迭代到不动点，结果与事务登记顺序无关', () => {
  const log = new TransactionalLog<string>();
  const first = txn('p1', 0, 'FIRST');
  const second = txn('p1', 0, 'SECOND');
  const obstacle = txn('p1', 0, 'OBSTACLE');

  // first: 数据(1) 游标(2) 提交(5)
  // second: 数据(3) 游标(4) 提交(7)
  // obstacle: 数据(6) 未决 —— LSO 被挡在 6。
  log.appendData('first', first); // 1
  log.appendCursorUpdate(first, 'g1', 10); // 2
  log.appendData('second', second); // 3
  log.appendCursorUpdate(second, 'g2', 20); // 4
  log.appendCommit(first); // 5
  log.appendData('obstacle', obstacle); // 6
  log.appendCommit(second); // 7

  // LSO 先取未决障碍首条 6：first 提交标记 5 < 6 可见；
  // 但 second 提交标记 7 >= 6，收窄到 second 首条 3；
  // 再检查 first：首条 1 < 3 且标记 5 >= 3，继续收窄到 1。
  assert.equal(log.stablePrefixEnd(), 1);
  assert.equal(log.getGroupCursor('g1').committedOffset, 0);
  assert.equal(log.getGroupCursor('g1').awaitingBoundary, 1);
  assert.equal(log.getGroupCursor('g2').committedOffset, 0);
  assert.equal(log.getGroupCursor('g2').awaitingBoundary, 1);

  // 障碍中止后边界放开：两个事务的数据、游标与标记一起被覆盖。
  log.appendAbort(obstacle);
  assert.equal(log.stablePrefixEnd(), log.logEndOffset);
  assert.equal(log.getGroupCursor('g1').committedOffset, 10);
  assert.equal(log.getGroupCursor('g2').committedOffset, 20);

  // 相同日志重放得到相同前缀与游标。
  const replayed = TransactionalLog.replay(log.snapshot());
  assert.equal(replayed.stablePrefixEnd(), log.stablePrefixEnd());
  assert.deepEqual(replayed.getGroupCursor('g1'), log.getGroupCursor('g1'));
  assert.deepEqual(replayed.getGroupCursor('g2'), log.getGroupCursor('g2'));
});
