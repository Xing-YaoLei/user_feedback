# feedback-message-broker · CODE-211

一个**零运行时依赖、纯内存**的 Node.js 发布/订阅消息代理模块。它的核心能力是：

> 清理某个订阅的积压时，生产者仍可继续发布，消费者也可能在清理期间才上报一条已领取消息失败。清理范围按代理**受理该清理操作那一刻的发布序号**截定，**只覆盖指定订阅**；已领取的消息可以正常确认，若该次领取失败或租约到期且消息落在清理范围内，则直接结清该订阅的待办。清理可分步推进，期间照常领取切点之后的新消息；同一清理请求重复提交返回原来的切点与结果；其他订阅仍能收到被清理的消息。

- 语言：JavaScript (ESM)，Node.js `>= 20`（在 **Node v26.8.1 / npm 11.19.0 / macOS Darwin 25.6** 上验证）
- 测试：Node 内置测试框架 `node:test` + `node:assert/strict`，共 **43 个真实断言用例**，`npm test` 失败时以非零码退出
- 时钟：所有时间经可注入的 `now()` / `ManualClock` 适配，租约到期场景无需真实等待

## 快速开始

```js
import { MessageBroker, ManualClock } from './src/index.js';

// 生产环境默认使用 Date.now；测试/演示传入 ManualClock 的箭头函数
const clock = new ManualClock(0);
const broker = new MessageBroker({ now: clock.now, defaultLeaseMs: 30_000 });

// 两个订阅订阅同一个主题
const cleaner = broker.subscribe('orders', { subscriptionId: 'cleaner' });
const peer    = broker.subscribe('orders', { subscriptionId: 'peer' });

// 生产者发布，每条消息在主题内获得单调递增的发布序号 seq（从 1 开始）
broker.publish('orders', { orderId: 1 });
broker.publish('orders', { orderId: 2 });
broker.publish('orders', { orderId: 3 });

// 给调用方的清理入口：requestId 是幂等键，batchSize 控制单步清理量
const receipt = broker.clearBacklog('cleaner', {
  requestId: 'clear-orders-001', // 重试时传同一个 id
  batchSize: 100,
});
console.log(receipt.cutoff);    // 3 —— 受理时刻主题的发布序号
console.log(receipt.status);    // 'completed'（无在途领取时一次完成）

// 清理之后生产者继续发布的消息不受影响
broker.publish('orders', { orderId: 4 });
const claim = broker.claim('cleaner');   // -> seq 4
broker.ack(claim.claimId);

// 另一个订阅不受影响，仍能收到 seq 1..3（以及之后的消息）
for (let i = 0; i < 3; i++) {
  const c = broker.claim('peer');
  broker.ack(c.claimId);
}
```

完整叙事示例见 [`examples/usage.mjs`](./examples/usage.mjs)，运行：

```bash
npm run demo
```

## 运行测试

```bash
npm test          # 等价于 node --test test/*.test.js，全部通过时退出码 0
```

测试文件：

| 文件 | 覆盖内容 |
| --- | --- |
| `test/broker.test.js` | 发布序号、扇出、订阅、FIFO 领取、ack/nack 重排队、租约边界与惰性回收、`ManualClock`、错误类型、事件 |
| `test/clear-backlog.test.js` | 题面每一条要求的场景化断言（见下表） |
| `test/helpers.js` | 可控时钟与批量发布辅助 |

失败时 `node --test` 以退出码 `1` 结束（已用一次性失败用例验证过该行为），因此可直接接入 CI。

### 题面要求 → 测试映射

