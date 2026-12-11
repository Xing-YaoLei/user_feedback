"""AI-20261211-S10 优化解：逐样本留一的中位值（按原编号返回）。

题面：3600 个含高位公共偏移（2^50）的小范围整数，存在大块同分；对每个
样本 i，计算忽略 x[i] 后其余 n-1 个样本的中位值，结果按原编号排列；
偶数个剩余样本时必须准确保留半单位（.5）结果；全部读数精确结算；
端到端耗时不超过随题基线的 1/15。

算法
----
基线对每个样本都做一次 ``np.delete`` + 排序，O(n^2 log n)。本解只排序
一次，并建立原编号 -> 排序位置的逆置换：

设 ``s = sort(x)``，``rank[i]`` 为 ``x[i]`` 在 ``s`` 中的位置（稳定排序；
重复值之间互换次序不改变中位值，因为它们取值相同）。删除排序位置 p 的
元素后，长度 m = n-1 的剩余序列与 s 的对应关系为：
  * 剩余位置 j < p  -> s[j]
  * 剩余位置 j >= p -> s[j+1]

于是中位值只取决于 p 相对两个中点的位置，每个样本 O(1)：
  * m 奇（n 偶）：中位为剩余序列第 m//2 个，p <= m//2 取 s[m//2+1]，
    否则取 s[m//2]；
  * m 偶（n 奇）：中位为第 m//2-1、m//2 个的平均，按 p < m//2、
    p == m//2、p > m//2 分别取 (s[m//2], s[m//2+1])、
    (s[m//2-1], s[m//2+1])、(s[m//2-1], s[m//2]) 的平均。

精确性
------
* 中位值由一或两个有序整数元素决定，不做任何有损归约。
* 题面数据绝对值 < 2^53，float64 在 2^52 处 ULP=1，故整数与 0.5 均可
  精确表示；平均用 ``(a + b) * 0.5``，与 ``numpy.median`` 的平均
  （``(a + b) / 2``）在 IEEE 754 下位级一致，输出与基线逐位相同。

复杂度：O(n log n) 一次排序 + O(n) 逆置换与组装；空间 O(n)。
"""

from __future__ import annotations

import numpy as np

__all__ = ["leave_one_out_medians", "solve"]


def leave_one_out_medians(x) -> np.ndarray:
    """返回长度 n 的 float64 数组，第 i 项为忽略第 i 个样本后的中位值。

    参数
    ----
    x : 一维序列（list / np.ndarray），题面为含公共偏移的整数。

    返回
    ----
    np.ndarray（float64，按原编号排列）；剩余样本为偶数个时保留 .5。
    n=1 时与 ``np.median(np.delete(x, 0))`` 对齐返回 NaN。
    """
    arr = np.asarray(x)
    if arr.ndim != 1:
        raise ValueError("leave_one_out_medians 只接受一维输入")
    n = arr.shape[0]
    if n == 0:
        return np.empty(0, dtype=np.float64)
    if n == 1:
        return np.array([np.nan], dtype=np.float64)

    order = np.argsort(arr, kind="stable")
    s = arr[order]
    rank = np.empty(n, dtype=np.intp)
    rank[order] = np.arange(n)

    m = n - 1
    half = m // 2

    if m % 2 == 1:
        # n 偶：留一后奇数个，中位为单个序统计量
        result = np.where(rank <= half,
                          s[half + 1].astype(np.float64, copy=False),
                          s[half].astype(np.float64, copy=False))
    else:
        # n 奇：留一后偶数个，中位为两个相邻序统计量的平均
        left = s[half - 1].astype(np.float64, copy=False)
        center = s[half].astype(np.float64, copy=False)
        right = s[half + 1].astype(np.float64, copy=False)
        avg_center_right = (center + right) * 0.5
        avg_left_center = (left + center) * 0.5
        # rank < half  -> (s[half], s[half+1])
        # rank == half -> (s[half-1], s[half+1])
        # rank > half  -> (s[half-1], s[half])
        avg_left_right = (left + right) * 0.5
        result = np.where(
            rank < half,
            avg_center_right,
            np.where(rank == half, avg_left_right, avg_left_center),
        )
    return np.asarray(result, dtype=np.float64)


def solve(x) -> np.ndarray:
    """测试入口使用的规范名，等价于 :func:`leave_one_out_medians`。"""
    return leave_one_out_medians(x)
