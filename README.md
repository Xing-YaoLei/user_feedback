# CODE-230 组合发现接口（可互相接替的端点组）

订阅端一次调用，从服务目录中选出一组**主用（primary）＋备用（backup）**端点：
两端点都满足调用方给出的角色能力条件，主备之间满足故障区 / 共享出口的隔开约束，
并按角色优先顺位选择**总体可用**的最优组合。

本仓库是零运行时依赖的 Node.js（ESM）实现，包含：

- 纯函数核心 `resolveCombination(catalog, request)`：枚举全部主备配对、施加约束、确定性排序、产出中文解释与阻塞诊断；
- 版本化目录适配器 `CatalogStore`（可注入可控时钟、保留历史版本、支持按版本固定）与 JSON 文件适配器；
- 命令行 `src/cli.js`（`resolve` / `demo` / `serve`）；
- 零依赖 HTTP 发现服务 `createDiscoveryServer` 与订阅端客户端 `discoverCombination`（fetch 可注入）；
- 45 个基于 `node:test` + `node:assert/strict` 的真实本地断言，`npm test` 失败时非零退出。

开发与验证环境：macOS（Darwin 25）、Node.js v26.8.1、npm 11.19.0。要求 Node.js ≥ 20。

---

## 1. 快速开始

```bash
# 运行全部本地断言（无需 npm install，零第三方依赖）
npm test

# 运行题面经典场景的命令行演示（首选主端点被同区备用阻断 → 继续评估）
npm run demo

# 运行可直接阅读的模块示例脚本
node examples/quickstart.js

# 启动 HTTP 发现服务（默认 127.0.0.1:8787）
npm run serve
```

`examples/` 自带成套合成数据：

| 文件 | 用途 |
| --- | --- |
| `examples/catalog.json` | v1 目录：`ord-p1` 是顺位最高的主用，但其三个备用分别与它共用故障区或共享出口 |
| `examples/catalog.updated.json` | v2 目录：新增与 `ord-p1` 完全隔开的备用 `ord-b4` |
| `examples/request.primary-backup.json` | 主备均要求 `order.create`/`order.query`，要求故障区＋出口都隔开 |
| `examples/catalog.blocked-separation.json` / `request.blocked-separation.json` | 唯一主备同区同出口的阻塞场景 |
| `examples/request.blocked-missing.json` | 备用能力 `order.refund` 在目录中不存在 |
| `examples/quickstart.js` | 串联 v1 选择、v2 更新、阻塞诊断的可运行示例 |

经典场景的实际结论（`node examples/quickstart.js`）：

- 目录 v1 + 同一请求 → **主用 `ord-p2` ＋ 备用 `ord-b1`**，并显式跳过 `ord-p1`；
  解释说明：`ord-p1` 与 `ord-b1`/`ord-b2` 共用故障区 `zone-a`，与 `ord-b3` 共用共享出口 `egress-a`，无合规备用。
- 目录更新到 v2（新增 `ord-b4`）+ 同一请求 → 选择回到首选主端点 **`ord-p1` ＋ `ord-b4`**。
- 同区同出口的最小目录 → `ok:false, code:"SEPARATION_CONFLICT"`，返回阻塞角色与去重后的冲突约束。

---

## 2. 模块 API

包入口为 `src/index.js`（`package.json` 的 `main` / `exports["."]`）。

```js
import { resolveCombination } from './src/index.js';
import { readJsonFile } from './src/catalog-store.js';

const catalog = readJsonFile('examples/catalog.json');   // 也可以直接传端点数组
const request = readJsonFile('examples/request.primary-backup.json');

const result = resolveCombination(catalog, request);    // 等价写法：resolveCombination({ catalog, request })
if (result.ok) {
  console.log(result.selected.roles.primary.endpoint.id); // ord-p2
  console.log(result.selected.roles.backup.endpoint.id); // ord-b1
  console.log(result.explanation.join('\n'));
} else {
  console.log(result.blockedRoles);   // 处于阻塞的角色及原因
  console.log(result.conflicts);       // 冲突约束（维度、共享取值、具体配对证据）
}
```

也可以把 `CatalogStore` 实例作为第一个参数传入：`resolveCombination(store, request)`，
或直接使用服务装配 `createDiscoveryService({ catalog }).resolve(request)`。

### 2.1 目录条目（Catalog Entry）

