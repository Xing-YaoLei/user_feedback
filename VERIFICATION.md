# S28 交付与核验记录（AI-20261211-S28）

题名：**零分配对不能少算一种符号结果**
目录：`runs/pro349/round-1/attempt-1/workspace`
核验入口（平台 `config.json` 的 verification 命令）：

```bash
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py
```

## 1. 需求与实现对应

原题要求：22 条整数差值，保留每条幅度 `a_i`；独立翻转每条符号，对双侧精确检验；
门槛为 `|Σ ε_i a_i| >= |observed|`，**等于已观察绝对总差也算达到**；
**零幅度的两种符号都是样本空间中的独立结果**；返回概率与随题参考 `S28.py`
逐位一致；完整计算中位用时 ≤ 同机随题基准（`S28.py` 的 `ref()`）的 1/5。

交付文件（均为新增，未改动原始材料）：

| 文件 | 作用 |
|---|---|
| `solution.py` | 求解器：精确子集和多重性 DP + 零幅度 `2^z` 重数因子，返回与参考相同的 Python float；带 `solution.py [tier] [seed] [--repeats N]` CLI |
| `run_tests.py` | 本地测试入口，28 项断言，全部通过则退出码 0；写出 `run_tests_report.json` |
| `run_tests_report.json` | 最近一次运行的结构化结果（逐项断言、计时读数、环境、RSS） |
| `run_tests_console.txt` | 最近一次完整控制台输出留档 |
| `VERIFICATION.md` | 本记录 |

原始 `S28.py`、`question.json` 保持原样，SHA256 与 `rules.json`  pinned 值一致
（已实测 `S28.py=a510c9eb…e5baf`、`question.json=2b716bea…86e2`，均 MATCH）。

## 2. 算法与逐位一致性

参考实现把 2^n 个带重复的有符号和全部物化成 `int64` 数组再计数：

```python
vals = np.array([0], dtype=np.int64)
for x in a:
    vals = np.r_[vals + x, vals - x]
p = np.count_nonzero(np.abs(vals) >= abs(observed)) / 2 ** n
```

推导：令 `S=Σa_i`，把取负号的下标集合记为子集 `B`（子集和 `s`），则有符号总和为
`y = S - 2s`。对**非零幅度**做下降式 0/1 子集和 DP，`dp[s]` 为精确整数重数；
对满足 `|S-2s| >= T`（`T=|observed|`，含等号）的重数求和。设零幅度条数为 `z`，
每个零坐标的 `+0/-0` 是两个不同样本点，故合格计数
`C = (非零合格子集数) × 2^z`，概率 `p = C / 2^n`。

分母是 2 的幂且 `C ≤ 2^22`，该除法在 float64 中精确，与参考的
`count / 2 ** n` 是同一次整数→浮点除法，因此浮点位模式完全相同
（测试同时比较 `struct.pack('<d')` 的 hex 位）。

关键用例（`S28.fixture(seed=17, tier=1)`，即题面 22 对）：

- `a = [12,14,1,2,7,9,12,6,0,3,7,6,15,7,10,10,1,12,0,0,9,4]`
- `observed = 89`，`T=89`，`S=147`，零幅度 3 条（下标 8/18/19）
- 非零子集合格数 `9946`，`C = 9946 × 2^3 = 79568`
- `p = 79568 / 2^22 = 0.018970489501953125`，位模式 `00000000006d933f`，
  与 `S28.ref()` 输出逐位相同。

公开样例（`tier=0, seed=17`，n=12，1 个零）：`C=56`，
`p=56/4096=0.013671875`（位模式 `0000000000008c3f`），与 `question.json`
预览及 `S28.py 0 17` CLI 输出一致。

## 3. 实际覆盖（28/28 断言通过，最近一次 4.1 s，退出码 0）

测试不是只比对样例，而是用三条独立路径交叉核验：

1. **随题参考 `S28.ref`（NumPy 倍增枚举，即“参考”本体）**：
   - 公开样例 tier0/seed17 的值、位模式、CLI 端到端输出；
   - 题面 tier1/seed17 目标用例的值、位模式、精确计数；
   - 种子 1..60 × tier 0/1 共 **120 个重放用例**全部逐位一致；
   - tier=2 的 3 个用例；
   - 8 组精心构造的 n=22 数组 × 7 个门槛共 **56 个用例**（全零、21 零+16、
     零与 1..11、全 16、全 1、目标数组本身、两个随机种子），另用一份
     NumPy 倍增副本比对计数与位。
