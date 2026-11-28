"""成员心跳累积故障检测（支持迟报本地暂停区间）。

模块公开入口：

* :class:`DetectorConfig` —— 检测器配置；
* :class:`PauseInterval` —— 所有成员共享的本地暂停区间（半开 ``[start, end)``）；
* :class:`QueryResult` —— 单次查询返回的分值、有效样本数、被扣时长等；
* :class:`HeartbeatResult` —— 心跳上报的处理结果（接受 / 旧代次 / 旧序号 / 首次）；
* :class:`PhiFailureDetector` —— 主类。

设计要点
========

1. 输入为可信的本地单调纳秒时刻、成员代次（generation）及在代次内递增的
   心跳序号。旧代次或非递增序号的心跳一律忽略，不会刷新最后心跳。
2. 每个成员按代次保留最近 ``window_size`` 条**原始**心跳间隔，间隔以绝对
   时间区间 ``[start_ns, end_ns)`` 的形式保存（而不是只保存时长），这样暂停
   迟报后才能对窗口内的历史间隔重新扣除暂停部分。
3. 调用方可随时补报所有成员共享的本地暂停区间。补报只与一个全局暂停账本
   交互（交叠区间先取并集），**不扫描任何成员**；账本每次变化产生新的修订号。
4. 单次查询绑定一个暂停修订：查询时读取账本当前不可变快照，把成员落后修订
   到该快照之间的暂停增量，懒应用到窗口中的每一条历史间隔和当前等待时长上。
   因此暂停在分值已经输出之后才补报时，后续查询会**重算受影响样本**，而不是
   只调整当前等待时间。
5. 有效间隔 = 原始间隔时长 - 与暂停并集的交叠时长；有效时长为零（或负数，
   理论上不会出现，做防御性处理）的间隔不参与统计。
6. 有效样本数达到 ``min_sample_count`` 后，用有效间隔的**总体**均值和**总体**
   标准差（标准差采用配置下限 ``min_stddev``）计算正态分布上尾概率，
   ``phi = -log10(p_upper)`` 并封顶 16；样本不足返回未就绪。
7. 成员重启（更大的代次）会清空旧样本，重新开始累积。
"""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from enum import Enum
from typing import Deque, NamedTuple

__all__ = [
    "DetectorConfig",
    "PauseInterval",
    "QueryResult",
    "HeartbeatResult",
    "PhiFailureDetector",
]


class HeartbeatResult(Enum):
    """单次 :meth:`PhiFailureDetector.heartbeat` 的处理结果。"""

    FIRST = "first"  # 该成员（或其新代次）的首个心跳，仅建立基准，不产生间隔
    ACCEPTED = "accepted"  # 心跳被接受，窗口追加了一条原始间隔
    STALE_GENERATION = "stale_generation"  # 旧代次，忽略
    STALE_SEQUENCE = "stale_sequence"  # 同代次内旧序号/重复序号，忽略
    UNKNOWN_MEMBER = "unknown_member"  # 成员从未注册过（严格模式下查询也会抛错）


@dataclass(frozen=True)
class PauseInterval:
    """所有成员共享的本地暂停区间，半开 ``[start_ns, end_ns)``，单位纳秒。"""

    start_ns: int
    end_ns: int

    def __post_init__(self) -> None:
        if not isinstance(self.start_ns, int) or not isinstance(self.end_ns, int):
            raise TypeError("暂停区间端点必须是整数纳秒")
        if self.start_ns < 0 or self.end_ns < 0:
            raise ValueError("暂停区间端点不能为负")
        if self.end_ns < self.start_ns:
            raise ValueError("暂停区间 end_ns 不能早于 start_ns")


