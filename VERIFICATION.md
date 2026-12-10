# AI-002 交付与核验记录

**题目**：AI-002《累计概率刚过线的那一个词是谁》（AI Infra 与底层算法 / 批处理数值对齐，难度：地狱）

**工作目录**：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runs/pro232/round-1/attempt-1/workspace`

## 1. 交付物

| 文件 | 说明 |
| --- | --- |
| `fixture.py` | 题设随题基线，**未改动**（`make` / `reference` / `long_row` 原样保留） |
| `question.json` | 题面与公开验收条件、随题样例，**未改动** |
| `solution.py` | 本题实现：分块受限的稳定累计越线采样器，主入口 `solve(data)` 与 `fixture.reference(data)` 同构，另提供 `solve_detailed(data)` 返回行 ID/词 ID/位置/质量/有效标志 |
| `run_tests.py` | 本地测试入口（即 config 中 `verification.commands.test`），覆盖功能、数值、ID/位置/标志、到达模式与 profiler 资源闸门 |
| `run_tests.last.log` / `run_tests.last.err` | 最近一次完整运行的原始 stdout/stderr 记录 |
| `VERIFICATION.md` | 本记录 |

## 2. 运行条件与命令

- 解释器（题设指定，绝对路径）：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python`
- Python 3.11.16；PyTorch 2.2.2（arm64 原生）；`torch.set_num_threads(1)`（fixture 与 solution 均设置，单线程）
- 平台：macOS 26.6.2，arm64
- 验收命令（与 config.json 一致）：在本目录执行 `.../runtime/bin/python run_tests.py`
- 最近一次结果：**退出码 0**，耗时约 1.5–2.2 s；输出 387 条 `[PASS]`、0 条 `[FAIL]`，末行 `RUN_TESTS_RESULT PASS`
- 另用 `python -I run_tests.py` 隔离模式与子进程模拟 harness（`subprocess.run([py, "run_tests.py"], cwd=本目录)`）各跑过一次，均 RC=0

## 3. 实现思路（如何同时满足“两项全对”和“单算子 ≤ 57344 字节”）

参考实现 `fixture.reference` 在整表上一次性做 `mul/round/add/softmax/sort/cumsum`，其中 `long_row` 的 `r` 为 3×16511 float64（仅一个 `mul` 输出就 396264 字节），任何整表算子都会突破 57344 字节（= 7168×8）预算。

`solution.py` 对每一行按 `CHUNK=512` 列分块（每个 float64 块张量 ≤ 4096 字节）：

1. **分块分数变换**：块内 `1.5*r → round → 行平移 (z%3)*200`，并累计块最大值得到全行 `max`（与 softmax 所需全局最大值同值）。
2. **分块 softmax 归一化常数**：块内 `exp(score - global_max)`，块求和后按列顺序做 binary64 累加得到分母；再分块 `p = exp / denom`。
3. **块内稳定排序**：每块 `torch.sort(p, descending=True, stable=True)`——块内大片同分项严格按原列号升序；排序结果转 Python 列表后即释放块张量。
4. **k 路归并重建全局稳定序**：堆键为 `(-概率, 全局原列号, 块号, 块内偏移)`，与 `torch.sort(p, descending=True, stable=True)` 的全局次序逐元素一致（同概率位的比较值来自同一批 binary64 比特，同分时列号小者先出）。这正是题面“大片同分项、同分原词表位置小的在前”以及“扩大词表/合批后末位词不能换”的关键。
5. **越线判定与提前停止**：归并出的序列按序做 binary64 顺序累加（已实测与 PyTorch CPU `cumsum` 的顺序标量累加逐位一致，见下），首次 `cum >= 0.83` 的元素即参考实现中 `cut=(cumsum<0.83).sum()` 所指的末位词；记录其全局列号（= reference 返回的 `k[cut]`）与累计质量后立即停止，不扫描剩余词。
6. 输出 `(M,2) float64`，行序与输入 `r/z` 一致；`solve_detailed` 额外给出 `row_id`（z 的值，如 long_row 的 7/12/17）、`word_id`（词表 c 在该列的 ID，题设 c=arange(n) 时与列号相同）、`rank`（0-based 稳定排序位置 = cut）、`mass`、`valid`。

所有数值张量运算均为 PyTorch CPU 算子；未使用 numpy、C++ 扩展或外部存储/工作区。Python 侧仅持有块结果列表与堆状态（不受 profiler 单算子内存口径约束，且总量为 O(n) 个 Python float）。

## 4. 实际覆盖与核对结果（run_tests.py 本次运行）

`run_tests.last.log` 为原始记录。本次运行**逐项核对 5206 个结果行、5206 个 ID**，11 个资源场景：

