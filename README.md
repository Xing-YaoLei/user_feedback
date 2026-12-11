# AI-20261211-P26 水位合并兑现

## 题意

两路特征数据在同一条字节流上按行发送两类记录：

| 记录 | 含义 |
| --- | --- |
| `E <road> <ts> <value>` | 路 `road` 上时刻为 `ts` 的特征事件 |
| `W <road> <wm>` | 路 `road` 的单调水位；水位以下不会再出现更早数据 |

兑现规则：

1. 当**两路水位都严格大于**某事件时刻 `ts`（即 `min(wm0, wm1) > ts`）时，事件可兑现；
2. 兑现顺序按 `(ts, road)` 升序，时刻相同按路号；
3. 晚到的一路水位抵达时，当前整批可兑现事件必须在**该块返回时一次性按序吐出**，不等待后续数据行；
4. 每个事件记为 `[已收字节数, ["final", ts, road, value]]`。字节偏移取**触发行（含换行符）读完后的流位置**，因此与外部 `feed` 的分块方式无关；
5. 空闲喂入（空字节）不改变任何状态。

## 文件

- `P26.py` — 随题基线/样例生成器（未改动），`watermarks(rng, n)` 同时产出字节流和标准事件；
- `solution.py` — 解题实现；
- `run_tests.py` — 本地测试入口。

## 用法

```bash
PY=/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python

# 跑全部测试（19 个）
$PY -I run_tests.py

# 管道方式：生成器 JSON（wire_base64）-> 兑现事件 JSON
$PY -I P26.py | $PY -I solution.py

# 也支持直接喂原始字节流（非 JSON 时按原始线路协议解析）
$PY -I solution.py < stream.bin
```

代码内 API：

```python
from solution import WatermarkStream, process

stream = WatermarkStream()
events = stream.feed(chunk_bytes)   # 增量喂入，返回本块新兑现的事件
stream.finish()                     # 可选：处理无换行收尾的末行
process(full_bytes)                 # 一次性处理整段流
```

## 设计要点

- **最小堆** `(ts, road, seq)` 持有未兑现事件，天然满足"按时刻、再按路号"的兑现顺序；`seq` 保证完全确定的次序；
- 每解析完一行立即用 `min(两路水位)` 从堆顶弹出全部满足 `ts < min_wm` 的事件——晚到水位一行到达即吐出整批；
- 任一路水位从未出现时不兑现（`min` 无定义）；
- 水位按 `max` 合并，保证单调，回退/重复水位不改变兑现面；
- 维护独立的 `_consumed`（已解析完整行字节数）与 `nbytes`（累计接收字节数）：兑现偏移用前者，逐字节喂入与整段喂入得到完全相同的偏移（测试中对全部 1..16 字节块长、全部切点、50 组随机分块验证）；
- 仅使用 Python 3.11 标准库（`heapq`，CLI 另用 `base64/json/sys`），单线程、无网络/文件下载。

## 覆盖与运行条件记录

- 样例（249 字节、12 事件）与 `question.json` 事件预览**逐项相等**；
- 测试 19 项：样例回放、分块不变性（定长/逐字节/随机/任意切点/字符串输入）、同块多完成点批量返回、空闲无变化、严格不等边界（`ts == wm` 不兑现）、`(ts, road)` 排序与到达顺序无关、晚到水位整批吐出、水位单调防回退、CRLF/空行容忍、无换行末行 `finish()`、畸形行报错、25 组 `(n, seed)` 交叉回放；
- 规模实测：`n=100000`（9.19 MB 流、30 万事件、4 KB 分块）处理约 0.65 s，单线程；
- 运行解释器：题目指定 `/Users/.../runtime/bin/python`（Python 3.11），全部测试以 `-I` 隔离模式运行。
