# RPC 方法标识流：限长规范码编解码

用 TypeScript 实现、运行于 Node.js 的 RPC 方法标识流编解码模块。它为一个最多 32 个符号的字母表
（至少一个已知 RPC 方法 + 一个 escape 符号）求解**最大码长受 `L ∈ [1, 8]` 限制的最小加权码长**
长度向量，按规范顺序分配前缀码，并把方法标识流编码成自描述的批次帧；未知方法通过
`escape + 32 位原编号` 原样传输。

无需安装依赖，无需编译器：Node.js ≥ 22.6 的类型擦除（type stripping）可直接运行 `.ts`。

```bash
npm test     # 运行全部断言（含最优性、交错、崩溃、错误位位置）
npm start    # 运行端到端演示
```

## 目录结构

| 文件 | 作用 |
| --- | --- |
| `src/lengths.ts` | 限长前缀码的**最优长度向量**（DP + 最优性证明注释） |
| `src/canonical.ts` | 由长度向量生成**规范码**（长度升序、方法编号升序、escape 最后）与解码 trie |
| `src/codebook.ts` | 符号排序（频次降序、编号升序、escape 在同频方法之后）、输入校验、容量检查 |
| `src/bits.ts` | MSB-first 位读写；`ChunkBitReader` 支持任意分块输入 |
| `src/framing.ts` | 批次帧的编码/解码，头部校验、码长集合校验、残码/填充/尾部校验 |
| `src/streaming.ts` | 增量帧流解码器（逐块喂入、崩溃恢复语义） |
| `src/index.ts` | 公开 API 入口 |
| `test/` | `node:test` 套件 + 独立的暴力/多重度参考实现 |
| `examples/demo.ts` | 可运行的演示 |

## 快速上手

```ts
import { buildCodebook, encodeBatch, decodeBatch } from "./src/index.ts";

const codebook = buildCodebook({
  methods: [
    { methodId: 0x01020304, frequency: 5000 },
    { methodId: 0xdeadbeef, frequency: 1200 },
    { methodId: 7, frequency: 300 },
  ],
  escapeFrequency: 17, // 未知方法的聚合频次，必须为正整数
  maxCodeLength: 5,    // L ∈ [1, 8]
});

const frame = encodeBatch(codebook, [
  { methodId: 0x01020304 },  // 已知：直接码字
  { methodId: 0x99999999 },  // 未知：escape + 32 位原编号
]);

const decoded = decodeBatch(frame.bytes);        // 也可传 chunks: Uint8Array[]
// decoded.methodIds    === [0x01020304, 0x99999999]
// decoded.unknownMask  === [false, true]
```

## 1. 长度向量：目标与最优性

输入：每个已知方法的 32 位编号与**正整数**频次（`number` 或 `bigint`），一个正整数 escape 频次，
最大码长 `L ∈ [1, 8]`，符号总数（方法 + escape）≤ 32。

符号按 **(频次降序, 编号升序)** 排序，escape 置于同频方法之后。在该顺序下求长度向量 `ℓ`，要求：

1. **长度不下降**：`ℓ[0] ≤ ℓ[1] ≤ …`；
2. **前缀条件 + 完备**：`Σ 2^-ℓ = 1`（Kraft 等式）。权重全为正时，最优限长前缀码总可取完备码——
   否则剩余容量可使某码字变短、降低加权成本；
3. **加权总码长最小**：`Σ freq[i] · ℓ[i]`（用 `bigint` 精确计算）；
4. **同成本取字典序最小向量**（逐位比较）。

**为什么限制为不下降不失最优**：若 `freq[i] ≥ freq[j]` 而 `ℓ[i] > ℓ[j]`，交换两长度不改变长度多重集
（可行性不变）且不增加成本；反复交换即得不下降最优解。字典序最小最优解同理不下降（任何逆序都能被交换
按字典序严格改进）。

**算法**：按序逐个放置码字，用"空闲叶子"记账。设当前所有未用叶子同处深度 `d`、共 `free` 个
（初始 `free = 1, d = 0` 代表整个码空间）。把下一个码字放在长度 `l ≥ d` 处，会把每个空闲叶子展开到深度
`l`（变为 `2^(l-d)` 个）并恰好消耗一个：

```
free' = free · 2^(l-d) − 1      （位于深度 l）
```

完备码在最后一个符号后必须 `free' = 0`。由于 `free ≤ 2^d` 且 `L ≤ 8`，DP 状态 `(free, d)` 至多几百个，
每层对 `l ∈ [d, L]` 转移，`n ≤ 32` 时开销可忽略。DP 为每个状态保留最小成本前缀，成本并列时保留字典序最小
前缀；未来成本只依赖 `(free, d)`，故合并安全，结果精确。