| 题面要求 | 对应用例（`test/clear-backlog.test.js`） |
| --- | --- |
| 清理范围按受理时的发布序号截定 | `cutoff is the publish sequence at acceptance; later publishes are preserved`、`cutoff is captured even if the request is replayed after more publishes` |
| 只覆盖指定订阅 | `clearing one subscription leaves another subscription fully intact`、`a clear request for one subscription never touches a same-named topic elsewhere` |
| 已领取消息可正常确认 | `a claimed in-scope message can be acked normally while clearing is active` |
| 领取失败且落在范围内 → 直接结清 | `nack of a claimed in-scope message during clearing settles it directly as cleared` |
| 到期且落在范围内 → 直接结清 | `expiry of an in-scope claimed message during clearing settles it as cleared`、`lazy expiry during a later claim also clears ...`；对照 `control: lease expiry WITHOUT a clear requeues` |
| 分步推进，期间领取切点之后的新消息 | `clearing advances in batches and reports progress each step`、`claims interleave with steps; post-cutoff messages remain claimable`、`drainClear runs all pending batches to completion` |
| 重复提交同一请求返回原切点和结果 | `repeating the same requestId returns the original cutoff and result`、`replay after completion returns the final result with the original cutoff`、`reusing a requestId for a different subscription is a conflict error` |
| 其他订阅仍能收到被清理的消息 | `clearing one subscription leaves another subscription fully intact`、端到端叙事用例中的 `peer` 循环 |
| 全部情形串联 | `producer keeps publishing, consumer fails/expires held messages, retry is idempotent, peer subscription is unaffected` |

## 核心模型

### 主题与发布序号

- 每个主题维护自己的单调计数器 `nextSeq`；每次 `publish()` 同步分配 `seq = ++nextSeq`（从 1 开始）。
- 清理受理时读取的 `cutoff = topic.nextSeq` 就是“代理受理该操作时的发布序号”。Node 单线程且 `publish()` 同步，因此切点快照与发布之间不存在竞态。
- 序号是清理范围的唯一坐标：某订阅的某条消息 `seq <= cutoff` 即在本次清理范围内；`seq > cutoff` 的新消息永远不会被该请求删除。

### 订阅与条目状态机

每个订阅拥有独立的条目集合与 FIFO 待取队列（按 `seq` 升序）。每条消息在每个订阅上各有一个条目：

```
pending ──claim()──▶ claimed ──ack()──────────────▶ acked（正常确认）
   ▲                   │
   │                   ├── nack() 且不在清理范围 ──▶ pending（重排队，可再次领取）
   │                   ├── 租约到期 且不在清理范围 ─▶ pending（重排队）
   │                   │
   └───────────────────┘
                       ├── nack() 且 seq <= 某清理切点 ─▶ cleared（直接结清，不再投递）
                       └── 租约到期 且 seq <= 某清理切点 ─▶ cleared（直接结清）

pending ──clear 步骤扫到且 seq <= cutoff、本批未满──▶ cleared（积压被清理）
```

- `claim()` 采用租约（lease）：返回 `claimId` 与 `leaseExpiresAt`；租约内 `ack` 必定正常生效。
- 租约到期由 `reapExpired()` 显式回收，也会在 `claim()` 与清理步骤中惰性回收；时间判断使用注入时钟，`now >= leaseExpiresAt` 即到期（边界可测）。

### 清理操作（ClearOperation）

- 首次 `clearBacklog(subscriptionId, { requestId, batchSize })`：校验订阅 → 以当前主题序号创建不可变 `cutoff` 的操作 → 立即执行**第一个清理批次**（最多扫 `batchSize` 条仍在 pending 且在范围内的条目）→ 返回回执。
- `advanceClear(requestId, { batchSize? })`：推进一个批次（每步先回收过期租约，再按序清扫）。
- `drainClear(requestId, { batchSize? })`：循环推进直到范围内已无 `pending` 条目；若仍有在途 `claimed` 条目，操作保持 `active`，等它们 ack/nack/到期后自动转为 `completed`。
- 同一 `requestId` 再次提交：**纯幂等回放**，返回原操作的当前回执——同一个 `cutoff`、同一个 `steps`/计数，不会再跑一个批次，也不会因为期间有新发布而移动切点。同一 `requestId` 用于不同订阅会抛 `ClearRequestConflictError`。
- 一个订阅可以有多个不同 `requestId` 的清理请求（切点随发布单调推进）；一条在途消息失败/到期时，所有覆盖其序号的清理请求都会记账。

