# correction-queue

一个零依赖的内存消息队列模块：一条消息发布后 fan-out 给多个订阅；发送方可以在**任一订阅第一次成功领取之前**提交更正；第一次领取之后消息内容对所有订阅冻结；更正的请求标识保证回执丢失后可以重试并拿到**原结果**。

## 安装 / 使用

工作区内直接通过 ESM 导入：

```js
import { createQueue, createManualClock } from './src/index.js';

const clock = createManualClock(Date.UTC(2026, 0, 1));
const queue = createQueue({ now: clock.now });
```

要求 Node.js ≥ 20（本工作区使用 Node.js 26）。`npm test` 使用 Node 内置 `node:test`，失败时以非零状态退出。

## 核心概念

| 概念 | 说明 |
| --- | --- |
| `publish(content)` | 发布消息，返回**发布收据**（`receiptId` / `messageId` / `position` / `version` / `sequence` / `at`）。 |
| `position` | 投递顺位。更正**永远不会**改变它，消费者取件的相对顺序保持不变。 |
| `version` | 内容版本。发布为 `1`，每次成功更正 +1。 |
| `sequence` | 队列内单调递增的事件序。`at` 来自可注入时钟，可能相同；`sequence` 永远是严格全序，用 `compareReceipts(a, b)` 比较。 |
| `requestId` | 更正请求标识，幂等键。同一标识 + 同一参数的重复提交返回第一次存储的原始结果。 |
| 冻结 | 任一订阅第一次**成功领取**（`claim` 返回非 `null`）时，消息内容对所有订阅冻结；之后的重投、其他订阅的首次领取都使用这份冻结内容。冻结发生在**领取**时而不是 `ack` 时：消费者一旦拿到正文，发送方就不应再改它。 |

## 典型流程

```js
const queue = createQueue({ now: clock.now, idFactory: (kind) => `${kind}-${++n}` });

queue.subscribe('billing');
queue.subscribe('audit');

// 1. 发布，保存收据
const receipt = queue.publish({ subject: 'invoice-42', body: 'Total: 100.00 EUR' });

// 2. 在任何人领取之前更正：沿用原 position，返回新 version
const correction = queue.correct({
  publishReceipt: receipt,     // 发布收据（对象或 receiptId 字符串）
  expectedVersion: 1,          // 预期内容版本
  requestId: 'correct-invoice-42',
  content: { subject: 'invoice-42', body: 'Total: 100.00 EUR (VAT included)' },
});
// correction.ok === true, correction.version === 2, correction.position === receipt.position

// 3. 第一次领取 → 内容冻结（对所有订阅）
const claimed = queue.claim('billing');
// claimed.version === 2, claimed.content 是更正后的正文, claimed.firstClaim === true

// 4. 其他订阅、以及重投，拿到的都是同一份冻结正文
const audit = queue.claim('audit');           // version 2，同一正文
queue.nack(audit);
const retried = queue.claim('audit');         // version 2，同一正文

// 5. 冻结后的更正被拒绝，回执说明原因与冻结点
const late = queue.correct({
  publishReceipt: receipt,
  expectedVersion: 2,
  requestId: 'too-late',
  content: { subject: 'invoice-42', body: 'Total: 90.00 EUR' },
});
// late.ok === false, late.code === 'CONTENT_FROZEN',
// late.frozenAtSequence / frozenBySubscriptionId / frozenByClaimId 等

// 6. 更正回执丢失？用同一 requestId + 同一参数再提交，即使消息已被领走
const replay = queue.correct({
  publishReceipt: receipt,
  expectedVersion: 1,
  requestId: 'correct-invoice-42',
  content: { subject: 'invoice-42', body: 'Total: 100.00 EUR (VAT included)' },
});
// replay 与第 2 步的 correction 完全一致（含 sequence / at / version / position）
```

可运行示例：`npm run example`（`examples/basic.js`，使用可控时钟输出完整流程）。

## API

### `createQueue(options?)` → queue

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `now` | `Date.now` | 时钟函数，返回 `Date`、ISO 字符串或毫秒数。用于确定性测试。 |
| `idFactory(kind)` | `${kind}_${randomUUID()}` | 生成 `message` / `publish` / `claim` id，须每次返回唯一值。 |

返回对象是冻结的，所有方法可以解构后单独调用。别名 `createMessageQueue` 指向同一实现。

### `queue.subscribe(subscriptionId)`

注册订阅，之后发布的消息都会 fan-out 给它。重复调用幂等（`alreadySubscribed: true`）。**订阅只影响发布之后的投递**；晚注册的订阅不会收到更早的消息。

### `queue.publish(content, options?)`

发布给当前所有订阅，返回发布收据。`options.metadata` 可选（仅存于内部，不会出现在领取结果中）。内容在写入时深拷贝，外部再修改不影响队列。

返回字段：`ok`、`receiptId`、`messageId`、`version`、`position`、`sequence`、`at`、`subscriptions`（每个订阅及其 `position`）、`metadata`（若提供）。

### `queue.correct({ publishReceipt, expectedVersion, requestId, content })`

在任一订阅第一次成功领取之前提交更正。`publishReceipt` 可以是 `publish()` 返回的对象，也可以是收据 id 字符串。内容必须是可结构化克隆的值（对象、数组、原始值、`null` 均可）。

成功回执：

```js
{
  ok: true,
  requestId, receiptId,       // receiptId 为发布收据 id（同一消息）
  messageId,
  previousVersion, version,   // version = previousVersion + 1
  content,                    // 更正后的正文（副本）
  position,                   // 与发布时相同
  sequence, at                // 本次更正的事件序与时间戳
}
```

