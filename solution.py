"""AI-20261211-B08 — 带状局部时间对齐（banded DTW）的最小累计绝对差。

题面语义（与 ``B08.fixture`` 中的参考实现逐项对齐）::

    d[0][0] = 0
    d[i][j] = |a[i-1] - b[j-1]|
              + min(d[i-1][j], d[i][j-1], d[i-1][j-1])
              其中 1 <= i <= L，且 max(1, i-4) <= j <= min(R, i+4)
    answer  = d[L][R]

三种转移分别对应纵移 (1,0)、横移 (0,1)、斜移 (1,1)；只在 |i-j| <= 4 的
带状区域内取格，偏移带外的格保持哨兵值 INF 不可达。L / R 是每组各自的
有效帧末位（1 起算），其余列是补位，计算到 R 之后的列不会影响在 d[i][R]
处收割的答案。

实现策略
--------
180 个组按 DP 行 i 同步推进，状态张量形状为 (n, T+1)。每行只在带状的至多
9 列上做向量化转移；用 prev / cur 两个可复用行缓冲逐轮交换，DP 状态不在
循环内重新分配。单次批处理中最大的单个张量就是 (180, 61) 的 int64 行缓冲
（约 87.8 KiB），远低于 1.5 MiB 的单次临时分配上限。
"""

import torch

torch.set_num_threads(1)

# 与参考实现相同的哨兵和整数运算，保证不可达格的取值也逐项一致。
INF = 1_000_000_000
BAND = 4


def solve_batch(a, b, L, R, band=BAND, inf=INF):
    """返回每组的最小累计逐帧绝对差 d[L][R]。

    参数
    ----
    a, b : torch.Tensor, 形状 (n, T)，整数
        两段序列的帧值；各组长度之外的列是补位。
    L, R : torch.Tensor, 形状 (n,)，整数
        每组两段序列各自的有效末帧下标（1 起算）。
    band : int
        允许的最大帧号差（题面固定为 4）。

    返回
    ----
    torch.Tensor, 形状 (n,)，dtype int64
    """
    n, T = a.shape
    if n == 0:
        return torch.empty((0,), dtype=torch.int64)
    # 参考实现全程使用 Python int（int64）运算，输出 torch.int64。
    a = a.to(torch.int64)
    b = b.to(torch.int64)
    L = L.to(torch.int64)
    R = R.to(torch.int64)

    # 两个可复用的 DP 行缓冲：初始全部不可达，仅 d[0][0] = 0。
    prev = torch.full((n, T + 1), inf, dtype=torch.int64)
    prev[:, 0] = 0
    cur = torch.full((n, T + 1), inf, dtype=torch.int64)
    out = torch.full((n,), inf, dtype=torch.int64)

    # 按"第一段走到第几行"把组归档，到达各自末行时就地收割 d[L][R]。
    buckets = {}
    for g, l in enumerate(L.tolist()):
        buckets.setdefault(l, []).append(g)

    # L == 0 的组在第 0 行即结束（夹具不会产生，但保持语义完整）。
    zero_groups = buckets.get(0)
    if zero_groups:
        idx = torch.as_tensor(zero_groups, dtype=torch.long)
        out[idx] = prev[idx, R[idx]]

    max_l = max(buckets)
    for i in range(1, max_l + 1):
        cur.fill_(inf)
        col_a = a[:, i - 1]
        jlo = i - band
        if jlo < 1:
            jlo = 1
        jhi = i + band
        if jhi > T:
            jhi = T
        for j in range(jlo, jhi + 1):
            # 纵移 d[i-1][j]、横移 d[i][j-1]、斜移 d[i-1][j-1] 取最小。
            cost = (col_a - b[:, j - 1]).abs()
            best = torch.minimum(prev[:, j], cur[:, j - 1])
            best = torch.minimum(best, prev[:, j - 1])
            cur[:, j] = cost + best
        done = buckets.get(i)
        if done is not None:
            idx = torch.as_tensor(done, dtype=torch.long)
            out[idx] = cur[idx, R[idx]]
        prev, cur = cur, prev

    return out


# 兼容部分测试入口使用 solve(...) 名称。
def solve(a, b, L, R, band=BAND, inf=INF):
    return solve_batch(a, b, L, R, band=band, inf=inf)


if __name__ == "__main__":
    import json
    import os
    import sys

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import B08

    data, _ = B08.fixture(17, 1)
    values = solve_batch(data["a"], data["b"], data["L"], data["R"])
    print(json.dumps({"shape": list(values.shape),
                      "values": values[:12].tolist()},
                     ensure_ascii=False))
