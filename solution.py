"""整段观察期内至少发生一次的概率。

每个采样间隔给出一个独立事件的 binary64 概率 ``p_i``（0 <= p_i <= 1）。
整段观察期至少发生一次的概率为

    P = 1 - prod_i (1 - p_i) = -expm1( sum_i log1p(-p_i) )

直接按 ``1 - prod(1 - p)`` 计算在 ``p`` 很小（p < 2**-53 时 ``1.0 - p == 1.0``）
或项数很多时会把新增间隔完全吞掉：旧报告几乎不变。本实现始终在对数域累加
``log1p(-p)``，并用 Neumaier 补偿求和，使 P 的相对误差远低于 1e-7。

更正批次 ``(序号, 旧观测, 新观测)`` 原子地撤回旧概率并写入替代值。初次归档后
历史间隔不可再读，因此工作状态只保留当前概率的紧凑 binary64 数组
（``array('d')``，n <= 787 时约 6.3 KB）与对数域累加器；每次更正按差值增量
更新累加器，不重读历史输入。整个调用期的额外 Python 分配峰值（含结果与
持续状态）保持在 8192 字节以内。
"""

import math
import sys
from array import array

__all__ = [
    "ProbabilityWindow",
    "StaleRevisionError",
    "overall_probability",
    "MAX_TRACKED_BYTES",
]

#: 公开验收给出的工作状态 + 临时分配合计上限（字节）。
MAX_TRACKED_BYTES = 8192

_LOG1P = math.log1p
_EXPM1 = math.expm1


class StaleRevisionError(ValueError):
    """更正批次中的“旧观测”与当前持有的概率不一致（该更正已过期）。"""


def _neumaier_add(s, c, y):
    """把 y 补偿累加到 (s, c)；返回新的 (s, c)。"""
    t = s + y
    if abs(s) >= abs(y):
        c += (s - t) + y
    else:
        c += (y - t) + s
    return t, c


class ProbabilityWindow:
    """维护整段观察期“至少一次”概率，并原子应用更正批次。

    参数 ``probabilities`` 是每个合法采样间隔的独立事件概率（binary64），
    在构造时一次性归档为紧凑状态；之后历史输入不再需要，也不可重读。
    """

    __slots__ = ("_p", "_sum", "_comp", "_certain")

    def __init__(self, probabilities):
        # 归档为紧凑 binary64 数组：从有序容器构造时 array 精确分配 n*8 字节。
        p = array("d", probabilities)
        n = len(p)
        s = 0.0
        c = 0.0
        certain = 0
        i = 0
        while i < n:
            x = p[i]
            if not 0.0 <= x <= 1.0:  # NaN 也会落到这里
                raise ValueError(
                    "间隔 %d 的概率 %r 不在 [0, 1] 内" % (i, x)
                )
            if x == 1.0:
                certain += 1
            elif x != 0.0:
                s, c = _neumaier_add(s, c, _LOG1P(-x))
            i += 1
        self._p = p
        self._sum = s
        self._comp = c
        self._certain = certain

    # -- 查询 ---------------------------------------------------------

    def __len__(self):
        return len(self._p)

    def __getitem__(self, index):
        return self._p[index]

    @property
    def probability(self):
        """当前整段观察期至少出现一次的概率。"""
        if self._certain:
            return 1.0
        total = self._sum + self._comp
        if total == 0.0:
            # 全部概率为 0（或窗口为空）时返回规范化的 +0.0，而不是 -0.0。
            return 0.0
        return -_EXPM1(total)

    # -- 更正 ---------------------------------------------------------

    def apply_revisions(self, changes):
        """原子应用一个更正批次，返回更正后的概率。

        ``changes`` 是若干 ``(序号, 旧观测, 新观测)``。批次要么整体生效，要么
        抛出异常且状态保持不变：
          * 序号必须是当前窗口内的合法下标；
          * 旧观测必须等于该序号当前持有的概率（否则是过期更正）；
          * 新观测必须是 [0, 1] 内的 binary64 概率。
        同一批次内重复出现同一序号时，按给定顺序依次生效，后一条的“旧观测”
        指前一条写入后的值。
        """
        if not isinstance(changes, (list, tuple)):
            changes = tuple(changes)
        p = self._p
        n = len(p)
        k = len(changes)

        # 第一遍：只校验，不改状态。
        i = 0
        while i < k:
            index, old, new = changes[i]
            if type(index) is not int or not 0 <= index < n:
                raise ValueError("更正序号 %r 越界（窗口长度 %d）" % (index, n))
            base = p[index]
            j = 0
            while j < i:
                if changes[j][0] == index:
                    base = changes[j][2]
                j += 1
            if base != old:
                raise StaleRevisionError(
                    "间隔 %d 的旧观测 %r 与当前值 %r 不一致"
                    % (index, old, base)
                )
            try:
                valid = 0.0 <= new <= 1.0
            except TypeError:
                valid = False
            if not valid:
                raise ValueError("间隔 %d 的新观测 %r 不在 [0, 1] 内" % (index, new))
            i += 1

        # 第二遍：增量写入累加器。
        # 所有 log1p(-p) 都 <= 0，累加本身不会相消；唯一丢精度的来源是“撤除”
        # 一项（delta > 0）时从小总和里减掉一个大数。遇到撤除（或接近 1 的
        # 概率）就在批次结束后按自身持有的概率重建累加器，重建只读紧凑状态，
        # 不重读历史输入。
        s = self._sum
        c = self._comp
        certain = self._certain
        rebuild = False
        i = 0
        while i < k:
            index, _old, new = changes[i]
            base = p[index]
            if base != new:
                if base >= 0.25 or new >= 0.25:
                    rebuild = True
                p[index] = new
                if base == 1.0:
                    certain -= 1
                    if new != 0.0:
                        s, c = _neumaier_add(s, c, _LOG1P(-new))
                    continue
                if new == 1.0:
                    certain += 1
                    s, c = _neumaier_add(s, c, -_LOG1P(-base))
                    continue
                # log1p(-new) - log1p(-base) = log1p((base - new) / (1 - base))，
                # 右式在 base、new 都很小时仍是满精度的，直接相减则会丢有效位。
                delta = _LOG1P((base - new) / (1.0 - base))
                if delta > 0.0:
                    rebuild = True
                s, c = _neumaier_add(s, c, delta)
            i += 1

        self._sum = s
        self._comp = c
        self._certain = certain
        if rebuild:
            self._rebuild()
        return self.probability

    def _rebuild(self):
        """按当前持有概率重建对数域累加器（不重读历史输入，不保留临时容器）。"""
        p = self._p
        n = len(p)
        s = 0.0
        c = 0.0
        certain = 0
        i = 0
        while i < n:
            x = p[i]
            if x == 1.0:
                certain += 1
            elif x != 0.0:
                s, c = _neumaier_add(s, c, _LOG1P(-x))
            i += 1
        self._sum = s
        self._comp = c
        self._certain = certain


def overall_probability(probabilities):
    """一次性计算整段观察期至少出现一次的概率。"""
    return ProbabilityWindow(probabilities).probability


def _main(argv):
    """命令行演示：observations(1,1,seed) 的原始发布 + 每组更正各输出一次。"""
    import os

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import fixture

    seed = int(argv[1]) if len(argv) > 1 else 13
    inputs = fixture.observations(1, 1, seed)
    window = ProbabilityWindow(inputs)
    print(repr(window.probability))
    for batch in fixture.revisions(inputs, seed):
        print(repr(window.apply_revisions(batch)))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv))