### 回执（ClearReceipt）字段

```js
{
  requestId: 'clear-orders-001',
  subscriptionId: 'cleaner',
  topic: 'orders',
  cutoff: 5,                 // 受理时刻的发布序号，永不变更
  status: 'active',           // 'active' | 'completed'（remaining === 0 时完成）
  createdAt: 0,
  completedAt: null,
  batchSize: 100,
  steps: 1,
  progress: {
    sweptPending: 3,         // 清理步骤从 pending 队列扫掉的条目数
    ackedClaimed: 1,         // 范围内已领取消息被正常 ack 的数量
    clearedOnFailure: 1,    // 范围内领取被 nack -> 直接结清的数量
    clearedOnExpiry: 0,      // 范围内领取租约到期 -> 直接结清的数量
    clearedTotal: 4,         // sweptPending + clearedOnFailure + clearedOnExpiry
    scopedTotal: 5,          // 该订阅 seq <= cutoff 的全部条目（含清理前已 ack）
    scopedPending: 0,        // 范围内仍在排队
    scopedClaimed: 1,        // 范围内仍被消费者持有的租约
    scopedAcked: 1,          // 范围内终态 acked 的条目
    scopedCleared: 4,        // 范围内终态 cleared 的条目
    remaining: 1,            // scopedPending + scopedClaimed
  },
}
```

不变量：`status === 'completed'` 当且仅当 `progress.remaining === 0`；完成时 `scopedTotal === scopedAcked + scopedCleared`。

## API 参考

入口：`import { MessageBroker, createBroker, ManualClock, EntryState, ClearStatus, ... } from './src/index.js'`（也支持 `import MessageBroker from './src/index.js'` 默认导出）。

### `new MessageBroker(options?)`

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `now` | `() => Date.now()` | 返回毫秒时间戳的时钟函数；测试传 `ManualClock#now` |
| `defaultLeaseMs` | `30000` | `claim()` 未指定 `leaseMs` 时的租约时长（正数） |
| `defaultBatchSize` | `100` | 清理单步默认批次大小（正整数） |

`MessageBroker` 继承自 `EventEmitter`，事件见文末。

### 发布与订阅

- `publish(topic, payload?, options?)` → `{ messageId, topic, seq, payload, publishedAt }`。主题不存在会自动创建；同步扇出给当前所有已存在的同主题订阅。
- `subscribe(topic, options?)` → `{ subscriptionId, topic, createdAt }`。`options.subscriptionId` 可指定稳定 id（重复则抛 `SubscriptionExistsError`）；订阅只收到创建之后发布的消息。
- `listTopics()` / `listSubscriptions()`：概要列表。
- `getSubscription(subscriptionId)` → `{ subscriptionId, topic, createdAt, counts:{pending,claimed,acked,cleared}, pendingSeqs:[...], activeClaims:[{claimId,seq,messageId,claimedAt,leaseMs,leaseExpiresAt}] }`。

### 消费

- `claim(subscriptionId, options?)` → 领取快照 `{ claimId, subscriptionId, topic, messageId, seq, payload, claimedAt, leaseMs, leaseExpiresAt }` 或 `null`。
  - `options.leaseMs`：本次租约毫秒数；`options.claimId`：自定义令牌（冲突抛错）。
  - 领取前惰性回收过期租约；先校验全部参数再改动队列，非法参数不会丢消息。
