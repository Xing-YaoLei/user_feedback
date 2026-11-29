# 双门屏障协调模块（Double-Gate Barrier）

一轮处理必须**全员先到达、再全员离开**：快实例不能在其他实例仍处理本轮时开始下一轮。
本模块在 Node.js（原生 TypeScript 类型擦除，无需编译器/依赖安装）上实现该协调原语。

## 核心模型

每一轮开启时**冻结参与者名册与会话代次（sessionId）**，维护两扇门：

- **进入门（entry gate）**：初始关闭（`gathering`）。所有在册参与者都到达后才开放（`open`），
  并为每人签发仅本轮有效的**凭证（Credential）**。
- **退出门（exit gate）**：进入门开放后仍保持未关闭。所有持凭证者都确认离开后才关闭，
  轮次标记 `completed` 并自动开启下一轮。任一参与者都无法自行越过未关闭的退出门。

### 轮次状态

| 状态 | 含义 |
| --- | --- |
| `gathering` | 进入门关闭，等待全员到达 |
| `open` | 进入门已开放、退出门未关闭，等待全员离开 |
| `completed` | 退出门已关闭，后继轮已开启 |
| `broken` | 已破坏，等待调用方显式 `reset()` |

### 关键不变量

1. **名册冻结**：`requestJoin` / `requestLeave` 只进入待应用队列，仅在后继轮开启时生效，当前轮不受影响。
2. **去重**：同轮同会话的重复到达 / 离开共享原终态结果（重放标记 `duplicate: true`），绝不重复计数。
3. **开放前破坏**：进入门开放前有参与者 `cancel()` 或会话 `invalidateSession()`，当前轮破坏，
   全部到达等待以 `BrokenRoundError` 结束，不签发任何凭证。
4. **开放后破坏**：进入门已开放后失效，**已确认进入（凭证签发）的事实保留**，但破坏尚未完成的退出等待；
   轮停在 `broken`，退出门不会关闭，部分参与者不能自行开启下一轮。
5. **显式重置**：破坏轮必须由调用方 `reset()` 后才以新轮次继续。已终结的到达 / 离开重试重放各自原结果；
   其他过时凭证显式抛 `StaleCredentialError`；迟到的旧轮操作不可能改变新轮。
6. **同步事务 + 可重入回调**：所有状态迁移在同步事务内完成，事件回调内可同步发起后继操作，轮次切换保持一致。
7. **可恢复**：接入调用方存储后，每次状态迁移都同步落盘一份完整快照；协调器重启时
   `DoubleGateBarrier.restore(storage, ...)` 重建全部内部状态，凭证与轮次终态可在重启后重放。

## 协调器重启与恢复

协调器可能在任意时刻崩溃：参与者可能都已拿到本轮进入凭证，却只有一部分人提交了离开。
屏障通过调用方提供的同步存储接口 `BarrierStorage` 实现整轮恢复。

### 持久化内容（完整快照）

`PersistedBarrierState` 覆盖六类状态：

1. 每轮**冻结名册**（参与者 + 会话代次）；
2. 已记录的**到达**（含 gathering 阶段尚未结算的等待与已签发凭证）；
3. 已记录的**离开**（成功终态与破坏轮的拒绝终态）；
4. 已**签发凭证**令牌（重启后凭证真伪校验不变）；
5. **失效会话**集合与各轮**终态结果**（completed / broken 及破坏原因）；
6. **待生效的名册变更**（pendingJoins / pendingLeaves，后继轮开启时只消费一次）。

每次状态迁移在同步事务结束后整体覆写一次快照，不存在半写入的交错状态。

### 恢复语义

- `DoubleGateBarrier.restore(storage, initialRoster?, callbacks?)`：存储有快照时逐字段重建，
  不重放历史事件回调（回调副作用在崩溃前已对外发生）；存储为空时等价于全新构造。
- 对外报告的**凭证与轮次结果可在重启后重放**：`arrive` / `depart` / `completion`
  返回与崩溃前一致的终态（成功重放标记 `duplicate: true`，拒绝重放原错误类型）。
- 恢复后**当前轮有效凭证可以继续使用**；重复提交离开只占同一个名额，绝不重复计数。
- **过时轮次与会话遵循原有凭证检查**：伪造 / 跨轮令牌依旧 `StaleCredentialError`，
  会话代次不匹配依旧 `SessionMismatchError`，破坏轮拒绝依旧 `BrokenRoundError`。

### 内置存储适配器

| 适配器 | 说明 |
| --- | --- |
| `InMemoryBarrierStorage` | 进程内存储，结构化克隆隔离，适合单进程重建与测试 |
| `JsonFileBarrierStorage` | JSON 文件存储，临时文件 + rename 原子替换，崩溃只留下完整快照 |

调用方也可自行实现 `BarrierStorage`（如写入 SQLite / etcd / 分布式 KV 的同步封装）。

