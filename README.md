# CODE-235 配置包发布、读取与回退

> 需求原文：应用侧用一份小配置引用团队共用片段，片段也能引用其他片段。实现配置包发布、读取和回退。草稿可以引用片段名的最新版本，发布时应把整条引用链确定到具体版本，并固定这次组合。运行时读到的包要可以解释任意值来自哪个版本的哪一处。后来单独更新共用片段后，回退应用仍应得到此前实际读取的所有值。引用环或保留期限外已回收的片段要列出具体链路，此时跳过回退并保留当前发布。有三层引用时，即使最深一层后来更新，回退结果也要指向原版确认过的片段。

本项目是一个**零第三方依赖**的 Node.js（ESM）实现：文件型持久化、可控时钟、跨进程写锁、逐值来源追溯、按钉定版本回退、引用环与保留期回收链路拦截。

- 运行环境：macOS / Node.js ≥ 20.19（在 Node v26.8.1 + npm 11 上验证）
- 测试：`npm test`（Node 内置测试框架 + 真实断言，失败时非零退出）
- 端到端演示：`npm run demo`（可控时钟跑通题面全部情形）

---

## 1. 一分钟快速体验

```bash
npm run demo
```

演示脚本使用**可控时钟**在工作区 `.tmp/demo/` 中按时间线走完：三层引用钉版本 → 逐值来源解释 → 最深片段更新后回退 → 引用环拦截 → 过保留期回收后回退拦截。脚本内含断言，任何不变量被破坏都会非零退出。

也可以直接跑测试：

```bash
npm test
```

## 2. 作为 Node.js 模块使用

入口：`import { ConfigPackage } from './src/index.js'`（包名 `code-235-config-package`，`package.json` 的 `main` 指向 `src/index.js`）。

```js
import { ConfigPackage, ManualClock } from './src/index.js';

// dataDir 是本次运行的数据目录（测试/演示都放在工作区内的临时目录）
const clock = new ManualClock(Date.parse('2026-01-01T00:00:00Z'));
const pkg = new ConfigPackage({
  dataDir: './data',          // 缺省 ./config-data
  clock,                     // 缺省 SystemClock；测试用 ManualClock 固定时序
  retentionMs: 30 * 24 * 3600 * 1000, // 片段版本保留期，默认 30 天
});

// 1) 发布团队共用片段（版本不可变；更新 = 发布新版本）
await pkg.publishFragment({
  name: 'team.storage',
  version: '1.0.0',
  content: { dsn: 'postgres://old/app', pool: 8 },
});

// 2) 片段也能引用其他片段；spec 省略或 'latest' 表示“发布瞬间的最新版”
await pkg.publishFragment({
  name: 'team.middleware',
  version: '1.0.0',
  content: { retries: 3 },
  refs: [{ name: 'team.storage', spec: 'latest', mount: 'store' }],
});

// 3) 应用的小配置引用片段链
const { releaseId, release, runtime } = await pkg.publishPackage({
  appId: 'checkout',
  values: { service: 'checkout' },           // 应用自身小配置（优先级最高）
  refs: [{ name: 'team.middleware', spec: 'latest', mount: 'mw' }],
});
// 发布后 release.graph 中每个节点都已钉到具体版本，release.pins 是组合清单；
// release.frozen 保存发布当时实际组装出的值与逐值来源（冻结基线）。

// 4) 运行时读取：任意叶子值都能解释来源
const rt = pkg.readPackage('checkout');      // 读当前发布
rt.values;                                  // { service:'checkout', mw:{ retries:3, store:{ dsn:'...', pool:8 } } }
rt.explain('mw.store.dsn');
// => {
//      path: 'mw.store.dsn',
//      value: 'postgres://old/app',
//      source: { kind:'fragment', name:'team.storage', version:'1.0.0', location:'dsn' },
//      chain: [ { name:'team.middleware', version:'1.0.0', spec:'latest', mount:'mw' },
//               { name:'team.storage',  version:'1.0.0', spec:'latest', mount:'store' } ]
//    }
rt.describe('mw.store.dsn');                // 中文可读说明
rt.explainAll();                            // 全部叶子的来源

// 5) 共用片段后来更新（新增版本，旧版本仍在保留期内）
clock.advance(24 * 3600 * 1000);
await pkg.publishFragment({ name: 'team.storage', version: '1.1.0', content: { dsn: 'postgres://new/app' } });
await pkg.publishPackage({ appId: 'checkout', values: { service: 'checkout' },
  refs: [{ name: 'team.middleware', spec: 'latest', mount: 'mw' }] }); // 新组合钉到 1.1.0

// 6) 回退到曾发布的确切组合：按 r1 钉定的版本从仓库重读，不重新解析 latest
const rb = await pkg.rollback('checkout', { releaseId }); // 或 pkg.rollback('checkout') 回上一个发布
rb.runtime.values.mw.store.dsn;             // 'postgres://old/app'
rb.runtime.explain('mw.store.dsn').source.version;        // '1.0.0'
```

