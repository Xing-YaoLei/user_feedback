# AI-047 交付与核验报告

**题号 / 题名**：AI-047《两个方向相反的零点与协方差符号》
**工作目录**：`runs/pro277/round-1/attempt-1/workspace`
**指定解释器**：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python`（Python 3.11.16，arm64，macOS 26.6.2）
**核验命令**（与 `runs/pro277/config.json` 的 verification.test.argv 一致）：

```bash
/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro231-290-20261211/runtime/bin/python run_tests.py
```

结果：**退出码 0，80/80 项断言通过，550 个逐版本数值比较全部满足 rel ≤ 1e-7**；
结构化读数见 `test_results.json`。另做了一次“干净 command-workspace 拷贝”模拟
（只复制 `question.json / fixture.py / solution.py / run_tests.py` 到空目录后运行），
同样 **RC=0、80/80**，随后删除模拟目录。

## 1. 问题与根因

- 统计量是配对数据的**样本协方差**（分母 n−1）：
  `cov = Σ (xᵢ−x̄)(yᵢ−ȳ)/(n−1)`，n = 769 + seed%19（种子 13→782，61→773，97→771）。
- `fixture.observations(A,B,seed)` 中两路零点符号相反、幅值随 A 取 2（A=0）或 2¹⁶（A=1）；
  B=1 时抖动步长仅 2⁻¹⁴，真实协方差约 2.8e-7。
- 朴素原始乘积公式 `(Σxy − Σx·Σy/n)/(n−1)` 在 A=1,B=1,seed=13 上两个 ~1e12 的项
  相减，而待恢复的中心交叉和仅 ~2.18e-4（小于该量级的 float64 ULP ≈ 7.3e-4），
  **结果直接舍入成 0.0（相对误差 1.0）**；A=0,B=1 时也有 ~1e-9 相对误差。
  这正是题面“积的绝对值足以淹没小幅共变”。
- 公布期望是用 90 位 Decimal 对**每个 binary64 输入的精确值**做中心协方差后再转 float
  得到的（`fixture.py` 顶部 `decimal`/`dec` 与 `getcontext().prec=90` 是校准线索）。
  本报告的探针确认：该参考对 6 个判定样例和种子 13 的 8 个修订发布值与 `question.json`
  **逐位相同**。

## 2. 实现（`solution.py`，仅标准库）

`CovarianceState` 用 `__slots__` 保存 6 个标量槽位 `n, ax, ay, su, sv, suv`：

1. 归档首批时以**第一对观测为固定平移原点** `(ax, ay)`；所有矩在小残差
   `u=x−ax, v=y−ay` 上累加 `n、Σu、Σv、Σuv`。本题生成器下残差减法满足
   Sterbenz 条件（或为精确整数/2 的幂网格），不发生大零点相消。
2. 求值用平移不变恒等式 `cov = (suv − su·sv/n)/(n−1)`。
3. 修订消息 `(i, old, new)` 携带旧值，故无需历史行：按
   `Δsu += (u_new−u_old)`、`Δsv += (v_new−v_old)`、
   `Δsuv += u_new·v_new − u_old·v_old` 做 O(1) 增量更新；
   一组内逐笔更新、组后输出一次。原点即使对应序号 later 被修订也保持不变
   （它只是固定平移常数；测试验证了同一 b 下 A=0 与 A=1 八版结果完全一致）。
4. 无模块级可变状态、不保存 `rows`/变更消息；`run_lifecycle(rows, groups)`
   返回初始 + 七组共 8 个结果；`python -I solution.py 1 1 13` 输出公开八序列的 JSON。

## 3. 实际核验覆盖与读数（`run_tests.py`）

| 核验组 | 覆盖 | 结果 |
|---|---|---|
| 公开判定样例 | 6 个参数组合，solution 对公布值 + Decimal 参考双核对 | 6/6 通过；种子 13 四组合与种子 61/97 最大 rel 1.99e-16 |
| 公开修订序列 | 种子13 八版对 `修订发布_种子13`；细粒度 API 与 `run_lifecycle` 一致 | **8/8 逐位相同**（exact_flags 全 True），worst_rel=0 |
| 四种 A/B × 种子13 修订 | 4×8 版对 Decimal 回放；A=0/A=1 偏移不变性 | 全部 rel=0 或 ≤ 1e-16；组合间 max_rel=0 |
| 独立种子 | 61/97 公开复核；修订序列种子 61/97/0/7/42/12345 × (1,1),(0,1)；初始对照另加种子 61211 | 每版单独断言 rel≤1e-7，实测 worst ≤ 2.04e-16 |
| 大规模交叉扫描 | 种子 0..40 + 61/97/256/999/12345 共 184 个初始组合；11 种子×2 组合×8 版=176 修订版本，对独立 `math.fsum` 两遍参考（闸门 1e-11） | 全部一致 |
| 状态语义/合成 fuzz | n=782 不变；槽位全标量；gc 引用无容器；7 组各 19 笔；n=2 整数边界、n=3/17/64 整数配对、4 组大零点浮点随机流+3 组任意修订（32 版本） | 全部通过，合成 worst rel 8.14e-16 |
| 内存契约 | tracemalloc 在输入/参考构造之后、计算之前启动；计量区含建状态+归档+七组修订+8 结果 | **峰值 736 B ≤ 8192 B**（余量 7456 B）；`run_lifecycle` 同样 736 B；单步峰值 48–72 B |
| 计量器牙齿 | 同口径下“物化逐行残差历史”反例 | 峰值 **89428 B ≫ 8192 B**，证明计量能抓到违规 |
| 数值陷阱对照 | 朴素 raw-product 在 (1,1,13) | 得 0.0，rel=1.0；本实现 rel=0 |
| 依赖/材料 | AST 扫描 solution 导入仅 `__future__/json/os/sys`（标准库）+ 本地 fixture；记录原始材料 sha256 | fixture.py `d265df0b…827e2a`（与 config 中 fixture_sha256 一致）；question.json `d210767e…c5da63`，均未修改 |
| CLI 子进程 | `[指定python, -I, solution.py, 1,1,13]` | RC=0，JSON 八版与公布序列 8/8 逐位相同 |

`test_results.json` 汇总：`checks_passed=80/80`、`version_comparisons=550`、
`global_max_rel_err=8.136e-16`（阈值 1e-7，裕量约 11 个数量级）、
`full_deployment_peak_bytes=736`、`all_passed=true`、`failures=[]`，套件耗时约 0.3 s。

**额外探针（开发期，非验收入口）**：`probe_numeric.py` 定位校准定义；
`probe_sweep.py` 对 88 个种子 × 4 组合 × 8 版本共 3168 个版本做 Decimal 全量对照，
最坏相对误差 **4.10e-16**，并独立测得生命周期峰值 736 B。

## 4. 资源计量口径与复现条件

- 计量严格按题面：先构造 `rows`、七组 `groups` 与全部验算参考（Decimal/fsum），
  再 `tracemalloc.start(25)`；计量区内新建 `CovarianceState`、归档、应用七组、
  收集 8 个 float 结果；读取 `get_traced_memory()` 的 peak 后 `stop()`。
  输入与验算器分配不在计量区内；变更消息由提供方持有，未计入被测状态。
- 736 B 是该口径下的确定性读数（同一解释器重复运行稳定）。状态对象
  `sys.getsizeof=80 B`，6 个槽位对象合计 148 B（含锚点两个 24 B float），
  粗估持续状态 footprint ≈ 228 B；其余峰值来自结果列表（120 B）、8 个结果 float
  （192 B）、n 的 int（28 B）与运算瞬态。
- 运行无网络、无第三方依赖、无随机不确定性影响断言（所有随机输入均由
  `fixture` 的固定种子生成；合成 fuzz 用固定种子 20261211）。

## 5. 交付文件

- `solution.py` —— 被测实现（`CovarianceState` / `covariance_once` / `run_lifecycle` / CLI）。
- `run_tests.py` —— 本题本地测试入口（平台 verification 命令即此文件），写出 `test_results.json`。
- `test_results.json` —— 最近一次完整运行的结构化读数。
- `probe_numeric.py` / `probe_sweep.py` —— 开发期数值定位与超范围扫描探针（保留作过程证据，非入口）。
- `fixture.py` / `question.json` —— 随题原始材料，**未改动**。

## 6. 未覆盖与诚实声明

- 平台评分以配置中的 `python run_tests.py` 为准；本报告的全部断言均在本机指定
  Python 3.11.16 实际执行并通过（含退出码核对与干净拷贝模拟）。未运行 C++/PyTorch
  路径——本题验收明确为 Python 标准库 + tracemalloc，二者与本任务无关。
- 精度结论基于题面生成器族（`observations/revisions`）与固定/追加种子；
  对生成器之外的任意 binary64 流，算法仍是稳定的平移矩更新，但极端到残差低于
  float64 ULP 的输入其协方差在 binary64 语义下本就不可分辨。
- 未做 git commit（按约定仅在用户要求时提交）；工作树中上述新文件为未跟踪/已修改状态，
  由工作室快照与 verification 拷贝机制采集。