失败回执（`ok: false` + `code`，可重放；不抛异常）：

| `code` | 含义 |
| --- | --- |
| `CONTENT_FROZEN` | 已有订阅领走消息，内容已冻结。回执含 `frozenVersion`、`frozenAtSequence`、`frozenAt`、`frozenBySubscriptionId`、`frozenByClaimId`。 |
| `VERSION_MISMATCH` | `expectedVersion` 与当前版本不符；含 `currentVersion`。 |
| `PUBLISH_RECEIPT_UNKNOWN` | 没有这个发布收据。 |
| `PUBLISH_RECEIPT_MISMATCH` | 收据对象里的 `messageId` 与实际消息不符。 |
| `IDEMPOTENCY_KEY_REUSED` | `requestId` 已被用于参数不同的更正。 |

幂等规则：同一 `requestId` + 完全相同的参数（收据 id、`expectedVersion`、`content`）→ 返回**原存储结果**，不产生新事件、不重复应用，**即使消息早已被领取冻结甚至消费完毕**。该行为在冻结检查之前解析，因此回执丢失后的重试永远安全。若同一 `requestId` 携带不同参数，返回 `IDEMPOTENCY_KEY_REUSED`，且不会影响原结果；之后用原参数重试仍能拿回原结果。

为方便调用方，`correct()` 也接受这些字段别名：`receipt`/`publishedReceipt`（发布收据）、`expectedContentVersion`（预期版本）、`correctionId`/`requestKey`（请求标识）、`newContent`/`body`/`payload`（正文）。`publishReceipt` 可直接传 `publish()` 返回的对象，也可只传 `receiptId` 字符串。

### `queue.claim(subscriptionId | { subscriptionId, autoAck? }, options?)`

领取该订阅下最早一条未 ack 的投递。没有可领投递时返回 `null`。未注册的订阅抛 `QueueInputError`（`UNKNOWN_SUBSCRIPTION`）。

- 投递语义为 at-least-once：不 ack 再次 `claim` 得到同一条消息的**重投**，正文始终是冻结内容，`redelivery: true`。
- 第一次成功领取（任意订阅）冻结内容；`firstClaim` 标明是否由本次调用触发冻结。
- `{ autoAck: true }` 在领取的同时 ack。

回执字段：`ok`、`claimId`、`subscriptionId`、`messageId`、`content`、`version`、`position`、`attempt`、`redelivery`、`firstClaim`、`acked`、`frozenAtSequence`、`sequence`、`at`。

### `queue.ack(claim | claimId)` / `queue.nack(claim | claimId)`

`ack` 结束投递、订阅前进到下一条。`nack` 让该投递在原 `position` 重新变为待领取（适合处理失败的消费）。过期/重复的 ack/nack 返回 `ok: false` 与 `CLAIM_NOT_ACTIVE`；未知 id 返回 `CLAIM_NOT_FOUND`。

### `queue.getCorrection(requestId)` → 存储的回执或 `null`

不重新提交，直接读取某次更正的原结果（包括失败结果）。

### `queue.inspectMessage(messageId)` → 视图或 `null`

只读诊断：`position`、`version`、`frozen`、`frozenVersion`、`frozenAtSequence`、`frozenBySubscriptionId`、`frozenByClaimId`、`claimCount`、`correctionCount`、`content` 等。

### `queue.subscribe` / `unsubscribe` / `subscriptions()`

订阅生命周期管理，`subscriptions()` 返回当前 ID 列表。

### 工具

- `createManualClock(ms)`：`{ now, peek, advance(ms?), set(ms) }`，可控时钟。
- `compareReceipts(a, b)`：按 `sequence` 比较两个回执（负数 = 先发生；0 = 同一事件）。**当更正与首次领取“同时到达”**（注入时钟给出相同 `at`）时，`sequence` 与 `compareReceipts` 决定先后，消费者拿到的正文与该顺序一致：更正在前 → 消费者拿到新正文；首次领取在前 → 更正以 `CONTENT_FROZEN` 失败，消费者拿到旧正文。
- `ERROR_CODES`、`QueueInputError`：错误码常量与输入错误类型。

## 输入与错误约定

- **输入形状不合法**（缺字段、空字符串、非正整数版本、不可克隆内容、未知订阅）→ 抛 `QueueInputError`（`code: 'INVALID_INPUT'` 或 `'UNKNOWN_SUBSCRIPTION'`）。这类错误不会改变队列状态。
- **领域/状态冲突**（冻结、版本不符、收据未知、幂等键冲突、过期 claim）→ 返回 `ok: false` 的结构化回执，便于发送方重试与对账。
- 所有进出的内容与回执均深拷贝，调用方修改返回值不会影响队列内部。

## 测试

```shell
npm test        # node --test，28 个用例
npm run example # 完整场景演示
```

测试覆盖：发布/扇出、更正保留顺位与版本递增、连续更正、首次领取冻结全订阅、重投使用冻结正文、更正/领取两种 “同时到达” 顺序、可控时钟的确定性、回执丢失后的幂等重放（含被消费后）、幂等键冲突、版本冲突、未知/不匹配收据、ack/nack/autoAck、深拷贝、输入校验与 ID 冲突。

## 说明与边界

- 纯内存实现，进程退出即丢失；没有持久化、跨进程或网络协议。
- 消息与更正结果保留到队列对象生命周期结束，这是“回执丢失后可取回原结果”的前提。
- 更正是**整条内容替换**，不提供字段级 patch。
