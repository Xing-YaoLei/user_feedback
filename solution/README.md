# AI-20261211-S20 — 加权单调校准（PAVA 保序回归）

## 问题

14.7 万条记录，每条包含置信档位 `tier`、二元观测 `y∈{0,1}`、非负权重 `w`。
要求对**有正权重的档位**按从低到高输出**非递减**概率，并在所有满足顺序约束的
结果中最小化按记录权重计的平方误差（即加权保序回归 / isotonic regression）。
空档跳过；重权记录所在档结果须精确；概率相对误差 ≤ 1e-10；用时不超过随题
基准的十分之一。

## 解法

`isotonic.py` 中的 `isotonic_calibration(tier, y, w)`：

1. **精确整数汇总（collation）**：用 `np.add.at` 把每条记录的权重 `w` 和
   成功质量 `y*w` 累加进 int64 档位数组（实测中位 0.19 ms；基准的 14.7 万次
   Python 循环约 42 ms）。题设总质量约 3.9e10，远低于 int64 上限，所有聚合
   完全精确，因此 1e7 量级的重权记录无任何浮点漂移。总质量超过 2^62 时自动
   切换到任意精度 Python 整数累加（bigint 路径），保证任何输入规模都精确。
2. **PAVA（Pool Adjacent Violators Algorithm）**：只遍历有正权重的档位，
   合并判定 `s1*m2 > s2*m1` 全部用 Python 任意精度整数交叉相乘，严格复现
   基准的严格 `>` 规则，顺序决策不含浮点舍入。
3. **结果组装**：仅在最后一步把整数块聚合 `success / mass` 做一次 float64
   除法，因此输出与基准逐位一致（相对误差实测 0.0）。
4. 浮点权重输入走 `bincount` 的独立回退路径。

复杂度：汇总 O(n)，PAVA 对档位数 K 为 O(K)（每块至多入栈/出栈一次），
额外空间 O(K)。

## 文件

- `isotonic.py` — 解题模块，入口 `isotonic_calibration(tier, y, w)`。
- `run_tests.py` — 本地测试入口（功能 / 精度 / 边界 / 计时）。
- `check_preview.py` — 与 `question.json` 结果预览逐项核对。
- `stress.py` — 30 个种子的全量回归、SciPy 独立 oracle 对比、超大权重、
  50 万记录压测。
- `bench_collate.py` — 汇总方案基准对比（add.at vs bincount）。

## 运行

```bash
# 固定解释器；单线程由环境变量约束
OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 \
  /Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python run_tests.py
```

## 实测结果（本机，单线程，21 次重复取中位）

| 指标 | 基准 S20.py | 本方案 |
|---|---|---|
| 147k 记录中位耗时 | ≈ 42–46 ms | ≈ 0.44–0.50 ms |
| 加速比 | — | **约 90–97x**（要求 ≥10x） |
| 与基准输出 | — | 4 个种子 × tier 0/1/2 全部**逐位一致**，相对误差 0.0 |
| SciPy `isotonic_regression` oracle | — | 相对误差 0.0 |
| 题面预览（tier=0, seed=17，28 项前 12 项） | — | 完全一致 |
| 单调性 / 跳过空档 | — | 全部通过 |
| 1e7 重权档 | — | 聚合与逐条累加完全一致 |

边界用例：单档、全零权重（空输出）、空输入、全 0/全 1 结果、严格递减数据
合并为常数块、档间空档、浮点权重、单值权重超过 2^63 的 bigint 路径。
