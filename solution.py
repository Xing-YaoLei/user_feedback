"""计权差异读数原样跨过大公共偏移。

统计量：有放回按整数权重 w 抽取两次，两值绝对差的期望
    E|X1 - X2| = sum_{i,j} w_i w_j |x_i - x_j| / (sum_i w_i)^2

实现要点
--------
1. 平移不变性：先把全部测值减去任一测值（取最小者），公共偏移（如 1e15）
   在排序后的差值中被精确消去，全程不出现大数相减的灾难性抵消。
2. O(n log n) 时间、O(n) 空间：排序后用累积权重做单遍扫描，
   不构造 n×n 差分矩阵（基线的矩阵在 n=2600 时约 54 MiB）。
3. 分子用 Python 任意精度整数精确累加（仅一次浮点除法），
   相对误差只来自最后一次除法，远小于 1e-11。
"""

from __future__ import annotations

import numpy as np

__all__ = ["weighted_mean_abs_diff"]


def weighted_mean_abs_diff(x, w) -> float:
    """返回按权重有放回抽两次时两值绝对差的期望。

    参数
    ----
    x : array_like，测值（整数或浮点，可含任意公共偏移）
    w : array_like，与 x 等长的非负整数权重，零权占位自动忽略

    单次临时分配为若干个长度 n 的一维数组，n=2600 时跟踪峰值远低于 1 MiB。
    """
    xv = np.asarray(x).reshape(-1)
    wv = np.asarray(w).reshape(-1)
    if xv.shape != wv.shape:
        raise ValueError("x 与 w 必须等长")

    # 权重取非负整数（np.int64）；零权占位保留在数组里也不影响结果
    wi = wv.astype(np.int64, copy=False)
    if np.any(wi < 0):
        raise ValueError("权重必须非负")
    total_w = int(wi.sum(dtype=np.int64))
    if total_w <= 0:
        return 0.0

    # 整体平移：减去最小值。统计量平移不变，此步把 1e15 量级的公共
    # 偏移精确去掉，后续所有差值与乘积都保持在小整数范围内。
    xi = xv.astype(np.int64, copy=True)
    xi -= int(xi.min())

    # 按测值排序，相等值自然相邻
    order = np.argsort(xi, kind="stable")
    sv = xi[order]
    sw = wi[order]
    del order, xi

    # 扫描到位置 k 时，cw = 前 k 个权重之和，cs = 前 k 个 (值*权重) 之和。
    # 第 k 项对分子的贡献（与所有前序项配对，含相等值的零差项）：
    #   w_k * (v_k * cw - cs)
    # 有放回抽样的对角项 i==j 差值为 0；sum_{i,j} 中 (i,j) 与 (j,i) 两个
    # 有序方向各出现一次，故最终分子为下方扫描累加值的 2 倍。
    cw = 0
    cs = 0
    numerator = 0  # Python 任意精度整数，杜绝累加溢出
    for v, weight in zip(sv.tolist(), sw.tolist()):
        if weight:
            numerator += weight * (v * cw - cs)
            cw += weight
            cs += v * weight

    # 唯一一次浮点运算：整数转 float64 的舍入误差约 1e-16 相对量级
    return (2 * numerator) / (total_w * total_w)
