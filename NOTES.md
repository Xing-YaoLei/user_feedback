# B26 — 批量下双对角线性求解：实现说明与验收记录

## 题意与数学形式

每条请求 i（共 n 条，宽度 m ≤ 51）给出一个下双对角系统，B26 的构阵方式为
`torch.diag(d) + torch.diag(sub[1:L], diagonal=-1)`，即次对角元**原样**取 `sub[j]`
（可正可负），方程为：

```
d[i,0] x[i,0]                      = y[i,0]
d[i,j] x[i,j] + sub[i,j] x[i,j-1] = y[i,j]          (j = 1 … L_i-1)
```

前向代入递推：`x_0 = y_0/d_0`，`x_j = (y_j − sub_j·x_{j-1}) / d_j`。
只在各请求实际长度 `L_i = lengths[i]` 内求解，`j ≥ L_i` 的位置输出正零 `0.0`。
对角线 d 恒为正（生成器取 2–8 的整数），无需选主元，系统必然非奇异。

## 实现（solution.py）

- `solve_batched(d, sub, y, lengths)`：把递推写成逐列仿射映射
  `x → a·x + b`（`a_j = −sub_j/d_j`，`b_j = y_j/d_j`，`a_0 = 0`），
  用 Hillis–Steele 并行前缀扫描做闭合复合，`m=51` 时只有 ⌈log₂51⌉=6 轮、
  约 30 次批量张量算子，全部 485 条请求一起算。
- `solve_batched_sequential(...)`：直接批量前向代入（O(m) 轮），作为独立
  交叉校验保留，CLI 可用 `--sequential` 切换。
- 越界位置用 `torch.where(keep, x, 0)` 掩码，保证输出的是规范正零（与 B26
  预分配零矩阵一致，避免乘 0 产生的 `-0.0`）。
- 全程 float64；模块导入即 `torch.set_num_threads(1)`，单线程。
- CLI：`python -I solution.py [tier] [seed] [--repeats N] [--all] [--sequential]`，
  输出 shape、数值预览、求解与参考中位数耗时、加速比。

## 运行环境（实际使用）

- 解释器：`/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python`（Python 3.11），均以 `-I` 隔离模式运行
- PyTorch 2.2.2 CPU、NumPy 1.26.3；`torch.get_num_threads() == 1`
- 平台 darwin，单线程计时；计时从输入已驻留内存开始，包含掩码与结果组装，取重复中位数
- 测试入口：`run_tests.py`（`python -I run_tests.py`），32 项检查全部 PASS

## 实际覆盖与结果

1. **公开样例**：tier0/seed17 输出与 question.json 结果预览逐值一致（差 5.6e-17）。
2. **正确性**：tier0（7×8）与 tier1（485×51）各 4 个种子（1/17/42/2026），
   对 B26 逐条 `solve_triangular` 参考解的最大绝对/相对误差均 ≤ 4.5e-16，
   比 1e-8 容限宽出 8 个数量级；并行扫描与顺序前向代入两者互差 ≤ 4.5e-16。
3. **边界与符号**：全长度 1 请求、m=1 单列系统、次对角全负、L=1 与 L=m 混合、
   非连续（转置）输入、float32 dtype 透传，均通过；掩码位置严格为正零；
   长度内前向代入残差为 fp64 舍入量级（≤ 2.6e-16）。
4. **广覆盖压力测试**：两个 tier 共 600 个用例（300 种子 ×2）全部满足
   1e-8 容限，最差绝对误差 4.44e-16。强条件数用例（解幅度到 2e159，
   仍在 fp64 表示范围内）标度相对误差 1.5e-15。
   超出 fp64 表示范围的极端倍率（sub/d ~ 1e20）下，B26 参考本身即产生
   NaN、朴素顺序代入也溢出为 inf，属任何 fp64 求解器都无法表示的域，不在题面分布内。
5. **性能（tier1，485×51，21 次重复中位数）**：批量解 ≈ 0.21 ms，
   逐条参考 ≈ 4.0 ms，比值 ≈ 0.053（加速 ≈ 18.7×），远优于 1/4（0.25）上限；
   5 个种子、3 轮独立进程、单次冷启动下比值始终在 0.05–0.10 区间。

## 文件

- `B26.py`：随题原始生成器/参考，未改动。
- `solution.py`：批量求解器与 CLI。
- `run_tests.py`：本地验收入口（正确性、边界、压力、计时）。
