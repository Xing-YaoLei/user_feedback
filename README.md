# config-rollout-batcher

冗余组感知的**配置推送分批下发规划器**（Node.js，零运行时依赖，ESM）。

配置推送会让目标实例暂时退出就绪。本项目负责把目标实例拆成一个个可安全下发的批次：

- 输入：目标实例、实例所属的冗余组（**一个实例可同时属于两个组**）、每组必须保持的**就绪下限 `minReady`** 与**并行上限 `maxParallel`**、以及同批择取的**优先顺序**；
- 每一批在**全体成员进入更新后**，每个相关组仍必须保有 `minReady` 个就绪名额，且组内同时更新数不超过 `maxParallel`（含上一批尚未回执的在途实例）；
- 批次回执**可能只确认部分实例恢复**：运行器按新状态继续规划下一批，与失败实例无关的组可以先推进；
- 同批严格按给定优先顺序贪心择取可更新项；
- 无法继续推进时，输出**具体实例被哪些组、哪条约束卡住**（带当前计数与缺口），供值班员处理；值班员可对失败实例执行 `requeue` / `mark-ready` 后继续。

## 快速开始

要求 Node.js >= 20（开发环境为 Node.js 26）。无需安装依赖。

```bash
npm test            # 运行 34 个 node:test 测试用例（node:assert/strict 真实断言），失败时退出码非 0
npm run demo        # 运行端到端演示（脚本化回执 + 可控时钟 + 值班重试闭环）
npm run plan:stall  # 查看“所有实例都被下限卡住”的规划与值班报告
npm run run:headline# 用 examples/script-headline.json 跑完整脚本化编排（受阻退出码 2）
```

也可以直接用 CLI：

```bash
node src/cli.js plan examples/spec-headline.json     # 输出首批规划 JSON
node src/cli.js plan examples/spec-stall.json        # 受阻场景：JSON + stderr 可读卡点报告
node src/cli.js run examples/spec-headline.json examples/script-headline.json
node src/cli.js report <plan.json>                  # 把规划 JSON 渲染成值班文本
```

CLI 退出码：`0` 成功/规划输出；`2` 编排结束但未全部恢复（有卡点或失败实例）；`1` 用法或规格错误。

## 输入规格

```js
const spec = {
  // 同批择取的优先顺序，越靠前越优先；可省略（改用 instance.priority 或数组顺序）
  priorityOrder: ['a1', 'a2', 'x', 'b1', 'a3', 'b2'],

  instances: [
    { id: 'a1', groups: ['rg-a'] },
    { id: 'x',  groups: ['rg-a', 'rg-b'] }, // 同时属于两个冗余组
    // priority: 1, // 可选数字，越小越优先（仅在没有 priorityOrder 时作为排序键）
  ],

  groups: {
    'rg-a': { minReady: 2, maxParallel: 2 }, // 就绪下限 / 同组并行更新上限
    'rg-b': { minReady: 1, maxParallel: 2 },
  },
};
```

校验规则（`validateSpec` 会一次性聚合全部结构错误并抛出 `RolloutValidationError`）：

- 实例 `id` 非空且唯一；`groups` 为非空字符串数组，引用的组必须在 `groups` 中定义；
- `minReady` 为非负整数，`maxParallel` 为正整数；
- `priorityOrder` 中的 id 必须存在且不重复。

> `minReady` 大于组规模这类“语义上不可能满足”的配置不会在校验阶段报错，而是在规划结果中把每个实例标记为被该组 `min-ready` 卡住——这正是需要值班员看到的诊断。

## 核心语义

### 实例状态机

```
pending ──markDispatched(整批)──▶ updating ──回执 ok=true──▶ updated（重新就绪）
   ▲                                │
   │                                └──回执 ok=false──▶ failed（不就绪，待人工）
   └──────── operator requeue ◀──────┘
operator mark-ready: failed/updating ──▶ updated（人工确认恢复）
```

- `pending` 与 `updated` 都计为**就绪**；`updating`、`failed` 不就绪；
- 只有 `pending` 实例会被选为新批次；`updated` 不重复下发；`updating/failed` 不自动重选。

### 批次可行性（规划器对每个候选、每个所属组投影）

设当前组 `g` 就绪数 `readyNow`、在途更新数 `inFlightNow`，本批（含已贪心选中的成员与当前候选）落入该组的数量为 `k`：

```
readyAfter     = readyNow     - k          // 全体进入更新后
inFlightAfter  = inFlightNow  + k
可行 ⇔ readyAfter    >= groups[g].minReady
      且 inFlightAfter <= groups[g].maxParallel
```

