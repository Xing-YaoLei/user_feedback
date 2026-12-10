# AI-001 验收核验记录

- 题目：AI-001「极窄高斯成分混在同一批时的似然读数」（AI Infra 与底层算法 / 分布式训练·批处理数值对齐，难度：地狱）
- 工作目录：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runs/pro231/round-1/attempt-1/workspace`
- 核验日期：2026-12-11
- 结论：**`run_tests.py` 最终运行退出码 0，公开验收条件（binary64 数值、ID/位置/有效标志、覆盖组合、32768 字节单算子资源上限）全部满足。**

## 1. 运行环境（实际读数）

| 项 | 实际值 |
| --- | --- |
| 操作系统 | macOS（Darwin 25.6.0，平台 `darwin`） |
| Python | 3.11.16（Clang 22.1.3 构建），解释器绝对路径 `/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python`（题设指定的 3.11 venv） |
| PyTorch | 2.2.2（CPU 构建） |
| 线程 | `torch.set_num_threads(1)`（`fixture.py` 导入时与 `solution.py`/`run_tests.py` 均显式设置；报告内 `threads=1`） |
| 外部依赖/下载 | 无；仅用随题 `fixture.py` 与已安装的 torch，无模型下载、无外网、无外部存储工作区 |

平台配置 `config.json` 中登记的官方验证命令正是：

```
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
```

（超时 240 s；本机完整套件实测墙钟约 5.3–7.5 s。）

## 2. 交付文件

| 文件 | 说明 |
| --- | --- |
| `fixture.py` | 随题原始材料，**未修改**（`git diff` 为空），提供 `make` / `reference` / `long_row` |
| `question.json` | 公开验收契约与样例，**未修改** |
| `solution.py` | 被测实现。主入口 `solve(data)` 接受 `(r, c, z)`，返回 `BatchResult(ids, scores, valid)`；另有 `score_rows` / `score_by_id` / `scores_aligned` |
| `run_tests.py` | 本题本地测试入口（平台 verification 命令）。内含数值断言、结构/ID 断言、覆盖编排与 PyTorch profiler 资源计量；通过写 `test_results.json`，失败退出码 1 |
| `test_results.json` | 最后一次 canonical 运行的逐用例机器可读读数（48 条记录，含每个用例的峰值算子 Top6 与误差） |
| `VERIFICATION_REPORT.md` | 本记录 |

## 3. 实现如何满足两条硬约束

### 3.1 数值（binary64，阈值 1e-9）

数学表达式与 `fixture.reference` 逐元素一致：

```
off = (c % 13 - 6) * 18 ;  pri = (c % 7 + 1).float64()
d   = 3*r + off
ell = -0.5*d^2 + log(pri)
score = logsumexp(ell) - log(sum pri)
```

- 外层按录音行独立处理（每行分数只依赖自己的 `r` 行与共享 `c`，行之间无耦合），所以整批、任意重排、子批、超长样本三行分开到达走同一条代码路径；
- 列按 `CHUNK_COLS = 256` 分块；每块用块内最大值做稳定 log-sum-exp，再以在线合并
  `M=max(M,m_k)`、`S = S·exp(M−M′) + s_k·exp(m_k−M′)` 归约，全程在 log 域，
  冷门成分 `exp(ell)` 下溢为 0 不影响最终分数；
- 先验总和按 int64 分块精确累加（本题最大 `7×16511=115577 < 2^53`，与 `pri.sum()` 相同），再取对数；
- 元素级算子次序与参考一致（`d.square()`、`-0.5 * ...`、`pri.log()` 等）。

实测精度（最后一次完整运行，47 个被测量 solution 调用、1838 项分数对照）：

- 全局最大绝对误差 **1.78e-15**，最大相对误差 **4.77e-16**，比 1e-9 阈值小约 6 个数量级；
- 大量用例与参考**逐位相同**（报告中 `max_abs_err = 0.0`）：全部 `A=0,B=0` 种子、公开样例 5 项、`long_row` 整批及三个分开到达行（ID 7/12/17）等；
- 公开样例前四项与 `question.json` 公布值的最大差为 **3.55e-15**（公布值是 16 位十进制舍入表示，例如 `-17.96498393774781` 对应参考实际双精度 `-17.964983937747807`）；第 5 项 `-5.3328446336521536` 与实时 `reference` 完全一致。

`run_tests.py` 对每项同时断言 `|g−e| ≤ 1e-9` 与 `|g−e|/|e| ≤ 1e-9`，并记录 `abs+rel`；
另用一个**独立编写、不共用计量/断言代码的探针**（不同 profiler 取数口径与更严的 `abs+rel ≤ 1e-9`）
核验 21 次调用、781 项，最差 `abs+rel = 1.16e-15`，全部通过（探针为临时脚本，核验后已删除，输出留存于本记录与构建轨迹）。

### 3.2 资源（单算子正向 self_cpu_memory_usage ≤ 32768 字节）

计量口径与验收字面一致：`torch.profiler.profile(activities=[ProfilerActivity.CPU], profile_memory=True)`
（不开启 `profile_memory=True` 时 `self_cpu_memory_usage` 全为 0，这是 torch 2.2.2 的实际行为），
遍历 `prof.events()` 取 `aten::*` 事件的正 `self_cpu_memory_usage` 最大值；同时记录含 `[memory]`
事件在内的全局峰值。**profiler 区只包裹 `solve(data)`**；输入先构造，`fixture.reference` 对照与
重排/切片等输入准备都在区外。

分块后所有数值张量为 float64/int64（8 字节/元素），块内最大裸输出为 `(1,256)×8 = 2048` 字节。
PyTorch profiler 的净分配归因在紧凑 Python 循环 + `.item()` 同步 + `square→pow` 复合算子附近
存在跨事件的 alloc/free 记账扰动（同一小算子事件偶发记到数倍于裸输出的正值，并伴随相邻事件负增量），
因此以 profiler 实测峰值而非形状理论值作为判据。

下表为**保留的 `test_results.json` 对应那次最终运行**（墙钟 6.07 s，退出码 0）的逐用例读数；
profiler 归因会让个别小算子事件的记账值在运行间抖动（见下方稳定性段），但所有运行都不触及上限。

| 用例 | m | n | 单算子峰值（最终 JSON） |
| --- | --- | --- | --- |
| 随题样例 `make(0,0,13)` | 5 | 19 | 312 |
| `make(A=0,B=1,seed=13/61/97)` | 5 | 694/685/683 | 4104 / 4104 / 4104 |
| `make(A=1,B=0,seed=13/61/97)` | 91/94/94 | 19 | 312 / 752 / 752 |
| `make(A=1,B=1,seed=13/61/97)`（校准直对照同形状组） | 91/94/94 | 694/685/683 | 4104 / 4104 / 6144 |
| 本次全套全局最坏：`make(A=1,B=1,seed=42)`（追加种子） | 93 | 685 | **10248**（归因扰动，非真实大块分配） |
| 重排整批（seed 20261211 置换） | 91 | 694 | 4104 |
| 逆序整批 | 91 | 694 | 4104 |
| 5 个置换位置子批（大小 1/7/22/30/31） | — | 694 | 2056–4104（单行子批 2056，其余 4104） |
| 原始非连续子集 5 行 `[5,0,40,12,88]` | 5 | 694 | 4104 |
| `long_row` 整批 | 3 | 16511 | **4104** |
| `long_row` 三行分开到达（ID 7/12/17） | 1×3 | 16511 | 4104 / 4104 / 4104 |
| 追加探针 `1×50000`（ID 424242） | 1 | 50000 | 4104 |
| 追加探针 `2×30000`（ID −3 / 100200） | 2 | 30000 | 6152 |

- **solution 全局最坏读数 10248 B ≤ 32768 B，余量 22520 B（约 3.2 倍）**；含 `[memory]` 事件的全局峰值与算子峰值相同（最终运行二者均为 10248）。
- 连续 5 次完整重跑（驱动脚本逐次子进程执行 `run_tests.py`）全部退出码 0，全局最坏峰值依次为
  10248 / 10248 / 8472 / 6152 / 6152 B，误差峰值恒定 1.78e-15；读数抖动来自 profiler 归因，不触及上限。
- 独立探针（全部事件口径、781 项）最坏 6152 B。
- **计量器有效性自检**：在 profiler 下运行**未分块**的 `fixture.reference(make(True,True,13))`，
  各次运行测得单算子峰值 **505240 B**（`aten::mul`，形状负载 505232+8）或 **505232 B**
  （`aten::to`，恰为 `91×694×8`），与题源题库「出题校准」记载的直接对照
  **505232～515120 字节**完全吻合（另一校准点 seed 61：`94×685×8=515120`）。
  这证明计量口径能抓到整批大分配，而分块实现的读数相对其下降约 49 倍以上；
  题库校准同时记载可行对照在 make 组合最高 5560 B、长行 4096 B，与本实现的实测量级一致。

## 4. 输入覆盖与 ID/位置/有效标志

`run_tests.py` 的实际覆盖（见 `test_results.json` 的 `coverage` 与 `cases`）：

1. **四种 `make(A,B,seed)` 组合**：A/B ∈ {0,1}，每组合 8 个种子
   `13, 61, 97`（题集使用说明指定的复核种子）+ `0, 7, 42, 99, 12345`；共 32 个用例，
   每个都做 profiler 资源断言与逐项数值断言。
2. **随题样例**：`make(False,False,13)` 共 5 项，校验总数 5、前四项与 `question.json` 公布值。
3. **任意重排**：固定种子 20261211 的 `torch.randperm` 置换 91 行（实测 ID 顺序开头
   `[71, 43, 85, 63, 20, 90, 41, 15, ...]`），以及逆序排列；同时做
   「按 `z` 中 ID 回配到原始参考」与「按置换后行位置对照置换参考」两套独立校验。
4. **子批保留原 ID**：置换批次的 5 个位置切片（含 1 行单行子批）+ 从原始批次取
   非连续行子集 `[5,0,40,12,88]`；每个子批独立 profiler 推理，断言返回 ID 等于
   `z` 原值且分数按 ID/位置相符。
5. **`long_row`（seed=103）**：整批 `(3,16511)`（ID `[7,12,17]`）一次推理；
   并把三行以三个独立 `(1,16511)` 调用分别到达（共享全宽 `c` 与单个 `z`），
   逐行对照 `reference(long_row)` 对应行，且分行结果与整批同 ID 结果差 ≤ 1e-12（实测 0）。
6. **公开契约之外的边界探针**（证明「单路超宽」与非常规 ID 同样适用）：
   `1×50000`、ID `424242`；`2×30000`、ID `[-3, 100200]`。
7. **资源计量器牙齿自检**：朴素参考必须被抓到 > 32768 B（断言 ≥ 500000 B）。

结构契约在每个用例上断言：`BatchResult.ids` 与 `z.reshape(-1)` 精确相等（Python int）；
`scores` 为 `float64`、形状 `(m,)` 且与输入行序对齐；`valid` 为 `bool`、形状 `(m,)` 且全 True。

## 5. 平台 verification 形态模拟

按 `config.json` 的 verification 配置，平台会把产物复制到独立 `command-workspace` 后执行
`runtime/bin/python run_tests.py`（cwd 为副本目录）。已在工作区内建立仅含
`fixture.py / question.json / solution.py / run_tests.py` 四个文件的全新副本目录，
以 `cwd=该目录`、`argv=[指定解释器, "run_tests.py"]` 子进程运行：**退出码 0，结果 PASS**
（副本内另生成自己的 `test_results.json`）。模拟目录与临时驱动/探针脚本在核验后均已删除，
当前工作区只保留交付物与本记录。

## 6. 复现方式

```bash
# 官方验证命令（在本工作区目录下）
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
echo $?   # 0 表示全部断言通过；逐用例读数见 test_results.json

# 仅看公开样例的实现输出
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python solution.py
```

## 7. 诚实的范围说明

- 本记录的全部数字均来自本次会话中实际执行的命令输出与 `test_results.json`；
  构建轨迹（attempt-1/logs）保留了完整工具调用与输出。
- 开发早期的第一次完整测试运行曾因 **`run_tests.py` 自身子批索引写法错误**（把置换值当作
  已置换张量的位置索引）在子批 ID 断言处退出 1；该问题在测试代码中定位并修复
  （改为对置换后批次做位置切片 + 原始非连续子集两路校验），`solution.py` 的算法未受影响；
  修复后连续运行与重复稳定性运行均通过。
- 资源判据严格采用题面指定的 `self_cpu_memory_usage` 单算子口径；profiler 该字段在
  `profile_memory=False` 时为 0，任何核验都必须开启内存 profiling。
- 未做的事项：未提交 git commit（任务未要求；平台按工作区产物收集与执行验证）；
  未在本机构建/运行任何 C++ 材料（本题为纯 Python/PyTorch 题，环境说明中的 clang++ 用不上）；
  未访问外网或任何外部服务。