题面五个必填领域字段使用 canonical 命名；规范化层同时兼容常见别名
（`endpointId`、`serviceName/svc`、`caps/supportedCapabilities`、
`priorityOrder/rank/order`、`failureZone/faultZone/az`、`sharedEgress/egressId` 等）。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | `string` | 是 | 端点唯一标识；优先级平手时按 id 字典序裁决 |
| `service` | `string` | 是 | 所属服务 |
| `capabilities` | `string[]` | 是 | 支持的调用能力；规范化时去重并排序，匹配与顺序无关 |
| `priority` | `number` | 是 | 优先顺位，**数值越小越优先**（1 = 首选） |
| `zone` | `string` | 是 | 故障区 |
| `egress` | `string` | 是 | 共享出口 |
| `role` / `roles` / `tier` | `string \| string[]` | 否 | 可选的目录侧角色归属：`primary`（别名 `main/active/master/主用`）、`backup`（别名 `standby/secondary/replica/failover/备用`）。**缺省表示该端点可被任意角色的能力条件选中** |
| `address` | `string` | 否 | 调用地址，原样回显 |
| `status` | `string` | 否 | `active/up/available/...` 视为可用；`disabled/retired/removed/down/unhealthy/inactive/...` 排除 |
| `healthy` | `boolean` | 否 | 显式 `false` 视为不可用 |
| `updatedAt` | `string` | 否 | 条目时间（属于目录数据，不参与核心时钟） |
| `metadata` | `object` | 否 | 扩展元数据，随端点视图回显 |

目录入参支持三种形态：端点数组、`{ version, updatedAt, source, entries }`、
或 `CatalogStore.getSnapshot()` 产出的规范化快照。规范化后得到按 id 排序的条目数组与
内容摘要 `digest`（对 `{ entries }` 的规范 JSON 取 sha256；条目顺序与能力数组顺序不影响摘要）。

### 2.2 请求（Combination Request）

```js
const request = {
  requestId: 'demo-001',          // 可选，仅用于回显/组合 ID 参与
  catalogVersion: 'v1',           // 可选；经 CatalogStore/service 时固定到该历史快照
  service: 'orders',              // 可选；顶层服务范围，字符串或字符串数组，两个角色共用

  roles: {
    primary: {
      capabilities: ['order.create', 'order.query'], // 字符串数组 => 必须全部具备
      service: 'orders',                            // 可选，覆盖顶层 service
    },
    backup: {
      // 能力条件 DSL：all 必须全部具备；any 至少其一（为空不限制）；none 均不得具备
      capabilities: { all: ['order.create'], any: ['order.query'], none: ['deprecated'] },
    },
  },

  // 隔开约束，多种等价写法都接受（见下）
  separation: { zone: true, egress: true },

  roleOrder: ['primary', 'backup'], // 可选；排序键的角色顺序，默认主先备后
  maxAlternatives: 5,               // 可选；返回的可行备选数量上限（0–50）
};
```

`roles` 也接受数组形式 `[{ role: '主用', capabilities: [...] }, { role: '备用', ... }]`，
以及顶层简写 `{ primary: [...], backup: {...} }`。主用、备用两个角色必须存在，否则抛
`DiscoveryError('REQUEST_INVALID')`。

`separation` 的等价写法：

```js
separation: true                                   // 故障区与出口都必须不同
separation: false                                  // 不要求任何隔开（主备互异仍强制）
separation: ['zone', 'egress']                     // 维度列表；也支持 ['故障区','共享出口']
separation: ['zone']                               // 只要求故障区不同
separation: { zone: true, egress: true }           // 标准对象；键也可用 zones/故障区
separation: { zone: 'distinct', egress: { distinct: true } } // 描述性取值
```

每个启用的维度是**反亲和硬约束**：主备两端的该字段取值相同即冲突
（`SHARED_ZONE` / `SHARED_EGRESS`）。此外主备必须是不同端点（`SAME_ENDPOINT`，强制）。

### 2.3 返回结果

成功（`ok: true, status: 'selected'`）关键字段：