- **A 随题样例**：`make(False, False, 13)` 共 5 项；前四项 ID `[18, 2, 14, 17]` 与 question.json 公布值严格相等；质量在 1e-9 口径内（实测前四项质量与公布值的最大绝对差为第 2 行的 2.22e-16，即 binary64 末位 1 ULP：实现值 `0.8331487529343826`，公布参考值 `0.8331487529343828`；差异来自分块 softmax 分母归约顺序与整表 softmax 内核的末位舍入不同，ID 不受影响）。
- **B 四种组合 × 27 个种子**（种子 0..20 连续 + 42, 99, 103, 12345, 20261211, 20261212；覆盖 `m∈{5,87..95}`、`n∈{19,681..699}`）：每个 case 同时对照 `fixture.reference` 的两项输出，并用独立复算的 `cut/k` 核对 `rank/col/valid/row_id`。全部 ID 严格一致；全部质量的 `abs_err`、`rel_err`、`abs+rel` 均 ≤ 1e-9；该节最大质量误差约 3.2e-14（出现在 A=1,B=1 大表）。
- **C long_row（seed=103，3×16511，z=[7,12,17]）**：整批对照通过（三行 ID 为 11568/11477/9987，与参考一致；质量最大差 3.2e-14）；三行**分开到达**分别调用均与整批同 z 行参考一致并保留行 ID；行重排 `[2,0,1]` 后按 z 回配顺序为 `[17,7,12]`、不串行走；前两行子批对照通过。
- **D 构造性探针**：直接把 `r` 构造成使 `(r*1.5).round()` 等于指定整数分数（`craft_data` 内有 `torch.equal` 断言），覆盖全同分 4096/20000 列（稳定序即原列序、越线点深至约 0.83n）、“1 个最高分 + 6000 个同分项 + 4000 个低分”且越线落在大同分块内部、以及 n=511/512/513/1024/16511 的随机整数分数（含块边界长度）。全部与 reference 的 ID/位置/质量一致，全同分场景质量逐位相同（误差 0）。
- **E 资源闸门**：见下节。

### 资源读数（PyTorch CPU profiler，`profile_memory=True`，单事件 `self_cpu_memory_usage` 最大值，单位字节；预算 57344）

| 场景 | 本次最大值 | 最差事件 |
| --- | ---: | --- |
| 样例 F,F seed13（5×19） | 304 | `aten::copy_` |
| make A=0 B=0 seed13（5×19） | 304 | `aten::copy_` |
| make A=0 B=1 seed13（5×694） | 8192 | `aten::copy_` |
| make A=1 B=0 seed13（91×19） | 1456 | `aten::empty`（91×2 输出张量） |
| make A=1 B=1 seed13（91×694） | 12280 | `aten::sort` |
| long_row 整批 3×16511（2 次 profiler 取最大） | 12288 | `aten::copy_` |
| long_row 单独到达 row0 z=7 | 8192 | `aten::sub` |
| long_row 单独到达 row1 z=12 | 12288 | `aten::copy_` |
| long_row 单独到达 row2 z=17 | 12288 | `aten::copy_` |
| all-tie long 3×16511 深归并（2 次取最大） | 12288 | `aten::copy_` |
| all-tie 20000 单列 | 8192 | `aten::sort` |

**11 个场景最坏读数 12288 B，为预算的 21.4%（余量 45056 B），全部 PASS。** 测量口径与题面一致：输入先构造；profiler 区间外先 warmup 一次；区间内只调用 `solution.solve`；扫描 `prof.events()` 全部算子事件的 `self_cpu_memory_usage` 取最大值（该字段是事件作用域的净分配记账，含配对释放，故会出现负值与少量归因抖动；判定取正向最大值）。

### 额外的独立加严探针（脚本在 `/tmp/pro232_probe/`，非交付物）

- 单个 profiler 上下文内连续 15 次调用（long / 95×698 / 全同分 long 各 5 次）模拟“循环合批被整体 profile”：单事件最大 **20472 B**（`aten::sort` 的净值归因抖动），仍 ≤ 57344。
- 对**最终版 `solution.py`** 做 seeds 0..200 × 四组合共 804 case、38574 行的宽差分：**ID 失败 0**，质量最大绝对误差 1.94e-14。
- 对 seeds 0..300 × 四组合（1204 case）与 60 个 long_row 变体做边界间距分析：参考序中 0.83 与相邻前缀和的最小间距分别为 5.1e-8（make 系）与 4.3e-9（long 变体），比本实现约 1e-15 量级的累加/归约扰动大 7 个数量级以上，阈值翻转不可能改变 ID。
- 逐位核对：对参考排序后的 `v` 用 Python 顺序浮点累加，在样例全部 5 行的终点与 cut 点都与 `v.cumsum(1)` 完全相同（证明 torch CPU cumsum 为顺序标量累加，本实现的归并累加同序同舍入）。

## 5. 数值口径说明

验收要求 binary64、绝对误差与相对误差各 1e-9、按二者之和判定，ID/位置/有效标志完全一致。本实现的质量与参考差异始终在 1e-13 量级以内（交付测试 5206 行最大约 3.2e-14；宽探针最大 1.9e-14），远优于 1e-9；ID 在交付测试与数万行宽探针中零分歧。ULP 级差异仅源于分块 softmax 的分母归约顺序与 PyTorch 整表 softmax 内核不同，不影响任何末位词选择（整数量化分数形成的同分块严格按列号决胜，不同分数层的概率相差因子 e 量级）。

## 6. 复现方式

```bash
cd /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runs/pro232/round-1/attempt-1/workspace
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
echo $?   # 期望 0
```

无需模型下载、无需网络、无需 C++ 编译；随题样例全部本地可复现。
