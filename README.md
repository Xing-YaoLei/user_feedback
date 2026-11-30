# 计数 Bloom 兴趣摘要（Counting Bloom Interest Summary）

面向联邦 Broker 的计数 Bloom 摘要模块。两个主题落在同一组计数位时，撤销其中一个
**只减去该主题自己的一份贡献**，不会把另一个有效订阅的计数清零——允许碰撞、多转发，
始终不漏掉有效订阅（零假阴性，允许 Bloom 固有的假阳性）。

纯 TypeScript、零运行时依赖，基于 Node.js 内置 TypeScript 类型擦除与内置测试框架，
无需安装编译器或任何第三方包。

## 运行环境

- Node.js >= 22.6（开发验证版本：v26.8.1，npm 11.19.0）
- 无需 `npm install`（无第三方依赖）

## 运行测试

```bash
npm test
```

`npm test` 执行 `node --test test/`，运行 `test/` 下全部真实断言，覆盖碰撞计数、
幂等登记/撤销、共享主题最后撤销、位置去重、2000 步随机交错对账、崩溃重放，以及
分步重建的暂停/继续/放弃/预算中止/发布切换/多代次连续重建等场景。增量复制相关测试
额外覆盖：按已发布代次/修订生成稀疏增量、接收侧基线匹配校验、重复与乱序更新不重复
扣减、逐修订随机交错应用、跨修订合并抵消、下溢拒绝、历史窗口裁剪，以及碰撞兴趣
“先增后撤其一、乱序到达、补发整份摘要”过程中另一兴趣全程可转发。断言失败时进程
以非零码退出。

## 快速上手

```ts
import { CountingBloomSummary } from './src/index.ts';
import type { BloomConfig } from './src/index.ts';

// 哈希参数与向量容量由调用方指定
const config: BloomConfig = { size: 64, hashes: 4, seed: 42 };
const summary = new CountingBloomSummary(config);

// 登记身份 = (订阅者, 主题)
summary.register('broker-1', 'orders/eu');
summary.register('broker-2', 'orders/eu'); // 多订阅者共享同一主题
summary.register('broker-1', 'orders/eu'); // 重复登记：无额外影响

// 查询只访问该主题对应的哈希位置，全部 >0 才判“可能有订阅”
summary.hasSubscription('orders/eu'); // true

summary.unregister('broker-1', 'orders/eu'); // 仍有 broker-2，主题贡献保留
summary.unregister('broker-2', 'orders/eu'); // 最后一个撤销：移除主题贡献

// 与按当前有效主题集合直接重建的参考向量逐项对照
summary.verifyCurrent(); // true
```

## 增量复制与路由（按已发布代次/修订）

联邦链路上每次兴趣变化都传整份计数向量代价过高。发送侧按 `(generation, revision)` 只导出
实际变动的槽位；接收侧在基线匹配时增量应用，不匹配时明确拒绝并可改用整份摘要对齐。

```ts
import { CountingBloomSummary, SummaryReplica } from './src/index.ts';

const summary = new CountingBloomSummary({ size: 64, hashes: 4, seed: 42 });
const replica = new SummaryReplica(summary.exportSnapshot()); // 首次对齐

const base = summary.publishedRevision();       // { generation: 0, revision: 0 }
summary.register('broker-1', 'orders/eu');       // 修订 → 1
const delta = summary.exportDelta(base);         // 只含 orders/eu 命中的少量位置
replica.applyDelta(delta).status;                // 'applied'，副本与发送侧逐项一致

// 重复投递同一增量：忽略，绝不重复扣减
replica.applyDelta(delta).status;                // 'duplicate'

// 路由：带着对端已公布的目标修订做判断
const target = summary.publishedState();         // { generation, revision, config }
replica.route('orders/eu', target);              // forward_aligned（对齐且有）
replica.route('absent/topic', target);           // exclude_aligned（对齐且无 → 排除转发）

// 对端重建并更换参数后：旧基线不可生成增量，接收侧用整份摘要重对齐
summary.startRebuild({ size: 256, hashes: 6, seed: 99 }, { batchSize: 10 });
while (true) {
  const p = summary.stepRebuild();
  if (p.phase === 'drain' && p.remaining === 0 && p.pendingChanges === 0) break;
}
summary.publishRebuild();                        // 新代次，revision 从 0 开始

// 接收侧仍停留在旧代次：未对齐 → 保守转发（宁可多转发，不漏转发）
replica.route('orders/eu', summary.publishedState()).outcome; // 'forward_conservative'
replica.applySnapshot(summary.exportSnapshot()).status;       // 'realigned'
replica.route('orders/eu', summary.publishedState()).outcome; // 'forward_aligned'
```

## 分步重建（更换容量 / 哈希参数）

重建期间登记与撤销持续生效，查询始终走原代次；发布之后查询才整体切换到新摘要，
一次查询绝不会混用两代向量。

