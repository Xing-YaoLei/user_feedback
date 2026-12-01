# config-pack-assembler（配置包组装器）

在配置中心组合团队共享组件的 Node.js 库 + CLI。每个组件携带**版本、私有项、公开项**，并通过**本地别名**声明对其他版本化组件的依赖；组装时：

- 引用始终在**定义它的组件内**解析（词法作用域，私有 `timeout` 不会被调用方串味）；
- 调用方只能通过**显式别名导入**访问目标**精确版本**的**公开项**；
- 同一组件名的**多个版本可以同时被引用**（不同别名各自绑定版本）；
- 同一版本经**两条链**到达时，复用同一份求值结果（对象引用相同，按 `name@version` 记忆化）；
- 遇到**跨组件引用环**或**未公开项**，抛出/返回结构化诊断，包含**涉及的导入别名**与**定义位置**。

零第三方依赖，仅使用 Node.js 内置模块与内置测试框架。在 macOS + Node.js v26.8.1 / npm 11.19 下验证；代码使用 ESM，要求 Node.js ≥ 20（CJS 入口的 `require(esm)` 互操作建议 Node ≥ 22.12）。

---

## 1. 快速开始

```bash
# 运行全部真实断言（node:test + node:assert，失败时退出码非 0）
npm test

# 运行随仓库提供的示例（两个都有私有 timeout 的组件组合）
npm run example

# 查看 CLI 帮助
node bin/config-pack-assembler.js help
```

