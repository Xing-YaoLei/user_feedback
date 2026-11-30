# quorum-result-collector

跨故障域的结果汇集器（Node.js + TypeScript，无第三方依赖）。

## 规则

- 输入固定副本（各属一个故障域）、严格多数阈值、最少故障域数、并发上限与总期限；适配器返回 `{ version, bytes }`。
- 每个副本仅接纳第一份**完整终态**；崩溃、拒绝、畸形结果记为失败副本，结果选定后迟到的投递一律忽略。
- 只有**同版本且逐字节相同**的结果才归入一组。
- 一组副本数达到阈值**且**覆盖足够故障域才成功；数量够而故障域不够时只是候选组，继续等待其他地域的证据。
- 未达到条件的较高版本不能覆盖已经满足条件的组——成功 / 确定无法仲裁 / 取消 / 总期限**只选定一次**结果。
- 副本按给定顺序启动；一个尝试**实际退出**后才释放并发名额。
- 少数派结果不一致时继续收集；只有当所有已有组以及尚未出现的新组，都无法再用未完成及未启动副本凑出合法仲裁时，才提前失败（`no-quorum`）。
- 结果选定后停止新尝试、通过 `AbortSignal` 取消在途操作；后台清理进度可通过 `status()` / `whenIdle()` 查询。

## 运行要求

Node.js ≥ 22.18（内置 TypeScript 类型擦除，可直接运行 `.ts`，无需编译器）。开发环境为 Node v26。

## 命令

```bash
npm test    # 运行全部断言（含交错 / 崩溃 / 期限 / 取消场景），失败时非零退出
npm start   # 运行本地合成数据演示
```

## 模块入口

`src/quorum-collector.ts`：

```ts
import { collectQuorum } from './src/quorum-collector.ts';

const handle = collectQuorum({
  replicas: [{ id: 'r1', faultDomain: 'z1' }, /* ... */],
  majorityThreshold: 3,
  minFaultDomains: 2,
  concurrencyLimit: 3,
  deadlineMs: 2000,
  adapter: async (replica, signal) => ({ version: 1, bytes: new Uint8Array(/* ... */) }),
});

const outcome = await handle.outcome; // success | no-quorum | cancelled | deadline
handle.cancel();                      // 主动取消（幂等）
handle.status();                      // 进度与后台清理状态
await handle.whenIdle();              // 等待在途尝试全部退出
```

## 目录结构

- `src/quorum-collector.ts` — 汇集器实现与类型定义
- `tests/quorum-collector.test.ts` — `node:test` 断言，覆盖候选组等待、分组、并发/顺序、提前失败边界、崩溃、期限与取消
- `examples/demo.ts` — 本地合成数据演示（`npm start`）