- `ack(claimId)` → `{ ok:true, outcome:'acked', seq, ... }`；令牌未知抛 `ClaimNotFoundError`。若调用时租约已过，则走到期结清路径，返回 `{ ok:false, outcome:'cleared'|'requeued', reason:'lease_expired' }`。
- `nack(claimId, options?)` →
  - 范围内：`{ ok:true, outcome:'cleared', reason:'claim_failed', requestId, cutoff, clearStatus, ... }`；
  - 范围外：`{ ok:true, outcome:'requeued', reason:'claim_failed', ... }`，消息按序号重新插入 FIFO 队首附近，可再次领取；
  - 租约已过的迟到上报按到期路径处理。
- `reapExpired(options?)` → `{ reaped, requeued, cleared, now }`，扫描全部订阅的活跃租约。

### 清理

- `clearBacklog(subscriptionId, options?)`：清理入口 + 幂等提交。`options.requestId`（省略则生成；但只有调用方持有稳定 id 才能做幂等重试）、`options.batchSize`。返回 `ClearReceipt`。
- `advanceClear(requestId, options?)`：推进一个批次；已完成的请求直接返回最终回执。未知 id 抛 `ClearRequestNotFoundError`。
- `drainClear(requestId, options?)`：把所有 pending 批次跑完（在途租约不阻塞 pending 清扫）。
- `getClearRequest(requestId)`：只读回执，不存在返回 `null`。

### `ManualClock`（`src/clock.js`）

```js
const clock = new ManualClock(0);
clock.now();      // 0，箭头函数，可直接传 now: clock.now
clock.advance(1000); // 推进 1000ms，返回新值
clock.set(5000);  // 绝对设置
```

### 错误类型（均带稳定 `code`）

`BrokerError`（基类）、`SubscriptionNotFoundError`、`SubscriptionExistsError`、`ClearRequestNotFoundError`、`ClearRequestConflictError`、`ClaimNotFoundError`、`InvalidOptionError`、`InvalidTopicError`。

### 事件（`EventEmitter`）

`publish`、`subscribe`、`claim`、`ack`（含 `ok:false` 的迟到确认）、`nack`、`expire`（payload 含 `outcome: 'cleared' | 'requeued'` 与可选 `requestId`）、`clear:created`、`clear:step`（`{ requestId, swept, expiry, receipt }`）、`clear:complete`（回执）。

## 目录结构

```
.
├── package.json          # ESM 入口、npm test / npm run demo，零依赖
├── README.md             # 本说明
├── src/
│   ├── index.js          # 公共出口
│   ├── broker.js         # MessageBroker 核心：序号、订阅、租约、清理状态机
│   ├── clock.js          # ManualClock 可控时钟适配器
│   └── errors.js         # 带 code 的类型化错误
├── examples/
│   └── usage.mjs         # 可运行的完整场景演示
└── test/
    ├── helpers.js        # 测试辅助（可控时钟 + 批量发布）
    ├── broker.test.js   # 基础机制测试
    └── clear-backlog.test.js # CODE-211 需求场景测试（清理语义 23 例）
```

## 设计说明与边界

- **单进程内存代理**：本任务要求从空目录新建可调用模块并用本地断言覆盖情形，因此不引入外部中间件与运行时依赖；所有数据仅存在于进程内存与本工作区中，测试不写临时文件。
- **每主题序号**而非全局序号：清理依附于订阅所属主题，主题内单调序号足以无歧义地界定切点；不同主题序号互不影响。
- **清理不删除主题消息**：发布的消息仍保留在主题记录中，且每个订阅持有独立条目，所以清理 A 订阅不会影响 B 订阅投递同一条消息。
- **在途领取的处理**：清理只直接清扫 `pending` 条目；已领取条目把决定权留给消费者——`ack` 永远正常确认（租约内），`nack`/到期则按切点规则决定“直接结清”还是“重排队”。操作在所有范围内条目终态后才标记 `completed`，这使得分步清理与迟到失败的交互可被精确断言。
- **幂等粒度**：幂等键是 `requestId`，作用域为整个代理；同一 id 绑定同一个订阅与同一个不可变切点。