**容量不足**：`n > 2^L` 时抛 `INSUFFICIENT_CAPACITY`；`n = 2^L` 时唯一可行向量为全 `L`。

## 2. 规范码

按 **(码长升序, 方法编号升序)** 分配码字值，同长度内方法在 escape 之前；escape 的编号视为 +∞。
规范顺序**与频次无关**，因此接收端只要拿到 `(方法编号, 码长)` 对就能重建完全相同的码表。
完备的长度集保证规范分配必然是前缀码且恰好填满码空间。

## 3. 批次帧格式（MSB-first）

```
字段                              位数
magic "RMC1" = 0x524D4331          32
版本 = 1                            8
最大码长 L（1..8）                   8
符号数 n（1..32）                    8
  每个符号（表顺序）：
    方法编号（escape 填 0）          32
    标志位（bit0 = escape，其余 0）    8
    码长（1..L）                     4
方法（token）条数                   32
有效载荷位数                        32
载荷位                            变长
零填充至字节边界                   0..7
```

接收端流程严格有序：

1. 解析并校验头部（magic/版本/L/符号数/标志位/重复编号/码长范围）；
2. **校验码长集合**：Kraft 单位 `Σ 2^(L-ℓ)` 必须恰为 `2^L`，且必须含且仅含一个 escape；
   重建规范码后再显式检查前缀性；
3. 用 `(编号, 码长)` 重建**相同的码表**（可选 `expectedCodebook` 严格比对）；
4. 解码恰好 `token 条数` 个 token；
5. 校验**数量**：载荷位消耗必须等于声明的有效位数，否则报 `RESIDUAL_BITS`（剩余）；token 越过声明边界
   报 `PAYLOAD_OVERFLOW`；
6. 校验**残码**：码字/escape 载荷跨越声明边界时报 `PAYLOAD_OVERFLOW`（元数据矛盾），因输入真正结束而无法读完时
   报 `TRUNCATED_BATCH`，位置为边界位；
7. 校验**零填充**：末字节中载荷之后的位必须为 0，否则 `NONZERO_PADDING` 并指出具体位；
8. 校验**尾部**：帧后不得有多余字节，否则 `TRAILING_GARBAGE`。

未知方法编码为 `escape 码字 + 32 位原编号`，解码时完全还原，绝不可能被误认作某个已知方法
（`forceEscape: true` 可把所有 token 强制走 escape 路径用于测试）。

## 4. 分块 / 交错 / 崩溃语义

- `decodeBatch(bytes | chunks)` 接受单个 `Uint8Array` 或任意 `Uint8Array` 可迭代对象；码字与 32 位
  escape 载荷都可以跨字节、跨块边界。
- `decodeBatchStream(chunks)` 解码连续多个字节对齐的帧。
- `FrameStreamDecoder` 增量喂入：`push(chunk)` 后反复 `tryNextFrame()`，帧一完整立即返回；
  `end()` 收尾，若残留半帧则按**绝对位位置**报告截断错误。
- 只有数量、有效位数、零填充、帧边界全部通过才会产出一帧，因此崩溃（截断）只会得到
  `TRUNCATED_HEADER` / `TRUNCATED_BATCH`，绝不会得到半成品批次。帧是确定性的且与分块方式无关，
  进程重启后对同一份持久化字节重新解码结果一致。

## 5. 错误模型

所有失败都抛 `CodecError`，含 `code`（稳定的错误码字符串）、`bitPosition`（从输入第一个比特起算的
绝对位置，bit 0 为字节 0 的最高位）与 `detail`。