```ts
import {
  DoubleGateBarrier,
  JsonFileBarrierStorage,
} from "./src/index.ts";

const storage = new JsonFileBarrierStorage("/var/lib/barrier/state.json");

// 启动时统一走恢复入口：有快照则恢复，无快照则以初始名册开启首轮。
const barrier = DoubleGateBarrier.restore(
  storage,
  [
    { participantId: "a", sessionId: "s1" },
    { participantId: "b", sessionId: "s2" },
  ],
);

// 崩溃前已签发的凭证在恢复后继续有效；已记录的离开重放为 duplicate，不重复计数。
const outcome = await barrier.depart(credentialFromBeforeCrash);
```

> 也可以在构造函数第三个参数传入存储：`new DoubleGateBarrier(roster, callbacks, storage)`，
> 之后同样能用 `DoubleGateBarrier.restore(storage, ...)` 重启。`exportState()` 可随时导出快照用于备份 / 审计。

## 目录结构

```
src/
  index.ts    模块公共入口（屏障类、存储适配器、错误、类型）
  barrier.ts  DoubleGateBarrier 核心实现（含快照持久化与 restore 恢复）
  storage.ts  调用方存储适配器：InMemoryBarrierStorage、JsonFileBarrierStorage
  types.ts    对外类型定义（含 PersistedBarrierState 等持久化类型）
  errors.ts   错误类型
test/
  barrier.test.ts   基线 16 个测试：正常轮次、去重、名册冻结、两种破坏、
                     重入场景、过时凭证、迟到回调、交错与崩溃
  recovery.test.ts  恢复 10 个测试：部分离开后重启、凭证 / 终态重放、
                     gathering / broken 恢复、文件落盘往返、多轮重启链路
```

## 运行环境与测试

- Node.js `>= 22.6`（开发验证于 Node v26.8.1），使用内置测试框架与 `--experimental-strip-types`。
- 无第三方依赖，无需安装编译器。

```bash
npm test
```

断言失败时进程以非零码退出；每个测试带 15s 超时，防止死锁静默挂起。

## 快速上手

```ts
import { DoubleGateBarrier } from "./src/index.ts";

const barrier = new DoubleGateBarrier(
  [
    { participantId: "a", sessionId: "s1" },
    { participantId: "b", sessionId: "s2" },
  ],
  {
    onRoundStart: (info) => console.log("轮次开始", info.roundId),
    onEntryGateOpen: (info, credentials) => console.log("进入门开放", info.roundId),
    onRoundComplete: (info) => console.log("退出门关闭", info.roundId),
    onRoundBroken: (info, reason) => console.log("轮次破坏", reason),
  },
);

// 1) 先发起全部到达（到达承诺在进入门开放时才兑现）。
const [oa, ob] = await Promise.all([
  barrier.arrive("a", "s1"),
  barrier.arrive("b", "s2"),
]);

// 2) 服务端可在退出门同步点等待，处理期间任何服务都越不过该门。
const gate = barrier.completion();

// 3) 全员持凭证确认离开后，退出门关闭并自动进入下一轮。
await barrier.depart(oa.credential!);
await barrier.depart(ob.credential!);
await gate; // 兑现 { roundId, nextRoundId, info }
```

> 注意：`arrive` 的承诺要等到进入门开放（全员到达）才兑现。多参与者场景应先发起全部
> `arrive` 再统一 `await`（如 `Promise.all`），不要在发起其余到达前先 `await` 单个到达，否则会自死锁。

## API 速览

| 方法 | 说明 |
| --- | --- |
| `DoubleGateBarrier.restore(storage, initialRoster?, callbacks?)` | 从调用方存储恢复协调器；存储为空时等价全新构造（静态工厂） |
| `exportState()` | 导出当前完整持久化快照（备份 / 审计用） |
| `arrive(participantId, sessionId, targetRoundId?)` | 到达；兑现凭证或在破坏时拒绝，重复调用共享终态 |
| `depart(credential, targetRoundId?)` | 持凭证确认离开；全员离开触发退出门关闭 |
| `completion(roundId?)` | 等待退出门关闭的轮次级同步点；破坏时拒绝，终态可重放 |
| `requestJoin(participantId, sessionId)` | 申请加入 / 刷新会话，后继轮生效 |
| `requestLeave(participantId)` | 申请正常退出，后继轮生效 |
| `cancel(participantId)` | 当前轮主动取消并破坏 |
| `invalidateSession(participantId, sessionId)` | 宣告会话失效，按需破坏当前轮 |
| `reset()` | 显式重置破坏轮，开启新轮次 |
| `currentRound()` / `roundInfo(id)` / `currentRoster()` | 状态观测快照 |

## 错误类型

`BarrierError` 基类下分为：`UnknownParticipantError`、`SessionMismatchError`、
`InvalidRosterChangeError`、`InvalidRoundStateError`、`StaleCredentialError`、`BrokenRoundError`。
