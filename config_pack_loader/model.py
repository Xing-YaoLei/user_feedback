"""资源包规划的领域数据结构。

所有结构都是可直接构造、可断言的普通 dataclass / 枚举，不依赖任何
外部框架；测试和调用方既可以消费 :class:`UpgradePlan`，也可以直接
按字段核对顺序与峰值。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Collection, Mapping

from .identity import DictBlock


class PlanStatus(str, Enum):
    """规划结果状态。"""

    #: 空间与引用约束满足，:attr:`UpgradePlan.operations` 是可执行顺序。
    READY = "ready"
    #: 空间不足或关键块仍被读者持有；不产生执行操作，当前版本保持不变。
    BLOCKED = "blocked"


class OpKind(str, Enum):
    """计划中的单步操作类型。"""

    EVICT = "evict"      # 把一个不再需要（且无人持有）的块移出装载空间
    LOAD = "load"        # 把一个目标所需但尚未加载的块装入
    SWITCH = "switch"    # 把启用版本切到目标版本（门禁：目标块全部就绪）


@dataclass(frozen=True, slots=True)
class ConfigVersion:
    """一个配置版本：按顺序引用若干内容身份字典块。

    ``block_ids`` 允许重复声明，规划时按首次出现去重；声明顺序用于
    决定加载顺序（确定性、可复现）。
    """

    version_id: str
    block_ids: tuple[str, ...]

    def __post_init__(self) -> None:
        if not self.version_id:
            raise ValueError("version_id 不能为空")
        if not isinstance(self.block_ids, tuple):
            raise TypeError("block_ids 必须是 tuple[str, ...]")

    def references(self) -> tuple[str, ...]:
        """去重后的引用顺序（保留首次出现顺序）。"""
        return tuple(dict.fromkeys(self.block_ids))


@dataclass(frozen=True, slots=True)
class BlockHold:
    """一条读者对驻留块的活动引用（“待释放的引用”的最小单位）。

    Attributes:
        block_id: 被持有的块身份。
        reader_id: 持有该块的旧版本读者标识。
        version_id: 该读者正在读取的配置版本（通常是启用中的旧版本）。
    """

    block_id: str
    reader_id: str
    version_id: str | None = None


@dataclass(frozen=True, slots=True)
class Operation:
    """一条可执行操作及其执行后的容量快照（由规划器模拟生成）。"""

    seq: int
    kind: OpKind
    block_id: str | None
    #: 该块的计费大小（switch 为 0）。
    size: int
    #: 执行前驻留总量。
    usage_before: int
    #: 执行后驻留总量。
    usage_after: int
    #: 到本步为止（含初始状态）出现过的峰值占用。
    peak_after: int

    @property
    def is_switch(self) -> bool:
        return self.kind is OpKind.SWITCH


@dataclass(frozen=True, slots=True)
class PendingRelease:
    """空间不足时，一条需要调用方释放的读者引用。

    释放 ``reader_id`` 对 ``block_id`` 的持有后，该块才允许被逐出，
    从而回收 :attr:`reclaimable_size` 的装载空间。
    """

    block_id: str
    block_size: int
    reader_id: str
    version_id: str | None
    reclaimable_size: int
    reason: str


@dataclass(slots=True)
class UpgradeRequest:
    """一次改版规划的完整输入。

    对应题面要求的输入：块大小（在 ``blocks`` 中）、启用版本
    （``active_version``）、目标版本（``target_version``）、已经加载的块
    （``loaded_blocks``）、装载上限（``capacity``）；``holds`` 是旧版本
    读者当前仍持有的块引用（题面“仍被旧版本读者持有的块要等释放才可
    移出”的输入侧），默认为空。
    """

    blocks: Mapping[str, DictBlock]
    versions: Mapping[str, ConfigVersion]
    active_version: str
    target_version: str
    loaded_blocks: Collection[str]
    capacity: int
    holds: Collection[BlockHold] = field(default_factory=tuple)

    def __post_init__(self) -> None:
        if isinstance(self.capacity, bool) or not isinstance(self.capacity, int):
            raise TypeError("capacity 必须是整数")
        if self.capacity < 0:
            raise ValueError(f"capacity 不能为负: {self.capacity}")


@dataclass(slots=True)
class UpgradePlan:
    """规划结果：READY 时携带可执行顺序与峰值；BLOCKED 时携带待释放引用。"""

    status: PlanStatus
    active_version: str
    target_version: str
    capacity: int
    #: 去重后的目标版本块引用（切换门禁以此为准）。
    target_block_ids: tuple[str, ...]
    #: 新旧版本共同引用的块（物理上只计一次）。
    shared_block_ids: tuple[str, ...]
    #: 共享块的合计大小（只计一次）。
    shared_size: int
    #: 目标需要但当前未加载、计划执行 LOAD 的块。
    load_block_ids: tuple[str, ...]
    #: 计划执行 EVICT 的块（按操作顺序）。
    evict_block_ids: tuple[str, ...]
    operations: tuple[Operation, ...]
    initial_usage: int
    peak_usage: int
    #: READY 时为执行完所有操作后的驻留总量；BLOCKED 时为 None。
    final_usage: int | None
    #: 为满足容量而需要回收的空间 R = max(0, 初始占用 + 待加载大小 - 上限)。
    required_reclaim: int
    #: 当前（无持有阻碍时）可立即逐出的候选块合计大小。
    immediately_reclaimable: int
    #: 即使逐出全部无持有候选后仍缺的空间。
    shortfall: int
    pending_releases: tuple[PendingRelease, ...]
    reason: str
    #: 目标版本工作集的合计大小（共享块只计一次）。
    target_required_size: int = 0
    #: 目标版本是否就是当前启用版本（无需任何搬迁）。
    already_current: bool = False

    @property
    def ok(self) -> bool:
        """是否得到了可执行的升级顺序。"""
        return self.status is PlanStatus.READY

    @property
    def blocked(self) -> bool:
        return self.status is PlanStatus.BLOCKED

    def operation_kinds(self) -> tuple[OpKind, ...]:
        return tuple(op.kind for op in self.operations)
