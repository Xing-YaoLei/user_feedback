"""AI-047 — 两个方向相反的大零点下的配对样本协方差（流式 + 成组修订）。

统计量（与 question.json 公开约定一致，分母为样本数减一）::

    cov(X, Y) = sum_i (x_i - mean_x) * (y_i - mean_y) / (n - 1)

难点
----
* 两路零点符号相反且幅值巨大（生成器 A=1 时约为 +2^16 与 -2^16），
  而真实共变只有 ~1e-7 量级。直接用 ``sum(x*y) - sum(x)*sum(y)/n``
  会让两个 ~1e12 的量相减，结果被浮点舍入完全淹没（本题种子 13 的
  (1,1,13) 朴素实现直接得到 0.0）。
* 初始整批归档后历史输入不可重读；后续七组更正以
  ``(序号, 旧观测, 新观测)`` 给出，每组原子生效并输出一次。
* 持续状态与全部临时分配的 tracemalloc 峰值不得超过 8192 字节。

做法
----
取归档首批的第一对观测作为**固定平移原点** ``(ax, ay)``（之后即使该
序号被修订也不改变原点，它只是一个数学上的平移常数），所有矩都在
小残差 ``u = x - ax``、``v = y - ay`` 上累加：

* ``n``        样本数（修订只替换、不增删，恒为初始行数）；
* ``su, sv``   残差和；
* ``suv``      残差乘积和。

最终用平移不变恒等式

    cov = (suv - su*sv/n) / (n - 1)

求值。残差与原点同处一个数量级（本题生成器下减法还是 Sterbenz 精确
的），避免了大零点相消。修订时按 ``新残差 - 旧残差`` 对三个和做
O(1) 增量调整，无需保存任何历史行。状态只有 6 个标量槽位（
``__slots__``），不持有输入列表或变更消息。

仅使用 Python 3.11 标准库。
"""

from __future__ import annotations

BUDGET_BYTES = 8192
REL_TOL = 1e-7
REVISION_GROUPS = 7


class CovarianceState:
    """固定原点平移矩状态；支持初始归档与逐笔/逐组修订。

    所有槽位都是 Python 标量（``int``/``float``），实例使用
    ``__slots__``，因此持续状态的内存 footprint 为常数且远小于预算。
    """

    __slots__ = ("n", "ax", "ay", "su", "sv", "suv")

    def __init__(self) -> None:
        self.n: int = 0
        self.ax: float = 0.0
        self.ay: float = 0.0
        self.su: float = 0.0
        self.sv: float = 0.0
        self.suv: float = 0.0

    def _accumulate(self, x: float, y: float) -> None:
        # 首对观测同时确立固定原点；其残差为精确的 0。
        if self.n == 0:
            self.ax = x
            self.ay = y
        u = x - self.ax
        v = y - self.ay
        self.n += 1
        self.su += u
        self.sv += v
        self.suv += u * v

    def ingest(self, rows) -> "CovarianceState":
        """归档初始整批（只顺序遍历一次；不保存 rows）。"""
        for x, y in rows:
            self._accumulate(x, y)
        return self

    def apply_change(self, change) -> "CovarianceState":
        """应用一笔更正 ``(index, old, new)``：用净残差增量更新矩。

        ``index`` 仅用于与变更消息对齐；数学上旧值由消息显式给出，
        因此状态不需要按序号保存历史。
        """
        _index, old, new = change
        ox, oy = old
        nx, ny = new
        u_old = ox - self.ax
        v_old = oy - self.ay
        u_new = nx - self.ax
        v_new = ny - self.ay
        self.su += u_new - u_old
        self.sv += v_new - v_old
        self.suv += u_new * v_new - u_old * v_old
        return self

    def apply_group(self, changes) -> "CovarianceState":
        """原子应用一组更正（组内顺序与提供顺序一致），返回自身。"""
        for change in changes:
            self.apply_change(change)
        return self

    def covariance(self) -> float:
        """返回当前版本的样本协方差（分母 n-1）。"""
        n = self.n
        return (self.suv - self.su * self.sv / n) / (n - 1)


def covariance_once(rows) -> float:
    """一次性计算整批配对数据的样本协方差（便捷入口）。"""
    return CovarianceState().ingest(rows).covariance()


def run_lifecycle(rows, groups) -> list:
    """完整发布生命周期：初始版本 + 七组修订各一次输出，共 8 个值。

    ``rows`` 为构造方持有的初始批次（本函数遍历后不保留引用）；
    ``groups`` 为输入提供方持有的 7 组变更消息（不计入被测状态）。
    返回的结果列表在被计量的调用区内分配，计入 8192 字节峰值。
    """
    state = CovarianceState().ingest(rows)
    versions = [state.covariance()]
    for group in groups:
        state.apply_group(group)
        versions.append(state.covariance())
    return versions


def main(argv=None) -> int:
    """命令行入口：``python solution.py [a] [b] [seed]``。

    默认复现公开修订发布场景 (A=1,B=1,seed=13)，向 stdout 打印一行
    JSON：``{"a":..,"b":..,"seed":..,"versions":[初始+7 组]}``。
    """
    import json
    import os
    import sys

    # 兼容 ``python -I/-P /abs/path/solution.py``：隔离模式不会自动把
    # 脚本目录放入 sys.path，这里显式加入，以便导入同目录随题 fixture。
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

    args = list(sys.argv[1:] if argv is None else argv)
    a = int(args[0]) if len(args) > 0 else 1
    b = int(args[1]) if len(args) > 1 else 1
    seed = int(args[2]) if len(args) > 2 else 13

    import fixture  # 与本文件同目录的随题生成器（保留原始材料，不修改）

    rows = fixture.observations(a, b, seed)
    groups = list(fixture.revisions(rows, seed))
    versions = run_lifecycle(rows, groups)
    payload = {"task": "AI-047", "a": a, "b": b, "seed": seed, "versions": versions}
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
