# AI-016 · 局部重绑命名空间后的第一条标注

流式 XML 标注读取器：任意分块 bytes 输入，每个文字叶元素在其结束标签到齐的那一刻产出
一条 `[命名空间URI, 解码文字]` 事件。

## 文件

| 文件 | 作用 |
| --- | --- |
| `fixture.py` | 随题材料，未改动。`fixture(seed)` 产出 `(线上字节, 新增事件)` 序列 |
| `annotations.py` | 实现：`AnnotationReader.feed/finish/snapshot/restore`、`iter_events` |
| `run_tests.py` | 本地测试入口（本题验收条件的可执行版本） |

## 运行

```sh
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
```

仅依赖 Python 3.11 标准库（`re`、`zlib`、`typing`；测试另用 `xml.etree.ElementTree`
作参照实现、`tracemalloc`/`resource` 读资源）。不联网。

## 契约映射

**事件次序与值.** `feed(chunk)` 返回该 chunk 内成熟的全部事件，`finish()` 收尾。
事件值 = `[元素实际命名空间 URI, 实体解码后的 UTF-8 文字]`。
命名空间按 XML Namespaces 作用域解析：`xmlns`/`xmlns:prefix` 只作用于携带它的元素及其
后代；子组重绑 `t` 后，组内按内层 URI，`</group>` 之后自动恢复外层。`xml:` 前缀恒为
保留 URI。`&lt; &gt; &amp; &apos; &quot;` 与 `&#N;`/`&#xN;` 单遍解码（`&amp;lt;` →
字面 `&lt;`）。CDATA 原样、不解码。

**成熟时机.** 事件在结束标签最后一个 `>` 到达时立即产生，不依赖根元素闭合、EOF 或后续
字节。测试逐字节校验：前 k 字节后的事件数恰好等于 k 字节内已完整结束的条目数——欠发 0、
多发 0，输入保持打开也成立。只有结束标签到齐才算成熟；半条标注在恢复前不会发出。

**中断恢复.** `snapshot()` 返回 opaque `bytes`（≤256，`MAX_RESUME_BYTES`），含完整解析
状态：未消化的标记前缀、开放元素栈（名称、已解析 URI、本元素引入的声明、子元素计数、
未完成的文字分段及其“是否解码”标志）。`restore()` 重建实例，只喂余下输入即可继续。已
发布事件不入快照，故不会重发。八波样本共享最外层 `<root xmlns:t="urn:outer">`、各波子
元素依次拼接，在**每个字节偏移**（0..len）迁移均与全量结果逐项一致；嵌套组内切断半条
标注同样成立。

## 分块边界处理

输入可能把任何东西切开：多字节 UTF-8 字符、实体引用、开始/结束标签、注释/CDATA/PI 的
标记（如先到 `<!-` 再到其余）、`<!DOCTYPE ... [ ... ]>` 的内部子集。解析器在标记不完整
时等待，绝不把注释/CDATA 体内的 `>` 当成标签终止符；未完成的 UTF-8 字节以原始 bytes
留在缓冲里（或快照里），补齐后再解码。

## 快照尺寸实测

fixture(13) 与八波样本在任意偏移：`min=13`、`max=74` 字节（上限 256）。文字缓冲越大
快照几乎不变（zlib 压缩），远低于限额。

## 实际运行条件与读数

- Python 3.11.16（指定解释器），darwin 25.6.0，clang++ 未使用（纯 Python 实现）。
- 八波流 3907 字节、96 事件，逐字节喂入：`elapsed≈7.7ms`，`tracemalloc` 峰值
  `≈54 KB`，进程 `maxrss≈28 MB`。
- 检查项：64 项全过（公开样例、5 个 seed × 7 种分块、独立时限逐字节、fixture 与八波
  全偏移迁移、嵌套半条迁移、边界用例、40 份随机文档对 ElementTree 交叉验证）。

## 已知边界

- 自闭合元素（无文字）不产事件；容器元素的空白字符数据不产事件（无实义文字）。
- 未声明的前缀解析为 `""`（与 ElementTree 的宽松处理一致），不抛错。
- 输入截断、结束标签缺失时该条目不发布（未成熟），`finish()` 返回已成熟集合外无新增。
