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

## 目录结构

```
src/
  index.ts    模块公共入口（屏障类、错误、类型）
  barrier.ts  DoubleGateBarrier 核心实现
  types.ts    对外类型定义
  errors.ts   错误类型
test/
  barrier.test.ts  16 个测试：正常轮次、去重、名册冻结、两种破坏、
                    重入场景、过时凭证、迟到回调、交错与崩溃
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
