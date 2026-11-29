# drain-control

代次化（generation-aware）的 Node.js 服务端排空控制模块，TypeScript 编写，
仅依赖 Node 内置能力（内置测试运行器 + 可擦除 TypeScript 语法，无需安装编译器）。

## 解决的问题

停止接流量的瞬间，系统里同时存在三类在途工作：

1. 已接纳但还没开始执行的 RPC（仍在执行队列中）；
2. 已经结束处理、但响应尾块（或中间分块）还没写完的 RPC；
3. 传输层尚未落定的关闭动作。

本模块把“接纳边界、执行生命周期、响应写出生命周期、连接关闭”四件事解耦编排，
保证：

- 开始排空时**原子**停止接纳新连接与新 RPC（一次同步翻转，两个维度同时关闭）；
- 连接在**接纳时确定连接组**，支持**按组排空**：组排空只同步停止该组的新连接与新 RPC，
  其他组继续正常接流量；后续还可发起覆盖所有连接的**全局排空**；
- 按各连接**最后已接纳序号**发出 GOAWAY 停止接纳通知，首次通知即冻结接纳边界、
  排清代次与连接代次；后续全局排空或失败重试的重复通知继续绑定原边界与原代次；
- 边界之前已接纳的请求（**含仍在队列中的**）继续执行，边界之后的请求拿到**明确拒绝**；
- **处理函数返回不等于响应完成**：必须执行退出 **且** 尾块 `end()` 落定才允许优雅关闭连接；
- 组期限与全局期限在**连接级取更早者**；重复排空（组或全局）**只允许缩短**最终期限；
  到期取消所有残留执行（abort）并请求**强制关闭**传输；
- 每个请求整个生命周期只保留**一个终态**（completed / failed / cancelled / forceClosed）；
- 进度查询分别反映**连接关闭**与**后台执行清理**两个维度；适配器尚未退出时绝不宣称全部清理；
- **代次守卫**：旧连接迟到的写出/关闭回调不能扣减新代次的任何计数。

## 目录结构

```
src/
  types.ts        公共类型（适配器、身份、状态快照、调度器）
  errors.ts       错误类型
  internal.ts     内部状态结构、统计、等待者、deferred
  scheduler.ts    默认调度器（setTimeout / queueMicrotask）
  coordinator.ts  DrainCoordinator 核心状态机
  index.ts        公共入口 + DirectExecutionAdapter + createCoordinator
test/
  helpers.ts                  手动调度器、可控传输适配器、阻塞 handler
  accept-boundary.test.ts     接纳边界与队列继续执行
  graceful-close.test.ts      执行退出+尾块终结的关闭条件
  deadline-force-close.test.ts 期限只缩不延、到期取消/强制关闭、双维度进度
  generation-guard.test.ts    代次守卫与迟到回调
  interleave.test.ts          接纳/排空/最后一块写出的交错场景
  adapter-failure.test.ts     适配器 reject 的计数回退与重试
  group-drain.test.ts         接纳时定组、按组排空、组/全局期限取更早者、重复通知绑定原边界
  real-timer.test.ts          默认调度器（真实定时器）端到端
```

## 核心模型

### 身份与连接组

- `ConnectionId = { id, generation }`：连接逻辑标识 + 单调递增代次。
- `RequestId = { connection: ConnectionId, seq }`：连接内 `seq` 从 1 递增。
- 连接组在 `acceptConnection(id, group)` **接纳时确定且不可变**（默认组为 `"default"`），
  用于按组排空；`drainEpoch` 在每次开始全局或按组排空时递增，GOAWAY 通知携带该值。

### 两级排空与期限

- `drainGroup(group, graceMs)`：同步停止该组新连接与新 RPC，仅对组成员发 GOAWAY，
  其他组不受影响；重复调用只缩短该组期限。
- `drain(graceMs)`：全局排空，停止所有新连接/新 RPC；已被组排空通知过的连接不重复发 GOAWAY。
- 每条连接维护自己的生效期限，取**组期限与全局期限的更早者**，只缩不延；
  统一的单定时器始终对准所有在期连接的最早期限，到期只过期对应连接。
- 首次 GOAWAY 即冻结该连接的接纳边界（最后已接纳序号）、`drainEpoch`，连接代次由
  `ConnectionId` 携带；之后的自动重发、`retryGoAway()` 等重复通知都继续绑定原值。

### 请求终态（四选一，只落定一次）

| 终态 | 触发条件 |
| --- | --- |
| `completed` | handler 已退出 **且** 尾块 `end()` 已落定 |
| `failed` | handler 抛出/拒绝（终态落定后仍受写出关闭条件约束） |
| `cancelled` | 最终期限到期时请求仍在队列或执行中，被 abort |
| `forceClosed` | 强制关闭先于其它终态落定 |

终态落定后，`ctx.write/end` 会被拒绝，迟到的 handler 退出不会覆盖终态。

### 关闭条件

- 优雅关闭：GOAWAY 已落定 + 连接内所有请求已有终态 + 无在途写出；
- 到期后连接置 `expired`，只允许强制关闭，不会再被优雅路径抢先关闭；
- 关闭适配器 reject 时连接保持 `closing`、不计入 `connectionsClosed`，
  可通过 `retryClose()` 重试；GOAWAY 失败可用 `retryGoAway()` 重试。

## 适配器接口（调用方提供）

```ts
interface TransportAdapter {
  sendGoAway(notice: GoAwayNotice): Promise<void>;
  writeChunk(request: RequestId, chunk: Chunk): Promise<void>;
  endResponse(request: RequestId): Promise<void>;
  close(connection: ConnectionId): Promise<void>;
  forceClose(connection: ConnectionId): Promise<void>;
}
interface ExecutionAdapter {
  run(handler: RequestHandler, ctx: RequestContext): Promise<void>;
}
```

模块在每个适配器 Promise 落定前把它计入 `transportOpsInFlight`，
因此“适配器尚未退出”时 `fullyCleaned` 必然为 `false`。

## 快速使用

```ts
import { createCoordinator } from "./src/index.ts";

const coord = createCoordinator(myTransportAdapter);

// 接纳（第二个参数为连接组，接纳时确定，默认 "default"）
const conn = coord.acceptConnection("conn-1", "group-a");
if (conn.ok) {
  const req = coord.acceptRequest("conn-1", async (ctx) => {
    await ctx.write("chunk");
    await ctx.end(); // 尾块终结；handler 返回本身不代表响应完成
  });
  if (!req.ok) throw new Error(`rejected at seq ${req.lastAcceptedSeq}`);
}

// 先按组排空（宽限 5000ms）：只影响 group-a，其他组继续接纳
coord.drainGroup("group-a", 5000);

// 随后可全局排空（宽限 2000ms）：每条连接取两个期限中更早的一个；
// 已通知过的连接不重复发 GOAWAY，重复通知继续绑定原接纳边界与连接代次。
coord.drain(2000);

// 双维度进度（drainedGroups 反映各组级期限）
coord.getStatus();
await coord.waitUntilConnectionsClosed();
await coord.waitUntilExecutionsSettled();
await coord.waitUntilFullyCleaned();
```

确定性测试可注入 `scheduler`（手动时钟/定时器）与 `now`，见 `test/helpers.ts`。

## 验证

```bash
npm test
```

断言失败时 `node --test` 以非零码退出。所有数据均为本地合成数据，
传输与执行全部由测试内适配器提供，不依赖任何外部服务，临时状态不离开工作区。