```ts
// topicBudget：候选可接受的不同有效主题数上限；超出则明确中止候选
summary.startRebuild({ size: 256, hashes: 6, seed: 99 }, { batchSize: 10, topicBudget: 1000 });

let p = summary.getRebuildProgress();
while (p !== null && p.phase !== 'aborted' && !(p.phase === 'drain' && p.remaining === 0 && p.pendingChanges === 0)) {
  p = summary.stepRebuild();   // 可分多次事件循环/任务执行
}

summary.pauseRebuild();        // 暂停（登记/撤销仍正常接收）
summary.resumeRebuild();       // 继续
summary.abortRebuild();        // 放弃：候选丢弃，已接受登记在旧代次继续有效
summary.verifyCandidate();     // 候选与直接重建参考向量逐项对照
const info = summary.publishRebuild(); // 校验通过后切换代次并释放旧向量
```

重建状态机：

```
sweep ──(队列扫完)──> drain(对账重建期间全部登记/撤销) ──> publishRebuild() ──> 新代次
  │                     │
  └── pause ──> paused ─┘                    任一阶段超预算 ──> aborted（旧代次完好）
```

## 语义与设计要点

| 需求 | 实现方式 |
| --- | --- |
| 碰撞多转发、不漏订阅 | 每个槽位是计数器而非二值位；主题加入时各位置 `+1`，撤销时各 `-1` |
| 重复登记/撤销幂等 | 每主题维护订阅者 `Set`，重复操作直接返回 `changed: false` |
| 共享主题最后撤销才移除贡献 | 仅当订阅者集合由 1 变 0 时才回写向量 |
| 同主题重复命中同位置只计一次 | `bloomPositions` 对双重哈希派生位置去重，每主题按去重位置贡献 |
| 参数由调用方指定 | `BloomConfig { size, hashes, seed }`，构造与每次重建均可指定 |
| 查询只访问对应哈希位置 | `hasSubscription` 仅读取该主题派生位置，任一为 0 即无订阅 |
| 与直接重建一致 | `buildReferenceVector` 绕过增量簿记直接重建；`verifyCurrent/verifyCandidate` 逐项对照 |
| 重建不混用两代 | 查询在单次调用内固定代次引用；重建写入候选，发布前对外不可见 |
| 超预算明确中止 | sweep 与 drain 接受新主题前检查 `topicBudget`，中止后旧代次与已接受登记不受影响 |
| 切换后释放旧向量 | 发布时清空旧 `Uint32Array` 与簿记 Map，仅保留新代次引用 |
| 崩溃恢复 | 所有变更基于确定性的 (subscriber, topic) 操作，重放操作日志即可得到相同向量（见测试） |
| 增量只传变动位置 | `exportDelta` 从修订变化日志合并出稀疏 `{position, delta}[]`，未变槽位不发送、往返抵消不发送 |
| 接收侧基线匹配才应用 | `applyDelta` 校验同代次、同参数、`fromRevision == 本地修订`，任一不符返回明确状态且不写入 |
| 重复/乱序不重复扣减 | 目标修订不新 → `duplicate`；基线超前后落后 → `out_of_order`；均保持本地向量不变 |
| 下溢整体拒绝 | 应用前先扫描全部条目，任一槽位将为负则整体拒绝，绝无部分写入 |
| 重建/参数变化重新对齐 | 新代次修订从 0 开始；`exportDelta` 拒绝旧基线，`applySnapshot` 整份替换并返回 `realigned` |
| 路由保守兜底 | 仅当副本与对端公布的目标修订完全对齐时才可排除转发，否则一律 `forward_conservative` |

## 模块入口

- `src/index.ts` — 统一导出 `CountingBloomSummary`、`SummaryReplica`、哈希工具与全部公共类型
- `src/bloom.ts` — 摘要核心、重建状态机与发送侧增量生成
- `src/replica.ts` — 接收侧副本：增量应用、整份摘要重对齐与路由判断
- `src/config.ts` — 配置校验与参数一致性比较
- `src/hash.ts` — MurmurHash3 32 位与 Kirsch–Mitzenmacher 双重哈希定位
- `src/types.ts` — `BloomConfig`、`SummaryDelta`、`ApplyResult`、`RouteDecision` 等公共类型

### 增量复制与路由（发送侧）

```ts
class CountingBloomSummary {
  // ...既有 API...
  readonly revision: number
  publishedRevision(): PublishedRevision          // { generation, revision }
  publishedState(): PeerSummaryState              // 含 config，供路由判断
  readonly revisionHistoryFloor: number
  canExportDelta(from: PublishedRevision): boolean
  exportDelta(from: PublishedRevision, toRevision?: number): SummaryDelta
  exportSnapshot(): SummarySnapshot               // 整份摘要，用于首次/重对齐
}
```