`npm test` 共 41 个断言用例，分布在 5 个文件中，逐条覆盖题面要求（见文末[测试覆盖](#8-测试覆盖)）。

示例输出的关键部分（`npm run example`）：

```json
{
  "values": {
    "apiClient": { "service": "team-api-client", "timeout": 5000, "retries": 3 },
    "dbPool":    { "max": 10, "idleTimeout": 8000 },
    "summary": {
      "apiTimeout": 5000,
      "dbIdleTimeout": 8000,
      "greeting": "api=team-api-client apiTimeout=5000 dbIdleTimeout=8000"
    }
  }
}
```

`team/api-client@1.4.0` 的私有 `timeout = 5000`，`infra/config-db@2.1.0` 的私有 `timeout = 8000`；组合后两个公开值各自使用**定义方**的 timeout。

---

## 2. 组件数据模型

一个组件就是一个普通对象（也可以是 JSON 文件）：

```js
const api = {
  name: 'team/api-client',     // 组件标识（不含版本）
  version: '1.4.0',            // 精确版本；name@version 是实例键
  location: 'components/api.json', // 可选：定义位置，会进入错误诊断

  // 私有项：只有本组件内的引用能解析到；外部别名访问会报 ITEM_NOT_PUBLIC
  private: {
    timeout: 5000,
    retries: 3,
    endpoint: 'https://api.team.internal',
  },

  // 公开项：调用方只能经别名访问这里声明的顶层键（及其求值后的子路径）
  public: {
    client: {
      baseUrl: { $ref: 'endpoint' }, // 引用本组件私有项
      timeout: { $ref: 'timeout' },  // 解析到本组件 private.timeout = 5000
      retries: { $ref: 'retries' },
    },
    timeout: { $ref: 'timeout' },
  },

  // 依赖：本地别名 -> 目标版本。别名是“本组件内部”的局部名字
  dependencies: {
    db: 'infra/config-db@2.1.0',               // 字符串形式：name@version
    metrics: { name: 'team/metrics', version: '0.9.0' }, // 对象形式
  },
};
```

宽容别名（便于对接已有数据）：`id` 可代替 `name`，`ver` 可代替 `version`；`imports` / `deps` 可代替 `dependencies`；`exports` / `published` 可代替 `public`；`internal` / `hidden` 可代替 `private`；也支持 `{ items: { private, public, dependencies } }` 嵌套形态。

### 引用表达式

- 引用节点统一写成 `{ "$ref": "路径" }`。
- 路径为点分段，支持数组下标：`"db.pool.idleTimeout"`、`"list[0].id"`、`"matrix[2][1]"`。
- 首段命中本组件 `dependencies` 的别名 → **跨组件引用**，其余段在目标版本的**公开求值结果**中下行；无剩余段（`{ "$ref": "db" }`）表示取目标组件的整个公开面。
- 首段不是别名 → **定义方自有引用**，先查本组件 `private` 再查 `public`。
- 字符串里也支持 `{{ path }}` 模板：整串只有一个模板时返回被引用的原始值（保留对象同一性）；嵌在文本中时做插值（对象按 JSON 字符串化）。
- 项的值也可以是函数 `(scope) => value`，`scope.resolve('path')` 与 `scope.dependency('alias')` 都绑定在**定义方组件**上，作为受控适配器逃生舱。

---

## 3. 语义保证（与题面逐条对应）

1. **定义方解析（词法作用域）**：求值某个组件的公开项时，其中的裸引用一律在该组件自身的 `private/public` 中解析。组件 B 公开出去的对象即使被 A 引用，其内部 `timeout` 仍来自 B 的私有字段。测试：`test/timeout-scope.test.js`（含三个同名 `timeout`：app=1、api=5000、db=8000 互不串味）。
2. **显式导入 + 仅公开项 + 目标版本**：跨组件引用必须使用 `dependencies` 中声明的别名；别名目标按 `name + 精确 version` 从注册表取得；目标顶层键不在 `public` 中即抛 `ITEM_NOT_PUBLIC`（若该键在 `private` 中）或 `ITEM_NOT_FOUND`。
3. **多版本并存**：注册表与求值缓存都以 `name@version` 为键；同一组件名的 `1.0.0` 与 `2.0.0` 可分别绑定到 `utilOld` / `utilNew` 两个别名同时使用。
4. **同版本跨链复用**：一次组装内，每个 `name@version` 的公开记录只求值一次并缓存；钻石图中“中间组件链”和“直连链”拿到的是同一个对象（`assert.equal(a, b)` 引用相等）。
5. **环与越界诊断**：求值前先做可达依赖图分析（DFS 三色 + 路径截取），声明环在组装入口即被拦截；求值器另有活动实例/活动项防护。诊断 `details` 中包含：
   - `importAlias`：出问题的本地别名；
   - `declaredIn`：别名声明方（引用写入处）的 `name@version` 与 `location`；
   - `target`：别名指向的目标版本；
   - `definition`：涉事项的 `{ component, visibility, key, location }`，位置形如 `examples/components/infra-config-db-2.1.0.json#/private/timeout`；
   - 环错误的 `details.cycle.edges[]` 逐条给出 `{ alias, from, to }`，并汇总 `aliases` 与 `locations`。

---

## 4. 编程 API

模块入口：ESM 为 `./index.js`（`import { assemble } from './index.js'` 或 `from './src/index.js'`）；CJS 为 `./index.cjs`（`const { assemble } = require('./index.cjs')`，Node 26 可直接 `require` ESM）。

### `assemble(root, registry, options?)`

最常用入口。`root` 可以是：

- 组件定义对象（内联根，自动叠加进本次运行的注册表）；
- `"team/app@1.0.0"` 字符串或 `{ name, version }`，从注册表解析。

`registry` 可以是：

- 组件数组：`assemble(root, [api, db])`；
- `MemoryRegistry` / 自定义 `Registry` 实例；
- 键值映射：`{ 'team/api@1.4.0': apiComponent }`；
- 省略（根完全内联且无依赖）。

第三参/第二参上的选项：`{ now, validateGraph }`。`now` 是可控时钟 `() => Date | number | string`，结果写入 `meta.assembledAt`；`validateGraph: false` 可跳过前置图校验（仍有求值期环防护）。

成功返回：

```js
{
  ok: true,
  root: { name, version, location? },
  values: { /* 根组件 public 项的求值结果 */ },
  graph: { nodes: [{ key, name, version, location?, aliases }], edges: [{ alias, from, to }] },
  stats: { componentEvaluations, componentCacheHits, itemEvaluations, refResolutions, graphNodes, graphEdges },
  meta: { engine: 'config-pack-assembler', engineVersion: '1.0.0', assembledAt: ISOString },
}
```

失败抛 `AssemblyError`（见[错误码](#6-错误码与诊断)）。

### `assembleSafe(root, registry, options?)`

不抛异常的判别式入口：成功返回上面的结果（`ok: true`）；失败返回 `{ ok: false, error: error.toJSON() }`。

### `createAssembler({ registry, now, validateGraph })`

返回绑定注册表与时钟的组装器实例：`assembler.assemble(root, runOptions?)` 与 `assembler.analyze(root)`（只做图分析）。适合一个注册表多次组装或注入固定时钟做确定性测试。

### 注册表适配器

- `new MemoryRegistry(components?)`：`register(component)`、`get(name, version)`、`list()`、`size()`；
- `new OverlayRegistry(parent, extras)`：叠加层（内联根回指环时可解析到自身）；
- `normalizeRegistry(input)`：把数组/映射/Registry 统一为 Registry；
- 继承 `Registry` 实现 `get(name, version)` / `list()` 即可接任意配置中心后端（HTTP、数据库等）——核心求值不关心数据来源。

### 文件适配器

- `loadManifest(file)`：读取根清单 JSON（单个组件对象）；
- `loadComponentsFromDirectory(dir)`：同步扫描目录下 `*.json`，注册全部组件；
- `loadComponentFile(file)` / `coerceComponents(data, file)`：单文件/数组/`{ components: [] }`；
- `loadComponentsFromDirectoryAsync(dir)`：额外加载 `.js` / `.mjs` 组件模块（默认导出组件或数组，可含函数型项）。

### 低层构件（可单独使用）

`analyzeGraph(root, registry)`、`Evaluator`、`parsePath(expr)`、`walkPath(value, segments)`、`normalizeComponent(input)`、`parseVersionedRef(raw, { alias, declaredIn })`、`itemDefinition(component, key, visibility)`、`AssemblyError` / `CODES`。

---

## 5. 完整示例：两个 timeout 的组合

把下面内容存为 `demo.mjs`（放在本工作区内），运行 `node demo.mjs`：

```js
import { assemble } from './src/index.js';

const api = {
  name: 'team/api', version: '1.0.0', location: 'components/api.json',
  private: { timeout: 5000 },
  public: { client: { timeout: { $ref: 'timeout' } } },
};

const db = {
  name: 'infra/db', version: '1.0.0', location: 'components/db.json',
  private: { timeout: 8000 },
  public: { pool: { idleTimeout: { $ref: 'timeout' } } },
};

const app = {
  name: 'team/app', version: '1.0.0',
  dependencies: {
    api: 'team/api@1.0.0',
    db: 'infra/db@1.0.0',
  },
  public: {
    apiClient: { $ref: 'api.client' },
    dbPool: { $ref: 'db.pool' },
  },
};

const result = assemble(app, [api, db]);
console.log(result.values.apiClient.timeout); // 5000 —— api 定义方的 timeout
console.log(result.values.dbPool.idleTimeout); // 8000 —— db 定义方的 timeout
```

多版本 + 钻石复用（与上一段同在 `demo.mjs` 中，顶部补充 `import assert from 'node:assert/strict';`）：

```js
import assert from 'node:assert/strict';
import { assemble } from './src/index.js';

const v1 = { name: 'lib/util', version: '1.0.0', public: { label: 'v1', payload: { n: 1 } } };
const v2 = { name: 'lib/util', version: '2.0.0', public: { label: 'v2', payload: { n: 2 } } };
const base = { name: 'shared/base', version: '1.0.0', public: { payload: { id: 'b' } } };
const mid = {
  name: 'team/mid', version: '1.0.0',
  dependencies: { base: 'shared/base@1.0.0' },
  public: { viaMid: { $ref: 'base.payload' } },
};
const root = {
  name: 'team/root', version: '1.0.0',
  dependencies: {
    old: 'lib/util@1.0.0', new: 'lib/util@2.0.0',
    mid: 'team/mid@1.0.0', base: 'shared/base@1.0.0',
  },
  public: {
    oldLabel: { $ref: 'old.label' },
    newLabel: { $ref: 'new.label' },
    chain: { $ref: 'mid.viaMid' },
    direct: { $ref: 'base.payload' },
  },
};
const r = assemble(root, [v1, v2, base, mid]);
assert.equal(r.values.oldLabel, 'v1');
assert.equal(r.values.newLabel, 'v2');
assert.equal(r.values.chain, r.values.direct); // 同版本两链 -> 同一结果
```

---

## 6. CLI

```bash
# 组装（默认组件目录 = 清单同级的 ./components）
node bin/config-pack-assembler.js assemble examples/app.json

# 指定组件目录 / 写出结果文件
node bin/config-pack-assembler.js assemble \
  examples/diamond/diamond-app.json --components-dir examples/diamond \
  --out test/tmp/diamond-out.json

# 只校验依赖图与全部引用，输出图摘要
node bin/config-pack-assembler.js validate examples/app.json

# 跳过前置图校验（仍有求值期环防护）
node bin/config-pack-assembler.js assemble x.json --no-graph
```

退出码：`0` 成功；`1` 组装/校验失败（诊断 JSON 写到 stderr）；`2` 参数错误。

环失败的 stderr 形态（来自 `test/fixtures/cycle`）：

```json
{
  "ok": false,
  "error": {
    "name": "AssemblyError",
    "code": "CYCLE_DETECTED",
    "message": "检测到跨组件引用环（共 2 条别名边）：别名 \"b\"：team/cycle-a@1.0.0 → team/cycle-b@1.0.0；别名 \"a\"：team/cycle-b@1.0.0 → team/cycle-a@1.0.0",
    "details": {
      "aliases": ["b", "a"],
      "locations": ["test/fixtures/cycle/a.json", "test/fixtures/cycle/b.json"],
      "cycle": {
        "edges": [
          { "alias": "b", "from": { "name": "team/cycle-a", "version": "1.0.0", "location": "test/fixtures/cycle/a.json" },
            "to":   { "name": "team/cycle-b", "version": "1.0.0", "location": "test/fixtures/cycle/b.json" } },
          { "alias": "a", "from": { "name": "team/cycle-b", "version": "1.0.0", "location": "test/fixtures/cycle/b.json" },
            "to":   { "name": "team/cycle-a", "version": "1.0.0", "location": "test/fixtures/cycle/a.json" } }
        ]
      }
    }
  }
}
```

私有项越界：`code = "ITEM_NOT_PUBLIC"`，`details.importAlias = "db"`，`details.definition.location = "test/fixtures/private/db.json#/private/timeout"`。

### 错误码与诊断

| code | 触发条件 | 关键 details |
| --- | --- | --- |
| `INVALID_COMPONENT` | 组件缺 name/version、映射字段非对象、依赖声明无法解析 | `component` / `field` / `raw` |
| `INVALID_REFERENCE` | `$ref` 表达式为空或路径段非法 | `reference` |
| `COMPONENT_NOT_FOUND` | 别名声明的 `name@version` 在注册表不存在 | `importAlias`、`declaredIn`、`target` |
| `ITEM_NOT_PUBLIC` | 别名引用目标的**私有**顶层项 | `importAlias`、`requestedKey`、`declaredIn`、`target`、`definition` |
| `ITEM_NOT_FOUND` | 目标公开项/自有项不存在 | 同上；`definition.visibility` 标明查找域 |
| `REFERENCE_PATH_NOT_FOUND` | 顶层项存在但点分/下标路径中途断裂 | `path`、`failedSegment`、`definition` |
| `CYCLE_DETECTED` | 跨组件引用环（图分析或求值期）或组件内项自引用环 | `aliases`、`locations`、`cycle.edges` |
| `ASSEMBLY_FAILED` | 求值器遇到非预期异常的兜底包装 | `cause` |

---

## 7. 目录结构

```
.
├── package.json            # npm test = node --test test/*.test.js（零依赖）
├── index.js                # ESM 根入口
├── index.cjs               # CJS 互操作入口
├── bin/config-pack-assembler.js  # CLI（assemble / validate / help）
├── src/
│   ├── index.js            # 公共导出
│   ├── errors.js           # AssemblyError 与错误码
│   ├── schema.js           # 组件规范化、版本化引用解析、定义位置
│   ├── ref.js              # $ref 标记、路径解析/下行、{{ }} 模板
│   ├── registry.js         # Registry / MemoryRegistry / OverlayRegistry
│   ├── graph.js            # 可达依赖图分析与跨组件环诊断
│   ├── evaluator.js        # 定义方作用域求值 + 按 name@version 记忆化
│   ├── assembler.js        # assemble / assembleSafe / createAssembler 门面
│   └── loader.js           # JSON/JS 文件与目录适配器
├── examples/               # 可运行的示例数据（也是测试夹具）
│   ├── app.json
│   ├── components/         # api@1.4.0（timeout 5000）、db@2.1.0（timeout 8000）、lib/text 1.0/2.0
│   └── diamond/            # 钻石链复用夹具（base / mid / diamond-app）
└── test/
    ├── helpers.js
    ├── unit.test.js        # 路径/解析/规范化/注册表单元断言
    ├── timeout-scope.test.js  # 题面核心：双 timeout 定义方解析等 8 例
    ├── versions-memo.test.js  # 多版本并存 + 钻石复用同一性 4 例
    ├── diagnostics.test.js # 环/私有/缺失/路径/自环诊断 12 例
    ├── adapters-cli.test.js    # 目录适配器、工作区临时数据、CLI 全链路 12 例
    └── fixtures/           # cycle/ private/ missing/ 负向 JSON 夹具
```

所有测试临时数据都写在工作区内的 `test/tmp/`（已被 `.gitignore` 忽略，用例结束自动清理）；不访问网络，不使用工作区外的临时目录。

---

## 8. 测试覆盖

`npm test` 使用 Node 内置 `node:test` 与 `node:assert/strict`，共 41 个用例、全部为真实断言；任一断言失败或进程异常都会以非零退出码结束（已用故意失败探针验证退出码为 1）。

| 题面要求 | 对应用例 |
| --- | --- |
| 组件含版本/私有项/公开项/本地别名依赖 | `unit.test.js`、全部组装用例 |
| 引用在定义组件内解析；双 timeout 各用定义方值 | `timeout-scope.test.js` 第 1–2 例、`adapters-cli.test.js` 目录端到端与 CLI 用例 |
| 调用方只能显式导入目标版本公开项 | `timeout-scope.test.js` 第 3 例、`diagnostics.test.js` 私有项两例、CLI 私有失败用例 |
| 同时引用同一组件两个版本 | `versions-memo.test.js` 第 1 例 |
| 同版本两链复用同一结果（引用相等） | `versions-memo.test.js` 第 2–4 例 |
| 跨组件环返回别名与定义位置 | `diagnostics.test.js` 环 4 例（内联/文件/关图/安全入口）、CLI 环用例 |
| 未公开项返回别名与定义位置 | `diagnostics.test.js` 私有/不存在项 3 例、CLI 私有用例 |
| 可控时钟/数据/适配器 | `timeout-scope.test.js` 时钟 2 例、`adapters-cli.test.js` 目录与 `test/tmp` 临时数据用例 |
| npm test 真实断言、失败非零退出 | `package.json` 脚本；失败探针实测退出码 1 |

## 9. 约定与边界

- 版本按**精确字符串**匹配（`name@version`），不做 semver 区间求解；需要区间时可在自定义 `Registry.get` 中自行解析到精确版本。
- 一次 `assemble` 运行内的缓存保证“同版本同结果”；不同组装运行之间不共享缓存（避免配置数据变更后的陈旧结果）。
- 图校验默认开启：可达闭包内任何缺失依赖或声明环都会在求值前报错；这比“用到才报错”更适合配置包组装场景，也使诊断覆盖全部声明边。
- 组件数据默认可 JSON 序列化；函数型项与 JS 模块适配器作为扩展点保留。