```jsonc
{
  "schemaVersion": "code-230.combination-discovery/v1",
  "ok": true,
  "status": "selected",
  "code": "SELECTED",
  "combinationId": "combo_d53a9bb82e4e62e9", // 由目录摘要+规范化请求+所选配对确定性派生
  "catalog": { "version": "catalog-2026-12-02-v1", "digest": "71eda14f…", "entryCount": 7, "availableCount": 7 },
  "selected": {
    "roles": {
      "primary": { "role": "primary", "preferenceIndex": 1, "endpoint": { "id": "ord-p2", "priority": 2, "zone": "zone-b", "egress": "egress-b", … }, "condition": { … } },
      "backup":  { "role": "backup",  "preferenceIndex": 0, "endpoint": { "id": "ord-b1", "priority": 1, "zone": "zone-a", "egress": "egress-x1", … }, "condition": { … } }
    },
    "members": [ { "role": "primary", … }, { "role": "backup", … } ],
    "separationSatisfied": { "distinctEndpoints": true, "zoneDifferent": true, "egressDifferent": true },
    "skippedPrimaryEndpointIds": ["ord-p1"]   // 顺位更靠前但无合规备用、被跳过的主端点
  },
  "ranking": {
    "strategy": "lexicographic-role-preference",
    "roleOrder": ["primary", "backup"],
    "tieBreaks": ["priority ascending", "endpoint id lexicographic"],
    "key": [2, "ord-p2", 1, "ord-b1"],
    "candidateCounts": { "primary": 3, "backup": 3 },
    "evaluatedPairCount": 9,
    "feasiblePairCount": 6
  },
  "alternatives": [ /* 其余可行组合，按同一偏好排序，受 maxAlternatives 限制 */ ],
  "diagnostics": {
    "conflicts": [ /* 评估中出现的去重冲突约束（成功时作为证据保留） */ ],
    "pairConflicts": [ /* 每个被阻断配对及其违规明细 */ ],
    "roleDiagnostics": [ /* 每个主用候选的可行备用列表与受阻配对 */ ]
  },
  "explanation": [ "目录快照…", "角色「主用（primary）」…", "…跳过该主端点，继续评估其余组合…", "选定总体最优组合…", "稳定性保证…" ]
}
```

阻塞（`ok: false, status: 'blocked'`）有三种 `code`：

| `code` | 触发条件 | `blockedRoles[].reasonCode` |
| --- | --- | --- |
| `MISSING_ROLE_ENDPOINT` | 某角色没有任何可用候选 | `NO_ENDPOINT_IN_SERVICE_SCOPE` / `NO_ROLE_AFFINITY` / `NO_CAPABILITY_MATCH` / `ALL_MATCHING_ENDPOINTS_UNAVAILABLE` |
| `SEPARATION_CONFLICT` | 两角色都有候选，但所有配对都违反故障区/出口隔开 | `NO_FEASIBLE_COMBINATION` |
| `NO_FEASIBLE_COMBINATION` | 仅因主备同端点等其他互异约束导致无配对 | `NO_FEASIBLE_COMBINATION` |

阻塞响应包含调用方要求的两类信息：

- `blockedRoles`：处于阻塞的角色、机器可读原因码与中文 `message`、`detail`（条件/范围/不可用端点清单）；
- `conflicts`：去重后的冲突约束，每项形如
  `{ code: "SHARED_ZONE", dimension: "zone", constraint: { type: "distinct", dimension: "zone" }, sharedValue: "zone-a", occurrences: [{ primaryEndpointId, backupEndpointId }] }`；
  另有完整的 `pairConflicts` 与 `roleDiagnostics` 供程序化排查；
- `explanation`：与结构化事实一一对应的确定性中文说明。

注意：**域内无解是正常返回值（`ok:false`），不是异常**；只有输入结构/目录数据不合法、文件或 HTTP 层失败才抛 `DiscoveryError`（带 `code`，如 `CATALOG_INVALID`、`REQUEST_INVALID`、`FILE_NOT_FOUND`、`CATALOG_VERSION_NOT_FOUND`）。

---

## 3. 选择算法（为什么不会“贪错首选”）

1. **规范化**：字段别名归一、能力集合去重排序、条目按 id 排序、计算目录 `digest`；非法必需字段直接报错。
2. **分角色过滤候选**：服务范围 → 目录角色归属（若声明）→ 能力条件（all/any/none）→ 可用性（停用/退役/不健康排除）。
3. **确定性偏好排序**：每个角色的候选按 `(priority 升序, id 字典序)` 排列。
4. **枚举全部配对**：对主用候选 × 备用候选逐一检查三条硬约束（端点互异、故障区不同、出口不同），记录所有违规；可行配对生成偏好键
   `[主用.priority, 主用.id, 备用.priority, 备用.id]`（顺序随 `roleOrder`）。
5. **总体最优选择**：所有可行配对按偏好键字典序取第一。这等价于题面描述的过程——
   先看顺位最高的主端点；若它没有任何满足隔开的备用（只能配到同故障区/同出口备用），
   该主端点在配对空间中不可行，排序自然落到下一个主端点，继续评估其余组合——
   而不是先贪心锁定首选主端点再勉强接受违规备用。
