# request-mirror

在 Node.js 上镜像一条**一次性请求字节流**：正式请求照常按自己的速度推进，镜像只是旁路观察者。镜像的准备、失败、超时、截断与清理都不会改变正式响应，也不会拖慢正式读取。

零依赖，仅使用 Node 内置能力；模块与测试均为可直接运行的 TypeScript（Node ≥ 22.6 的类型擦除支持，已在 Node v26.8.1 验证）。

## 快速开始

```bash
npm test        # 运行全部真实断言（本地合成数据 + 调用方适配器，无外部服务）
```

可选的严格类型检查（需要本地安装 `typescript`）：

```bash
npm run typecheck
```

## 模块入口

```ts
import { createRequestMirror, oneShotStream } from './src/index.ts';

const engine = createRequestMirror(primaryAdapter, mirrorAdapter /* 可省略 */, {
  maxLagBytes: 64 * 1024,      // 镜像待消费缓冲上限，超出立即截断
  mirrorTimeoutMs: 5_000,      // 镜像准备预算
  cleanupGraceMs: 5_000,       // 停止后等待适配器退出的观察预算（默认同 mirrorTimeoutMs）
  maxConcurrentMirrors: 2,     // 以“尚未实际退出”的适配器计数
});

const result = await engine.forward({
  headers: { 'content-type': 'text/plain' },
  read: () => oneShotStream(requestBodyIterable),   // 或 body: Readable
  signal: callerSignal,
});

result.response;          // 正式响应：唯一对外响应
result.mirror;           // 请求结束时点的镜像状态快照
await result.waitForMirror(); // 可选；正式链路从不调用它
```

### 适配器契约

- `PrimaryAdapter.send(request, signal)` → `PrimaryExchange`
  - `write(chunk)` / `end()`：正式链路的**唯一背压源**，引擎逐块 `await`。
  - `response`：唯一对外响应（`ForwardResult.response` 即此对象，不做包装）。
  - `close()`：任何终止路径上的清理钩子。
- `MirrorAdapter.send({ headers, input, signal })` → `MirrorResponse`
  - `input` 是与正式链路**同序同一批字节**的按需异步流；只有镜像真正拉取时才计入“已转发”，因此滞后可测量、可限界。
  - `status` 可在正文写入前提前返回；`exited`（或 `body` 迭代完成）表示适配器**真正退出**。仅凭提前到达的成功响应头不足以判定完整。
  - `close()`：取消时的应急清理；即使抛错也不影响正式响应。

## 行为保证

| 场景 | 行为 |
| --- | --- |
| 镜像准备 | 不阻塞正式调用。若首块到达前尚未准备好，放弃本次镜像；迟到的 `send()` 结果仍会被关闭并回收。 |
| 字节顺序 | 启用镜像后按与正式链路相同的顺序转发，每块仅在镜像拉取后计为已转发。 |
| 落后缓冲 | 超过 `maxLagBytes` 立即取消镜像并记为截断（`stopReason.kind === 'lag'`），正式读取**不会**暂停等待。 |
| 正式背压 | 只有正式 `write()` 决定节奏，镜像消费跑在独立路径上，永不被正式泵 `await`。 |
| 镜像失败/超时/清理 | 不改变正式响应；错误被隔离。 |
| 正式取消 | 通知双边（正式信号与镜像 `signal` 均中止），调用方收到 `RequestAbortedError`。 |
| 正式响应结束 | 不等待镜像结果；`forward()` 返回时镜像可能仍在运行。 |
| 并发计数 | 按“尚未实际退出”的适配器计数；满额时直接跳过新镜像（`stopReason.kind === 'capacity'`）；取消不会提前释放名额。 |
| 状态查询 | `not-started` / `complete` / `truncated` / `still-cleaning` 四态互斥；`cleanupPending` 单独表示资源是否仍被占用。 |
| 完成判定 | 需同时满足：全部输入字节被镜像消费、END 标记已送达，且（若适配器提供退出信号）适配器已实际退出。 |

### 状态字段说明

- `state`：四态之一。
  - `not-started`：从未启动（无适配器、容量跳过、准备前放弃、准备失败）。
  - `still-cleaning`：已启动且尚无停止决定（运行时）。
  - `truncated`：启动后被提前停止（滞后 / 错误 / 超时 / 取消）。
  - `complete`：输入全部消费、END 已送达，且适配器已退出（若其提供退出信号）。
- `cleanupPending`：该尝试是否仍占并发名额（适配器是否尚未真正退出）。
- `outcome` / `truncated`：终态分类，可能早于 `state` 变为终态可见。
- `allBytesForwarded` / `endDelivered` / `allInputDelivered`：输入是否完整传递。
- `forwardedBytes` / `totalInputBytes` / `bufferedBytes` / `maxBufferedBytes`：字节账目。
- `stopReason.kind`：`no-adapter` `capacity` `abandoned-before-start` `prepare-failed` `lag` `mirror-error` `incomplete-input` `timeout` `primary-cancelled` `primary-failed` `disposed`。

## 目录结构

```
src/index.ts             模块入口：引擎、镜像状态机、按需镜像输入队列
test/harness.ts          本地合成适配器（主 / 镜像）与辅助工具
test/mirror.test.ts      行为测试（32 个用例）
test/interleaving.test.ts 并发交错与崩溃场景（9 个用例）
examples/demo.ts         可运行示例（node examples/demo.ts）
scripts/repeat-check.ts  重复运行以排查偶发失败
```

## 测试覆盖要点

- 正常镜像：同序同字节、完整状态与退出观察。
- 慢镜像：正式字节轨迹与无镜像运行完全一致；滞后触发截断；高水位上报。
- 迟到准备：首块前未就绪即放弃；迟到结果仍被关闭并释放名额。
- 失败隔离：准备失败、消费失败、`close()` 抛错、永不退出。
- 取消：正式取消同时通知双边；正文失败中止镜像。
- 正式完成不等镜像：响应先返回，`waitForMirror()` 另行观察。
- 并发：满额跳过；取消不提前腾名额；放弃后迟到结果仍占名额直至回收。
- 完成证据：提前成功响应头不算完整；仅 `body` 退出信号可判定完整。
- 轨迹对比：健康镜像与停滞镜像下，正式写入序列与耗时一致。
- 交错与崩溃：多请求并发下逐请求字节轨迹、容量跳过、适配器同步抛错、
  退出拒绝、消费中崩溃、重复消费同一镜像输入、取消与响应竞态。
