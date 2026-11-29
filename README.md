# 声明式 HTTP 绑定内核（TypeScript / Node.js）

把一个声明式的 HTTP 路由契约（路径变量、查询参数、JSON 体）合成为一次 RPC
调用消息。核心约束：**路径、查询与 JSON 体不靠“最后写入者”互相覆盖**——每个
字段的来源在调用 RPC 之前就已确定并校验，失败时只返回带来源位置的问题，绝不发
请求。

零依赖，使用 Node 内置测试框架与内置 TypeScript 类型擦除，无需安装编译器。

## 快速开始

```bash
npm test     # 真实断言，覆盖交错重复查询与崩溃/冲突场景，失败时非零退出
npm run demo # 端到端合成示例，打印合成消息与实际字段来源图
```

要求 Node >= 22（开发验证环境：Node v26.8.1 / npm 11.19.0）。

## 目录结构

```
src/
  contract.ts   契约模型：记录、字段（string/bool/enum/int64/bytes/message、
                repeated、oneof、nullable、jsonName 别名）、注册表
  location.ts   来源位置（path 变量名 / query 键+出现序号 / JSON Pointer）、
                问题码、字段来源图视图
  scalars.ts    标量解析：字符串来源按契约解析；int64 -> bigint（越界拒绝）；
                bytes 标准 base64 解码（往返校验）；bool/enum 严格字面量
  router.ts     路由层：:var 路径模板编译、查询多值按出现顺序保留、JSON 解析
  binder.ts     绑定内核：占用判定、来源合成、冲突检测、消息组装、来源图
  kernel.ts     HttpKernel：路由匹配 -> 绑定 -> 仅在成功时调用注入的 RpcAdapter
  contracts.ts  演示用合成契约
  demo.ts       可运行演示
  index.ts      公共模块入口（统一 re-export）
test/
  binder.test.ts  绑定级断言（44 个用例中的大部分）
  kernel.test.ts  内核级断言：适配器调用时机、交错/崩溃场景
```

## 契约能描述什么

| 能力 | 声明方式 |
| --- | --- |
| 字符串 / 布尔 / 枚举 / 有符号 64 位整数 / 字节 | `kind: 'string' | 'bool' | 'enum' | 'int64' | 'bytes'` |
| 消息（记录）字段 | `kind: 'message'` + `typeRef` |
| 重复字段（标量或消息） | `repeated: true` |
| oneof（组内至多一个成员） | 同组字段声明相同的 `oneof` 组名 |
| 显式 null 是否合法 | `nullable: true`（消息字段默认允许，标量默认拒绝） |
| JSON 别名 | `jsonName: '...'`，原名与别名都可匹配 |

## 来源合成与占用规则

路由声明（`RouteBinding`）包含：

- `path`：路径变量 -> 规范字段路径（只能是标量叶子，不能是 repeated/message）；
- `body`：`{ mode: 'whole' }` 绑定整份请求体，`{ mode: 'field', fieldPath }`
  绑定一个记录子树（请求体的 JSON 根即该子树的值），或 `{ mode: 'none' }`。

合成按固定顺序进行，任何一步都不覆盖前一步：

1. **路径占用**：路径变量绑定的字段进入占用集合；
2. **body 占用**：whole 模式占用根记录全部字段；field 模式占用子树根及其全部后代；
3. **查询只绑剩余字段**：命中路径占用报 `OCCUPIED_BY_PATH`，命中 body 范围报
   `OCCUPIED_BY_BODY`，消息字段报 `QUERY_ON_MESSAGE_FORBIDDEN`，无法识别报
   `UNKNOWN_FIELD`；
4. **冲突检测**：
   - 同一字段来自多个来源 -> `MULTIPLE_SOURCES`（body 写路径字段同样命中）；
   - 同一记录层级原名与别名两种拼写同现 -> `SPELLING_CONFLICT`；
   - 标量字段在查询中重复出现 -> `SCALAR_REPEATED`（不解析、不覆盖）；
   - oneof 组出现两个及以上成员 -> `ONEOF_CONFLICT`，**跨来源同样生效**；
5. 全部通过后才组装消息并调用适配器。

