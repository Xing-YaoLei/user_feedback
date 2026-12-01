"""压缩主题的核心数据模型。

序号（sequence）说明：

* 每条写入（含删除墓碑）都拿到严格递增的全局序号，从 1 开始；
* 高水位 ``high_water`` 是日志中最后一条记录的序号，空日志为 0；
* 订阅的“位置”是它已确认的最后一条记录的序号，0 表示一条都没读过。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Tuple


@dataclass(frozen=True, slots=True)
class Record:
    """日志记录。

    ``value is None`` 且 ``tombstone is True`` 表示删除墓碑；
    普通写入的 value 也允许是 None，因此必须用 ``tombstone`` 区分。
    """

    sequence: int
    key: str
    value: Any = None
    tombstone: bool = False

    def __post_init__(self) -> None:
        if self.sequence <= 0:
            raise ValueError("记录序号必须为正整数")
        if not isinstance(self.key, str) or not self.key:
            raise ValueError("键必须是非空字符串")
        if self.tombstone and self.value is not None:
            raise ValueError("墓碑记录不能携带值")


@dataclass(frozen=True, slots=True)
class Snapshot:
    """某个高水位上的不可变键值视图。

    快照在创建那一刻把键值对固化下来（按键排序），之后日志怎么压缩、
    墓碑怎么被清理，都不会影响正在翻页读取这份快照的订阅者。
    """

    snapshot_id: str
    high_water: int
    items: Tuple[Tuple[str, Any], ...]

    def __post_init__(self) -> None:
        if self.high_water < 0:
            raise ValueError("高水位不能为负")
        keys = [k for k, _ in self.items]
        if keys != sorted(keys) or len(keys) != len(set(keys)):
            raise ValueError("快照条目必须按键去重并排序")

    @property
    def view(self) -> dict[str, Any]:
        """把快照还原成普通字典。"""
        return dict(self.items)


@dataclass(frozen=True, slots=True)
class RecordBatch:
    """一次实时读取拿到的一批记录。"""

    records: Tuple[Record, ...]
    next_position: int

    @property
    def is_empty(self) -> bool:
        return not self.records


@dataclass(frozen=True, slots=True)
class SnapshotPage:
    """快照的一页。

    读完最后一页后，:meth:`Snapshot.is_last` 为真，此时
    :attr:`follow_position` 就是接续实时日志的位置（= 快照高水位）。
    """

    snapshot_id: str
    page_index: int
    total_pages: int
    items: Tuple[Tuple[str, Any], ...]
    follow_position: int

    @property
    def is_last(self) -> bool:
        return self.page_index + 1 == self.total_pages


@dataclass(frozen=True, slots=True)
class ResetNotification:
    """订阅被要求重置时返回的对象。

    携带一份全新的完整视图（一次性给全，不分页）以及它的接续位置，
    调用方处理完该视图后确认，订阅即从该位置继续读实时日志。
    """

    reason: str
    view: dict[str, Any]
    follow_position: int
    snapshot_id: str


@dataclass(frozen=True, slots=True)
class CompactionReport:
    """一次压缩的结果摘要，方便测试与观测。"""

    before_count: int
    after_count: int
    horizon: int
    dropped_sequences: Tuple[int, ...] = field(default_factory=tuple)
    dropped_tombstones: int = 0

    @property
    def removed(self) -> int:
        return self.before_count - self.after_count