| 错误码 | 场景 |
| --- | --- |
| `EMPTY_METHOD_SET` / `TOO_MANY_SYMBOLS` | 无方法 / 符号数 > 32 |
| `INVALID_METHOD_ID` / `DUPLICATE_METHOD_ID` | 编号非 32 位无符号 / 重复 |
| `INVALID_FREQUENCY` | 频次非正整数 |
| `INVALID_MAX_CODE_LENGTH` | L 不在 1..8 |
| `INSUFFICIENT_CAPACITY` | `符号数 > 2^L`，无法在 L 内编码 |
| `BAD_MAGIC` / `BAD_VERSION` | 头部魔数 / 版本不符 |
| `BAD_SYMBOL_COUNT` / `BAD_SYMBOL_FLAGS` | 符号数越界 / 保留标志位被置 |
| `INVALID_ESCAPE_COUNT` | escape 出现多次 |
| `INVALID_CODE_LENGTH` | 码长为 0 或 > L |
| `CODE_LENGTH_SET_MISMATCH` | Kraft 和 ≠ 1、缺 escape、或与期望码表不符 |
| `PREFIX_VIOLATION` | 重建码表前缀冲突 |
| `TRUNCATED_HEADER` / `TRUNCATED_BATCH` | 头部 / 载荷因输入真正结束而提前结束 |
| `PAYLOAD_OVERFLOW` | 声明的 token 条数与有效位数自相矛盾，或 token 越过了声明的载荷边界 |
| `RESIDUAL_BITS` | 声明的有效位数未被 token 用尽（残码） |
| `NONZERO_PADDING` | 末字节填充位非零 |
| `TRAILING_GARBAGE` | 帧后存在多余字节 |

## 6. 验证策略（`npm test`）

`npm test` 运行 `node --test test/`，全部为真实断言、失败即非零退出，使用本地合成数据，无外部服务。

- **最优性对照**（`test/lengths.test.ts`）：两套完全独立的参考实现——
  - `bruteForceOptimal`：枚举全部不下降长度向量，取完备集合中的最小成本 + 字典序最小；
  - `multiplicityOptimal`：枚举长度**计数向量**（`Σc_l = n`，`Σ c_l·2^(L-l) = 2^L`），适用于 `n ≤ 32`。
  覆盖全参数箱（`L=1..8`、`n=2..min(32,2^L)`）与 250 组随机大字母表；另以"任意顺序长度分配"的暴力最小成本
  验证不下降限制无损；并有专门的**多重最小成本并列**用例确认字典序 tie-break 生效且非空转。
- **端到端成本**（`test/optimality-e2e.test.ts`）：实际帧载荷位数 == 精确 `cost`（+ 每次 escape 32 位原编号），
  并逐例与暴力最优长度向量比对，确保"只保证往返"会被抓出。
- **码表与规范码**（`test/codebook.test.ts`、`test/receiver.test.ts`）：排序规则、同长按编号、escape 位置、
  前缀性、Kraft 完备、接收端仅凭 `(编号, 码长)` 重建相同表、忽略头部条目顺序、先校验码长集合再看载荷。
- **帧与错误位位置**（`test/framing.test.ts`）：每个错误码都断言精确 `bitPosition`（monkey-free 的手工帧构造）。
- **交错与崩溃**（`test/streaming.test.ts`）：在拼接流**每一个字节边界**切开、逐字节喂入、随机多块、零长块、
  任意截断（断言只会是 `TRUNCATED_*`）、模拟重启后重解一致、逐帧即时交付。

`examples/demo.ts` 额外打印码表、帧十六进制、逐字节解码结果与暴力最优值对照。

## 说明与边界

- 字母表必须包含恰好一个 escape（即使没有未知方法），这样长度集完备且未知方法总是可编码；
  `buildCodebook` 自动加入。
- 单符号字母表无法满足 Kraft 等式；`computeOptimalLengths` 对其返回长度 `[1]`（仅影响直接调用者，
  公开码表构建至少有方法 + escape 两个符号）。
- 频次与成本全程 `bigint` 精确计算，接受超过 `2^53` 的频次。
- Node 版本：`node --test` 与类型擦除需要 Node ≥ 22.6（本项目在 v26 上验证）。

## 已知限制

- 载荷长度字段为 32 位、token 条数为 32 位，因此单帧载荷上限约 512 MiB、单帧 token 上限 `2^32−1`；
  头部还会对二者做一致性预检：声明位数必须落在 `[token 条数, token 条数 × (L+32)]` 内。
- 帧头逐符号携带 44 位元数据（编号 32 + 标志 8 + 码长 4），对极短批次开销明显；这是"自描述 + 接收端
  可独立重建"的取舍，未做跨帧码表复用。
- `expectedCodebook` 校验是可选严格模式；默认解码只依赖帧内头部。
- 解码结果不携带频次（频次不参与规范码重建，也不需要传输）。需要重新编码时，调用方应保留原始
  `Codebook`；帧只保证码表可重建。
- 单符号字母表无法满足 Kraft 等式；`computeOptimalLengths` 对其返回长度 `[1]`（仅影响直接调用者，
  公开码表构建至少有方法 + escape 两个符号）。
- 内置参考实现为指数级，仅用于测试中小规模输入（`n ≤ 8` 向量枚举、`n ≤ 32` 计数枚举）。
