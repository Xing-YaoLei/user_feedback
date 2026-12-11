# AI-20261211-S26 — 尾部平均（最后一档只取补足份额）

## 交付
- `solution.py` — 实现，入口 `tail_averages(losses, weights, fractions)`。
- `run_tests.py` — 本地验收入口（用指定解释器 + `-I` 运行）。
- `S26.py`、`question.json` — 随题原始材料，未改动。

## 语义
给定 `n` 个损失值与其非负权重，对每个质量比例 `f`：

```
预算 budget = f * sum(weights)
按损失降序累加权重；完全纳入的样本整份计入，
预算在该样本上耗尽的样本只计入 (budget - 之前累计权重) 这一补足份额。
结果 = sum(loss * 纳入权重) / budget
```

同分档（相同损失）内部顺序无关：成员损失相同，被拆分的那个计入的仍是同一损失值，
因此结果与并列顺序无关。这正是 `S26.fixture` 参考实现的语义。

## 算法
一次降序排序 + 两条前缀和（权重、加权值），2048 个比例通过
`np.searchsorted(cum_weight, budget, side='right')` 一次向量化定位；
完全纳入部分取前缀和，临界样本用 `loss_j * (budget - cum_w[j-1])` 补足，
最后一次除法。复杂度 `O(n log n + k log n)`。

整数输入下，2^53 以内的前缀和是精确整数（float64 可精确表示），
故前缀和没有累加误差，最终只余一次乘加与一次除法的舍入。

## 实测（本机，单线程，Python 3.11.16 / NumPy 1.26.3）
| 项目 | 结果 |
| --- | --- |
| 样例（tier 0, seed 17, 7 项） | 与 `question.json` 预览逐位相同 |
| tier 1 精度（100 个 seed × 2048 比例） | 相对误差 0（与参考逐位一致），要求 ≤ 1e-9 |
| 高精度交叉验证（mpmath, 60 位） | 参考与实现一致到 9.5e-15 |
| 用时（2048 比例，中位数） | ≈ 0.147 ms；参考 ≈ 465 ms |
| 加速比 | ≈ 3100×，要求 > 20× |

## 运行
```sh
RUNTIME=/Users/yaoleyxing/Desktop/feedback-studio/outputs/ai-infra-pro291-350-20261212/runtime/bin/python
$RUNTIME -I run_tests.py          # 全量：100 seeds + 边界 + 计时
$RUNTIME -I run_tests.py --quick  # 20 seeds
$RUNTIME -I solution.py 1 17 --all --compare   # 单次运行并存对照
```
`run_tests.py` 在导入 NumPy 前把各并行库线程数设为 1。
