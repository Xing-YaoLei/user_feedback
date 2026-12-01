/**
 * 端到端冒烟示例（非测试）：
 *   node examples/smoke.js
 * 演示共享正文、慢订阅识别、临时订阅缺口、可重试的容量拒绝与 cleanup。
 */
import { Broker, FakeClock, SubscriptionKind, CapacityExceededError } from '../src/index.js';

const clock = new FakeClock(0);
const broker = new Broker({
  sharedQuotaBytes: 40,
  slowThresholdMs: 500,
  clock,
});

// 一条可靠订阅 + 一条临时订阅
broker.subscribe('reliable', { kind: SubscriptionKind.RELIABLE, quotaBytes: 30 });
broker.subscribe('temp', { kind: SubscriptionKind.TEMPORARY, quotaBytes: 15 });

// 发布两条 15 字节消息；一份正文只存一次，两个订阅共享
broker.publish(Buffer.alloc(15, 1)); // seq1
clock.tick(600); // reliable 迟迟不 ack，模拟慢订阅
broker.publish(Buffer.alloc(15, 2)); // seq2；temp 配额 15，自动跳过 seq1

console.log('temp 缺口:', broker.getStats().subscriptions.temp.gaps); // [{from:1,to:1}]

// 可靠订阅积压 30 > 25 -> 整体容量不足，可重试
try {
  broker.publish(Buffer.alloc(15, 3));
} catch (err) {
  if (err instanceof CapacityExceededError) {
    console.log(`发布被拒绝（retryable=${err.retryable}，原因=${err.reason}，订阅=${err.subscriptionId}）`);
  }
}

// 慢订阅报告：谁的最老积压消息年龄最大
const report = broker.getBacklogReport();
console.log(
  '慢订阅:',
  report.slowSubscriptions.map(
    (s) => `${s.subscriptionId}(最老消息 seq=${s.oldestSequence}, 年龄=${s.oldestAgeMs}ms)`,
  ),
);

// ack 腾出空间后，用同一个载荷重试，Broker 按当前积压重新判断
const [d1] = broker.receive('reliable');
broker.ack('reliable', d1.sequence);
// seq1 的两个引用（reliable 已 ack、temp 已跳过）都已归零，cleanup 真正删除正文
console.log('cleanup 结果:', broker.cleanup());
const retried = broker.publish(Buffer.alloc(15, 3));
console.log('重试发布成功，序号:', retried.sequence, '投递至:', retried.deliveredTo);

// 最终评估：仍被订阅钉住的正文不可回收
console.log('可回收字节:', broker.estimateCleanup().reclaimableBytes);
