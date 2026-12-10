# AI-027 压缩成员的最后八个字节是否已经到达

一条推理追踪流由多个 **gzip 成员顺序拼接**而成。每个成员解压出一行 JSON，即
一条可发布的追踪事件。本目录用 Python 3.11 标准库实现一个流式、可迁移、对损坏
成员严格终止的读取器。

## 文件

| 文件 | 作用 |
| --- | --- |
| `gzstream.py` | 核心：`GzipStreamReader`、`GzipStreamError`、快照编码/解码（仅标准库） |
| `run_tests.py` | 本地验收入口，覆盖 `question.json` 全部四条验收条件 |
| `fixture.py` | 随题生成器（保持原样），用 `fixture(seed)` 产出 `(线上字节, 新增事件)` |

运行：

```sh
/path/to/python3.11 -I run_tests.py
```

## 关键语义如何落地

1. **尾部完整并校验通过才可见。** 读取器先按 RFC 1952 解析头部，再用
   raw-DEFLATE（`zlib.decompressobj(-15)`）解压正文；`dec.eof` 只代表正文流
   结束，随后还必须在 `dec.unused_data` 中拿到 **8 字节尾部**（CRC32 + ISIZE），
   且 `crc32(明文)` 与 ISIZE 双双匹配，才把该成员作为一个事件发布。正文即使已
   能解出合法 JSON，尾部缺一字节也不会发布。下一成员是否开始与本成员无关。
2. **成员边界与网络切块解耦，按原序只发布一次。** 未形成完整成员的字节留在内部
   缓冲区，不丢弃、不重复解析；事件序号 `seq` 整流单调递增。逐字节、随机分块、
   合并分段三种 I/O 产出的事件值、次序、提交边界逐项一致。
3. **独立时限（欠发 0 / 多发 0）。** 任意已到达前缀下，成熟事件数严格等于该前缀
   内“尾部完整且校验通过”的成员数；上游停顿时空喂不产生新事件。
4. **中断恢复，资料 ≤256 字节。** 读取器只在成员边界推进已提交偏移，因此恢复
   资料只需：`next_seq`（下一个序号）、`base`（已提交偏移）、`buf`（当前未提交
   前缀，至多一个成员的长度）。序列化布局
   `version(1)|varint(next_seq)|varint(base)|u16be(buf_len)|buf`。新实例仅凭该
   资料 + 余下输入即可重建；已发布事件由下游保留，**绝不重发**。本题每个成员
   约 50–51 字节，实测 8 波次整流（4024 字节、80 事件）穷举所有切点，**最大快照
   56 字节**，远低于 256 上限。
5. **确定性的提交边界。** 每次喂入都从缓冲区起点重跑一个全新的解压对象，因此
   迁移后的实例面对相同字节，得到与不迁移实例逐字节相同的提交边界。
6. **损坏成员终止。** 解压失败 / CRC 错 / ISIZE 错 / 头非法一律抛
   `GzipStreamError` 并将读取器置为 `failed`，损坏成员不发布 JSON；同批中更早
   成熟的成员已通过 `on_event` 回调交付，先前发布的完整成员继续有效，终止后
   读取器不可再用。

## API 摘要

```python
from gzstream import GzipStreamReader, GzipStreamError

reader = GzipStreamReader(on_event=lambda seq, value, boundary: ...)
events = reader.feed(chunk: bytes)     # [(seq, value), ...]，成熟即返回
reader.committed_offset                # 已提交到的流字节偏移
blob = reader.snapshot()               # <=256 字节的可序列化恢复资料
reader2 = GzipStreamReader.restore(blob)
```

## 实测覆盖（`run_tests.py`，36 项断言全过，约 1 秒）

- **条件 1 事件**：流首 48 字节、首事件、总事件数与随题样例一致；逐字节 / 5 组
  随机分块 / fixture 合并分段的事件与提交边界全部一致。
- **条件 2 独立时限**：单波全部 504 个前缀逐一验证，欠发 0、多发 0。
- **条件 3 中断恢复**：8 波次（seed 13–20）整流 80 事件、序号 0–79 连续；穷举
  4024 个迁移切点验证事件/不重发/快照上限；单波穷举 504 切点 + 整流 277 个关键
  切点（含全部“尾部尚缺 1 字节”处）验证提交边界；另含连续 20 次迁移。
- **条件 4 损坏成员**：CRC 翻转、非法 DEFLATE 位流、位流合法但明文改变（CRC
  兜底）、末成员损坏四种情形均终止报错且不发该成员 JSON，先前成员保留。
- **附加**：FNAME/FEXTRA/FCOMMENT/FHCRC 头部字段、空输入、截断等待、stdlib
  `gzip` 多成员互通、`bytearray`/`memoryview` 输入、非法魔数等边界。
