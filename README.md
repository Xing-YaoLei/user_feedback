# AI-026 反引号里的引文索引不该出现在模型引用列表

流式引用索引状态机：模型回答以**任意分块的 bytes** 到达，只有“行内代码区外、
未被反斜杠保护”的完整标记 `[[ref:键]]` 才产出索引事件；结束双括号 `]]`
齐全的同一字节立即发布，不等待换行或流结束；解析状态可压缩到 ≤256 字节的
单份恢复资料，支持在任意字节边界迁移到新实例且不重发已发布事件。

- 语言：Python 3.11 标准库（无第三方依赖；本机解释器
  `/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python`，
  实测 3.11.16 / macOS arm64）。
- 原始材料 `question.json`、`fixture.py` 保持原样，未修改。

## 文件

| 文件 | 作用 |
| --- | --- |
| `citation_index.py` | 生产实现：`CitationParser` 增量状态机、二进制 checkpoint、CLI（JSONL / `--restore-hex`）、一次性与分块便捷接口。 |
| `run_tests.py` | 本题本地验收入口（配置中的 verification 命令就是 `python run_tests.py`），90 条断言，覆盖全部公开验收条件与更强的边界/fuzz/恢复战役；退出码 0 表示全过，并写 `test-result.json`。 |
| `test-result.json` | 最近一次 `run_tests.py` 的结构化读数（断言数、切点规模、最大状态字节、耗时、平台）。 |

## 事件形状（与随题 fixture 严格对齐）

`fixture(seed)` 中每个成熟分段以 `add(raw, [key])` 标注新增事件，
`add(raw, *events)` 保存为 `(raw, events)`，因此一个发布事件就是单元素列表
`[key]`，JSON 序列化即随题样例的 `"第一项发布事件": ["页13"]`。
`CitationParser.feed()` 原样返回这种事件：

```python
from citation_index import CitationParser

p = CitationParser()
p.feed(b"`[[ref:hidden]]` \\[[ref:literal]] ")   # -> []
p.feed(b"[[ref:\xe9\xa1\xb513]]")                # -> [['页13']]
```

只要裸键时用 `p.feed_keys(...)` 或 `citation_index.extract_keys(data)`。
CLI 每行输出一个 JSON 事件，例如 `["页13"]`；`python citation_index.py`
从标准输入读流，`python citation_index.py file.txt` 读文件。

## 语法与状态机

逐字节确定性自动机，状态只有：

- `in_code`：当前位于未闭合的反引号行内代码区（区内一切字面化，裸反引号闭合；
  代码区内反斜杠无转义含义）；
- `escape_pending`：普通态刚读到反斜杠，下一字节是受保护字面字节（既不能开
  代码区，也不能参与前缀）；
- 前缀匹配进度 `pm`：对 `[[ref:`（6 字节）做 KMP 转移，正确处理
  `[[[ref:..` 之类重叠起点，进度可跨 chunk 保存；
- `mode=key` + 原始键缓冲：前缀完整后逐字节累积到第一个 `]]`，键字节不透明
  （反引号/反斜杠属于键内容），完成时按 UTF-8 解码（`errors="replace"`
  保证任意字节输入不崩溃）。键缓冲可能停在半个 UTF-8 序列上，原样进 checkpoint。

事件在处理闭合 `]]` 第二个 `]` 的那次 `feed` 调用中返回；整条 `fixture(13)`
流（517 字节、11 个引用）不含任何换行字节，因此“不等换行”是被实测覆盖的。

### 恢复资料格式（`export_state() -> bytes`）

```
"CIX1" (4B magic) | version=1 (1B) | flags (1B: code/escape/key)
| prefix_matched (1B) | LEB128 key_len | key 原始字节
```