6. **诊断与解释**：汇总冲突约束、逐主端点配对诊断，并生成只依赖数据的中文解释。

该核心是**纯函数**：不读取时钟、不使用随机数、不访问网络或可变全局；
因此相同目录快照与相同请求的结果（含 `explanation` 文本）逐字稳定。

---

## 4. 目录更新、可控时钟与稳定性

`CatalogStore` 是目录适配器，所有写入经过同一规范化管线，保留每次更新的历史快照，
时钟可注入（测试用 `FakeClock` 完全可控）：

```js
import { CatalogStore } from './src/catalog-store.js';

const clock = () => new Date('2026-12-02T08:00:00.000Z'); // 也可返回毫秒数/ISO 字符串
const store = new CatalogStore({ catalog: catalogV1, version: 'catalog-v1', clock });

store.resolve(request);                                  // v1 → ord-p2 + ord-b1
store.update(catalogV2Entries, { version: 'catalog-v2' }); // 时间戳取注入时钟
store.resolve(request);                                  // v2 → ord-p1 + ord-b4
store.resolve({ ...request, catalogVersion: 'catalog-v1' }); // 固定旧版本 → 仍是 ord-p2 + ord-b1
store.getSnapshot('catalog-v1');                          // 显式取历史快照（深拷贝）
```

稳定性由三层保证并由测试锁定：

- 条目乱序、能力数组乱序 → `digest` 与完整结果 `deepStrictEqual`（`test/select.test.js`）；
- 同一输入重复解析 → 结果深相等；
- 目录更新后，新版本给出新的一致选择；用 `catalogVersion` 固定的旧请求仍得到旧选择与旧解释
  （`test/catalog-store.test.js`，含 `FakeClock` 推进时间与工作区内 `test/tmp` 文件适配器往返）。

---

## 5. 命令行（CLI）

```bash
# 用目录/请求 JSON 文件解析；人类可读的缩进 JSON 输出到 stdout
node src/cli.js resolve \
  --catalog examples/catalog.json \
  --request examples/request.primary-backup.json

# 紧凑单行 JSON；--output 可把结果写入文件
node src/cli.js resolve --catalog c.json --request r.json --compact --output result.json

# 内置经典场景
node src/cli.js demo

# 启动 HTTP 服务（--port 0 表示随机端口；也可用 PORT 环境变量）
node src/cli.js serve --catalog examples/catalog.json --port 8787

node src/cli.js --help
```

退出码约定（测试已覆盖）：

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功选出组合（`ok:true`）；`demo`/`serve` 正常启动 |
| `3` | 输入合法但无可用组合（结果 `ok:false`，阻塞诊断已输出到 stdout） |
| `2` | 参数缺失、文件读取/JSON 解析、目录或请求校验错误（错误 JSON 输出到 stderr） |

---

## 6. HTTP 发现服务与订阅端客户端

启动服务：

```bash
npm run serve            # 等价于 node src/cli.js serve --catalog examples/catalog.json --port 8787
```

路由：

- `GET /health` — 健康检查；
- `POST /v1/combinations`（别名 `/discover/combination`、`/api/combinations`、`/combinations`）—
  请求体即组合请求；也接受包装体 `{ "request": {...}, "catalog": {...} }` 做**无状态内联目录**解析；
- `GET /v1/catalog` — 当前目录快照；
- `POST /v1/catalog/updates` — 推送目录更新 `{ entries|catalog, version, updatedAt }`。

域内阻塞仍返回 **HTTP 200 + `ok:false`**（查询成功，阻塞是业务答案）；
请求体非法返回 400，版本/文件类错误返回 404，未匹配路由返回 404。

curl 示例（订阅端一次调用取组）：

```bash
curl -s -X POST http://127.0.0.1:8787/v1/combinations \
  -H 'content-type: application/json' \
  --data @examples/request.primary-backup.json | jq '{ok, primary: .selected.roles.primary.endpoint.id, backup: .selected.roles.backup.endpoint.id, skipped: .selected.skippedPrimaryEndpointIds}'
# { "ok": true, "primary": "ord-p2", "backup": "ord-b1", "skipped": ["ord-p1"] }
```

Node 订阅端（客户端 fetch 可注入，便于测试适配器）：

```js
import { discoverCombination } from './src/client.js';

const result = await discoverCombination('http://127.0.0.1:8787', request);
if (!result.ok) {
  // result.blockedRoles / result.conflicts / result.explanation
}
```

