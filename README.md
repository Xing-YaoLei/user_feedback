# AI-20261211-P18 — 稀疏训练列流式解码

题面：训练列先送行数、低位在前的有效位图，再只为有效行送无符号变长整数；尾部超出行数的位
不代表行。位图全到后即可读前导空行，之后每个值带原行号，与它后面已确定为空的行走一起当块
可读；全空列与头尾空行不得让后续列串位。

## 文件

- `P18.py` — 随题基线（样例字节流与预期事件生成器），未修改。
- `solution.py` — 实现。核心类 `SparseColumnDecoder`（别名 `ColumnStreamDecoder` /
  `StreamDecoder`）：
  - `feed(chunk)` → 本次可读事件列表 `["cell", row, value_or_None]`；
  - `feed_timed(chunk)` → `(已收字节数, 事件)` 对；
  - `bytes_received`（累计送入字节，含未完成的列尾）/ `bytes_consumed`（已消费偏移）；
  - `at_boundary()` / `finish()`（截断时报错）/ `reset()`；
  - 便捷函数 `decode` / `decode_events` / `decode_timed(wire, chunk_size)`；
  - 命令行：`solution.py <sample.json|--generate RECORDS SEED> --check [--chunk N]`。
- `run_tests.py` — 本地测试入口。

## 实现要点

- 行数 1 字节；位图 `ceil(rows/8)` 字节，bit `i`（第 `i` 行）位于第 `i>>3` 字节的
  `i&7` 位，LSB 在前。`i >= rows` 的尾巴位不参与判定，也不会消耗后续字节。
- 位图齐全的那一字节位置：所有前导空行一次性可读（同一字节数）；全空列此时整列可读。
- 之后每个 varint 完成即读出该值（带原行号），并把其后到下一个有效行之前的、位图已确定为
  空的行走在同一块（同一字节数）输出。
- 列严格串行，遇列边界即重置到「读行数」状态，因此空列/空行不会让后续列错位。
- 事件在任意分块下顺序与内容一致，空 chunk 不改结果；每条事件只发一次、不回撤。

## 运行

```
PY=/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python
$PY run_tests.py
$PY P18.py 4 17 | $PY -I solution.py --check --chunk 1
```

## 实测（Python 3.11.16，单线程，macOS Darwin 25.6.0）

- 随题样例：126 字节 / 85 事件，`--check` 完全一致；1 字节分块、2/3/5/7/16 字节分块一致。
- 360 组 `(records, seed)` 生成样本共 50,664 事件，逐事件（含字节偏移）零差异。
- 边界用例：全空列（含尾部填充位全 1）、前导/尾随空行、0 行、255 行、varint 0/127/128/
  16383/16384/2^21 等宽度边界、200 例随机 fuzz，全部通过。
- `run_tests.py`：1667 项断言全过（约 3 s）。
- 吞吐（不计 tracemalloc）：259,183 字节 / 128,000 事件 0.054 s（≈4.8 MB/s）；
  697,953 字节 / 320,000 事件 0.191 s（≈3.6 MB/s）。
- 内存：tracemalloc 峰值 24,437 KiB（含预构建的 259 KB 输入与全部 128,000 条事件对象，
  非解码器内部态）；解码器自身仅保留当前列位图与未完成 varint。