重复字段：查询中按请求行出现顺序收集（即使与其他参数交错），来源图保留每个值
的全局出现序号 `occurrence` 与组内序号 `repeatedIndex`。

## 标量解析规则

- 路径/查询的原始值始终是字符串，按字段契约解析；
- `bool` 仅接受字面量 `"true"` / `"false"`；
- `enum` 仅接受声明过的字符串值；
- `int64` 接受严格十进制（可选正负号），恢复为 `bigint`，超出
  `[-2^63, 2^63-1]` 报 `INT64_OUT_OF_RANGE`；JSON 体中必须是十进制字符串，
  传 JSON number 直接报 `TYPE_MISMATCH`（number 无法无损承载 64 位整数）；
- `bytes` 接受带填充的标准 base64，解码后做往返校验，非法输入报
  `BYTES_BASE64_INVALID`；
- 缺失字段不会出现在输出消息中；显式 `null` 按字段 `nullable` 契约区分：
  拒绝时报 `NULL_NOT_ALLOWED`，接受时输出 `null` 并在来源图标记
  `explicitNull: true`。

## 来源图（可复核的绑定结果）

成功结果与失败结果都携带来源图（失败时为 `partialSourceMap`）。键是规范字段
路径，值是来源条目数组，每条记录：

- `kind`：`path` / `query` / `body`；
- `location.ref`：路径变量名、查询键（含 `#出现序号`）或 JSON Pointer
  （根为 `/`，如 `/pet/weightMg`、数组元素 `/visits/1/day`）；
- `spelledPath`：请求中实际使用的拼写（可看出用的是原名还是 JSON 别名）；
- `repeatedIndex` / `explicitNull` / `subtree` 等标记。

`formatLocation()` 可把位置渲染为 `path:user_id`、`query:labels#3`、
`body:/pet/name` 这样的单串，便于日志与错误复核。

## 编程接口

```ts
import {
  ContractRegistry, HttpKernel, type RpcAdapter,
} from './src/index.ts';

const registry = new ContractRegistry()
  .addEnum({ name: 'PetKind', values: ['DOG', 'CAT'] })
  .addRecord({ name: 'Pet', fields: [/* ... */] })
  .addRecord({ name: 'CreatePetRequest', fields: [/* ... */] });

const adapter: RpcAdapter = {
  async invoke({ message, sourceMap }) {
    // 只有绑定全部通过才会到达这里；message 即合成后的 RPC 请求。
    return { ok: true };
  },
};

const kernel = new HttpKernel(registry, adapter);
kernel.register({
  method: 'POST',
  pathTemplate: '/v1/users/:user_id/pets',
  requestRecord: 'CreatePetRequest',
  path: { user_id: ['user_id'] },
  body: { mode: 'field', fieldPath: ['pet'] },
});

const res = await kernel.handle({
  method: 'POST',
  url: '/v1/users/42/pets?labels=a&labels=b&dry_run=true',
  rawBody: JSON.stringify({ name: 'Rex', kind: 'DOG' }),
});
// res.status: 'ok' | 'binding_error' | 'no_route'
```

也可以跳过 HTTP 层，直接调用 `bindRequest(registry, routeBinding, resolvedRequest)`
获得 `BindingOutcome`（判别联合，`ok: false` 时带 `issues` 与部分来源图）。

## 失败语义

- 绑定阶段**绝不抛出**：非法 JSON、类型错误、冲突等都收敛为 `BindingIssue[]`，
  每条问题携带精确来源位置；
- 适配器在任何绑定失败时都不会被调用（测试中有调用计数断言）；
- 适配器内部抛错属于 RPC 层异常，会原样透传给调用方，不影响同一内核后续请求；
- 路由声明本身的静态错误（变量与注解不匹配、子树不是消息字段等）在
  `register()` 时立即抛出，属于编程错误而非请求错误。

## 验证策略

所有数据均为本地合成，适配器是测试内的调用方适配器，不依赖任何真实外部服务。
`npm test` 在断言失败时以非零码退出，覆盖：成功合成与来源图、占用规则、
多来源/拼写/标量重复/oneof 冲突、int64 越界、base64 非法、缺失与显式 null、
非法 JSON、交错重复查询的顺序保持、一次请求多问题收集、适配器崩溃透传与
“失败不发请求”。
