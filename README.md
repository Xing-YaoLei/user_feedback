# pro213-batch-broker

一个零依赖、可持久化的**批消息 Broker** Node.js 模块，对应需求 CODE-213：
**批消息内按单条确认和重投**。

发布方可以成批发送消息；订阅方批量领取后，对批内每一条分别 `ack`（确认）或
`reject`（拒绝/重投）。领取期限（租约）到达后，未结清条目保留**原始批次号与
批内位置**回到可领集合，再次被领出时获得**全新凭证**；旧凭证上的晚到确认会被
凭证围栏（credential fencing）拒绝。状态逐次落盘，模块/进程重启后恢复已确认
位置与待投递集合；重新凑出的领取批始终按 `(批次发布序号, 批内位置)` 的原始
先后排列。

- 运行环境：Node.js ≥ 18（在 macOS + Node v26.8.1 + npm 11 上验证）
- 运行时依赖：**无**（仅使用 Node 内置模块）
- 测试框架：Node 内置 `node:test` + `node:assert/strict`

## 快速开始

```bash
npm test        # 运行全部真实断言（失败时退出码非 0）
npm run demo    # 运行题面主场景的可执行演示（可控时钟）
```

也可以直接运行示例：`node examples/quickstart.mjs`。

### 最小示例（题面主场景）

```js
import { Broker, ManualClock } from './src/index.js';

const clock = new ManualClock(0);          // 可控时钟，便于确定性地推进期限
const broker = new Broker({ clock, leaseMs: 1000 });

// 1) 发布方成批发送三条消息
const batch = broker.publishBatch(['第一条', '第二条', '第三条']);

// 2) 订阅方批量领取；批内每条各有独立凭证
const claim = broker.claimBatch({ maxItems: 3, workerId: 'worker-A' });
const [c1, c2, c3] = claim.items.map((i) => i.credential);

// 3) 第一条、第三条先处理完，分别确认
broker.ack(c1);
broker.ack(c3);

// 4) 第二条的领取期限到达（恰好到点即到期，边界为 expiresAt <= now）
clock.advance(1000);
broker.sweepExpired();

// 5) 再次凑批领取：只有第二条，仍带原 batchId / position=1，但凭证是新的
const again = broker.claimBatch({ maxItems: 10, workerId: 'worker-B' });
const redelivered = again.items[0];
// redelivered.batchId === batch.batchId
// redelivered.position === 1
// redelivered.credential !== c2

// 6) 领取者晚到的旧确认只对旧凭证有用——旧凭证已失效
try {
  broker.ack(c2);
} catch (err) {
  err.code; // 'LEASE_EXPIRED'
}

// 7) 用新凭证确认重投的第二条
broker.ack(redelivered.credential);
```

### 重启恢复（文件持久化）

```js
import { Broker, JsonFileStore } from './src/index.js';

// 数据全部保存在本次工作区内的目录；写盘采用 临时文件 + rename 原子替换
const broker = new Broker({
  store: new JsonFileStore('./.tmp/broker-data'),
  leaseMs: 30_000,
});

broker.publishBatch(['a', 'b', 'c']);
// ... 领取、确认、退出进程 ...

// 新进程 / 新实例指向同一目录：
const recovered = new Broker({ store: new JsonFileStore('./.tmp/broker-data') });
recovered.getBatch(batchId);        // 已确认的位置仍是 acked
recovered.pending();                // 恢复后的待投递集合（按原始顺序）
// 构造时会自动清扫在停机期间到期的租约，使其重新可领。
```

测试中同时包含**真实子进程**重启用例（`scripts/restart-child.mjs`）：seed 进程
发布/领取/确认两条后退出，resume 进程从磁盘恢复，拒绝旧凭证、单独重领第 2 条并
用新凭证确认。

## 模块入口

`package.json` 声明了 `"main": "./src/index.js"` 与 `"exports"`，因此既可相对路径
导入，也可在包内按包名自引用：

```js
import {
  Broker,            // 核心类
  createBroker,      // 工厂：createBroker(options) === new Broker(options)
  BrokerError,       // 带 code 的错误类型
  ErrorCode,         // 稳定错误码常量
  ManualClock,       // 可控时钟（测试/演示）
  SystemClock,       // 真实墙钟（默认）
  MemoryStore,       // 内存存储适配器（默认）
  JsonFileStore,     // JSON 文件 + 原子替换存储适配器
} from './src/index.js';
```

## API 参考