@dataclass(frozen=True)
class DetectorConfig:
    """检测器配置。

    :param window_size: 每个成员保留的最近原始心跳间隔条数。
    :param min_sample_count: 计算 phi 所需的最少**有效**样本数；不足则未就绪。
    :param min_stddev_ns: 总体标准差的下限（纳秒），防止低方差分布尾部过于尖锐。
    :param max_phi: phi 封顶值，默认 16。
    """

    window_size: int = 1000
    min_sample_count: int = 3
    min_stddev_ns: float = 1.0
    max_phi: float = 16.0

    def __post_init__(self) -> None:
        if not isinstance(self.window_size, int) or self.window_size <= 0:
            raise ValueError("window_size 必须为正整数")
        if not isinstance(self.min_sample_count, int) or self.min_sample_count <= 0:
            raise ValueError("min_sample_count 必须为正整数")
        if self.min_sample_count > self.window_size:
            raise ValueError("min_sample_count 不能大于 window_size")
        if self.min_stddev_ns <= 0:
            raise ValueError("min_stddev_ns 必须为正数")
        if self.max_phi <= 0:
            raise ValueError("max_phi 必须为正数")


@dataclass(frozen=True)
class QueryResult:
    """单次查询结果。

    :param member_id: 成员标识。
    :param ready: 有效样本是否达到最低数量。
    :param phi: 当前 phi 分值；未就绪时为 ``None``。取值范围 ``[0, max_phi]``。
    :param valid_sample_count: 参与统计的有效间隔数（零有效间隔已被剔除）。
    :param mean_ns: 有效间隔总体均值；未就绪时为 ``None``。
    :param stddev_ns: 应用配置下限后的总体标准差；未就绪时为 ``None``。
    :param tail_probability: 正态分布上尾概率；未就绪时为 ``None``。
    :param current_raw_wait_ns: 自最后一次（有效）心跳到查询时刻的原始等待时长。
    :param current_deducted_ns: 当前等待时长中被扣掉的暂停部分。
    :param current_effective_wait_ns: 当前有效等待时长（原始等待 - 暂停扣除）。
    :param history_deducted_ns: 窗口内历史间隔累计被扣掉的暂停部分。
    :param total_deducted_ns: 历史扣除与当前等待扣除之和。
    :param bound_revision: 本次查询绑定的暂停修订号。
    """

    member_id: str
    ready: bool
    phi: float | None
    valid_sample_count: int
    mean_ns: float | None
    stddev_ns: float | None
    tail_probability: float | None
    current_raw_wait_ns: int
    current_deducted_ns: int
    current_effective_wait_ns: int
    history_deducted_ns: int
    total_deducted_ns: int
    bound_revision: int


class _Snapshot(NamedTuple):
    """暂停账本的不可变快照：互不交叠、已排序的半开区间并集。"""

    revision: int
    starts: tuple[int, ...]
    ends: tuple[int, ...]


class PauseLedger:
    """全局本地暂停账本：保存所有成员共享的暂停区间并集。

    补报（:meth:`report`）只操作本账本，不接触任何成员状态，因此调用方补报
    暂停的开销与成员数量无关。每次实际并入新区间都会令修订号 +1；区间完全
    被既有并集覆盖（无变化）时修订号保持不变。
    """

    def __init__(self) -> None:
        self._intervals: list[PauseInterval] = []
        self._revision = 0

    @property
    def revision(self) -> int:
        return self._revision

    def report(self, interval: PauseInterval) -> int:
        """补报一个暂停区间；交叠部分先取并集。返回报告后的修订号。"""
        if not isinstance(interval, PauseInterval):
            raise TypeError("interval 必须是 PauseInterval")
        merged = _merge_interval_lists(self._intervals, [interval])
        if merged != self._intervals:
            self._intervals = merged
            self._revision += 1
        return self._revision

    def snapshot(self) -> _Snapshot:
        return _Snapshot(
            self._revision,
            tuple(i.start_ns for i in self._intervals),
            tuple(i.end_ns for i in self._intervals),
        )

    def union_intervals(self) -> tuple[PauseInterval, ...]:
        """当前暂停并集（主要用于测试与诊断）。"""
        return tuple(self._intervals)


