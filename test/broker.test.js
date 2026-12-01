import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Broker, FakeClock, SubscriptionKind, CapacityExceededError, byteSize } from '../src/index.js';

const makeBroker = (opts = {}) => new Broker({ clock: new FakeClock(1000), ...opts });

describe('共享正文：只存一份，按引用计数管理', () => {
  test('一次发布的正文在存储中只有一份，两个订阅拿到同一引用', () => {
    const broker = makeBroker();
    broker.subscribe('a');
    broker.subscribe('b');
    const body = Buffer.from('hello-broker'); // 12 字节
    const { sequence, bytes, deliveredTo } = broker.publish(body);

    assert.equal(sequence, 1);
    assert.equal(bytes, 12);
    assert.deepEqual(deliveredTo, ['a', 'b']);

    const [da] = broker.receive('a');
    const [db] = broker.receive('b');
    assert.equal(da.body, db.body, '两个订阅应共享同一正文引用');
    assert.equal(da.body, body, '默认不复制正文');

    // 一份正文 12 字节，被两条订阅钉住，但存储只计一份
    const report = broker.estimateCleanup();
    assert.equal(report.liveBytes, 12);
    assert.equal(report.totalBytes, 12);
    assert.equal(report.reclaimableBytes, 0);
    assert.deepEqual(
      report.pinnedBodies[0].heldBy.map((h) => h.subscriptionId).sort(),
      ['a', 'b'],
    );
  });

  test('字符串按 UTF-8 字节计（中文三字节）', () => {
    assert.equal(byteSize('你好'), 6);
    assert.equal(byteSize('abc'), 3);
    assert.equal(byteSize(Buffer.from([1, 2, 3, 4])), 4);
  });

  test('所有订阅都结清后正文变为可回收，cleanup 真正腾出空间', () => {
    const broker = makeBroker();
    broker.subscribe('a');
    broker.subscribe('b');
    broker.publish(Buffer.alloc(10));

    assert.equal(broker.estimateCleanup().reclaimableBytes, 0);

    broker.receive('a');
    broker.ack('a', 1);
    // b 仍在等待，正文被 b 的引用钉住，清理腾不出来
    let est = broker.estimateCleanup();
    assert.equal(est.reclaimableBytes, 0);
    assert.equal(est.liveBytes, 10);

    broker.receive('b');
    broker.ack('b', 1);
    est = broker.estimateCleanup();
    assert.equal(est.reclaimableBytes, 10);
    assert.equal(est.liveBytes, 0);

    const result = broker.cleanup();
    assert.equal(result.freedBytes, 10);
    assert.deepEqual(result.freedSequences, [1]);
    assert.equal(broker.estimateCleanup().totalBytes, 0);
  });

  test('无订阅者时发布：正文立即成为可回收垃圾，cleanup 后配额恢复', () => {
    const broker = makeBroker({ sharedQuotaBytes: 10 });
    const r1 = broker.publish(Buffer.alloc(10)); // 无钉住引用
    assert.equal(r1.deliveredTo.length, 0);
    const est = broker.estimateCleanup();
    assert.equal(est.liveBytes, 0);
    assert.equal(est.reclaimableBytes, 10);

    // 垃圾仍占着总配额：不清理时新的 10 字节发布被拒绝（可重试）
    assert.throws(() => broker.publish(Buffer.alloc(10)), (err) => {
      assert.equal(err.reason, 'shared-quota');
      assert.equal(err.retryable, true);
      return true;
    });

    assert.equal(broker.cleanup().freedBytes, 10);
    const r2 = broker.publish(Buffer.alloc(10));
    assert.equal(r2.sequence, 2);
  });
});