### `new Broker(options)`

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `clock` | `Clock` | `new SystemClock()` | 时间源，需实现 `now(): number`；测试注入 `ManualClock` |
| `store` | `Store` | `new MemoryStore()` | 状态适配器，需实现 `load()` / `save(state)` |
| `leaseMs` | `number` | `30000` | 默认领取租约时长（毫秒），必须为正数 |
| `idSuffix` | `() => string` | 随机后缀 | 可注入确定性 ID 后缀生成器 |

构造时从 `store.load()` 恢复状态，并立即执行一次过期清扫。

### 发布

- `publishBatch(messages, options?)`
  - `messages`：**非空数组**，元素为可 JSON 序列化的载荷。
  - `options.batchId`：可选自定义批次号（唯一）；缺省自动生成。
  - `options.metadata`：可选批次元数据。
  - 返回 `{ batchId, seq, publishedAt, count, items: [{ batchId, batchSeq, position, itemId, payload, ... }] }`。
  - `seq` 是批次的全局单调发布序号；`position` 是消息在批内的下标（从 0 开始）。
- `publish(message, options?)`：发布单条消息（等价于一批一条）。

### 批量领取

- `claimBatch(options?)`（别名 `claim(options?)`）

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `maxItems` | `10` | 本次领取批最多条目数；`0` 返回空批 |
| `workerId` | `'default-worker'` | 领取者标识，写入租约与凭证记录 |
| `leaseMs` | broker 默认值 | 本次领取的租约时长 |
| `batchId` | `null` | 只从指定原始批次领取 |
| `positions` | `null` | 只领这些批内位置（整数数组） |
| `itemIds` | `null` | 只领这些 itemId |

返回领取批：

```ts
{
  claimId: string,
  workerId: string,
  claimedAt: number,
  leaseMs: number,
  expiresAt: number | null,
  count: number,
  items: Array<{
    batchId: string;        // 原始批次号，重投不变
    batchSeq: number;       // 原始发布序号
    position: number;       // 原始批内位置，重投不变
    itemId: string;
    payload: unknown;
    message: unknown;       // payload 的别名
    attempt: number;         // 第几次投递（每次领取 +1）
    credential: string;     // 本条专属凭证（token），每次领取都重新签发
    lease: { credentialId, epoch, workerId, claimedAt, expiresAt, leaseMs };
  }>;
}
```

选取规则：先清扫已到期租约，再从所有 `available` 条目中按
**`batch.seq` 升序、`item.position` 升序**取前 `maxItems` 条。因此无论条目来自
哪个原始批次、经历过多少次超时/拒绝重投，重新凑出的领取批都保持原始先后。

### 单条确认 / 拒绝

- `ack(credential, options?)`（别名 `acknowledge`）：确认一条。成功返回
  `{ ok:true, action:'ack', batchId, position, itemId, acknowledgedAt, attempt }`，
  条目状态变为 `acked`。
- `reject(credential, options?)`（别名 `nack`）：拒绝一条（负确认）。租约立即
  释放，条目回到 `available` 待投递集（记录 `rejectCount` 与 `reason`），下次领取
  换发新凭证。返回 `{ ok:true, action:'reject', requeued:true, ... }`。

两个方法都只接受领取返回的 `credential` 字符串，并执行完整凭证校验：

1. token 必须存在（否则 `UNKNOWN_CREDENTIAL`）；
2. 已消费的凭证分别报 `CREDENTIAL_ALREADY_ACKED` / `CREDENTIAL_ALREADY_REJECTED`；
3. 租约截止时间已到（`expiresAt <= clock.now()`）则当场过期并报 `LEASE_EXPIRED`，
   条目回到待投递集；
4. token 必须仍是该条目**当前**租约的凭证，否则报 `CREDENTIAL_NOT_CURRENT`。

因此：批次即使分给不同工作进程、每个进程只持有自己的凭证，某领取者晚到的确认
也只有对其**当前有效**的凭证有用；超时重领后旧凭证必然被拒。

### 清扫与查询

- `sweepExpired(now?)`：把所有到期租约转为 `available`，旧凭证标记为 `expired`；
  返回被清扫条目列表。`claimBatch` 与构造函数会自动调用，通常无需手动调用。
- `getBatch(batchId)`：返回批次的深快照（含每条状态与租约）；不存在抛
  `BATCH_NOT_FOUND`。
- `listBatches()`：按发布顺序返回所有批次的摘要。
- `pending()`：当前待投递集合（`available` 条目），按原始顺序排列。
- `stats()`：`{ batches, items: { total, available, leased, acked }, credentials: { total, active } }`。

### 时钟与存储适配器

