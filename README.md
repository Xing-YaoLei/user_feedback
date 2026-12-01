# 临时队列的空闲宽限与同名重建（CODE-217）

一个零依赖、可直接 `import` 的 Node.js（ESM）队列管理模块。

临时队列在**最后一个订阅者离开**后不会立即销毁，而是保留一小段**宽限期**，让正在切换连接的客户端在窗口内重新接回原积压；宽限期内成功重新订阅会撤销当次回收，再次离开则**重新计时**一个完整窗口。宽限耗尽后该队列实例结束，所有等待中的领取都会拿到明确的**关闭结果**；客户端可以立刻用同一名字创建**新一代**队列。旧实例尚未送达的发布回执、退订确认与回收回调被路由到独立的回调平面，可被延迟到重建之后投递，并且永远只作用于旧世代，新实例的订阅关系与积压只以新实例内被接受的操作为准。

- 运行环境：Node.js ≥ 20（开发与验证使用 Node 26 / npm 11），无需安装任何依赖。
- 测试：`npm test` 使用 Node 内置测试框架（`node:test` + `node:assert/strict`），31 个真实断言用例，断言失败时进程以非零码退出。
- 确定性：时间与回调投递均可注入适配器（`ManualScheduler` / `ManualDelivery`），边界情形无需真实等待。

---

## 快速开始（真实时钟）

```js
import { QueueManager } from './src/index.js';

const manager = new QueueManager({ graceMs: 5000 }); // 宽限 5 秒

// 1. 创建名为 jobs 的临时队列（第 1 代）
const queue = manager.createQueue('jobs');

// 2. 发布积压（同步返回发布回执，confirmation 是确认 Promise）
queue.publish({ id: 1, task: 'send-email' });
queue.publish({ id: 2, task: 'render-page' });

// 3. 订阅者（一条连接）离开 —— 只有“最后一个订阅者离开”才启动宽限
const sub = queue.subscribe({ id: 'connection-A' });
await sub.unsubscribe();

// 4. 连接切换完成，在宽限期内以新连接接回
const reconnected = queue.subscribe({ id: 'connection-B' }); // 撤销当次回收

// 5. 按 FIFO 领回原积压
const result = await queue.get();
if (result.outcome === 'message') {
  console.log(result.message.payload); // { id: 1, task: 'send-email' }
}

// 6. 再次离开会重新计时；宽限耗尽后实例关闭，等待中的 get 得到关闭结果
await reconnected.unsubscribe();
const waiting = queue.get();
// ...5 秒后...
const closed = await waiting;
closed.outcome === 'closed'; // true，closed.reason === 'grace-expired'

// 7. 立刻用原名建新队列 —— 这是第 2 代，积压为空、订阅关系全新
const rebuilt = manager.createQueue('jobs');
rebuilt.generation === 2;
```

可运行的端到端演示：

```bash
npm run demo
```

---

## 核心概念

### 1. 队列名与世代（generation）

同一个名字（如 `jobs`）可以在不同时间被多次创建。每次真正分配新实例都会得到该名字下单调递增的 `generation`（从 1 开始）与稳定实例标识 `name#generation`（如 `jobs#2`）。

- `QueueManager` 为每个名字维护“当前世代头” `_current` 与完整世代历史 `_generations`。
- 每个 `QueueInstance` 拥有**自己的** FIFO 积压、消息序号（每代从 1 重新开始）、订阅表、等待领取表与宽限定时器。
- 旧实例关闭后，对它调用 `publish` / `subscribe` 会抛出带 `code: 'QUEUE_CLOSED'` 的 `QueueClosedError`；`get()` 不抛错，而是返回 `{ outcome: 'closed' }` 结果。
- `createQueue(name)` 在当前头仍为 `open` 时是**幂等声明**（返回同一实例，供重连客户端复用）；当前头已结束时立即创建下一代；`createQueue(name, { replace: true })` 可显式以 `replaced` 原因结束开放中的旧头并重建。

### 2. 宽限状态机

```
 create ──▶ idle ──subscribe──▶ serving ◀──subscribe（宽限期内重连）──┐
                                  │                                     │
                                  │ 最后一个订阅者离开                   │ 撤销回收
                                  ▼                                     │
                                grace ──graceMs 耗尽──▶ closed          │
                                  │                                     │
                                  └────────── subscribe ───────────────┘
```

