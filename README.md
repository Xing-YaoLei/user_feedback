# 发布确认跟踪器（Publish Confirmation Tracker）

Node.js + TypeScript 实现的发布确认跟踪器，语义对标 AMQP 0.9.1 publisher confirm：
输入传输适配器的 **接纳发布、`basic.return`、`basic.ack`、`basic.nack`、通道关闭** 五类事件，
向发布方分别暴露每条发送的 **确认状态** 与 **退回原因**。

零依赖，直接使用 Node 内置 TypeScript 类型擦除与内置测试框架，无需安装编译器。

## 运行环境与验证

- Node.js >= 22.6（开发环境验证：v26.8.1，npm 11.19.0）
- 运行全部测试（真实断言，含交错/崩溃场景；失败时非零退出）：

```bash
npm test
```

- 运行示例：

```bash
node examples/demo.ts
```

## 核心语义

1. **每次发送独立标识**：`preparePublish` 生成独立内部 `publishId`，退回事件按它关联；
   业务 `messageId` 可以重复，重复 messageId 的两次发送可各自独立查询。
2. **接纳才取序号**：登记时发布处于 `prepared`（无序号）；传输适配器 `notifyAccepted`
   接纳后才取得本通道从 1 递增的 `deliverySeq`，进入 `pending`。
3. **确认与退回分别记录**：
   - 确认状态：`acknowledged` / `nacked` / `channel-closed-indeterminate`。
   - 退回原因：`returned` 字段独立保存。`basic.return` 不终结发布；
     退回先于确认到达时，后续 ack/nack **不会抹掉退回事实**。
4. **multiple 语义**：
   - `multiple=true`：覆盖该序号以内全部未决发布（按通道内 pending 集合逐条终结）。
   - `multiple=true` 且 `deliverySeq=0`：终结本通道全部未决发布，**包括尚未接纳的 prepared**。
   - 乱序单条确认、范围确认重叠、重复确认都只使每条发布 **终结一次、通知一次**。
5. **通道代次**：通道关闭时所有未终结发布以 `channel-closed-indeterminate` 终结；
   新通道是新代次（generation 递增）并从 1 重新编号。旧通道的迟到事件
   （ack/nack/return/accepted/重复 close）只进入原通道诊断（`lateEvents`），
   不改动任何账目；无法关联的事件进入 `ignoredEvents`；未知通道事件进入 `orphan:<id>` 诊断。
6. **多通道并行与同标识重开**：`openChannel` 默认自动关闭当前开放通道；
   传 `{ keepCurrentOpen: true }` 可让多条通道并行开放（对应一条连接上的多条 AMQP 通道）。
   同一标识的通道关闭后可重开：重开是新代次、序号重新从 1 开始，
   旧代次的账目与诊断保留可查（`getChannelDiagnostics(channelId, generation)`）。
7. **跨通道批量等待**：`waitForChannelSettlements(channelIds)` 在登记时固定各通道
   当前代次中已 prepare 且尚未终结的发布，全部终结后按通道逐条返回结算；
   登记后的新发布、重开后的新代次发布都不进入结束条件。适合连接关闭前的排水。
8. **背压**：未终结发布（prepared + pending）占用容量，达到 `maxUnconfirmed` 时
   `preparePublish` 在接纳新发布前抛 `BackpressureError`；终结即释放名额。
9. **等待可取消**：`waitForSettlement(publishId, abortSignal)` 与批量等待都可被
   `AbortSignal` 取消，取消只移除等待者，发布账目保留、继续占用容量，终结仍只通知一次。
10. **账目保留**：终结后的记录仍可通过 `getRecord` / `getRecordsByMessageId` /
    `getAllRecords` 查询，退回事实与断线后的不确定状态在诊断中始终可见。

## 模块入口

