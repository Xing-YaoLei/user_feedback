# quota-broker

带配额的进程内发布/订阅投递模块（纯 Node.js，零依赖，ESM）。

## 解决的问题

- **共享消息正文**：一次发布的正文在 Broker 内只存一份，各订阅只持有引用（同一份 `Buffer`/字符串），广播 N 个订阅不会复制 N 份正文。
- **两级配额准入**：
  - *单订阅级*：按每条订阅**尚未结清的字节数**（等待领取 `waiting` + 已领取未确认 `claimed`）决定是否接收发布；
  - *共享正文级*：按共享存储的**总字节数**决定是否接收，评估清理空间时会检查所有订阅“已领取或仍在等待”的引用——只有引用归零的正文才是可回收空间。
- **临时订阅跳过与缺口**：临时订阅超配额时按发布顺序跳过最老的等待消息，并把跳过的序号合并成缺口范围（闭区间 `{from, to}`）；已领取的消息必须先 `ack`，不能跳。
- **可靠订阅整体拒绝**：可靠订阅超配额时本次发布**整体**返回 `CapacityExceededError`，不写入任何状态、不占序号。
- **可重试的容量拒绝**：错误带 `retryable: true` 和判断时刻的容量快照。调用方 `ack`/`skip`/`cleanup` 腾出空间后用同一载荷重试，Broker 按**重试时刻**的真实积压重新判断（失败发布不做任何预留）。
- **慢订阅定位**：结合可注入时钟，报告每条订阅最老积压消息的年龄，直接看出是谁拖住了积压。

## 目录结构

```
src/
  errors.js       CapacityExceededError（可重试容量错误 + 判断快照）
  clock.js        Clock / SystemClock / FakeClock（可控时钟）
  store.js        MessageStore：共享正文、引用计数、可回收评估、cleanup
  subscription.js 订阅状态机：waiting/claimed、ack、跳过与缺口合并
  broker.js       Broker：两级配额准入、原子预判-提交、重试判断、积压报告
  index.js        模块入口
test/broker.test.js   node:test + node:assert 的 20 个真实断言用例
examples/smoke.js     端到端冒烟示例
```

## 快速开始

```js
import { Broker, FakeClock, SubscriptionKind, CapacityExceededError } from './src/index.js';

const broker = new Broker({
  sharedQuotaBytes: 1024,            // 共享正文总字节配额
  slowThresholdMs: 500,              // 最老积压超过 500ms 视为慢订阅
  clock: new FakeClock(0),           // 生产环境省略即使用系统时钟
});

// 可靠订阅：积压超 256 字节会整体拒绝发布
broker.subscribe('orders', { kind: SubscriptionKind.RELIABLE, quotaBytes: 256 });
// 临时订阅：超 128 字节自动跳过旧消息，产生缺口范围
broker.subscribe('metrics', { kind: SubscriptionKind.TEMPORARY, quotaBytes: 128 });

const result = broker.publish(Buffer.from('...'));
// result: { sequence, bytes, deliveredTo, skippedFor, gapsBySubscription }

// 消费方按序领取并确认
const [msg] = broker.receive('orders');        // msg.body 是共享正文引用
broker.ack('orders', msg.sequence);             // 结清并释放一份引用

// 临时订阅也可显式跳过旧消息（已领取的需先 ack）
broker.skipThrough('metrics', 10);              // -> { skipped, gaps }

// 容量不足：可重试
try {
  broker.publish(bigBody);
} catch (err) {
  if (err instanceof CapacityExceededError) {
    // err.reason: 'subscription-quota' | 'shared-quota'
    // err.snapshot: 判断时刻的共享存储与各订阅积压快照
    broker.cleanup();        // 回收引用已归零的正文
    broker.publish(bigBody); // 重试：按当前积压重新判断
  }
}

broker.estimateCleanup(); // 不执行清理，返回可回收字节与仍被钉住的正文清单
broker.getBacklogReport(); // 各订阅积压排序 + 慢订阅列表
```

运行示例与测试：

```bash
node examples/smoke.js
npm test            # node --test test/，断言失败时非零退出
```

## 语义约定

| 主题 | 约定 |
| --- | --- |
| 字节计算 | 字符串按 UTF-8 字节（`Buffer.byteLength`），`Buffer` 按实际长度 |
| 消息标识 | Broker 内单调递增的发布序号 `sequence`；失败发布不自增、不占号 |
| 引用计数 | 订阅入队挂引用，`ack`/跳过/注销释放引用；引用归零的正文转为“可回收垃圾”，`cleanup` 才真正删除 |
| 共享配额判断 | 按提交后总占用（钉住字节 + 可回收垃圾 + 新正文）判断；垃圾可被新发布覆盖，必要时先 `cleanup` 再重试 |
| 临时订阅自动跳过 | 只跳 `waiting` 条目，从最老开始贪心跳过；若已领取字节本身已占满配额，则新消息直接记入缺口、不阻塞其他订阅 |
| 可靠订阅 | 不允许跳过；任一可靠订阅超限，整次发布在写入前失败（无副作用回滚） |
| 新订阅 | 只接收注册之后发布的消息 |
| 时钟 | 所有入队时间戳来自注入的 `Clock`，测试用 `FakeClock` 确定性推进 |

## API 一览

- `new Broker({ sharedQuotaBytes?, clock?, slowThresholdMs? })`
- `subscribe(id, { kind?, quotaBytes? })` / `unsubscribe(id)` / `listSubscriptionIds()`
- `publish(body) -> { sequence, bytes, deliveredTo, skippedFor, gapsBySubscription }`
- `receive(subscriptionId, maxMessages?) -> Delivery[]`（含 `sequence`、`bytes`、`body`、`enqueuedAt`、`claimedAt`）
- `ack(subscriptionId, sequence)`
- `skipThrough(subscriptionId, throughSequence) -> { skipped, gaps }`（仅临时订阅）
- `estimateCleanup() -> { reclaimableBytes, liveBytes, totalBytes, pinnedBodies }`
- `cleanup() -> { freedBytes, freedSequences }`
- `getBacklogReport()` / `getStats()`
