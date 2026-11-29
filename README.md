# Protobuf 风格线长精确分析器

在 **发布 RPC 契约之前**，精确计算一类 Protobuf 风格消息在**规范写出（canonical encoding）**下的
最坏合法线长，并给出**可复验的紧凑构造计划**。递归类型不会用“平均长度 × 层数”近似，而是按
varint 跨界逐字节精确求解。

纯 TypeScript、零运行时依赖，直接利用 Node.js 内置的 TypeScript 擦除支持与内置测试框架运行。

## 规范写出规则

分析基于以下确定性规则（无未知字段、单值最多出现一次）：

- **最短 varint**：所有 varint（tag、长度前缀、数值）都取最短编码；非最短编码会被解码器拒绝。
- **空重复不写**：`maxCount = 0` 或运行时为空的重复字段在线上完全不出现。
- **数值重复用单个 packed 块**：`bool / uint64 / sint64` 的重复字段编码为一个 length-delimited 块。
- **其余重复逐项编码**：`string / bytes / message` 重复，每个元素各自带 tag（记录/字节串还带长度前缀）。
- **oneof 可缺省、最多选一项**；缺省时不占任何字节。
- **可选字段缺省不写**；必填字段必须出现。
- 标量取各自的最大形态：`bool=true`、`uint64=2^64-1`、`sint64=-2^63`（zigzag 后均占满 10 字节）、
  `string/bytes` 取恰好 `maxBytes` 字节。

线格式仅使用两种 wire type：`0`（varint）与 `2`（length-delimited）。

## 深度语义

记录嵌套深度从根实例起算为第 **1** 层。`depthLimit` 取值 **1..64**。当某个必填记录字段需要
第 `depthLimit+1` 层实例时，该值在该预算下不可构造；可选/oneof/重复边则降级为缺省，不阻断构造。

## 三种结局

`analyzeWireLength(schema, depthLimit?)` 返回判别联合：

| outcome | 触发条件 | 关键内容 |
| --- | --- | --- |
| `bounded` | 给定深度下存在有限最大值，或无界模式下依赖图无环 | `maxBytes`（bigint）+ 真正达到该值的 `plan` + 逐字段 `fieldDetails` |
| `unbounded` | 无深度上限时，自愿边（可选记录 / oneof 记录选项 / `maxCount≥1` 的重复记录）上存在从根可达的有向环 | `cycle`（增长环、前缀、终止构造、`planAt(k)`、`sizeAt(k)`） |
| `unproduceable` | 必填记录边导致不存在任何有限合法值（含必填边成环），或给定深度内必填链无法闭合 | `witness` 必填字段链 + `blockedField` |

关键点：**`maxCount = 0` 的重复递归边不构成图边**，因此不会被误判为无界。

## 大数量与精确整数

- 所有尺寸用 `bigint` 精确累加，`RepeatedField.maxCount` 接受 `number | bigint`，可表达 10^24 等极大上界。
- 构造计划中重复字段只保存 `count`（十进制）与单条 item 计划，**绝不实际展开**。
- 记录长度前缀随内容增长重新取最短 varint，因此 **varint 跨边界（如 127→128、16383→16384）自动计入**。
- `encode()` 对超过 10^6 的重复数显式报错而非耗尽内存；超大计划用 `measure()` 做符号复验。

## 模块入口

```
src/
  types.ts      Schema、构造计划、分析结果的类型定义
  varint.ts     最短 varint 尺寸/编解码、zigzag、tag
  scalar.ts     标量最大形态与载荷尺寸
  schema.ts     结构校验（名称、编号、引用、maxBytes、maxCount）
  graph.ts      依赖图、可构造性最小不动点、增长环检测
  analyzer.ts   有界精确分析 + 无界环组装（planAt/sizeAt）
  codec.ts      规范编码器、独立线长测量器、原始解码器
  plan-json.ts  JSON 安全的紧凑构造计划（字段级字节分解）
  index.ts      公共 API
```

公共 API（`src/index.ts`）：

```ts
analyzeWireLength(schema, depthLimit?)  // 主入口
encode(plan)                            // 产出规范字节（小/中计划）
measure(plan, schema)                   // 独立重算线长，交叉复验
decodeRaw(bytes)                        // 按 wire type 解码（往返测试）
planToJSON(plan, details?)              // 可人工复验的 JSON 构造计划
describePlan(plan)                      // 人类可读文本
```

## 运行

需要 Node.js ≥ 22.18（开发与验证使用 Node 26，原生支持 `--experimental-strip-types`）。

```bash
npm test     # node --experimental-strip-types --test test/*.test.ts
```

断言失败时进程以非零码退出。所有数据均为测试内合成，不访问任何外部服务。

端到端示例：

```bash
node --experimental-strip-types examples/demo.ts
```

## 复验方式（构造必须真正达到所报最大值）

每个有界结果都通过三重独立断言：

1. 分析器报告的 `maxBytes`；
2. `measure(plan, schema)` 按线格式公式**独立重算**的值（不读取分析器缓存）；
3. `encode(plan)` 产出字节的真实 `length`。

三者必须相等，且字段明细之和等于总字节数，杜绝“保守但达不到的上界”。

无界结果的 `planAt(k)` / `sizeAt(k)` 同样对每个 `k` 做上述复验，并验证尺寸严格单调增长、
嵌套层数恰为 `k + 前缀长度 + 1`。

## Schema 示例

```ts
const schema = {
  root: "Node",
  records: [
    {
      name: "Node",
      fields: [
        { kind: "scalar", name: "v", number: 1, scalar: "uint64", required: true },
        {
          kind: "oneof",
          name: "next",
          options: [{ name: "child", number: 2, type: "message", record: "Node" }],
        },
      ],
    },
  ],
};
```