### 回退被阻止时

```js
import { RollbackBlockedError } from './src/index.js';

try {
  await pkg.rollback('checkout', { releaseId: oldReleaseId });
} catch (err) {
  if (err instanceof RollbackBlockedError) {
    err.blockers;   // [{ code:'cycle'|'recycled-fragment'|'missing-fragment'|'integrity-mismatch',
                    //    chain:['app:checkout','team.edge@1.0.0','team.storage@1.0.0', ...],
                    //    chainText:'app:checkout → team.edge@1.0.0 → ...', ... }]
    err.message;    // 已含每条具体链路的中文说明
    err.currentReleaseId; // 回退前的当前发布；指针未被移动
  }
}
```

也可以先做不改动状态的前检：`pkg.preflightRollback(appId, { releaseId })` → `{ ok, blockers, currentReleaseId, targetReleaseId }`。

### 保留期回收

```js
// 回收 age >= retentionMs 的活动片段版本，移入 tombstones（保留链路诊断信息）
await pkg.recycleExpired({ now: clock.now(), retentionMs: 30 * 24 * 3600 * 1000 });
await pkg.recycleExpired({ dryRun: true }); // 只预演
await pkg.recycleFragmentVersion('team.storage', '1.0.0'); // 手动回收（故障注入/运维）
```

> 设计约定：回收是时间保留策略，**不**因为“被旧发布钉定”而豁免——否则题面要求的“回收后回退要列出链路并跳过”无法成立。回退前检会发现钉定版本已成为墓碑/缺失并拦截，绝不静默用新版本顶替。

## 3. CLI 用法

`npm link` 后可直接用 `confpkg`，或始终用 `node bin/confpkg.js`。所有命令支持 `--data-dir <目录>`，`--json` 输出结构化结果。

```bash
# 发布片段（JSON 文件描述 name/version/content/refs）
node bin/confpkg.js fragment put --data-dir ./data --file ./fragments/db.json

# 发布配置包（草稿 { values, refs }）
node bin/confpkg.js publish --data-dir ./data --app checkout --draft ./draft.json --json

# 读取当前包 / 解释某个值
node bin/confpkg.js read --data-dir ./data --app checkout
node bin/confpkg.js read --data-dir ./data --app checkout --path edge.mw.store.dsn

# 发布历史
node bin/confpkg.js releases --data-dir ./data --app checkout

# 回退（默认上一个发布；--release 指定；--steps n 向前 n 个发布）
node bin/confpkg.js rollback --data-dir ./data --app checkout --release rel_xxx
# 链路阻断时退出码 2，stderr 打印具体链路；成功退出码 0；用法/运行错误退出码 1

# 检查某发布的钉定链 / 回收过期片段
node bin/confpkg.js inspect --data-dir ./data --release rel_xxx
node bin/confpkg.js recycle --data-dir ./data --retention-ms 2592000000 --now 2026-01-31T00:00:00Z
node bin/confpkg.js help
```

## 4. 核心语义与实现位置

| 题面要求 | 实现 |
| --- | --- |
| 小配置引用共用片段，片段再引用片段 | `src/service.js` `publishFragment` / `publishPackage`；引用结构 `{ name, spec, mount? }` |
| 草稿引用片段名最新版本 | `spec` 缺省为 `latest`；`src/chain.js` `resolveOne` 按版本号比较取当前最新 |
| 发布时整条链确定到具体版本并固定组合 | `buildResolvedGraph` 深度展开整条链，生成不可变 `release.graph`（节点 `name@version` + `contentHash`、边保留原始 spec/mount）与 `release.pins`、`release.frozen` |
| 运行时解释任意值来自哪个版本的哪一处 | `src/assembler.js` 叶子优先组装，每个叶子生成 `{ path, source:{kind,name,version,location}, chain[] }`；`ResolvedPackage.explain/describe/explainAll` |
| 片段更新后回退仍得到此前实际读取的所有值 | 片段版本不可变、更新只新增版本；`rollback` 沿目标发布钉定图从仓库重读确切版本并重组装，结果与 `release.frozen.values` 一致 |
| 引用环列出具体链路并跳过回退、保留当前发布 | 发布期 `buildResolvedGraph` 环检测抛 `ChainProblemError`（含闭合链路）；回退期 `analyzeReleaseGraph` 复检钉定图，环/回收/缺失/哈希问题汇总为 blockers，抛 `RollbackBlockedError` 且事务不写盘 |
| 过保留期回收的片段列出链路 | `JsonStore` tombstones + `recycleExpired`（可控时钟/保留期）；前检把每个断链渲染为 `app → … → name@version` 具体链路 |
| 三层引用最深层更新，回退指向原版片段 | `test/rollback-update.test.js` 专项断言三层每一跳回退后都是 r1 钉定的 `1.0.0` |
| 并发 / 恢复 / 回收交错 | `JsonStore` 进程内写队列 + `.lock` 跨进程目录锁 + 原子 tmp+rename；`test/concurrency-recovery.test.js` 含 20 路同实例并发、8 进程 CLI 并发、重启恢复、死锁残留恢复、交错时序 |

