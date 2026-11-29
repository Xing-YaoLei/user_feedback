# 批次 MDS 编解码模块（GF(2^8) / 0x11d）

在 Node.js 上用 TypeScript 实现的批次擦除编码模块：把一批**有序字节消息**先做长度前缀
封装，再在 GF(2^8)（不可约多项式 **0x11d** = x⁸+x⁴+x³+x²+1）上生成
**系统型 MDS 分片**。接收方只拿到任意 k 个不同的合法分片即可恢复整批；
重复分片不增加有效秩，损坏分片按可信清单剔除，跨批次/参数冲突独立报错。

零依赖、无需编译，使用 Node 内置 TypeScript 支持与内置测试框架运行。

## 运行环境与验证

- Node.js ≥ 22.18（开发验证版本：v26.8.1），npm ≥ 11
- 不需要 `npm install`，无第三方依赖
- 统一验证入口：

```bash
npm test
```

断言失败时进程以非零码退出（已验证成功为 0、失败为 1）。所有测试数据均为本地合成，
不访问任何外部服务，临时数据只产生在本工作区内。

## 参数约束

```
1 <= k <= 16，且 k <= n <= 255
```

- 前 k 片为**等长原始分块**（systematic），其余 n−k 片为冗余片；
- 生成矩阵的**任意 k 行都线性无关**，因此任意 k 个不同合法分片足以恢复（真 MDS，
  测试中对小参数枚举了全部 C(n,k) 组合逐一验证）。

## 模块结构

```
src/
  gf256.ts     GF(256) 算术：log/antilog 表、乘/除/逆元/幂
               （0x11d 域下本原元是 0x02；0x03 的阶仅 51，不可用作生成元）
  matrix.ts    Vandermonde 矩阵 → 高斯-若尔当求逆 → 系统型 MDS 生成矩阵
  framing.ts   4 字节大端长度前缀封装/拆帧；声明长度先过工作预算
  digest.ts    SHA-256 摘要与常量时间比较
  errors.ts    CodecError（含机器可读 code）
  types.ts     公共类型
  codec.ts     encode() / Decoder / decodeShards()
  index.ts     公共入口
test/          node:test 断言测试（53 个用例）
```

## 编码用法

```ts
import { encode } from "./src/index.ts";

const messages = [
  new Uint8Array(0),          // 空消息允许，编码为长度 0 的帧
  new Uint8Array([1, 2, 3]),
  new Uint8Array([0, 0, 0]),  // 真实尾零原样保留
];

const { manifest, shards } = encode(messages, { k: 3, n: 5 });
// manifest：batchId、k、n、originalLength、messageCount、
//           payloadDigest（原文 SHA-256）、shardDigests（各片 SHA-256）
// shards：  n 个自描述分片 { batchId, k, n, index, data, digest }
```

编码步骤：消息 → `[4 字节长度][消息体]` 连续帧 → 末尾补零到 k 的整数倍 →
按系统型 MDS 矩阵线性组合产出 n 个等长分片 → 计算原文与各片摘要，形成可信清单。

## 解码用法（增量，含完整状态）

```ts
import { Decoder } from "./src/index.ts";

const decoder = new Decoder(manifest /* , 可选 budget */);

for (const shard of arrivingShards) {
  const verdict = decoder.addShard(shard);
  // verdict.reason:
  //   accepted        合法且为新序号，计入有效秩
  //   duplicate       同序号分片已存在，记录但不增加有效秩
  //   corrupted       长度与清单不符或摘要不匹配，剔除
  //   invalid_index   序号越界
  //   param_conflict  批次/k/n 不一致，独立记录且绝不合并
}

console.log(decoder.status());
// { validIndices, corrupted, duplicates, rejected, conflicts,
//   missingIndices, recoverable }

const { messages, usedIndices } = decoder.decode();
// 不足 k 个合法分片：抛 CodecError(INSUFFICIENT_SHARDS)
// 恢复后原文摘要不匹配：抛 CodecError(DIGEST_MISMATCH)，绝不输出可疑数据
```

也可用一次性便捷入口 `decodeShards(manifest, shards)`。

## 关键安全/正确性设计

1. **声明长度先过预算**：拆帧时每个 4 字节长度字段、解码器收到的分片长度、
   清单中的 `originalLength` 都先对照 `Budget { maxBytes, maxMessages }` 做边界检查，
   确认落在已有缓冲区内才切片，绝不按不可信值预分配。
2. **填充零与真实尾零不混淆**：零填充只用于把载荷补齐到 k 的整数倍；恢复后严格按
   清单 `originalLength` 截断，再按内部 4 字节长度前缀拆帧，空消息和真实尾零均保留。
3. **摘要闸门**：恢复出的载荷必须通过清单中的 `payloadDigest` 才允许输出；
   分片按 `shardDigests[index]` 校验，损坏片无法冒充恢复能力。
4. **重复不增秩**：以分片序号为键去重，重复到达只进 `duplicates` 统计。
5. **冲突独立报错**：`batchId`/`k`/`n` 任一不匹配进 `conflicts`，与本批分片完全隔离。
6. **MDS 不可冒充**：`matrix.test.ts` 对 k=1..5 的多组 (k,n) 枚举全部 C(n,k) 行组合，
   断言每个 k 行方阵都可逆；另对 k=16,n=255 做 30 组随机组合的端到端恢复。

## 错误码

| code | 触发场景 |
| --- | --- |
| `INVALID_PARAMETERS` | k/n 越界或非整数 |
| `BUDGET_EXCEEDED` | 声明长度/消息数突破工作预算 |
| `PARAM_CONFLICT` | 分片批次或参数与解码器不一致 |
| `MALFORMED_MANIFEST` | 清单结构/字段非法 |
| `INSUFFICIENT_SHARDS` | 合法分片数不足 k |
| `DIGEST_MISMATCH` | 恢复结果未通过原文摘要 |
| `MALFORMED_BATCH` | 帧截断、长度越界等封装损坏 |
