"""B20 加速方案。

执行器对每条请求在 85 个阶段上顺序更新其可用时刻，参考实现为逐条逐阶段的
Python 双重循环。本模块把阶段内层循环对所有请求做 NumPy 向量化：阶段之间的
递推仍是严格顺序（同一条请求的下一阶段依赖上一阶段的结算时刻），但每个阶段
对整批 290 条请求一次性并行计算，从而消除 Python 逐条解释开销。

递推（与 B20.py 的参考实现逐元素一致）：
    开始时刻 s = max(此前可用时刻 x, 本阶段开放时刻 lo)
    结算时刻   = s + 处理时长(hi - lo)
    新可用时刻 = 压在 [0, 本阶段上限 limits] 之间
即 x = clamp(max(x, lo) + (hi - lo), 0, limits)
"""

import numpy as np
import torch

torch.set_num_threads(1)


def _as_numpy(a):
    if isinstance(a, torch.Tensor):
        return a.numpy()
    return np.asarray(a)


def solve(lo, hi, limits, starts):
    """整批计算每条请求在每个阶段结算后的可用时刻。

    参数
    ----
    lo : (n, t) 各阶段开放时刻
    hi : (n, t) 各阶段开放时刻 + 处理时长
    limits : (n, t) 各阶段结算上限
    starts : (n, 1) 或 (n,) 各请求独立初始时刻

    返回
    ----
    torch.Tensor，形状 (n, t)，dtype 与输入一致，内容与逐条参考实现逐项相等。
    """
    lo_n = _as_numpy(lo)
    hi_n = _as_numpy(hi)
    lim_n = _as_numpy(limits)
    x = np.asarray(_as_numpy(starts)).reshape(-1).copy()

    n, t = lo_n.shape
    dtype = lo_n.dtype
    # 按阶段转置存放便于连续写行，最后转置回 (n, t)
    out = np.empty((t, n), dtype=dtype)
    duration = hi_n - lo_n

    for j in range(t):
        # 阶段开始不早于此前可用时刻与本阶段开放时刻
        np.maximum(x, lo_n[:, j], out=x)
        # 累加本阶段处理时长
        x = x + duration[:, j]
        # 结算结果压在 0 到本阶段上限
        np.minimum(x, lim_n[:, j], out=x)
        np.maximum(x, 0, out=x)
        out[j] = x

    result = np.ascontiguousarray(out.T)
    if isinstance(lo, torch.Tensor):
        return torch.from_numpy(result)
    return result