- 修订号在单代次内从 0 开始；每次“主题首次出现/最后消失”导致向量实际变化时 `+1`，
  重复登记/撤销等无变化操作不产生修订。
- `exportDelta(from)` 从基线修订起合并变化日志，跨多个修订时按位置抵消；
  `+1` 后又 `-1` 的位置不会出现在增量里，因此“链路上只有几个位置变动”时增量很小。
- `exportDelta` 只有在 `from.generation === 当前代次` 且基线仍在历史窗口内时才可用，
  否则抛出异常，提示改用 `exportSnapshot()`。
- 重建发布后新代次是一次全新的发布序列：`revision` 从 0 重新开始，接收侧以整份摘要对齐。

### 接收侧副本与路由

```ts
class SummaryReplica {
  constructor(snapshot: SummarySnapshot)          // 首次对齐
  readonly generationId: number
  readonly revision: number
  readonly config: BloomConfig
  publishedRevision(): PublishedRevision
  snapshotVector(): Uint32Array
  exportSnapshot(): SummarySnapshot
  hasSubscription(topic: string): boolean
  applyDelta(delta: SummaryDelta): ApplyResult
  applySnapshot(snapshot: SummarySnapshot): ApplyResult
  isAligned(target: PeerSummaryState): boolean
  route(topic: string, target: PeerSummaryState): RouteDecision
}
```

`applyDelta` 只有在本地基线与参数完全匹配时才会应用，其余情况返回明确状态且**不改变
本地向量**：

| 状态 | 含义 | 是否改变本地 |
| --- | --- | --- |
| `applied` | 基线匹配（同代次、同参数、`fromRevision == 本地修订`），已应用 | 是 |
| `duplicate` | 目标修订不新于本地（重复投递或更旧），忽略，**不重复扣减** | 否 |
| `out_of_order` | 基线超前（缺中间增量）或落后（重叠更新） | 否 |
| `generation_mismatch` | 代次不同（对端已重建发布），需整份摘要 | 否 |
| `config_mismatch` | 哈希参数不同，稀疏位置不可解释，需整份摘要 | 否 |
| `underflow` | 应用后会出现负计数，整体拒绝、无部分写入 | 否 |
| `invalid` | 结构非法（越界、零变化、重复位置、长度不符等） | 否 |

`applySnapshot` 用于首次对齐、代次切换或参数改变后的重新对齐：代次/参数变化时整份替换
并返回 `realigned`；同代次同参数且修订更新时整份替换并返回 `applied`；修订不新时返回
`duplicate`。

`route(topic, target)` 依据对端**已公布的目标修订**判断：

- `isAligned(target)`（代次、修订、参数三者一致）时按副本向量判断：对端摘要显示无此兴趣
  → `exclude_aligned`（排除转发），否则 `forward_aligned`。
- 未对齐（缺增量、乱序、代次/参数变化等）时 → `forward_conservative`，**保守转发**，
  宁可多转发也不漏转发。

### 主要 API（完整）

```ts
class CountingBloomSummary {
  constructor(config: BloomConfig)
  register(subscriber: string, topic: string): MutationResult
  unregister(subscriber: string, topic: string): MutationResult
  hasSubscription(topic: string): boolean
  subscriberCount(topic: string): number
  readonly hasActiveTopics: boolean
  readonly activeTopicCount: number
  readonly generationId: number
  readonly config: BloomConfig
  readonly revision: number
  publishedRevision(): PublishedRevision
  publishedState(): PeerSummaryState
  readonly revisionHistoryFloor: number
  canExportDelta(from: PublishedRevision): boolean
  exportDelta(from: PublishedRevision, toRevision?: number): SummaryDelta
  exportSnapshot(): SummarySnapshot
  getGenerationInfo(): GenerationInfo
  buildReferenceVector(config?: BloomConfig): Uint32Array
  verifyCurrent(): boolean
  verifyCandidate(): boolean
  snapshotVector(): Uint32Array
  snapshotCandidateVector(): Uint32Array
  queryCandidate(topic: string): boolean
  startRebuild(newConfig: BloomConfig, options?: RebuildOptions): RebuildProgress
  stepRebuild(): RebuildProgress
  pauseRebuild(): RebuildProgress
  resumeRebuild(): RebuildProgress
  abortRebuild(): RebuildProgress
  publishRebuild(): GenerationInfo
  getRebuildProgress(): RebuildProgress | null
}
```

## 说明

- 哈希实现为 MurmurHash3 x86 32 位，字符串按 UTF-16 代码单元编码；位置派生采用
  `g_i(x) = (h1(x) + i·h2(x)) mod m` 的双重哈希，同一身份在同一代次内映射稳定。
- 计数向量使用 `Uint32Array`；正常使用下计数不会下溢，内部检测到下溢会直接抛错
  （代表不变量被破坏），而不是静默回绕。
- 所有数据结构与测试数据均保存在本工作区内，不访问任何外部服务。