describe('可靠订阅：按尚未结清字节做配额判断，超限整体拒绝', () => {
  test('积压 + 新消息超过订阅配额时整体返回容量不足，且不留任何残留', () => {
    const broker = makeBroker();
    broker.subscribe('r', { quotaBytes: 30 });
    broker.publish(Buffer.alloc(20)); // 积压 20
    broker.publish(Buffer.alloc(10)); // 积压 30，恰好等于上限

    const before = broker.getStats();
    assert.throws(
      () => broker.publish(Buffer.alloc(1)),
      (err) => {
        assert.ok(err instanceof CapacityExceededError);
        assert.equal(err.code, 'CAPACITY_EXCEEDED');
        assert.equal(err.retryable, true, '容量拒绝必须可重试');
        assert.equal(err.reason, 'subscription-quota');
        assert.equal(err.subscriptionId, 'r');
        assert.equal(err.snapshot.subscriptions.r.outstandingBytes, 30);
        return true;
      },
    );

    const after = broker.getStats();
    assert.equal(after.published, before.published, '失败发布不应计入已发布');
    assert.equal(after.nextSequence, before.nextSequence, '失败发布不应占用序号');
    assert.equal(after.rejected, 1);
    assert.equal(after.shared.totalBytes, 30, '失败发布不应留下正文');
  });

  test('已领取未 ack 的字节同样计入尚未结清积压', () => {
    const broker = makeBroker();
    broker.subscribe('r', { quotaBytes: 15 });
    broker.publish(Buffer.alloc(10));
    broker.receive('r'); // 领取但不 ack
    assert.equal(broker.getStats().subscriptions.r.claimedBytes, 10);
    assert.throws(() => broker.publish(Buffer.alloc(10)), /配额/);
  });

  test('单条消息本身大于订阅配额也会被拒绝', () => {
    const broker = makeBroker();
    broker.subscribe('r', { quotaBytes: 5 });
    assert.throws(() => broker.publish(Buffer.alloc(6)), CapacityExceededError);
    assert.equal(broker.getStats().published, 0);
  });

  test('ack 释放空间后，同一个发布可成功重试，且按重试时刻的积压重新判断', () => {
    const broker = makeBroker();
    broker.subscribe('r', { quotaBytes: 20 });
    broker.publish(Buffer.alloc(15)); // 序号 1，积压 15
    const big = Buffer.alloc(10);

    assert.throws(() => broker.publish(big), CapacityExceededError); // 15+10 > 20

    broker.receive('r');
    broker.ack('r', 1); // 结清后积压归零
    assert.equal(broker.getStats().subscriptions.r.outstandingBytes, 0);

    const result = broker.publish(big); // 重试：依据当前积压重新判断
    assert.equal(result.sequence, 2);
    assert.equal(result.bytes, 10);
    assert.deepEqual(result.deliveredTo, ['r']);
  });
});

describe('共享正文配额：考虑其他订阅的引用评估可清理空间', () => {
  test('一个订阅释放后正文仍被另一订阅钉住，不能算作可腾出空间', () => {
    const broker = makeBroker({ sharedQuotaBytes: 20 });
    broker.subscribe('a');
    broker.subscribe('b');
    broker.publish(Buffer.alloc(15)); // live=15，a/b 各持引用

    broker.receive('a');
    broker.ack('a', 1);
    const est = broker.estimateCleanup();
    assert.equal(est.reclaimableBytes, 0, 'b 仍在等待，正文不可回收');
    assert.equal(est.pinnedBodies[0].heldBy[0].subscriptionId, 'b');

    // 15(live) + 10 > 20：即便 a 已释放，共享配额仍拒绝
    assert.throws(() => broker.publish(Buffer.alloc(10)), (err) => {
      assert.equal(err.reason, 'shared-quota');
      assert.equal(err.retryable, true);
      return true;
    });

    broker.receive('b');
    broker.ack('b', 1);
    broker.cleanup(); // 引用全部归零，真正腾出 15
    const ok = broker.publish(Buffer.alloc(10));
    assert.equal(ok.sequence, 2);
  });

  test('已领取（claimed）引用与等待引用一样会钉住正文', () => {
    const broker = makeBroker({ sharedQuotaBytes: 10 });
    broker.subscribe('a');
    broker.publish(Buffer.alloc(8));
    broker.receive('a'); // claimed，未 ack
    const est = broker.estimateCleanup();
    assert.equal(est.liveBytes, 8);
    assert.equal(est.reclaimableBytes, 0);
    assert.throws(() => broker.publish(Buffer.alloc(5)), /共享正文配额/);
  });

  test('cleanup 后共享配额恢复，发布可重试成功', () => {
    const broker = makeBroker({ sharedQuotaBytes: 10 });
    broker.subscribe('a', { quotaBytes: 100 });
    broker.publish(Buffer.alloc(10));
    assert.throws(() => broker.publish(Buffer.alloc(5)), CapacityExceededError);

    broker.receive('a');
    broker.ack('a', 1);
    broker.cleanup();
    const r = broker.publish(Buffer.alloc(5));
    assert.equal(r.bytes, 5);
    assert.equal(broker.getStats().rejected, 1);
  });
});