def _merge_interval_lists(
    a: list[PauseInterval], b: list[PauseInterval]
) -> list[PauseInterval]:
    """合并两个各自已排序且互不交叠的区间列表，返回排序后的并集。

    端点相接（``prev.end == cur.start``）的区间也合并为一个并集区间。
    """
    merged_sorted: list[PauseInterval] = []
    i = j = 0
    while i < len(a) or j < len(b):
        if j >= len(b) or (i < len(a) and a[i].start_ns <= b[j].start_ns):
            nxt = a[i]
            i += 1
        else:
            nxt = b[j]
            j += 1
        if not merged_sorted or nxt.start_ns > merged_sorted[-1].end_ns:
            merged_sorted.append(nxt)
        else:
            last = merged_sorted[-1]
            merged_sorted[-1] = PauseInterval(
                last.start_ns, max(last.end_ns, nxt.end_ns)
            )
    return merged_sorted


def _pause_overlap(
    start_ns: int,
    end_ns: int,
    starts: tuple[int, ...],
    ends: tuple[int, ...],
) -> int:
    """区间 ``[start_ns, end_ns)`` 与暂停并集的交叠总时长（纳秒）。

    利用暂停区间互不交叠且已排序的性质，用二分定位首个可能相交的区间。
    """
    if end_ns <= start_ns:
        return 0
    import bisect

    total = 0
    idx = bisect.bisect_right(ends, start_ns)
    n = len(starts)
    while idx < n and starts[idx] < end_ns:
        ov = min(end_ns, ends[idx]) - max(start_ns, starts[idx])
        if ov > 0:
            total += ov
        idx += 1
    return total


def _upper_tail_phi(
    effective_wait_ns: int,
    mean_ns: float,
    stddev_ns: float,
    max_phi: float,
) -> tuple[float, float]:
    """计算正态分布上尾概率与 phi。

    :returns: ``(tail_probability, phi)``，其中 ``0 <= phi <= max_phi``，
      任何浮点极端情况下都不会返回 NaN 或无穷。
    """
    std = max(float(stddev_ns), 1e-300)
    z = (effective_wait_ns - mean_ns) / std
    if not math.isfinite(z):
        # 防御：理论上配置下限已保证 std 为有限正数，走到这里按最可疑处理。
        return 0.0, float(max_phi)
    # p = P(X >= wait) = 0.5 * erfc(z / sqrt(2))
    p = 0.5 * math.erfc(z / math.sqrt(2.0))
    if not math.isfinite(p) or p <= 0.0:
        # erfc 下溢为 0：尾概率小于可表示范围，直接封顶。
        return 0.0, float(max_phi)
    if p > 1.0:  # 数值防御
        p = 1.0
    phi = -math.log10(p)
    if not math.isfinite(phi) or phi > max_phi:
        phi = float(max_phi)
    if phi < 0.0:
        phi = 0.0
    return p, phi


class _MemberState:
    __slots__ = (
        "generation",
        "last_seq",
        "last_heartbeat_ns",
        "raw_intervals",
        "applied_revision",
        "effective_intervals_ns",
        "history_deducted_ns",
    )

    def __init__(self, generation: int, first_heartbeat_ns: int, first_seq: int,
                 applied_revision: int = 0):
        self.generation: int = generation
        self.last_seq: int = first_seq
        self.last_heartbeat_ns: int = first_heartbeat_ns
        # 最近 window_size 条原始间隔（绝对时间区间），由检测器按配置裁剪。
        self.raw_intervals: Deque[tuple[int, int]] = deque()
        # 已应用到 applied_revision 的有效间隔时长，与 raw_intervals 一一对应。
        self.effective_intervals_ns: Deque[int] = deque()
        self.applied_revision: int = applied_revision
        self.history_deducted_ns: int = 0


