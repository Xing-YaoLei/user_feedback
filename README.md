# AI-029 — 语音流的左右声道已经到齐

流式 RIFF/WAVE 立体声 PCM 帧解码器：输入是任意分块的字节流，输出每对
「左/右 16 位小端有符号」声道值凑满 4 字节那一刻的 `[帧号, 左, 右]` 事件。

## 交付物

| 文件 | 作用 |
| --- | --- |
| `fixture.py` | 随题提供的输入生成器，原样保留 |
| `question.json` | 题目与公开验收条件，原样保留 |
| `solution.py` | 实现（Python 3.11 标准库，无第三方依赖） |
| `run_tests.py` | 本地测试入口 |
| `bench.py` | 资源探针：峰值 RSS 与吞吐 |

## 运行

```sh
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python \
    -I run_tests.py
```

`-I` 是隔离模式；`run_tests.py` 和 `solution.py` 都会显式把自身目录加入
`sys.path`，因此隔离模式下也能导入 `fixture.py`。

当前结果：**22 项测试全部通过**（Python 3.11.16 / macOS arm64）。
资源读数（`bench.py`，本机同次运行）：

| 场景 | 帧数 | 耗时 | 吞吐 | 峰值 RSS |
| --- | --- | --- | --- | --- |
| 4 KB 块喂入（整块已在内存） | 1,000,000 | 0.097 s | 10.3 M 帧/s | 23.2 MiB |
| 4 KB 块流式产出、不整体驻留 | 4,000,000 | 0.372 s | 10.8 M 帧/s | 23.2 MiB |

第二行说明解码器本身不随流长度增长内存（16 MB 输入、RSS 恒定）。

## 接口

```python
from solution import RiffPcmStreamDecoder

dec = RiffPcmStreamDecoder()          # 可选 on_frame=callable 逐帧回调
frames = dec.feed(any_bytes_like)     # -> [[帧号, 左, 右], ...]，仅本调用成熟的帧
dec.finish()                          # 输入结束；不产生事件，残留半帧丢弃
```

- `feed()` 接受 `bytes` / `bytearray` / `memoryview`，可以是空串、单字节或
  任意大块。返回值的**顺序**即线上顺序，且只包含「本次调用中第 4 个字节
  到达」的帧。
- 一帧 = 4 字节：`<hh`，左声道在前。右声道最后一个字节没到之前该帧不存在；
  到了就立刻出现在同一次 `feed()` 的返回里，绝不等到 `data` 块结束。
- 帧号从 0 开始，只统计音频帧；`RIFF`/`WAVE` 头、`fmt `/`JUNK`/`LIST` 等
  非音频块及其奇数长度填充字节都不占用帧号，因此跳过这些内容后的第一帧
  仍是 0。
- `finish()` 之后调用 `feed()` 会抛 `ValueError`；容器不是 RIFF/WAVE 时抛
  `RiffFormatError`（`ValueError` 子类）。

辅助便捷函数：

```python
from solution import decode_bytes, decode_chunks, iter_events

events = decode_bytes(blob)                  # 一次性给完整流
events = decode_chunks(iterable_of_bytes)    # 分块列表/生成器
for event in iter_events(chunk_iter):        # 惰性：处理完当前块才拉下一块
    ...
```

别名：`push = feed`、`feed_eof = close = finish`，`Decoder` /
`AudioStreamDecoder` / `RiffPcmStream` / `StreamDecoder` 都是
`RiffPcmStreamDecoder` 的别名。另有模块级「默认流」入口
`solution.reset()` / `solution.feed(block)` / `solution.finish()`，以及
`solution.decode(iterable)`（等价于 `decode_chunks`）。

`decode_chunks` / `decode_bytes` / `iter_events` / `decode` 的分块参数既可以是
裸 bytes（`bytes`/`bytearray`/`memoryview`），也可以直接是 `fixture(seed)` 的
`(线上字节, 预期事件)` 分段元组；两者都会被正确解码，段边界即事件成熟边界。

命令行（从 stdin 读、或直接跑随题生成器）：

```sh
python -I solution.py --fixture 13
python -I solution.py --chunk-size 1 < stream.wav
```

两种方式都按行输出 `[帧号,左,右]` 的紧凑 JSON。

## 解析规则

- 12 字节 `RIFF....WAVE` 头；随后按 `id(4) + size(4, 小端)` 遍历子块。
- 非音频块：跳过 `size` 字节，`size` 为奇数时再跳 1 个填充字节。
- `data` 块：按 `size` 消费 PCM；`size == 0xFFFFFFFF` 视为开放式实时流，
  一直读到输入结束。`size` 为 0 时没有帧。
- `data` 块结束时会清掉不足 4 字节的尾巴（无法成帧，且不泄漏到后续块）。
- `RIFF` 头中的总长度只记录在 `decoder.riff_size`，不用来限制解析——实时流
  常写占位值。
- 遇到 `data` 块声明长度不足、输入提前截断时，已交付的帧保留，`finish()`
  不补也不撤。

## 测试覆盖

`run_tests.py` 的 22 项，全部基于 `fixture(seed)` 的逐段 `(线上字节, 预期事件)`
定义：

1. 公开样例：前 48 字节十六进制、首事件 `[0, 1180, 5342]`、总事件数 24。
2. seed 0–23 全部 + 99/2026：整块、按段、逐字节三种喂法结果一致。
3. seed 0–11、13、21：每 seed 40 次随机分块（1/2/3/4/5/7/13/64 字节）结果一致。
4. **逐字节前缀成熟度**：对 seed 13/4/11 的每个字节前缀，交付事件数恰等于
   该前缀内已成熟事件数，欠发 0、多发 0，且内容逐项匹配。
5. 第 4 字节门控：前 3 字节无事件，第 4 字节一到立即出帧。
6. `data` 块未结束时逐帧即时交付；最后 1 字节到达前恰好 23 帧。
7. 奇数长度非音频块（`JUNK` 3 字节、`LIST` 5 字节）+ 填充字节，首帧仍为 0。
8. 多个 `data` 块（含奇数长度载荷与填充）帧号连续。
9. 开放式 `data` 块（`0xFFFFFFFF`）：逐帧即时、解码器不提前终止。
10. 残余半帧不产生事件；奇数 `data` 块尾巴 1–3 字节被丢弃。
11. 停在 `data` 块中途：已到字节的全部帧可读，解码器保持开放。
12. 流被截断：已交付帧保留。
13. 非 RIFF 容器报错；`finish()` 后 `feed()` 报错。
14. `on_frame` 回调与返回值一致。
15. `memoryview` / `bytearray` / `bytes` 三种输入类型；`push`/`feed_eof` 别名。
16. `iter_events` 惰性拉取：每消费一个事件只多拉一个输入块。
17. `decode_stream` 从文件对象按块读；`on_frame`-only 模式返回 `None`。
18. 模块级 `reset/feed/finish` 与 `decode` 入口；分块参数兼容 `(raw, events)` 元组。
19. CLI 与库路径输出逐字节一致（`--fixture` 与 `--chunk-size 1/3/1000` 的 stdin）。
20. 20 万帧吞吐哨兵（防缓冲退化为二次方）。

另有 `stress.py`（非评分套件）：20 万帧逐字节喂入计时、随机损坏流的模糊测试、
纯随机字节流容错。

## 运行条件

- 解释器：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python`
  （CPython 3.11.16），仅标准库。
- 平台：macOS (darwin 25.6.0) arm64。
- 未使用网络；输入来自随题生成器 `fixture.py` 或 stdin。