- 宽限定时器**只**由 `subscribers.size 1 → 0` 的离开跳变启动；有两个订阅者时其中一个离开不会计时。
- 宽限期内 `subscribe` 被接受即取消定时器并发出 `grace:cancelled`（`revokedReclaim: true`），当次回收被撤销；即使越过原截止时间实例仍开放。
- 重连后再次 `unsubscribe` 会以**新的离开时刻**重新计算完整 `graceMs` 截止时间，而不是沿用旧 deadline。
- 截止时刻到达（手动时钟下 `advance(graceMs)` 或真实定时器到期）执行关闭：结清所有等待领取、结束订阅关系、发出同步的 `queue:closed` 生命周期事件，并把世代标记的回收回调投入回调平面。

### 3. 领取结果（`queue.get()`）

`get(options)` 返回 `Promise<GetResult>`，判别联合：

| `outcome` | 含义 | 关键字段 |
| --- | --- | --- |
| `'message'` | 领到一条 FIFO 消息 | `message`（含 `messageId`/`seq`/`payload`/`generation`）、`claimedAt` |
| `'closed'` | 等待期间实例结束（宽限耗尽/手动关闭/被替换/管理器销毁） | `reason`、`closedAt`、`name`、`generation` |
| `'timeout'` | `timeoutMs` 等待截止 | `timeoutMs`、`at` |
| `'aborted'` | 传入的 `AbortSignal` 触发 | `at` |

多个等待者在关闭时会**全部**收到同一个缓存的关闭结果；超时定时器与 abort 监听在结算时清理，先到的结算生效（关闭与超时竞态由模块内的 `settled` 标志保证唯一结果）。

### 4. 订阅与推送

- `queue.subscribe({ id?, handler? })` 返回 `Subscription`（本身是 `EventEmitter`，可 `sub.on('message', ...)` / `sub.on('closed', ...)`）。
- `id` 可由调用方指定为稳定连接标识；同一 id 活跃时重复订阅抛 `SubscriptionExistsError`；`unsubscribe()` 后同 id 可再次使用。
- 不带 `handler` 的订阅是**在场订阅**（只参与宽限计数，消费走 `get()`）；带 `handler` 或监听 `message` 的订阅参与推送竞争：每条消息按轮询（round-robin）投递给一个推送订阅者，其余留在 FIFO 积压中供 `get()` 领取；订阅时若已有积压且存在推送消费者，会立即泵送（重放）。
- 推送处理器抛错时消息会回到积压并发出 `subscription:error`，不会静默丢失。

### 5. 旧实例回调的延迟与隔离

模块把三类跨边界回调统一经过 `CallbackRouter` + 可注入的 `Delivery` 适配器，每条记录都带 `kind / name / generation`，回调闭包持有旧实例：

1. **发布回执**：`publish()` 同步返回受理回执 `receipt`，其上的 `receipt.confirmation` 是确认 Promise；配置 `receiptAdapter: { confirm(message, ctx) }` 后，适配器可返回可控的延迟确认，确认完成时 `publish-receipt` 回调经回调平面投递并发出 `publish:receipt` 事件。
2. **退订回调**：`subscription.unsubscribe()` / `queue.unsubscribe(id)` 的状态变更同步生效（宽限即时启动），返回的 Promise 在 `unsubscribe` 确认回调经投递平面送达后 resolve，并发出 `unsubscribe:ack`。
3. **回收回调**：实例关闭时管理器构造世代快照（剩余积压、计数、关闭原因等），经回调平面调用 `options.onReclaim(info)` 并发出 `queue:reclaimed`。

默认 `MicrotaskDelivery` 在微任务上投递；关闭流程**先**结清等待领取、**后**投递回收回调，因此从 `get()` 的关闭结果 Promise 链中立即重建同名队列时，重建先于旧回收回调被观察到。测试中使用导出的 `ManualDelivery` 可以把旧世代的整批回调扣住，先完成重建与新实例操作，再 `flush()` 按入队顺序投递，精确验证题面的交错顺序与世代隔离。

---

## API 参考

### `new QueueManager(options?)`

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `graceMs` | `5000` | 新队列世代的默认宽限毫秒数（非负有限数） |
| `scheduler` | `new RealScheduler()` | 时钟/定时器适配器，需实现 `now()` / `setTimeout(fn, ms)` / `clearTimeout(h)` |
| `now` | `Date.now` | 给默认 `RealScheduler` 覆盖时钟函数（定时器延迟仍为真实时间） |
| `delivery` | `new MicrotaskDelivery()` | 回调投递适配器：`schedule(task)` |
| `onReclaim(info)` | `null` | 回收回调（可 async），`info` 带 `name/generation/reason/backlogRemaining/stats/closure` 等 |
| `receiptAdapter` | `null` | 可选 `{ confirm(message, ctx) }`，返回确认值或 Promise |

方法与事件：

