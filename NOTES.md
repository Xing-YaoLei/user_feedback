# AI-20261211-S02 — 接近满置信的窄区间仍有概率

## 任务

模型对每条 Beta 分布给出概率轴上的两个观测端点 `lo < hi`（`a,b` 为整数形状参数），
要求区间质量 `P(lo < X < hi) = I_hi(a,b) - I_lo(a,b)`。题面 96 组（tier=1, seed=17）
端点满足 `r = 1-lo ∈ [2e-5, 3e-4]`、`hi = 1 - r·u`，`u ∈ [0.8, 0.94]`，即两端都
紧贴 1。直接算两个正则化不完全 Beta 之差时，两个 CDF 都舍入成 1，结果变成 0。

验收边界（`question.json` + User Prompt）：

- 96 项逐项相对误差 `<= 2e-10`（对照随题 `S02.py` 的 mpmath 85 位基准）；
- 整批单线程中位数耗时 `<=` 同机随题高精度基准中位数的 `1/30`；
- 公开样例 tier-0（12 项，seed 17）与 `question.json` 预览一致。

## 解法（精确有限级数，无抵消）

令 `x = 1-t` 反射概率轴，再令 `r = 1-lo`、`q = (1-hi)/(1-lo) ∈ (0,1)`、`x = r y`：

```
p = r^b / B(a,b) · ∫_q^1 y^(b-1) (1 - r y)^(a-1) dy
  = r^b · Γ(a+b)/(Γ(a)Γ(b))
    · Σ_{k=0}^{a-1} (-1)^k C(a-1,k) r^k · (1 - q^(b+k)) / (b+k)
```

由于 `a <= 10`（tier-1），`(1-r y)^(a-1)` 是**精确的有限多项式**，级数没有截断误差；
tier-1 下 `r <= 3e-4`，交错项按约 `r·a` 的比例快速衰减，求和无灾难性抵消。
前因子在对数空间用 `lgamma` 计算，避免任何尺度问题（本夹具最小结果约 1e-56，
中间量最低约 1e-70，均远高于 float64 下溢限）。

实现提供两个等价后端：

- `native/beta_interval.cpp` → `build/libbeta_interval.dylib`：C++17 `-O2`
  单线程核，ctypes 进程内调用，零分配（输出数组除外）；`run_tests.py` 会在库缺失或
  源码更新时用 `/usr/bin/clang++ -std=c++17 -O2 -dynamiclib -fPIC` 自动编译。
- `solution.py` 内的向量化 NumPy 后端：无编译器/加载失败时自动回退，同样满足速度线。

公开入口：`solution.solve_batch(a, b, lo, hi, backend="auto") -> list[float]`
（计时调用内含数组转换与结果组装）。CLI：
`<pinned-python> solution.py [tier] [seed] [--repeats N] [--backend auto|native|numpy]`，
输出与 S02 同风格的 JSON（`shape/values` 外加 `solve_ms_median/backend`）。

原始材料 `S02.py`、`question.json` 未改动（`git status` 中无修改记录）。

## 本地测试入口

```
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py
```

退出码 0 即全部验收通过；机器可读记录写入 `scratch/run_report.json`，
逐项对照写入 `scratch/solver_tier1_seed17_comparison.json`，控制台留档
`scratch/run_tests_final_console.txt`。整套（含两次 S02 CLI 子进程与全部 mpmath
基准）墙钟约 1.2 s。

`run_tests.py` 在导入 NumPy 前把 `OMP/OPENBLAS/MKL/NUMEXPR/VECLIB/BLIS` 线程数
全部固定为 1；计时协议与 S02 一致：输入已驻留内存，`perf_counter_ns` 包裹完整
`solve_batch`（含准备+组装）与 `S02.fixture` 返回的 mpmath `ref()`，各预热 3 次后
取 25 次中位数。

## 实际覆盖与结果（本机，2026-12-12）

环境：Python 3.11.16（指定解释器）、NumPy 1.26.3、SciPy 1.13.1、mpmath 1.3.0；
macOS 26.6.2 arm64（Apple clang 21.0.0）；10 核机器但测试强制单线程。

功能（全部 PASS，14/14 检查）：

| 覆盖项 | 对照 | 最坏相对误差 | 阈值 |
|---|---|---|---|
| tier-0 seed17 12 项 vs question.json 预览 | 公开预览 | 1.69e-15 | 2e-10 |
| S02.py tier-0 CLI 复现预览 | 预览 | 0（逐位相同） | — |
| tier-1 seed17 96 项 [auto=native] | mpmath 85 dps `betainc` | 2.60e-14（#47） | 2e-10 |
| tier-1 seed17 96 项 [native] | 同上 | 2.60e-14 | 2e-10 |
| tier-1 seed17 96 项 [numpy] | 同上 | 2.42e-14（#33） | 2e-10 |
| 额外种子 1/2/3/7/42 各 96 项 | mpmath 85 dps | 最大 2.93e-14（seed 7） | 2e-10 |
| 8 个合成极端边界（含 r=1e-6、q=0.99、a=1/b=15、a=10/b=15 等） | mpmath 85 dps | 2.15e-14 | 2e-10 |

另有独立的 110 位 mpmath 级数实现交叉验证过 NumPy 公式（最坏 2.41e-14）。

性能（中位数，ms；同进程配对计时）：

| 路径 | 候选中位数 | 基准中位数 | 加速比 | 要求 |
|---|---|---|---|---|
| auto（native ctypes） | 0.0108 | 3.1253（mpmath 85） | **289.6x** | >=30x |
| 显式 native | 0.0116 | 3.1253 | 269.8x | >=30x |
| 纯 NumPy 回退 | 0.0423 | 3.1253 | 73.9x | >=30x |
| 禁用 native 的端到端 run_tests（`BETA_SOLVER_NO_NATIVE=1`） | 0.0465 | 3.1874 | 68.5x | >=30x |

随题基准自身的官方读数：`S02.py 1 17 --repeats 21` 的 `reference_ms` 中位数
约 3.03–3.10 ms（多次运行 2.92–3.25 区间，机器负载相关），与同进程计时一致；
候选耗时上限（基准/30）约 0.10 ms，而 native 约 0.011 ms、NumPy 约 0.042 ms，
均有数量级余量。

资源读数（`resource.getrusage`，run_tests 进程）：自身最大常驻内存约
91 MB（含 numpy/scipy/mpmath 导入），用户态 CPU 约 0.32 s、系统态约 0.07 s；
两个 S02 子进程合计用户态约 0.56 s。求解核本身无线程、无 BLAS、无堆分配热路径。

## 交付文件

- `solution.py` — 求解器与 CLI（native + NumPy 双后端，自动回退）。
- `run_tests.py` — 本地验收入口（功能 + 多种子/边界覆盖 + 同协议性能对比 + 报告）。
- `native/beta_interval.cpp` — C++17 单线程核源码。
- `build/libbeta_interval.dylib` — 已编译产物（run_tests 可按需重编译）。
- `scratch/` — 基准输出、逐项对照、控制台留档、`run_report.json` 与探索脚本。