### 合并与挂载约定

- 引用的 `mount` 是点分路径（如 `"edge.mw"`），被引用片段组装后的树挂载到该路径；省略 `mount` 时合并到当前节点根。
- 叶子级优先级（低→高）：同一节点 refs 按数组顺序、后者覆盖前者；节点自身 `content` / 应用 `values` 最高。冲突被覆盖时，来源解释记录**最终获胜值**的出处。
- 数组作为整体叶子值，不按元素展开。

### 持久化与并发

- 所有数据在 `dataDir/state.json` 单一文档（片段版本、发布、应用指针/历史、墓碑、审计），写入采用同目录临时文件 + `rename` 原子替换。
- 写事务 `JsonStore.mutate`：进程内 Promise 串行；跨进程用 `dataDir/.lock/`（`mkdir` 原子占用，记录 pid/时间，可识别死进程与过期锁）；事务开始从磁盘重读，保证多 CLI 进程并发发布同一应用不丢更新。
- 测试与演示的所有临时数据均在工作区内（`.tmp-test/`、`.tmp/`，已被 `.gitignore` 忽略）。

## 5. 目录结构

```
.
├── package.json          # npm test / demo；零依赖；ESM
├── README.md
├── bin/confpkg.js        # CLI 可执行入口
├── examples/walkthrough.js # 题面全情形可运行走查（含断言）
├── src/
│   ├── index.js          # 公共 API 导出
│   ├── clock.js          # SystemClock / ManualClock / parseTime
│   ├── errors.js         # Validation/NotFound/ChainProblem/RollbackBlocked
│   ├── format.js         # 链路与来源的中文格式化
│   ├── util.js           # 稳定哈希、路径、叶子遍历、版本比较、进程检测
│   ├── store.js          # 文件持久化、原子写、进程内/跨进程写锁、墓碑
│   ├── chain.js          # 发布期钉链解析 + 回退期链路分析（环/缺失/回收/哈希）
│   ├── assembler.js      # 固定图 → 运行时值 + 逐值 provenance
│   ├── service.js        # ConfigPackage 门面（片段/发布/读取/回退/回收）
│   └── cli.js            # CLI 命令实现
└── test/
    ├── helpers.js
    ├── publish-read-provenance.test.js
    ├── rollback-update.test.js
    ├── blocked-rollback.test.js
    ├── concurrency-recovery.test.js
    ├── cli.test.js
    └── walkthrough.test.js
```

## 6. 测试覆盖矩阵

`npm test` 运行 `node --test test/*.test.js`，全部使用 `node:assert/strict` 真实断言：

1. **发布/钉版本/来源**：latest 全链钉版本、显式版本、逐叶子 provenance（含跨层 chain 与 mount）、覆盖优先级、不可变版本与输入校验。
2. **回退更新**：直接引用层更新后回退值与发布时快照逐值一致；三层链最深层更新后回退三层版本均指向原版；默认 steps 回退；错误目标。
3. **阻断**：发布期环链路（`a@1 → b@1 → a@1`）；回退期环（适配器注入图）；三层链 v1 过保留期回收的完整链路与“当前 r2 保留可读”；缺失版本链路；手动回收。
4. **并发/恢复/交错**：20 路同实例并发发布；8 个 CLI 子进程并发；新实例/新进程恢复；死进程锁与残留 tmp；时钟驱动的发布-读取-回收-回退交错不变量。
5. **CLI**：完整命令链路、`--json`、阻断退出码 2 与链路输出、help；演示脚本退出码 0 且输出关键证据。

## 7. 边界说明

- 配置内容约定为 JSON 可表示的对象（字符串/数字/布尔/null/数组/嵌套对象）；函数、循环引用、BigInt 会在发布片段时被拒绝。
- 版本号采用宽松语义版本比较（数字段比较）；版本字符串仍按原样作为钉定标识。
- 环检测针对具体节点 `name@version` 在同一 DFS 祖先路径上的重复；同一版本经不同分支到达的钻石依赖不会误判为环。
- 本实现为本地单工作区工具，不涉及网络与外部服务；所有测试数据只写入本工作区。
