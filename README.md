# quorum-result-collector

跨故障域的结果汇集器（Node.js + TypeScript，无第三方依赖）。

## 规则

- 输入固定副本（各属一个故障域）、严格多数阈值、最少故障域数、并发上限与总期限；单阶段适配器返回 `{ version, bytes }`。
- 每个副本仅接纳第一份**完整终态**；崩溃、拒绝、畸形结果记为失败副本，结果选定后迟到的投递一律忽略。
- 只有**同版本且逐字节相同**的结果才归入一组。
- 一组副本数达到阈值**且**覆盖足够故障域才成功；数量够而故障域不够时只是候选组，继续等待其他地域的证据。
- 未达到条件的较高版本不能覆盖已经满足条件的组——成功 / 确定无法仲裁 / 取消 / 总期限**只选定一次**结果。
- 副本按给定顺序启动；一个尝试**实际退出**后才释放并发名额。
- 少数派结果不一致时继续收集；只有当所有已有组以及尚未出现的新组，都无法再用未完成及未启动副本凑出合法仲裁时，才提前失败（`no-quorum`）。
- 结果选定后停止新尝试、通过 `AbortSignal` 取消在途操作；后台清理进度可通过 `status()` / `whenIdle()` 查询。

## 两阶段适配器（先摘要、后按需取回正文）

副本结果很大时，先拉取每份正文会占满传输名额，因此可选提供 `twoPhaseAdapter`（与单阶段 `adapter` 二选一）：

- 第一阶段 `fetchSummary` 只返回 `{ version, digest }`——版本与内容摘要，不传输完整字节。
- 摘要只用于判定哪些候选组**仍有机会**达到阈值与故障域条件：汇集器据此决定是否值得占用名额去取回正文；摘要组通过 `summaryGroups()` 查看，**不计票**。
- 第二阶段 `fetchBody` 只对仍有机会的候选组按需发起，取回 `{ version, bytes }`；`computeDigest` 用于对正文计算摘要并与承诺的 `digest` 逐字节核验。
- **实际计票仍要求版本与正文核验通过**（正文 `version` 与摘要一致、`computeDigest(bytes)` 与 `digest` 一致），再按正文“同版本且逐字节相同”归组；核验不符（含取回崩溃/畸形）的副本记为失败（计入 `status().mismatches`）。
- 某候选组的摘要即使先达到阈值也不会成功：若一份取回正文与承诺不符，汇集器继续等待仍有机会满足副本数与故障域条件的结果。
- 两个阶段**共用同一并发上限与同一总期限**；正文取回优先于尚未发出的摘要尝试。候选组确定无望时，其在途取回会被 `abort` 中止以腾出名额，但名额仍要等该尝试**实际退出**才释放。

## 运行要求

Node.js ≥ 22.18（内置 TypeScript 类型擦除，可直接运行 `.ts`，无需编译器）。开发环境为 Node v26。

## 命令

```bash
npm test                 # 运行全部断言（含交错 / 崩溃 / 期限 / 取消 / 两阶段核验场景），失败时非零退出
npm start                # 运行单阶段本地合成数据演示
npm run start:two-phase  # 运行两阶段（摘要 + 按需取回正文）演示
```

## 模块入口

`src/quorum-collector.ts`：

```ts
import { createHash } from 'node:crypto';
import { collectQuorum } from './src/quorum-collector.ts';

// 单阶段
const single = collectQuorum({
  replicas: [{ id: 'r1', faultDomain: 'z1' }, /* ... */],
  majorityThreshold: 3,
  minFaultDomains: 2,
  concurrencyLimit: 3,
  deadlineMs: 2000,
  adapter: async (replica, signal) => ({ version: 1, bytes: new Uint8Array(/* ... */) }),
});

// 两阶段：先摘要、后按需取回正文
const sha256 = (bytes: Uint8Array) =>
  new Uint8Array(createHash('sha256').update(bytes).digest());
const twoPhase = collectQuorum({
  replicas: [{ id: 'r1', faultDomain: 'z1' }, /* ... */],
  majorityThreshold: 3,
  minFaultDomains: 2,
  concurrencyLimit: 3, // 摘要尝试与正文取回共用
  deadlineMs: 2000,    // 两个阶段共用同一总期限
  twoPhaseAdapter: {
    fetchSummary: async (replica, signal) => ({ version: 1, digest: sha256(bytes) }),
    fetchBody: async (replica, summary, signal) => ({ version: summary.version, bytes }),
    computeDigest: sha256,
  },
});

const outcome = await twoPhase.outcome; // success | no-quorum | cancelled | deadline
twoPhase.cancel();                      // 主动取消（幂等）
twoPhase.status();                      // 进度、后台清理与两阶段计数（summariesReceived/bodyFetchesStarted/mismatches）
twoPhase.summaryGroups();               // 摘要候选组（只判机会，不计票）
await twoPhase.whenIdle();              // 等待在途尝试全部退出
```

## 目录结构

- `src/quorum-collector.ts` — 汇集器实现与类型定义（单阶段 `adapter` 与两阶段 `twoPhaseAdapter`）
- `tests/quorum-collector.test.ts` — `node:test` 断言，覆盖候选组等待、分组、并发/顺序、提前失败边界、崩溃、期限、取消，以及两阶段的摘要机会判定、正文核验不符、共享名额与中止释放
- `examples/demo.ts` — 单阶段本地合成数据演示（`npm start`）
- `examples/two-phase-demo.ts` — 两阶段本地合成数据演示（`npm run start:two-phase`）