两条约束都会产生结构化卡点：

| reason | 含义 | 关键字段 |
| --- | --- | --- |
| `min-ready` | 进入更新后就绪名额低于下限 | `minReady, readyBefore, batchSizeInGroup, readyAfter, deficit` |
| `max-parallel` | 同时更新数超过并行上限（含历史在途） | `maxParallel, updatingBefore, batchSizeInGroup, updatingAfter, excess` |

### 择批算法

1. 按优先顺序得到候选序列（`priorityOrder` 下标 → 未列出者按 `instance.priority`/数组下标，稳定排序）；
2. 依次尝试把候选加入当前批次，用上述投影做增量校验；
3. 可行则入选；不可行则在 `decisions[].blockers` 中记录**相对本批已选集合**的违例（解释“为什么这一批没带上它”）；
4. 另外对每个候选做“单独进入当前状态”的评估，得到 `plan.blocked`——当前状态下连一个都无法起步的硬卡点，即终端值班视图；
5. `batch` 为空且仍有 `pending` 时 `plan.stalled = true`。

## 模块 API

入口 `src/index.js`（package `main` / `exports['.']`）：

```js
import {
  validateSpec,            // 校验并归一化规格，返回带索引的 NormalizedSpec
  createInitialState,      // 由规格创建初始状态（全部 pending）
  markDispatched,           // 纯迁移：整批 pending -> updating
  applyReceipts,           // 纯迁移：应用回执（可只覆盖部分实例）
  applyOperatorAction,     // 纯迁移：requeue / mark-ready
  planBatch,               // ★ 纯规划：返回 { batch, decisions, blocked, stalled, allUpdated, groupStatus }
  evaluateCandidate,       // 评估某实例加入给定已选批次的卡点
  formatBlockedReport,     // 卡点 -> 值班可读中文文本
  RolloutRunner,           // 有状态编排循环
  RolloutStalledError,     // throwOnStall 时抛出，携带 report
  ScriptedAdapter,         // 测试/演示用脚本回执适配器
  createManualClock,       // 可控时钟 { now, advance, setTime }
  createSystemClock,
} from './src/index.js';
```

### 纯规划示例

```js
import { planBatch, createInitialState, formatBlockedReport } from './src/index.js';

const state = createInitialState(spec);
const plan = planBatch(state, spec);

console.log(plan.batch);   // 例如 ['a1', 'a2', 'b1', 'b2']
console.log(plan.stalled); // false

for (const d of plan.decisions.filter((d) => !d.selected)) {
  console.log(d.id, d.blockers.map((b) => `${b.group}:${b.reason}`));
}
if (plan.blocked.length) console.log(formatBlockedReport(plan));
```

所有规划/状态函数都是**纯函数**（返回新对象，不修改输入），可以在任意状态快照上重放。

### 完整编排 + 自定义适配器

适配器只需实现一个方法：

```js
/**
 * @param {string[]} batch  本批实例（已被标记为 updating）
 * @param {{round:number, state:RolloutState, clock:Clock, spec:NormalizedSpec}} ctx
 * @returns {Promise<Receipt[]> | Receipt[]}
 *   回执可只覆盖部分实例；也可包含更早批次迟到的回执。
 *   Receipt = { instanceId, ok:true, at?, note? }
 *           | { instanceId, ok:false, error?, at? }
 */
const realAdapter = {
  async pushBatch(batch, ctx) {
    const res = await fetch('https://config.example.com/rollout/push', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ batch, round: ctx.round }),
    });
    if (!res.ok) throw new Error(`push failed: ${res.status}`);
    return (await res.json()).receipts;
  },
};

const runner = new RolloutRunner(spec, realAdapter, {
  clock: createSystemClock(),   // 可选；测试用 createManualClock()
  onEvent: (event) => auditLog.append(event), // 可选事件流
  throwOnStall: false,          // 默认 false：受阻时返回 result；true 时抛 RolloutStalledError
  maxRounds: 1000,              // 防死循环兜底
});

const result = await runner.run();
// result.status: 'completed' | 'stalled'
// result.batches: string[][]        实际下发的批次序列
// result.state:   最终状态
// result.report: { blockedInstances, failures, stillUpdating, groupStatus }
// result.events / result.rounds: 完整事件与回执记录

if (result.status === 'stalled') {
  console.log(formatBlockedReport({ blocked: result.report.blockedInstances, batch: [] }));
  // 值班处理后：
  runner.applyOperatorAction({ type: 'requeue', ids: ['a1'] }); // 或 { type:'mark-ready', ids:[...] }
  const again = await runner.run(); // 从当前状态继续，批次/事件历史累积
}
```