describe('临时订阅：按顺序跳过旧消息并得到缺口范围', () => {
  test('超配额时自动跳过最老的等待消息，缺口合并为连续范围', () => {
    const broker = makeBroker();
    broker.subscribe('t', { kind: SubscriptionKind.TEMPORARY, quotaBytes: 25 });
    broker.publish(Buffer.alloc(10)); // seq1
    broker.publish(Buffer.alloc(10)); // seq2，积压 20
    const third = broker.publish(Buffer.alloc(10)); // seq3：需跳过 seq1

    assert.deepEqual(third.skippedFor, []);
    assert.deepEqual(third.deliveredTo, ['t']);
    const stats = broker.getStats().subscriptions.t;
    assert.equal(stats.outstandingBytes, 20, '跳过 seq1 后保留 seq2/seq3');
    assert.deepEqual(stats.gaps, [{ from: 1, to: 1 }]);

    // 再发两条：继续跳过 seq2，缺口合并为 1..2
    broker.publish(Buffer.alloc(10)); // seq4：跳过 seq2
    assert.deepEqual(broker.getStats().subscriptions.t.gaps, [{ from: 1, to: 2 }]);

    // 收到的应从 seq3 开始，顺序正确
    const deliveries = broker.receive('t', 10);
    assert.deepEqual(deliveries.map((d) => d.sequence), [3, 4]);
  });

  test('显式 skipThrough 只跳过仍在等待的旧消息，已领取的必须先 ack', () => {
    const broker = makeBroker();
    broker.subscribe('t', { kind: SubscriptionKind.TEMPORARY, quotaBytes: 100 });
    broker.publish(Buffer.alloc(10)); // seq1
    broker.publish(Buffer.alloc(10)); // seq2
    broker.publish(Buffer.alloc(10)); // seq3

    broker.receive('t'); // 领取 seq1
    assert.throws(() => broker.skipThrough('t', 3), /先 ack/);

    broker.ack('t', 1);
    const { skipped, gaps } = broker.skipThrough('t', 3);
    assert.deepEqual(skipped, [2, 3]);
    assert.deepEqual(gaps, [{ from: 2, to: 3 }]);
    assert.equal(broker.getStats().subscriptions.t.pendingCount, 0);
  });

  test('可靠订阅不允许跳过', () => {
    const broker = makeBroker();
    broker.subscribe('r');
    broker.publish(Buffer.alloc(1));
    assert.throws(() => broker.skipThrough('r', 1), /可靠订阅/);
  });

  test('已领取字节占满配额时，新消息被直接跳过并并入缺口，不阻塞其他订阅', () => {
    const broker = makeBroker({ sharedQuotaBytes: 100 });
    broker.subscribe('t', { kind: SubscriptionKind.TEMPORARY, quotaBytes: 10 });
    broker.subscribe('r', { kind: SubscriptionKind.RELIABLE, quotaBytes: 100 });
    broker.publish(Buffer.alloc(10)); // seq1
    broker.receive('t'); // t 领取 10 字节且不 ack，等待队列已空

    const r2 = broker.publish(Buffer.alloc(10)); // seq2
    assert.deepEqual(r2.skippedFor, ['t']);
    assert.deepEqual(r2.deliveredTo, ['r']);
    assert.deepEqual(broker.getStats().subscriptions.t.gaps, [{ from: 2, to: 2 }]);

    // seq3：连跳 seq2（已在缺口）后新消息仍放不下 -> 再记缺口，合并为 2..3
    const r3 = broker.publish(Buffer.alloc(10));
    assert.deepEqual(r3.skippedFor, ['t']);
    assert.deepEqual(broker.getStats().subscriptions.t.gaps, [{ from: 2, to: 3 }]);
  });

  test('临时订阅跳过释放的引用让共享配额判断通过，但其他订阅的引用仍算数', () => {
    const broker = makeBroker({ sharedQuotaBytes: 20 });
    broker.subscribe('t', { kind: SubscriptionKind.TEMPORARY, quotaBytes: 10 });
    broker.subscribe('r', { kind: SubscriptionKind.RELIABLE, quotaBytes: 100 });
    broker.publish(Buffer.alloc(10)); // seq1，两个订阅各持引用，live=10

    // seq2（10 字节）：t 的自身配额只有 10，必须按顺序跳过 seq1；
    // 但 r 仍钉住 seq1，所以 seq1 只是变成可回收垃圾而没有被删除——
    // 提交后 seq1 垃圾 10 + 新正文 10 = 20，恰好等于共享配额，可接收。
    const ok = broker.publish(Buffer.alloc(10)); // seq2
    assert.equal(ok.sequence, 2);
    assert.deepEqual(broker.getStats().subscriptions.t.gaps, [{ from: 1, to: 1 }]);
    // t 释放了 seq1 引用，但 r 仍持有 seq1；r 同时持有 seq2，故 seq1 仍被钉住
    assert.equal(broker.estimateCleanup().reclaimableBytes, 0);
    assert.equal(broker.estimateCleanup().liveBytes, 20);

    // seq3：r 钉住 seq1/seq2（live=20），加新正文 10 -> 30 > 20，共享配额拒绝
    assert.throws(() => broker.publish(Buffer.alloc(10)), (err) => {
      assert.equal(err.reason, 'shared-quota');
      assert.equal(err.snapshot.shared.liveBytes, 20);
      assert.equal(err.snapshot.shared.reclaimableBytes, 0);
      return true;
    });

    // r 结清 seq1 并 cleanup：被 r 钉住的垃圾真正删除，腾出 10 字节后重试成功
    broker.receive('r');
    broker.ack('r', 1);
    broker.cleanup();
    const retry = broker.publish(Buffer.alloc(10)); // seq3
    assert.equal(retry.sequence, 3);
  });
});

