# Schema Registry — 注册与跨版本解析模块

纯 TypeScript 实现的 Schema 注册中心与跨版本解析计划模块，运行在 Node.js 内置
TypeScript 支持之上（可擦除类型语法，无需安装编译器或任何第三方依赖）。

## 快速开始

```bash
npm test
```

`npm test` 使用 Node 内置测试框架运行 `test/` 下的全部真实断言，覆盖兼容/不兼容
方向、递归类型分析终止、交错运行与崩溃恢复场景；断言失败时进程以非零码退出。

## 类型系统

每个 Schema 版本由**命名类型表** `types` 与一个**根类型** `root` 组成，支持：

| 类型 | 线上表示 |
| --- | --- |
| `bool` / `string` | JSON 布尔 / 字符串 |
| `i32` | 有符号 32 位整数（number，运行时校验范围） |
| `i64` | 有符号 64 位整数（**bigint，全程精确**；JSON 编解码包装为 `{"__i64__":"十进制"}`） |
| `f64` | 有限双精度浮点 |
| `array` | JSON 数组 |
| `record` | 以**稳定正整数字段编号**为键的对象；字段名可随版本改变 |
| `union` | `{ tag, value }` 带标签信封，按标签精确选择分支 |
| `ref` | 指向命名类型表的递归/命名引用 |

记录字段：读取方忽略未知编号字段；缺失字段由读取方默认值补齐；字段必填且无默认值
（或写入方合法消息可能省略它）时解析失败。

## 兼容规则（静态分析与运行时共用同一套规则）

- **数值提升**以写入类型的全部取值都能被读取类型无损表示为准：
  `i32→i32/i64/f64`、`i64→i64`、`f64→f64` 成立；`i64→f64`（2^64 个值无法全部
  精确表示）、`f64→整数` 等均拒绝。
- **联合**按标签精确匹配；写入方存在读取方没有的标签即不兼容；读取方多出的分支
  不影响旧消息读取。
- **记录**按字段编号配对；读取方必填字段若在写入方缺失或为可选字段，则不兼容。
- **递归类型**：检查器对类型节点对做记忆化，进行中的节点对按协归纳守卫递归规则
  乐观假设，仅在整条下降路径成功后才落定缓存，因此分析必然结束且对任意有限嵌套
  深度保持可靠。
- 注册时还会校验引用可解析、字段编号/名称与联合标签唯一、默认值属于其声明类型域、
  以及每个命名类型至少能表示一个有限值（最小不动点求解，同时拒绝无保护递归）。

## 方向策略

`register(schema, direction)` 与所有已登记版本核对：

- `backward`：旧版写入可由新版读取（旧 write → 新 read）
- `forward`：新版写入可由旧版读取（新 write → 旧 read）
- `bidirectional`：两个方向都检查

不兼容时抛出 `CompatibilityError`，携带类型路径 `path` 与一个**可实际编码并触发
相同失败的有限消息反例** `counterexample`；注册失败不会改变已有版本集合（原子提交）。

兼容时生成可复用的跨版本解析计划（`getPlan`/`parseAcross`，计划对象带缓存）。
不兼容版本对也可生成"尽力计划"：不兼容位置成为 trap 节点，使静态反例在解析入口
以相同 `reason` 与类型路径重现失败。

## 候选登记与正式启用

当旧消费者尚未下线、而新消息版本与它不兼容时，可以先登记候选、再择机启用：

```ts
const registry = new SchemaRegistry();
registry.register(archiveV1, 'bidirectional'); // 旧版本继续服务归档读取

// 1. 候选登记：只校验 Schema 自身（结构/引用/默认值/可居住性），不参与流量
registry.registerCandidate(envelopeV2);

// 2. 启用：调用方一次提交非空的活跃写版本集合与活跃读版本集合。
//    每一条 写版本 -> 读版本 组合都用现有分析/解析计划检查。
try {
  registry.activate({
    writeVersions: ['envelope-v2'],
    readVersions: ['envelope-v1', 'envelope-v2'], // 旧读者仍在清单
  });
} catch (err) {
  // err 为 CompatibilityError：携带失败组合的 writerVersion/readerVersion、
  // 类型路径 path 与可编码的有限反例 counterexample。
  // 本次启用不生效，之前发布的清单继续服务，候选保持候选状态。
}

// 3. 旧读版本退出读集合后再次启用：两个集合与每条组合的解析计划同时发布，
//    被引用的候选就地转为已登记版本。
const manifest = registry.activate({
  writeVersions: ['envelope-v2'],
  readVersions: ['envelope-v2'],
});

// 4. 归档消息仍可用旧版本号读取。
registry.parse('archive-v1', decodeWire(archivedText));
```

- `registerCandidate(schema)` 只做自身校验；候选项 `has()` 为 `false`、
  不进入 `listVersions()`，只出现在 `listCandidates()`，在 `activate` 之前不服务任何流量。
- `activate({ writeVersions, readVersions })` 要求两个集合都非空；重复名称按顺序去重，
  未知版本名抛 `ParseError`，任一组合不兼容抛 `CompatibilityError`。全部通过后才原子
  发布 `ActiveManifest`（`writeVersions` / `readVersions` / `plans`），失败时状态不变，
  可用 `getActiveManifest()` 观察当前清单。
- 已有的 `register(schema, direction)` 仍按原有方向策略与其余已登记版本核对，行为不变。

## 模块入口

```ts
import {
  SchemaRegistry,   // 注册中心：register / registerCandidate / activate
                    //          / analyze / getPlan / parse / parseAcross
  encodeWire,       // 线上消息 → JSON 文本（i64 保持精确）
  decodeWire,       // JSON 文本 → 线上消息
  CompatibilityError, ParseError, SchemaValidationError,
} from './src/index.ts';
```

- `src/types.ts` — 类型声明与数值域常量
- `src/validate.ts` — 结构校验 + 有限值可居住性最小不动点
- `src/compat.ts` — 兼容检查器、无损数值规则、有限反例构造
- `src/plan.ts` — 可复用解析计划（声明式 recipe 图 + trap 节点 + 运行时转换）
- `src/registry.ts` — 注册中心公共 API、候选/启用与原子提交
- `src/wire.ts` — 线上格式编解码
- `test/` — 10 个测试文件共 54 个用例（`helpers.ts` 为测试适配器，非测试文件）

## 最小示例

```ts
const registry = new SchemaRegistry();
registry.register(v1Schema, 'bidirectional');
const result = registry.register(v2Schema, 'backward'); // 失败则抛 CompatibilityError

const message = decodeWire(jsonTextFromOldProducer);
const domainValue = registry.parseAcross('v1', 'v2', message);
```
