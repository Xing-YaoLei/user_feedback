"""压缩主题。

主题维护一条带全局序号的日志：普通写入传播键的最新值，删除写入一条墓碑。
压缩时按“有效订阅的最慢进度”确定保留下界，只回收该下界之前被取代的旧值
和已无人需要的墓碑；下界之后的记录原样保留。
"""

from __future__ import annotations

import uuid
from typing import Any, List, Optional, Sequence

from .clock import Clock, SystemClock
from .errors import UnknownSubscriptionError
from .models import CompactionReport, Record, Snapshot
from .store import FileTopicStore, MemoryTopicStore, TopicStore
from .subscription import (
    PHASE_LIVE,
    PHASE_SNAPSHOT,
    Subscription,
    SubscriptionState,
)

DEFAULT_OFFLINE_TIMEOUT = 30.0


class Topic:
    """压缩主题。

    参数
    ----
    name:
        主题名，用于生成快照 ID，仅起标识作用。
    clock:
        时钟源，测试传 :class:`FakeClock`，生产用 :class:`SystemClock`。
    store:
        存储适配器，默认内存存储；文件持久化用 :class:`FileTopicStore`。
    offline_timeout:
        订阅超过这么久没有任何读取/确认即视为长期离线，下次实时读取
        会收到 :class:`ResetNotification`。
    """

    def __init__(
        self,
        name: str = "topic",
        clock: Optional[Clock] = None,
        store: Optional[TopicStore] = None,
        offline_timeout: float = DEFAULT_OFFLINE_TIMEOUT,
    ) -> None:
        if not name:
            raise ValueError("主题名不能为空")
        if offline_timeout <= 0:
            raise ValueError("离线超时必须为正数")
        self.name = name
        self._clock: Clock = clock if clock is not None else SystemClock()
        self._store: TopicStore = store if store is not None else MemoryTopicStore()
        self.offline_timeout = float(offline_timeout)

    # ---- 构造入口 ----
    @classmethod
    def open(
        cls,
        name: str = "topic",
        clock: Optional[Clock] = None,
        store: Optional[TopicStore] = None,
        offline_timeout: float = DEFAULT_OFFLINE_TIMEOUT,
    ) -> "Topic":
        """打开一个主题（当前与构造函数等价，为接口对称而提供）。"""
        return cls(name=name, clock=clock, store=store, offline_timeout=offline_timeout)

    @classmethod
    def open_directory(
        cls,
        directory: str,
        name: str = "topic",
        clock: Optional[Clock] = None,
        offline_timeout: float = DEFAULT_OFFLINE_TIMEOUT,
    ) -> "Topic":
        """打开目录型持久化主题，目录不存在会自动创建。"""
        return cls(
            name=name,
            clock=clock,
            store=FileTopicStore(directory),
            offline_timeout=offline_timeout,
        )

    # ---- 基础属性 ----
    @property
    def clock(self) -> Clock:
        return self._clock

    @property
    def store(self) -> TopicStore:
        return self._store

    @property
    def high_water(self) -> int:
        """已分配的最大序号；没有任何写入时为 0。"""
        return self._store.load_high_water()

    # ---- 写入 ----
    def _next_sequence(self) -> int:
        return self.high_water + 1

    def append(self, key: str, value: Any) -> Record:
        """写入一个键的新值，返回带序号的记录。"""
        record = Record(sequence=self._next_sequence(), key=key, value=value)
        self._store.append_record(record)
        self._store.save_high_water(record.sequence)
        return record

    def delete(self, key: str) -> Record:
        """写入一条删除墓碑。墓碑和普通写入一样有序号。"""
        record = Record(sequence=self._next_sequence(), key=key, tombstone=True)
        self._store.append_record(record)
        self._store.save_high_water(record.sequence)
        return record

    # ---- 视图与快照 ----
    def current_view(self) -> dict[str, Any]:
        """折叠当前保留日志，得到各键的最新有效值（墓碑表示已删除）。"""
        view: dict[str, Any] = {}
        for record in self._store.read_all_records():
            if record.tombstone:
                view.pop(record.key, None)
            else:
                view[record.key] = record.value
        return view

    def create_snapshot(self) -> Snapshot:
        """在当前高水位上固化一份不可变的完整键值视图并持久化。"""
        high_water = self.high_water
        items = tuple(sorted(self.current_view().items()))
        snapshot = Snapshot(
            snapshot_id=f"{self.name}-snap-{high_water}-{uuid.uuid4().hex[:12]}",
            high_water=high_water,
            items=items,
        )
        self._store.save_snapshot(snapshot)
        return snapshot

    # ---- 订阅管理 ----
    def subscribe(
        self,
        subscription_id: Optional[str] = None,
        page_size: int = 100,
    ) -> Subscription:
        """新建订阅。

        新订阅先拿到当前位置的完整视图（分页快照），读完后从快照高水位
        接续实时日志。``page_size`` 仅作为后续读取的默认页大小提示，
        实际页大小以每次 :meth:`Subscription.poll` 的参数为准。
        """
        del page_size  # 页大小由每次 poll 决定，这里只保留接口语义。
        snapshot = self.create_snapshot()
        sub_id = subscription_id or f"sub-{uuid.uuid4().hex[:12]}"
        if self._store.load_subscription(sub_id) is not None:
            raise ValueError(f"订阅 {sub_id} 已存在")
        state = SubscriptionState(
            subscription_id=sub_id,
            phase=PHASE_SNAPSHOT,
            position=0,
            snapshot_id=snapshot.snapshot_id,
            pages_delivered=0,
            last_seen=self._clock.now(),
        )
        self._store.save_subscription(state)
        return Subscription(self, state)

    def get_subscription(self, subscription_id: str) -> Subscription:
        """按 ID 取回订阅句柄（包括进程重启后从持久化状态恢复）。"""
        state = self._store.load_subscription(subscription_id)
        if state is None:
            raise UnknownSubscriptionError(f"订阅 {subscription_id} 不存在")
        return Subscription(self, state)

    def list_subscriptions(self, include_closed: bool = False) -> List[Subscription]:
        """列出已知订阅，默认排除已关闭的。"""
        states = self._store.list_subscriptions()
        if not include_closed:
            states = [state for state in states if not state.closed]
        return [Subscription(self, state) for state in states]

    def unsubscribe(self, subscription_id: str) -> None:
        """彻底删除订阅状态：它的进度不再约束历史保留。"""
        if self._store.load_subscription(subscription_id) is None:
            raise UnknownSubscriptionError(f"订阅 {subscription_id} 不存在")
        self._store.delete_subscription(subscription_id)

    def is_expired(self, last_seen: float) -> bool:
        """按可控时钟判断订阅是否长期离线。"""
        return self._clock.now() - last_seen > self.offline_timeout

    # ---- 供 Subscription 调用的内部方法 ----
    def _persist_subscription(self, state: SubscriptionState) -> None:
        self._store.save_subscription(state)

    def _require_snapshot(self, snapshot_id: str) -> Snapshot:
        snapshot = self._store.load_snapshot(snapshot_id)
        if snapshot is None:
            raise UnknownSubscriptionError(f"快照 {snapshot_id} 不存在")
        return snapshot

    # ---- 压缩与保留 ----
    def _active_subscriptions(self) -> List[SubscriptionState]:
        """有效订阅：未关闭且未长期离线。"""
        now = self._clock.now()
        active: List[SubscriptionState] = []
        for state in self._store.list_subscriptions():
            if state.closed:
                continue
            if now - state.last_seen > self.offline_timeout:
                continue
            active.append(state)
        return active

    def retention_horizon(self) -> int:
        """当前保留下界（含）。

        取所有有效订阅的最慢有效进度；没有有效订阅时，整个日志都可压缩，
        下界取当前高水位。任何序号大于下界的记录都必须原样保留。
        """
        active = self._active_subscriptions()
        if not active:
            return self.high_water
        positions = []
        for state in active:
            if state.phase == PHASE_SNAPSHOT and state.snapshot_id is not None:
                positions.append(self._require_snapshot(state.snapshot_id).high_water)
            else:
                positions.append(state.position)
        return min(positions)

    def compact(self) -> CompactionReport:
        """执行一次压缩，返回压缩报告。

        规则：

        * 序号 > 保留下界的记录一律原样保留（慢订阅者还要读）；
        * 下界以内，每个键只保留序号最大的一条；
        * 该最大条目是墓碑时，若没有任何有效订阅仍停留在删除之前的位置，
          墓碑可以回收；否则墓碑保留，让慢订阅者能清掉旧值。
        """
        records = self._store.read_all_records()
        before_count = len(records)
        horizon = self.retention_horizon()

        prefix = [r for r in records if r.sequence <= horizon]
        suffix = [r for r in records if r.sequence > horizon]

        # 每个键在下界以内的最后一条记录。
        latest_in_prefix: dict[str, Record] = {}
        for record in prefix:
            latest_in_prefix[record.key] = record

        # 仍停留在删除之前的有效订阅，需要墓碑来清理本地旧值。
        tombstone_needed: set[str] = set()
        for state in self._active_subscriptions():
            position = (
                self._require_snapshot(state.snapshot_id).high_water
                if state.phase == PHASE_SNAPSHOT and state.snapshot_id is not None
                else state.position
            )
            for key, record in latest_in_prefix.items():
                if record.tombstone and position < record.sequence:
                    tombstone_needed.add(key)

        kept_prefix: List[Record] = [
            record
            for record in latest_in_prefix.values()
            if not record.tombstone or record.key in tombstone_needed
        ]

        retained = sorted(kept_prefix + suffix, key=lambda r: r.sequence)
        kept_sequences = {r.sequence for r in retained}
        dropped = tuple(
            r.sequence for r in records if r.sequence not in kept_sequences
        )
        dropped_tombstones = sum(
            1 for r in records if r.sequence in set(dropped) and r.tombstone
        )

        self._store.replace_records(retained)
        return CompactionReport(
            before_count=before_count,
            after_count=len(retained),
            horizon=horizon,
            dropped_sequences=dropped,
            dropped_tombstones=dropped_tombstones,
        )

    # ---- 调试辅助 ----
    def records(self) -> Sequence[Record]:
        """返回当前保留的全部记录（按序号）。"""
        return self._store.read_all_records()