`RolloutRunner` 的循环严格对应题面流程：规划 →（全部完成则结束 / 空批则出报告）→ 整批置为 `updating` → `adapter.pushBatch` → `applyReceipts` → 重新规划。

### 脚本化适配器（测试 / 演练 / 离线演示）

```js
import { ScriptedAdapter } from './src/index.js';

// 方式一：按调用次序给出回执数组；数组耗尽后复用最后一步
const adapter = new ScriptedAdapter([
  [{ instanceId: 'a1', ok: false, error: 'boom' }, { instanceId: 'a2', ok: true }],
  [{ instanceId: 'x', ok: true }, { instanceId: 'b2', ok: true }], // 含上批迟到回执
]);

// 方式二：函数脚本，可按批次/轮次/上下文动态决定
const adapter2 = new ScriptedAdapter((batch, ctx, callIndex) => {
  ctx.clock.advance(1000); // 配合 createManualClock 控制时间戳
  return batch.map((id) => ({ instanceId: id, ok: true }));
});

adapter.calls; // [{ batch, ctx }, ...] 供断言
```

## 场景覆盖对照

| 题面要求 | 覆盖位置 |
| --- | --- |
| 输入实例 / 冗余组 / 就绪下限 / 并行上限 | `src/spec.js`；`test/spec.test.js` |
| 一个实例同时属于两个组，批后两组都保名额 | `test/planner.test.js`「一个实例属于两个组」；`examples/spec-headline.json` |
| 同批按给定优先顺序择取可更新项 | `test/spec.test.js`（排序）、`test/planner.test.js`（headline 贪心批次） |
| 全体进入更新后各组仍满足下限/上限 | `test/planner.test.js` 投影断言；`src/planner.js` `evaluateCandidate` |
| 回执只确认部分恢复，下一批按新状态继续 | `test/runner.test.js` headline 时钟用例（b2 缺席、迟到回执） |
| 可先推进与失败实例无关的组 | `test/runner.test.js` independent 场景（gA 失败 → gB 的 b2 照常下发） |
| 无法推进时给出被哪些组卡住的实例 | `test/planner.test.js` floor-lock / cap 用例；`test/runner.test.js` 端到端报告；`examples/spec-stall.json` |
| 值班员处理后继续 | `test/runner.test.js` mark-ready / requeue 闭环；`examples/demo.js` |
| 可控时钟 / 数据 / 适配器 | `src/clock.js` `createManualClock`；`src/adapters/scripted.js`；`test/` 全部使用脚本适配器与 JSON 夹具 |
| `npm test` 真实断言、失败非零退出 | `package.json` → `node --test test/`（node:test + node:assert/strict） |

## 项目结构

```
package.json            入口/脚本/ bin: config-rollout
README.md               本文档
src/
  index.js              公共 API 导出
  spec.js               规格校验与优先级/索引归一化
  state.js              状态机与纯迁移（回执、值班操作）
  planner.js            约束投影、贪心择批、卡点诊断、文本报告
  runner.js             RolloutRunner 编排循环 / 事件 / 结果
  clock.js              系统时钟与可控手动时钟
  cli.js                config-rollout plan|run|report
  adapters/scripted.js 脚本化回执适配器
examples/
  spec-headline.json    6 实例 / 2 组 / 双组成员 x 的主场景
  script-headline.json   对应的脚本回执（部分恢复 + 失败 + 迟到回执）
  spec-stall.json       全量卡点场景（下限=组规模，含双组实例）
  demo.js               端到端叙事演示（含值班重试），npm run demo
test/                   node:test 测试（*.test.js）+ JSON 夹具
test-support/fixtures.js  测试共享场景规格
```

## 设计边界说明

- 规划器是**单批贪心**：严格尊重给定优先序，不做全局最优组合搜索——这与题面“同批按给定优先顺序择取可更新项”一致；高优先实例因容量落选时，报告区分“本批叠加违例”（`decisions`）与“当前状态硬卡点”（`blocked`）。
- 运行器不内置真实网络/定时器：回执边界完全由适配器决定，便于用脚本适配器做确定性测试；接入真实系统时把推送与回执轮询封装进 `pushBatch` 即可。
- 所有状态迁移与规划均为纯函数/不可变更新，临时数据与夹具都在本工作区内，无外部依赖、无网络访问。