describe('慢订阅识别与重试快照', () => {
  test('用可控时钟识别最老积压消息年龄最大的慢订阅', () => {
    const clock = new FakeClock(0);
    const broker = new Broker({ clock, slowThresholdMs: 500 });
    broker.subscribe('fast', { quotaBytes: 1000 });
    broker.subscribe('slow', { quotaBytes: 1000 });

    clock.set(0);
    broker.publish(Buffer.alloc(10)); // seq1 入队
    clock.tick(100);
    broker.receive('fast');
    broker.ack('fast', 1); // fast 很快结清

    clock.tick(500); // slow 持有 seq1 已 600ms
    const report = broker.getBacklogReport();
    assert.equal(report.slowSubscriptions.length, 1);
    assert.equal(report.slowSubscriptions[0].subscriptionId, 'slow');
    assert.equal(report.slowSubscriptions[0].oldestSequence, 1);
    assert.equal(report.slowSubscriptions[0].oldestAgeMs, 600);
    // 按积压排序的报告中 slow 排在前
    assert.equal(report.subscriptions[0].subscriptionId, 'slow');
  });

  test('容量拒绝的快照反映判断时刻状态，重试时基于提交前积压重新判断', () => {
    const broker = makeBroker();
    broker.subscribe('r1', { quotaBytes: 20 });
    broker.subscribe('r2', { quotaBytes: 20 });
    broker.publish(Buffer.alloc(15)); // 两条订阅各积压 15

    let captured;
    try {
      broker.publish(Buffer.alloc(10));
      assert.fail('应当抛出容量不足');
    } catch (err) {
      captured = err;
    }
    assert.equal(captured.retryable, true);
    assert.equal(captured.snapshot.subscriptions.r1.outstandingBytes, 15);
    assert.equal(captured.snapshot.subscriptions.r2.outstandingBytes, 15);
    // 首次失败后状态未变：再次尝试仍被拒绝
    assert.throws(() => broker.publish(Buffer.alloc(10)), CapacityExceededError);

    // 只结清 r1 还不够：r2 仍超配额，拒绝原因指向 r2
    broker.receive('r1');
    broker.ack('r1', 1);
    assert.throws(
      () => broker.publish(Buffer.alloc(10)),
      (err) => err.reason === 'subscription-quota' && err.subscriptionId === 'r2',
    );

    broker.receive('r2');
    broker.ack('r2', 1);
    const result = broker.publish(Buffer.alloc(10)); // 重试成功
    assert.equal(result.sequence, 2);
  });

  test('投递保持发布顺序，新订阅收不到注册前的消息', () => {
    const broker = makeBroker();
    broker.subscribe('old');
    broker.publish(Buffer.alloc(1)); // seq1
    broker.subscribe('new');
    broker.publish(Buffer.alloc(1)); // seq2
    broker.publish(Buffer.alloc(1)); // seq3

    assert.deepEqual(broker.receive('old', 10).map((d) => d.sequence), [1, 2, 3]);
    assert.deepEqual(broker.receive('new', 10).map((d) => d.sequence), [2, 3]);
  });

  test('注销订阅会释放其持有的全部引用', () => {
    const broker = makeBroker({ sharedQuotaBytes: 10 });
    broker.subscribe('a');
    broker.subscribe('b');
    broker.publish(Buffer.alloc(8));
    broker.unsubscribe('a'); // b 仍钉住
    assert.equal(broker.estimateCleanup().reclaimableBytes, 0);
    broker.unsubscribe('b');
    assert.equal(broker.estimateCleanup().reclaimableBytes, 8);
    assert.deepEqual(broker.listSubscriptionIds(), []);
  });
});