| 文件 | 职责 |
| --- | --- |
| `src/types.ts` | 类型、记录结构、错误类（`BackpressureError` / `WaitCancelledError` / `ChannelNotOpenError` / `UnknownPublishError`） |
| `src/tracker.ts` | `ConfirmTracker`：事件处理、序号分配、终结、容量、等待者、诊断 |
| `src/adapter.ts` | `InMemoryTransportAdapter`：把普通发送调用翻译成跟踪器事件（含两阶段 `prepare`/`accept`） |
| `src/index.ts` | 统一导出入口 |
| `examples/demo.ts` | 可运行示例 |
| `test/*.test.ts` | 41 个测试，覆盖全部规则与交错/崩溃场景 |

## 快速上手

```ts
import { ConfirmTracker, InMemoryTransportAdapter } from './src/index.ts';

const tracker = new ConfirmTracker({ maxUnconfirmed: 100 });
const transport = new InMemoryTransportAdapter(tracker);

// 每次发送独立 publishId；messageId 可重复
const h1 = transport.publish({ messageId: 'order-42', routingKey: 'a' });
const h2 = transport.publish({ messageId: 'order-42', routingKey: 'b' });

// 事件由真实 AMQP 客户端回调或本内存适配器转发
transport.emitReturn({ channelId: 'ch-1', publishId: h2.publishId, code: 312, text: 'NO_ROUTE' });
transport.emitAck('ch-1', 2, true); // multiple：序号 1、2 一并确认

const settlement = await h2.settled;
// settlement.terminalStatus === 'acknowledged'
// tracker.getRecord(h2.publishId).returned.code === 312  ← 退回事实保留
```

两阶段发送（显式控制“接纳才取序号”）：

```ts
const handle = transport.prepare({ messageId: 'm' });
// tracker.getRecord(handle.publishId).deliverySeq === null
transport.accept(handle);
// tracker.getRecord(handle.publishId).deliverySeq === 1
```

通道崩溃与代次切换：

```ts
transport.emitChannelClosed({ channelId: 'ch-1', replyCode: 320, replyText: 'forced' });
// 未终结发布 -> channel-closed-indeterminate
tracker.openChannel('ch-2'); // generation 2，序号重新从 1 开始
tracker.openChannel('ch-1', { keepCurrentOpen: true }); // 同标识重开为新代次，ch-2 保持开放
```

连接关闭前的跨通道批量等待：

```ts
// 登记时固定 ch-1、ch-2 当前代次未终结的发布；登记后的新发布不影响结束条件
const batches = await transport.waitForChannelSettlements(['ch-1', 'ch-2']);
// batches: [{ channelId, generation, settlements: Settlement[] }]
```

## 查询与诊断 API 摘要

- `getRecord(publishId)` / `getRecordsByMessageId(messageId)` / `getAllRecords()`
- `getChannelDiagnostics(channelId, generation?)` / `getAllChannelDiagnostics()`：`lateEvents`、`ignoredEvents`；重开前的历史代次按 generation 可查
- `waitForSettlement(publishId, signal?)`、`waitForChannelSettlements(channelIds, signal?)`、`onTerminal(fn)`、`onReturn(fn)`
- `openChannel(channelId, { keepCurrentOpen? })`：默认关闭当前开放通道；同标识关闭后可重开为新代次
- 只读指标：`unconfirmedCount`、`maxUnconfirmed`、`currentChannelId`、`currentGeneration`

## 测试覆盖场景

- 接纳前无序号、接纳后通道内递增；显式序号必须严格递增
- 重复 messageId 独立查询；退回先于 ack、nack、重复退回
- multiple 范围确认、`multiple=0` 全量（含 prepared）、乱序单条、范围重叠/重复确认只终结一次
- 容量背压、等待取消不释放名额、终结释放名额
- 通道关闭不确定终结、新代次重新编号、旧通道迟到事件进诊断、未知通道孤儿诊断
- 多通道并行开放（keepCurrentOpen）、同标识关闭后重开（新代次、序号复用、历史代次诊断可查）
- 跨通道批量等待：登记时固定未终结发布、登记后新发布不进入结束条件、
  关闭重开后旧批次与另一通道一起结算、空批次立即返回、取消与 dispose
- 端到端：发送→退回→范围 ack→崩溃→新通道重发；乱序确认与 `multiple=0` 交错