- `createQueue(name, { graceMs?, replace? }) → QueueInstance`
- `getQueue(name) → QueueInstance | undefined`（仅返回开放中的当前世代，重连入口）
- `getQueueHead(name) → QueueInstance | null`（含已关闭的世代头）
- `hasQueue(name)`、`listQueues()`（开放头快照）、`listAllHeads()`、`generationHistory(name)`
- `closeQueue(name)`、`dispose()`（关闭所有开放头，原因 `manager-disposed`）
- 事件：`queue:created`、`queue:closed`（同步生命周期事实）、`queue:reclaimed`（经回调平面）、`subscribe`、`unsubscribe`、`unsubscribe:ack`、`publish`、`publish:receipt`、`callback:delivered`、`callback:error`、`subscription:error`

### `QueueInstance`（由 `createQueue` 返回）

- 属性：`name`、`generation`、`id`、`state`（`'open' | 'closed'`）、`phase`（`'idle' | 'serving' | 'grace' | 'closed'`）、`closeReason`、`graceMs`、`backlog`、`stats`
- `publish(payload, options?) → PublishReceipt`（含 `messageId/seq/.../confirmation`）
- `subscribe(optionsOrId, handler?) → Subscription`
- `unsubscribe(subscriptionId) → Promise<UnsubscribeResult>`
- `get({ timeoutMs?, signal? }) → Promise<GetResult>`
- `close() → ClosedResult`（幂等，原因 `manual`）
- `snapshot()` / `peekBacklog()`
- 实例事件：`grace:armed`、`grace:cancelled`、`closed`、`publish`、`publish:receipt`、`subscribe`、`unsubscribe`、`unsubscribe:ack`、`subscription:error`

### 导出的适配器与错误

```js
import {
  QueueManager, createQueueManager, QueueInstance, Subscription,
  ManualScheduler, RealScheduler,
  ManualDelivery, MicrotaskDelivery, ImmediateDelivery,
  CallbackRouter,
  QueueManagerError, InvalidOptionError, InvalidQueueNameError,
  QueueClosedError, SubscriptionExistsError, SubscriptionNotFoundError,
  QueueState, QueuePhase, CloseReason, GetOutcome, ErrorCodes,
} from './src/index.js';
```

错误均带稳定 `code`（`INVALID_OPTION` / `INVALID_QUEUE_NAME` / `QUEUE_CLOSED` / `SUBSCRIPTION_EXISTS` / `SUBSCRIPTION_NOT_FOUND`）与结构化上下文字段。

---

## 用可控时钟与适配器写确定性测试

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QueueManager, ManualScheduler, ManualDelivery } from './src/index.js';

test('宽限边界与同名重建', async () => {
  const sched = new ManualScheduler(0);
  const delivery = new ManualDelivery();
  const manager = new QueueManager({ graceMs: 100, scheduler: sched, delivery });

  const q1 = manager.createQueue('q');
  q1.publish('backlog');
  const sub = q1.subscribe({ id: 'c' });
  await sub.unsubscribe();          // t=0，deadline=100

  sched.advance(99);
  assert.equal(q1.state, 'open');
  sched.advance(1);                 // 恰好到期
  assert.equal(q1.state, 'closed');

  const q2 = manager.createQueue('q'); // 立刻重建
  assert.equal(q2.generation, 2);
  delivery.flush();                  // 放行旧世代回调
});
```

`ManualScheduler#advance(ms)` 会按截止顺序同步触发到期定时器（支持重入），并提供 `pendingCount` / `nextDue`；`ManualDelivery#flush()` 按 FIFO 执行排队回调并可排空 flush 期间新增的任务。测试辅助（`createHarness`、`tick`、`deferred`、`watchQueue`、种子随机数）见 `test/helpers.js`。

---

## 需求与测试覆盖对照