class PhiFailureDetector:
    """成员心跳累积故障检测器。

    典型用法::

        detector = PhiFailureDetector(DetectorConfig(min_sample_count=3))
        detector.register("node-1", generation=1, now_ns=0, seq=0)
        detector.heartbeat("node-1", generation=1, now_ns=100, seq=1)
        detector.report_pause(PauseInterval(50, 80))
        result = detector.phi("node-1", now_ns=200)
    """

    def __init__(self, config: DetectorConfig | None = None) -> None:
        self.config = config or DetectorConfig()
        self._ledger = PauseLedger()
        self._members: dict[str, _MemberState] = {}

    # ------------------------------------------------------------------ #
    # 成员与心跳
    # ------------------------------------------------------------------ #
    def register(
        self, member_id: str, generation: int, now_ns: int, seq: int = 0
    ) -> HeartbeatResult:
        """注册新成员并记录其首个心跳基准。

        对已存在的成员调用等价于 :meth:`heartbeat`（新代次会清空旧样本）。
        """
        if member_id in self._members:
            return self.heartbeat(member_id, generation, now_ns, seq)
        if not isinstance(generation, int) or generation < 0:
            raise ValueError("generation 必须为非负整数")
        if not isinstance(now_ns, int) or now_ns < 0:
            raise ValueError("now_ns 必须为非负整数纳秒")
        if not isinstance(seq, int) or seq < 0:
            raise ValueError("seq 必须为非负整数")
        self._members[member_id] = _MemberState(
            generation, now_ns, seq, self._ledger.revision
        )
        return HeartbeatResult.FIRST

    def heartbeat(
        self, member_id: str, generation: int, now_ns: int, seq: int
    ) -> HeartbeatResult:
        """上报一次成员心跳。

        * 更大的代次视为成员重启：清空旧样本，以本次心跳为新基准；
        * 旧代次、同代次内旧序号或重复序号一律忽略，不刷新最后心跳；
        * 正常心跳把与上一次心跳之间的**原始**间隔追加进滑动窗口。
        """
        state = self._members.get(member_id)
        if state is None:
            raise KeyError(f"未知成员: {member_id!r}，请先 register")
        if not isinstance(generation, int) or not isinstance(seq, int):
            raise TypeError("generation 与 seq 必须为整数")
        if now_ns < 0:
            raise ValueError("now_ns 必须为非负整数纳秒")

        if generation < state.generation:
            return HeartbeatResult.STALE_GENERATION
        if generation > state.generation:
            # 成员重启：清空旧样本，从新代次重新累积。新状态直接对齐当前账本
            # 修订，避免重启前已存在的暂停被误记为“迟报”而漏算历史扣除。
            self._members[member_id] = _MemberState(
                generation, now_ns, seq, self._ledger.revision
            )
            return HeartbeatResult.FIRST

        # 同代次：序号必须严格递增，重复或回退均忽略，不刷新最后心跳。
        if seq <= state.last_seq:
            return HeartbeatResult.STALE_SEQUENCE

        # 可信单调时钟：now_ns 不应早于最后心跳；相等时刻会产生零长原始间隔，
        # 该间隔在暂停扣除后仍为零有效间隔，统计阶段会被剔除。
        raw_start = state.last_heartbeat_ns
        raw_end = now_ns
        state.raw_intervals.append((raw_start, raw_end))
        if len(state.raw_intervals) > self.config.window_size:
            state.raw_intervals.popleft()
            # 有效间隔与历史扣除同步裁剪，保持一一对应。
            state.effective_intervals_ns.popleft()
        # 新间隔先按已应用修订做即时扣除（通常 applied_revision 即最新修订）。
        snap = self._ledger.snapshot()
        deducted = _pause_overlap(
            raw_start, raw_end, snap.starts, snap.ends
        )
        eff = (raw_end - raw_start) - deducted
        state.effective_intervals_ns.append(max(eff, 0))
        state.history_deducted_ns += deducted
        state.applied_revision = snap.revision
        state.last_heartbeat_ns = now_ns
        state.last_seq = seq
        return HeartbeatResult.ACCEPTED

    # ------------------------------------------------------------------ #
    # 暂停补报（不扫描成员）
    # ------------------------------------------------------------------ #
    def report_pause(self, interval: PauseInterval) -> int:
        """补报一段所有成员共享的本地暂停区间，返回新的暂停修订号。

        本方法只更新全局暂停账本，不遍历任何成员；成员侧的重算推迟到其下次
        查询时懒执行（见 :meth:`phi`）。
        """
        return self._ledger.report(interval)

    @property
    def pause_revision(self) -> int:
        """暂停账本当前修订号。"""
        return self._ledger.revision

    def pause_union(self) -> tuple[PauseInterval, ...]:
        """当前暂停区间并集（诊断用）。"""
        return self._ledger.union_intervals()

    # ------------------------------------------------------------------ #
    # 查询
    # ------------------------------------------------------------------ #
    def phi(self, member_id: str, now_ns: int) -> QueryResult:
        """查询成员当前 phi 分值，绑定并返回一个暂停修订。

        查询时若成员落后于暂停账本修订，会把新增暂停增量重算到窗口中的全部
        历史间隔（重算受影响样本）以及当前等待时长上。
        """
        state = self._members.get(member_id)
        if state is None:
            raise KeyError(f"未知成员: {member_id!r}，请先 register")
        if not isinstance(now_ns, int) or now_ns < 0:
            raise ValueError("now_ns 必须为非负整数纳秒")

        # 单次查询绑定一个不可变快照；本次计算全部基于该快照，保证一致性。
        snap = self._ledger.snapshot()

        # 懒重算：仅当有迟报的暂停修订时才重算该成员的窗口，不涉及其他成员。
        if state.applied_revision != snap.revision:
            new_eff: Deque[int] = deque()
            history_deducted = 0
            for raw_start, raw_end in state.raw_intervals:
                deducted = _pause_overlap(
                    raw_start, raw_end, snap.starts, snap.ends
                )
                eff = (raw_end - raw_start) - deducted
                if eff < 0:
                    eff = 0
                new_eff.append(eff)
                history_deducted += deducted
            state.effective_intervals_ns = new_eff
            state.history_deducted_ns = history_deducted
            state.applied_revision = snap.revision

        # 当前等待时长（最后心跳 -> 查询时刻）同样扣除暂停部分。
        wait_start = state.last_heartbeat_ns
        wait_end = max(now_ns, wait_start)
        raw_wait = wait_end - wait_start
        current_deducted = _pause_overlap(
            wait_start, wait_end, snap.starts, snap.ends
        )
        effective_wait = raw_wait - current_deducted
        if effective_wait < 0:
            effective_wait = 0

        # 零有效间隔不参与统计。
        valid = [v for v in state.effective_intervals_ns if v > 0]
        valid_count = len(valid)
        total_deducted = state.history_deducted_ns + current_deducted

        if valid_count < self.config.min_sample_count:
            return QueryResult(
                member_id=member_id,
                ready=False,
                phi=None,
                valid_sample_count=valid_count,
                mean_ns=None,
                stddev_ns=None,
                tail_probability=None,
                current_raw_wait_ns=raw_wait,
                current_deducted_ns=current_deducted,
                current_effective_wait_ns=effective_wait,
                history_deducted_ns=state.history_deducted_ns,
                total_deducted_ns=total_deducted,
                bound_revision=snap.revision,
            )

        # 总体均值 / 总体标准差（除以 N，而非 N-1）。
        n = valid_count
        mean = math.fsum(valid) / n
        variance = math.fsum((v - mean) ** 2 for v in valid) / n
        stddev = max(math.sqrt(variance), self.config.min_stddev_ns)
        tail, phi_value = _upper_tail_phi(
            effective_wait, mean, stddev, self.config.max_phi
        )
        return QueryResult(
            member_id=member_id,
            ready=True,
            phi=phi_value,
            valid_sample_count=valid_count,
            mean_ns=mean,
            stddev_ns=stddev,
            tail_probability=tail,
            current_raw_wait_ns=raw_wait,
            current_deducted_ns=current_deducted,
            current_effective_wait_ns=effective_wait,
            history_deducted_ns=state.history_deducted_ns,
            total_deducted_ns=total_deducted,
            bound_revision=snap.revision,
        )