- `ManualClock(initial?)`：`now()`、`set(ts)`、`advance(ms)`，用于确定性测试。
- `SystemClock`：`now() => Date.now()`。
- `MemoryStore(initialState?)`：进程内存储。
- `JsonFileStore(dataDir, { fileName = 'broker-state.json' }?)`：递归创建目录，
  每次 `save` 先写 `<file>.tmp-<pid>` 再 `rename` 原子替换；`load` 读取并
  `JSON.parse`，文件不存在时返回 `null`。

自定义适配器只需实现 `load()` 与 `save(state)` 两个方法。

### 错误码

所有错误均为 `BrokerError`（`error.name === 'BrokerError'`），带稳定 `code` 与
`details`：

| code | 含义 |
| --- | --- |
| `INVALID_ARGUMENT` | 参数非法（非数组、空批次、负 maxItems、非法凭证类型等） |
| `UNKNOWN_CREDENTIAL` | 凭证 token 未知或指向缺失条目 |
| `CREDENTIAL_NOT_CURRENT` | 凭证不是该条目当前租约凭证（已被更新的领取取代） |
| `LEASE_EXPIRED` | 领取期限到达，凭证过期 |
| `CREDENTIAL_ALREADY_ACKED` | 凭证已用于确认 |
| `CREDENTIAL_ALREADY_REJECTED` | 凭证已用于拒绝 |
| `BATCH_NOT_FOUND` | 批次不存在 |

## 持久化与重启语义

- 每次发布、领取、确认、拒绝、清扫都会把完整状态（批次、条目、租约、凭证记录、
  计数器）通过 store 持久化。
- 重启后：
  - 已 `acked` 的位置永久保持确认，不会再次投递；
  - 仍在租约有效期内的条目恢复为 `leased`，原凭证在到期前依旧有效；
  - 已过期限的租约在构造时被清扫，条目恢复为 `available`，保留原
    `batchId`/`position`，下次领取签发新凭证；
  - `(batch.seq, position)` 排序键持久化，重凑批次顺序不变。
- `JsonFileStore` 的原子替换保证不会读到写一半的状态文件。

> 说明：本模块的多工作进程协同体现在**每条独立凭证 + 凭证围栏**这一契约上；
> 测试通过“同一批次拆给多个领取者/多个进程夹具”覆盖。`JsonFileStore` 面向
> 单 Broker 进程的持久化与重启恢复；若要多个 Broker 进程同时写同一数据目录，
> 应实现带文件锁的 Store 适配器（接口不变）。

## 测试覆盖对照

`test/broker.test.js`（`npm test`，17 个用例）覆盖：

| 题面要求 | 对应用例 |
| --- | --- |
| 一批三条，第 1、3 条先处理，第 2 条超时后单独再领 | 题面主场景（ManualClock + JsonFileStore） |
| 发布方成批发送 | “成批发送保留批次号、全局序号与批内位置” |
| 订阅方对批内各条分别确认或拒绝 | 主场景 ack 两条；“批内单条拒绝（nack）” |
| 期限到达后保留原始批次号与位置 | 主场景断言 `redelivered.batchId/position`；重启过期用例 |
| 再次领取发新凭证 | 断言 `credential !== old`、`attempt` 递增 |
| 批次分给不同工作进程，晚到确认只对有效凭证有用 | “凭证隔离”三个用例（多 worker 领取、旧凭证 `LEASE_EXPIRED`、重复确认） |
| 模块中途重启恢复已确认位置与待投递集合 | 两个 JsonFileStore 新实例用例 + 真实子进程 restart 夹具 |
| 再次凑批按原始先后排列 | “跨批次重领按 (seq, position) 排序”“pending() 与 maxItems 截断” |
| 失败时非零退出 | `node --test` 内置行为；断言全部使用真实断言 |

测试产生的所有临时数据位于工作区内的 `.tmp/`（已在 `.gitignore`），测试结束
自动清理。

## 目录结构

```
.
├── package.json              # 入口、scripts（npm test / npm run demo）
├── README.md                 # 本说明
├── .gitignore
├── src/
│   ├── index.js              # 模块入口（命名导出 + 默认导出 + createBroker）
│   ├── broker.js             # Broker 核心：发布/领取/确认/拒绝/清扫/恢复/排序
│   ├── errors.js             # BrokerError 与 ErrorCode
│   ├── clock.js              # SystemClock / ManualClock
│   └── store.js              # MemoryStore / JsonFileStore
├── test/
│   └── broker.test.js       # node:test 全套真实断言
├── scripts/
│   └── restart-child.mjs     # 真实子进程重启夹具（seed / resume 两种模式）
└── examples/
    └── quickstart.mjs        # 题面主场景可运行演示（npm run demo）
```