进程内也可以直接用服务工厂并自行控制端口：

```js
import { createDiscoveryServer, createDiscoveryService, loadCatalogFile } from './src/index.js';

const service = createDiscoveryService({ catalog: loadCatalogFile('examples/catalog.json') });
const server = createDiscoveryServer({ service });
const { url } = await server.start(0, '127.0.0.1'); // 随机端口
// ... await server.stop(); // 会关闭空闲 keep-alive 连接并在兜底后强制回收
```

---

## 7. 测试覆盖

`npm test` 运行 5 个测试文件、**45 个断言用例，全部通过**（Node 26）：

| 测试文件 | 覆盖的题面要求 |
| --- | --- |
| `test/select.test.js`（20） | 最优配对选择、题面陷阱（首选主端点被同区/同出口备用阻断后继续评估）、仅故障区/仅出口隔开、关闭隔开、能力 DSL all/any/none、角色缺失阻塞、服务范围无端点、停用/不健康排除、全不可用、冲突约束结构、自配对禁止、乱序/重复确定性、priority 平局 id 裁决、多种入参别名、中文隔开键、roleOrder、备选上限、非法输入抛错 |
| `test/normalize.test.js`（6） | 目录规范化与摘要顺序无关、题面字段别名、必填校验、能力条件收敛、隔开约束全部简写、请求角色的对象/数组/顶层简写与报错 |
| `test/catalog-store.test.js`（4） | 快照深拷贝隔离、FakeClock 时间戳与历史、v1→v2 更新翻转选择与 `catalogVersion` 固定稳定性、工作区内 `test/tmp` 文件适配器往返与缺失文件错误 |
| `test/cli.test.js`（9） | `--help`、resolve 成功/两类阻塞退出码 3、demo、compact 单行、缺参/缺文件退出码 2、`serve` 子进程随机端口端到端 HTTP 问答与信号回收 |
| `test/server.test.js`（6） | health、经客户端的完整发现、HTTP 阻塞信封、内联目录无状态解析、坏 JSON/404、注入式 fetch 客户端 |

测试使用 Node 内置 `node:test` 与 `node:assert/strict`，全部为真实本地断言；
断言失败时测试运行器以非零码退出，`npm test` 随之失败（构建过程中曾观察到 4 个夹具断言失败时 `npm test` 退出码为 1，修正后为 0）。
所有临时数据（含文件适配器测试）都写在本次工作区内，测试结束自动清理 `test/tmp`。

---

## 8. 目录结构

```
.
├── package.json            # type:module；npm test / demo / serve；bin: combo-discover
├── README.md
├── examples/               # 合成目录与请求数据 + quickstart.js（全部在工作区内）
├── src/
│   ├── index.js            # 公共模块入口（re-export 全部 API）
│   ├── select.js           # 核心：候选过滤、配对枚举、约束、排序、结果信封
│   ├── normalize.js        # 目录/请求/隔开约束/能力条件的规范化与校验（含字段别名）
│   ├── explain.js          # 确定性中文解释生成
│   ├── canonical.js        # 键排序 JSON、sha256 摘要、确定性比较
│   ├── catalog-store.js    # CatalogStore（版本/历史/可控时钟）+ JSON 文件适配器
│   ├── service.js          # createDiscoveryService 装配
│   ├── server.js           # 零依赖 HTTP 发现服务
│   ├── client.js           # 订阅端 HTTP 客户端（fetch 可注入）
│   ├── cli.js              # 命令行入口（resolve/demo/serve/help）
│   └── errors.js           # DiscoveryError 与错误码
└── test/                   # node:test 断言套件 + helpers.js（FakeClock/夹具）
```

## 9. 设计边界

- 核心选择器是无副作用纯函数；HTTP/CLI/存储都是可替换适配器，测试中用合成数据、
  `FakeClock`、临时文件、随机端口与注入 fetch 覆盖题面情形。
- `priority` 采用“数值越小越优先”，并以端点 id 字典序作为唯一平局裁决，
  避免依赖输入顺序、Map 迭代或时间戳。
- 目录侧 `role` 归属是**可选扩展**：题面五字段齐全且请求条件相同时，
  不传 `role` 即得到“两角色共用候选池、主角色优先占优”的通用组合优化；
  传入 `role: "primary"|"backup"` 可表达目录预先划分的主备 roster（`examples/` 即此形态）。
- 本实现不访问外网、不依赖第三方包、不做任何远程写操作。
