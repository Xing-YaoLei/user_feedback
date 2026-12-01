"""订阅状态与读取逻辑。

一个订阅有两个阶段：

1. ``SNAPSHOT``：新订阅或重置后，先逐页读完一份完整快照视图；
2. ``LIVE``：从快照高水位（或订阅自己保存的位置）继续读实时记录。

订阅状态本身可序列化，文件型存储重新打开主题后，已有订阅可以继续读。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Optional, Union

from .errors import SubscriptionClosedError, UnknownSubscriptionError
from .models import RecordBatch, ResetNotification, Snapshot, SnapshotPage

# 阶段常量，也用于 JSON 序列化。
PHASE_SNAPSHOT = "snapshot"
PHASE_LIVE = "live"

# 重置原因。
REASON_OFFLINE = "offline_timeout"
REASON_OFFSET_OUT_OF_RANGE = "offset_out_of_range"
REASON_MANUAL = "manual_reset"

PollResult = Union[RecordBatch, SnapshotPage, ResetNotification]


@dataclass(slots=True)
class SubscriptionState:
    """可持久化的订阅状态。"""

    subscription_id: str
    phase: str = PHASE_SNAPSHOT
    position: int = 0
    snapshot_id: Optional[str] = None
    pages_delivered: int = 0
    last_seen: float = 0.0
    closed: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "subscription_id": self.subscription_id,
            "phase": self.phase,
            "position": self.position,
            "snapshot_id": self.snapshot_id,
            "pages_delivered": self.pages_delivered,
            "last_seen": self.last_seen,
            "closed": self.closed,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "SubscriptionState":
        return cls(
            subscription_id=str(data["subscription_id"]),
            phase=str(data.get("phase", PHASE_SNAPSHOT)),
            position=int(data.get("position", 0)),
            snapshot_id=data.get("snapshot_id"),
            pages_delivered=int(data.get("pages_delivered", 0)),
            last_seen=float(data.get("last_seen", 0.0)),
            closed=bool(data.get("closed", False)),
        )


class Subscription:
    """订阅句柄，所有读取与确认都通过它进行。"""

    def __init__(self, topic: Any, state: SubscriptionState) -> None:
        self._topic = topic
        self._state = state

    # ---- 基本属性 ----
    @property
    def id(self) -> str:
        return self._state.subscription_id

    @property
    def phase(self) -> str:
        return self._state.phase

    @property
    def position(self) -> int:
        """已确认的最后一条记录序号（0 表示还没确认过任何记录）。"""
        return self._state.position

    @property
    def is_closed(self) -> bool:
        return self._state.closed

    @property
    def last_seen(self) -> float:
        return self._state.last_seen

    @property
    def effective_position(self) -> int:
        """该订阅为日志保留提供的有效进度。

        快照阶段：它迟早要消费到快照高水位，按该高水位保留即可；
        实时阶段：按它实际确认到的位置保留。
        """
        if self._state.phase == PHASE_SNAPSHOT and self._state.snapshot_id is not None:
            snapshot = self._topic._require_snapshot(self._state.snapshot_id)
            return snapshot.high_water
        return self._state.position

    def _touch(self) -> None:
        self._state.last_seen = self._topic.clock.now()
        self._topic._persist_subscription(self._state)

    def _ensure_open(self) -> None:
        if self._state.closed:
            raise SubscriptionClosedError(f"订阅 {self.id} 已关闭")
        # 与存储层核对：句柄可能来自一个已被删除的订阅。
        if self._topic._store.load_subscription(self.id) is None:
            raise UnknownSubscriptionError(f"订阅 {self.id} 不存在")

    def _load_snapshot(self) -> Snapshot:
        if self._state.snapshot_id is None:  # pragma: no cover - 状态一致性保证
            raise UnknownSubscriptionError("订阅没有关联快照")
        return self._topic._require_snapshot(self._state.snapshot_id)

    # ---- 读取 ----
    def poll(self, max_records: int = 100) -> PollResult:
        """读取下一批数据。

        返回值可能是：

        * :class:`SnapshotPage`：还在快照阶段；
        * :class:`RecordBatch`：实时阶段的记录（可能为空批）；
        * :class:`ResetNotification`：长期离线或序号失效，要求重置。
        """
        self._ensure_open()
        if max_records <= 0:
            raise ValueError("max_records 必须为正整数")

        if self._state.phase == PHASE_SNAPSHOT:
            page = self._poll_snapshot_page(max_records)
            self._touch()
            return page

        # 实时阶段先检查是否必须重置。
        reset = self._maybe_reset()
        if reset is not None:
            self._touch()
            return reset

        records = self._topic._store.read_records(self._state.position)
        window = tuple(records[:max_records])
        next_position = window[-1].sequence if window else self._state.position
        self._touch()
        return RecordBatch(records=window, next_position=next_position)

    def _poll_snapshot_page(self, page_size: int) -> SnapshotPage:
        snapshot = self._load_snapshot()
        total = len(snapshot.items)
        start = self._state.pages_delivered * page_size
        page_items = snapshot.items[start : start + page_size]
        page_index = self._state.pages_delivered

        # 计算总页数（向上取整），空视图也是一页。
        total_pages = max(1, (total + page_size - 1) // page_size)

        self._state.pages_delivered += 1
        if start + page_size >= total:
            # 最后一页读完，进入实时阶段，位置钉在快照高水位。
            self._state.phase = PHASE_LIVE
            self._state.position = snapshot.high_water
            self._state.pages_delivered = 0
        self._topic._persist_subscription(self._state)
        return SnapshotPage(
            snapshot_id=snapshot.snapshot_id,
            page_index=page_index,
            total_pages=total_pages,
            items=tuple(page_items),
            follow_position=snapshot.high_water,
        )

    def _maybe_reset(self) -> Optional[ResetNotification]:
        # 1) 长期离线。
        if self._topic.is_expired(self._state.last_seen):
            return self._build_reset(REASON_OFFLINE)

        # 2) 保存的位置已经落在保留下来的日志之前。
        retained = self._topic._store.read_all_records()
        if retained:
            oldest = retained[0].sequence
            if self._state.position < oldest - 1:
                return self._build_reset(REASON_OFFSET_OUT_OF_RANGE)
        elif self._state.position > 0:
            # 日志被整体压缩清空（全是墓碑且无订阅需要保留），旧位置失效。
            return self._build_reset(REASON_OFFSET_OUT_OF_RANGE)
        return None

    def _build_reset(self, reason: str) -> ResetNotification:
        snapshot = self._topic.create_snapshot()
        self._state.phase = PHASE_LIVE
        self._state.position = snapshot.high_water
        self._state.snapshot_id = snapshot.snapshot_id
        self._state.pages_delivered = 0
        self._topic._persist_subscription(self._state)
        return ResetNotification(
            reason=reason,
            view=snapshot.view,
            follow_position=snapshot.high_water,
            snapshot_id=snapshot.snapshot_id,
        )

    # ---- 确认与生命周期 ----
    def ack(self, position: int) -> int:
        """确认已处理到 ``position``，返回确认后的位置。

        位置只能向前；快照阶段不允许确认记录序号（先读完快照）。
        """
        self._ensure_open()
        if position < 0:
            raise ValueError("确认位置不能为负")
        if position < self._state.position:
            raise ValueError(
                f"确认位置不能倒退：当前 {self._state.position}，收到 {position}"
            )
        if self._state.phase == PHASE_SNAPSHOT:
            raise ValueError("快照未读完，不能确认实时位置")
        self._state.position = position
        self._touch()
        return self._state.position

    def reset(self) -> ResetNotification:
        """显式要求重置：返回一份新的完整视图和接续位置。"""
        self._ensure_open()
        notification = self._build_reset(REASON_MANUAL)
        self._touch()
        return notification

    def close(self) -> None:
        """关闭订阅，释放它对历史保留的约束。"""
        self._state.closed = True
        self._topic._persist_subscription(self._state)