自描述、带版本与严格校验（损坏资料抛 `CheckpointError`，CLI 以码 2 退出）。
资料只含继续解析所需的自动机进度；已发布事件历史不进资料——事件由下游保留，
新实例只拿资料和**余下输入**，天然不可能重发。题定八波负载
（seed=13..20，4136 字节、88 事件）在全部 4137 个字节切点上的最大资料为
**14 字节**（切点 46，键缓冲 `页13]`），远低于 256 字节上限。

也提供 `state_dict()` / `state_json()` 审计快照，以及 `checkpoint()` /
`snapshot()` / `from_state()` 别名（`snapshot()` 与同题族其它流式题的
`snapshot()/restore()` 迁移惯例一致）。

## 验收覆盖（`run_tests.py`，实际执行结果）

用指定解释器运行：

```bash
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
# 隔离模式同样通过：.../python -I run_tests.py
```

最近一次完整运行：**90 条断言全部 PASS，退出码 0，约 3.1 秒**
（详见 `test-result.json`）。覆盖：

1. **随题样例**：48 字节十六进制 == `fixture(13)` 流前缀；首事件 `["页13"]`；
   总数 11；48 字节前缀末尾的开反引号使状态停在代码区，续读正确。
2. **事件契约**：seed=13..20 及 0/1/42/2026 共 12 个 seed，逐分段比较
   `feed(raw)` 与 fixture 标注的事件对象，形状/值/次序逐项相等。
3. **独立时限**：逐字节喂入并核对每个事件的实际发布字节 == 标注成熟位置
   （46,93,...,516）；518 个前缀停顿点逐一核对“已成熟事件恰好可读、零欠零多”；
   11 个成熟字节上立即停顿专项；22 个生成分段段间停顿驱动。
4. **分块不变性**：18 种固定块长、140 组随机切分（含八波 88 事件）、逐字节、
   整块、每 3 段合并、seed=13 全部 518 个两段切点。
5. **中断恢复（核心）**：八波 seed=13..20 整流 88 事件、波边界
   `[11,22,...,88]`；**全部 4137 个字节边界**逐一“旧实例导出→新实例恢复→
   只喂余下输入”，拼接结果 == 连续读入且新实例尾部 == 期望后缀（零重发）；
   每切点 checkpoint 往返逐字节一致且 ≤256B；对 cut=18/19/35/36/40..48
   等题面点名的“转义/开反引号/半个中文键”边界核对状态字段。
6. **迁移战役与进程级恢复**：三组独立 RNG 共 220 次随机切点+随机分块迁移；
   40 组 6..14 跳多跳链式迁移；子进程 `citation_index.py --restore-hex`
   在 7 个代表切点仅靠资料+stdin 余下输入恢复；损坏资料非零退出；CLI 全流
   JSONL 与 88 事件一致。
7. **语法边界**：代码抑制、单/双反斜杠、转义反引号、未闭合代码区、紧邻引用、
   换行无关、代码区内反斜杠、三重括号重叠前缀、未完成标记、多次代码开合、
   emoji 键，以及中文键在全部字节边界切分/迁移的还原。
8. **Fuzz**：400 组随机/对抗字节在整段、逐字节、随机分块、迁移四条路径上
   与独立整段 oracle 完全一致且不崩溃；200 组短随机流状态 ≤256B。
9. 模块 doctest（`python -m doctest citation_index.py`）4 例全部通过。

## 复现与资源读数

- 运行环境：Python 3.11.16（题定 runtime），macOS 26.6.2 arm64；仅标准库。
- 八波输入 4136 B / 88 事件；穷尽迁移 4137 切点；最大恢复资料 14 B（上限 256 B）。
- 测试进程 `tracemalloc` 峰值约 0.2 MB，`ru_maxrss` 约 28–30 MB，全套约 3 s
  （机器相关，精确值见 `test-result.json`）。
- `run_tests.py` 通过 `Path(__file__)` 定位同目录 `fixture.py` 与
  `citation_index.py`，从任意 cwd 或以绝对路径调用均可运行；不访问网络。
