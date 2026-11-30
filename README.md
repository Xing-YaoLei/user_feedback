# 服务网格节点健康与选路模块

根据真实调用结果调整可选节点：**按「节点 × RPC 方法」分别维护**滑动窗口评分、连续失败隔离
（按轮次退避、名额上限）、隔离到期后的受控探测恢复。同一端点（节点）的各 RPC 方法共享
探测名额；凭证绑定方法、节点代次与健康阶段，迟到结果只进诊断记录。

## 运行环境

- Node.js ≥ 22.6（开发验证使用 v26.8.1），利用内置 TypeScript 类型擦除直接运行 `.ts`，无需编译器、无第三方依赖。
- 测试使用 Node 内置测试框架（`node:test`）+ 本地合成数据与调用方适配器，不依赖真实外部服务。

## 验证与启动

```bash
npm test    # 运行全部真实断言（含方法维度单元测试与交错/崩溃叙事场景），断言失败时非零退出
npm start   # 运行演示脚本（写隔离读不中断 → 读写争抢端点探测名额 → 探测恢复，打印事件轨迹与快照）
```

## 模块入口

- `src/index.ts` → `createHealthRouter(config)` / `HealthRouter` / `DEFAULT_METHOD`
- `src/health-router.ts` → 全部类型与实现

```ts
import { createHealthRouter } from './src/index.ts';

const router = createHealthRouter({
  clock: () => now,                 // 时钟由调用方注入
  policy: {
    windowMs: 300,                  // 滑动统计窗口（按方法）
    consecutiveFailureThreshold: 2, // 连续失败阈值（按方法）
    maxIsolations: 2,               // 隔离数量上限（按服务，跨节点跨方法计方法数）
    baseIsolationMs: 200,           // 隔离期基础时长（按连续轮次指数退避、封顶）
    isolationBackoffFactor: 2,
    maxIsolationMs: 1000,
    probe: {
      concurrency: 2,               // 单端点（节点）探测并发上限，同节点各方法共享
      successThreshold: 2,          // 单方法恢复所需有效成功数
      roundMs: 100,
    },
  },
  services: {
    svc: {
      regionPriority: ['east', 'west'],          // 地域优先级
      nodes: [{ id: 'a', region: 'east', generation: 1 }], // 节点代次
    },
  },
});

// 方法通过选路及探测请求传入；不传方法时使用 DEFAULT_METHOD，行为与无方法维度时完全一致
const traffic = router.acquire('svc', { method: 'write' });
const probe = router.acquireProbe('svc', { method: 'write' });
```

## API 摘要

| 方法 | 说明 |
| --- | --- |
| `acquire(service, { method?, allowDegraded? })` | 领取指定方法的流量凭证。仅在该方法健康的节点中按地域优先级 + 节点ID 选路；无健康候选且显式 `allowDegraded` 时在该方法的待隔离节点中按失败评分 + 节点ID 稳定选择；否则返回 `unavailable` |
| `acquireProbe(service, { method? }?)` | 领取探测凭证。探测名额按**端点共享**：同节点各方法在途探测合计不超过 `probe.concurrency`；候选按节点ID + 方法名稳定排序，`method` 可限定只探测指定方法；无名额返回 `none` |
| `report(credential, outcome)` | 报告结果：`success` / `remote-error` / `cancelled` / `local-timeout`，按凭证所属方法、节点代次、阶段结算。未知凭证抛错 |
| `setNodes(service, nodes)` | 更新节点集合；代次变更视为新节点并重置全部方法的健康状态 |
| `inspect(service)` | 快照：各方法选路视图（`methodRoutes`）、各节点各方法状态/阶段/评分/窗口计数/探测轮，以及端点共享在途名额（`probeInFlight` / `probeCapacity`） |
| `events()` / `diagnostics()` | 状态迁移事件轨迹（均带 `method`）、迟到/重复结果的诊断记录 |
| `tick()` | 显式推进时钟驱动的迁移（每次调用其它方法时也会惰性推进） |

## 关键语义

- **方法维度健康**：采样、连续失败计数、隔离/待隔离/探测/恢复状态全部按「节点 + 方法」
  分别维护。写方法隔离后，同节点读方法仍然健康并继续承接正常流量。方法在首次
  `acquire` / `acquireProbe` 时惰性注册。
- **端点共享探测名额**：`probe.concurrency` 按节点（端点）计，同一节点上所有方法的在途
  探测合计不得超过该值；单个方法的成功累计、失败重隔离、轮次截止仍按方法独立结算。
  取消 / 本地超时的探测把名额归还给端点，同端点其它方法可以补充。
- **滑动窗口**：远端结果（成功/远端错误）按完成时刻进入该方法的窗口，
  评分 = 远端错误 / 有效样本；调用方取消与本地排队超时单独计数，不进窗口。
- **隔离**：某方法连续远端失败达阈值 → 该方法隔离；隔离期 `base * factor^(轮次-1)` 封顶。
  名额（isolated + probing 的方法数，跨节点跨方法）触顶后，其余异常方法保持**待隔离**，
  该方法的普通选路避开；名额释放后按错误率高→低、节点ID 小→大、方法名 小→大补入。
- **探测恢复**：方法隔离到期开启一轮探测（有截止时间），累计 `successThreshold` 个有效
  成功才恢复；任一远端失败或截止到达 → 该方法重新隔离（轮次 +1），不牵连同节点其它方法。
- **凭证结算**：凭证绑定 RPC 方法、节点代次与健康阶段（每次状态迁移阶段 +1）。
  旧代次 / 旧阶段的迟到结果、重复报告只进诊断记录——不能关闭新的隔离轮次，
  也不占用当前代次/当前轮的探测名额。
- **一致性**：多个结果同时完成时按 report 顺序逐个原子应用，状态转换与其后的选路结果彼此一致。

## 目录结构

```
src/health-router.ts          核心实现（类型 + HealthRouter + createHealthRouter）
src/index.ts                  模块入口（re-export）
src/demo.ts                   演示脚本（npm start）
test/health-router.test.ts    基线单元测试（窗口/阈值/上限/退避/探测/凭证/一致性，默认方法）
test/scenario.test.ts         基线跨地域交错场景
test/method-router.test.ts    方法维度单元测试（读写隔离独立、端点名额争抢、换代次诊断等）
test/method-scenario.test.ts  方法维度叙事场景：读流量不中断、读写先后待探测争抢唯一名额、
                              替换节点后旧代次结果只进诊断且当前代次按当前凭证推进
```