2. **独立穷举 oracle（`itertools.product` 全符号枚举，不同代码路径）**：
   - 9 个手算边界用例：含 `[0,0,1,2]/obs=2 → C=8,p=0.5` 的零重数陷阱、
     全零 22 对 `p=1`、等号门槛 `[1,2]/obs=3 → 0.5`、负 observed、
     门槛超过总和得 `0.0`、空输入等；
   - **240 个随机小用例**（n≤10，零频繁出现，observed 一半来自随机符号、
     一半为任意门槛），计数与浮点位全部一致；
   - 专门断言“少算零符号”的错误形态（若零只计一次且仍除以 2^n，
     `[0,0,1,2]` 会得到 `0.125` 而非正确的 `0.5`）。
3. **独立折半（meet-in-the-middle + 排序二分）oracle**：对全部 n=22 构造
   用例和目标用例独立给出 `C=79568` 等计数（已处理 T=0 时两侧尾区重合，
   避免重复计数）。
4. **大整数健壮性**：5 个 10^12–10^15 量级及 2^0..2^21 权值用例，触发稀疏
   dict DP 回退，结果同时与 MITM 和 int64 安全范围内的 NumPy 参考一致。
5. **性能闸门**：同进程配对、输入已驻留、含准备与结果组装、热身 1 次后取
   重复中位数（基线 15 次、解 201 次），断言 `speedup >= 5`；
   另有跨进程 CLI 中位数对照（`S28.py --repeats 21` vs
   `solution.py --repeats 201`）并核对两者输出相同。

可复现产物：`run_tests_report.json` 含每项断言、全部计时读数样本、环境与
RSS；`run_tests_console.txt` 为完整打印。

## 4. 运行条件与资源读数（实测）

- 解释器：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python`
  → Python 3.11.16（与题面要求 3.11 一致）。
- 库版本：NumPy 1.26.3、SciPy 1.13.1、mpmath 1.3.0（符合环境前置）。
- 机器/系统：macOS-26.6.2-arm64 / Darwin 25.6.0，`platform.machine()=arm64`，
  `os.cpu_count()=10`。
- 单线程：`run_tests.py` 在导入 NumPy 前以 `setdefault` 设置
  `OMP_NUM_THREADS/OPENBLAS_NUM_THREADS/MKL_NUM_THREADS/NUMEXPR_NUM_THREADS/VECLIB_MAXIMUM_THREADS=1`；
  求解器核心为纯 Python 整数运算，本身不使用任何线程池。
- 资源：测试进程（导入 SciPy/NumPy 做对照）`ru_maxrss≈254 MB`，
  最大子进程（S28 CLI，同样导入 SciPy）≈252 MB（macOS `ru_maxrss` 单位为字节）；
  求解器在目标用例上的稠密表仅 148 个表项，内存可忽略。

计时（最近一次完整运行，中位数）：

| 测量 | 随题基线 S28.ref | 本解 solution.pvalue_result | 加速比 | 门槛 |
|---|---:|---:|---:|---:|
| 同进程配对（22 对 seed17） | 4.3602 ms（15 次中位） | 0.03879 ms（201 次中位） | **112.4×** | ≥5× |
| 跨进程 CLI 内部中位 | 4.3296 ms（`S28.py --repeats 21`） | 0.03762 ms（`solution.py --repeats 201`） | **115.1×** | ≥5× |

本会话期间多次运行（含并行兄弟题会话可能占用机器时）测得加速比约
**112×–154×**；即便按最保守读数，本解耗时也仅为允许上限（基线/5）的约
1/22，性能余量充足。

额外稳定性核验：

- 直接按平台命令运行：退出码 0；加 `-I` 隔离模式运行：退出码 0；
- 用绝对脚本路径分别把 cwd 设为 `/` 与 `/private/tmp` 运行：均
  `28/28 checks passed`、退出码 0（脚本以 `__file__` 定位自身目录，
  子进程与 `sys.path` 不依赖调用 cwd）；
- 连续多次运行计时断言均稳定通过。

## 5. 核验范围与限制（诚实声明）

- 上述结果均为本次构建会话中由我用指定解释器实际执行所得；平台调度器在
  构建结束后按 `config.json` 的 verification 命令再次运行
  `python run_tests.py`，其输出由 Studio 记录，不在本文件内预填。
- 正确性结论覆盖题面生成器的全部种子空间形态（值 0..16、n=12/22）、
  大量含零/等号/负门槛/空集的合成边界，以及大整数回退路径；未对题目之外的
  任意统计模型或多输入批处理作承诺（本题结果项数为 1）。
- 未执行任何 git commit/push（按约定仅在用户要求时提交）；工作区保留
  `__pycache__/`（Python 导入生成物，已在 `rules.json` 的 exclusions 中）。