| 题面要求 | 实现位置 | 主要测试 |
| --- | --- | --- |
| 空目录提供可调用模块入口与说明 | `src/index.js`、`package.json`（`main`/`exports`/`scripts.test`）、本 README、`examples/usage.mjs` | `npm test`、`npm run demo` |
| 区分同一队列名下前后两次创建 | `queue-manager.js` 世代序号/`_current`/`_generations`；`queue-instance.js` 的 `generation` 与独立积压 | `test/generation.test.js`（世代隔离、历史、计数器按名）、`test/concurrency.test.js`（40 次重建风暴） |
| 最后一个订阅者离开才启动宽限 | `queue-instance.js#unsubscribe` 仅在 map 归零且实例开放时 `_armGrace` | `test/grace.test.js`（两订阅者离开一个不计时；未知 id 重复退订 no-op） |
| 期间成功接回撤销当次回收 | `subscribe` 在 `phase==='grace'` 时 `_cancelGrace('reconnect')`，发 `grace:cancelled` | `grace.test.js`（越过原截止仍开放、无 reclaim） |
| 随后再次离开重新计时 | `unsubscribe` 重新 `_armGrace`，deadline 基于新离开时刻 | `grace.test.js`（t=0 离开、t=60 接回、t=70 再离开、t=169 开放/t=170 关闭） |
| 宽限耗尽结束实例，等待领取得到关闭结果 | `_close` 先结算全部 waiters 为 `{outcome:'closed'}` 再发关闭/回收 | `test/waits.test.js`（多等待者、带超时等待者、已关闭后 get、timeout/abort 竞态） |
| 客户端可立刻用原名建新队列 | 关闭后 `_current` 头为 closed，`createQueue` 立即分配下一代 | `generation.test.js`、`waits.test.js`、`real-timer.test.js` |
| 旧实例发布回执/退订/回收回调延迟到重建以后 | `callback-router.js` + `delivery.js` 回调平面；`queue-instance` 回执适配器与退订 ack；`queue-manager._onInstanceClosed` 回收路由 | `test/deferred-callbacks.test.js`（手动投递扣住三回调→重建→flush 顺序与世代标签；默认微任务下 Promise 链重建先于回收） |
| 新订阅关系与积压以新实例接受的操作为准 | 每代独立 `backlog`/`_subscribers`/序号；旧回调闭包绑定旧实例；旧实例操作被拒绝 | `deferred-callbacks.test.js`（事件流不跨代、gen2 仅含自身操作）、`generation.test.js`、`concurrency.test.js`（300 步种子交错不变量） |
| 可控时钟/适配器覆盖情形 | `src/scheduler.js`、`src/delivery.js`、`receiptAdapter` | 全部确定性测试 + `test/real-timer.test.js` 真实时钟兜底 |

测试规模：6 个测试文件、31 个 `node:test` 用例（含精确边界、交错顺序、随机化并发不变量、真实定时器端到端与推送竞争），连续 5 次 `npm test` 全部通过；故意失败的断言会使 `node --test` 以退出码 1 结束。

## 目录结构

```
.
├── package.json            # ESM 包入口；npm test = node --test test/；零依赖
├── README.md
├── examples
│   └── usage.mjs           # npm run demo：完整宽限/接回/重建/回调轨迹演示
├── src
│   ├── index.js            # 公共导出
│   ├── queue-manager.js    # 名字→世代注册表、创建规则、回收回调路由
│   ├── queue-instance.js  # 队列实例：宽限状态机、积压、get 等待、推送泵送
│   ├── subscription.js     # 订阅句柄（EventEmitter）
│   ├── callback-router.js   # 世代标记回调的有序投递与 Promise 化
│   ├── scheduler.js        # RealScheduler / ManualScheduler（可控时钟）
│   ├── delivery.js         # Microtask / Immediate / Manual 回调投递适配器
│   └── errors.js          # 错误类型与稳定错误码
└── test
    ├── helpers.js          # createHarness / tick / deferred / watchQueue / 种子随机
    ├── grace.test.js       # 宽限触发/撤销/重计时/边界/积压保留
    ├── waits.test.js       # 长轮询领取与关闭结果/超时/中止
    ├── generation.test.js  # 同名重建与世代隔离
    ├── deferred-callbacks.test.js # 旧回调延迟到重建后的交错与隔离
    ├── concurrency.test.js # 重建风暴、随机交错不变量、推送竞争/处理器失败
    └── real-timer.test.js  # 真实定时器端到端
```

## 运行

```bash
npm test          # 运行全部测试（失败时非零退出）
npm run demo      # 运行真实时钟演示
node --test test/grace.test.js   # 只跑一个文件
```

## 设计说明

- **单线程受理顺序即权威顺序**：Node 单线程内，`publish`/`subscribe`/`unsubscribe`/`createQueue` 的状态变更在调用栈内同步完成；宽限定时器回调中的关闭流程也是原子的，因此“哪个操作先被受理”没有数据竞争，测试用手动时钟把时序变成可枚举的步骤。
- **关闭先于回调**：实例关闭时先把所有等待领取结算为关闭结果（其 Promise 反应可能立即触发重建），再把回收回调投入投递平面，保证规范的客户端链式重建不会被旧回调打断或污染。
- **世代 fencing**：所有外部回调记录都带 `(name, generation)`，副作用闭包只捕获所属 `QueueInstance`；管理器的当前世代指针只在 `createQueue` 时切换，旧实例永远不会写入新实例的积压或订阅表。
- **默认行为务实**：生产默认 5 秒宽限、真实定时器、微任务回调；需要确定性或注入外部资源（如真实回执服务、存储回收器）时，通过 `scheduler` / `delivery` / `receiptAdapter` / `onReclaim` 四个适配器替换，核心状态机不变。
