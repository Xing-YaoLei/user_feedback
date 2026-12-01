"""压缩主题（log-compacted topic）模块。

快速上手::

    from compact_topic import Topic, FakeClock

    clock = FakeClock()
    topic = Topic(name="demo", clock=clock)
    topic.append("a", 1)
    topic.append("b", 2)
    topic.delete("a")

    # 新订阅者：先分页读完整快照，再接续实时日志
    sub = topic.subscribe("newbie")
    page = sub.poll()           # SnapshotPage，当前视图（只剩 b=2）
    batch = sub.poll()          # 快照读完后进入实时阶段
"""

from __future__ import annotations

from .clock import Clock, FakeClock, SystemClock
from .errors import (
    CompactTopicError,
    OffsetOutOfRangeError,
    PersistenceError,
    SubscriptionClosedError,
    UnknownSubscriptionError,
)
from .models import (
    CompactionReport,
    Record,
    RecordBatch,
    ResetNotification,
    Snapshot,
    SnapshotPage,
)
from .store import FileTopicStore, MemoryTopicStore, TopicStore
from .subscription import (
    PHASE_LIVE,
    PHASE_SNAPSHOT,
    REASON_MANUAL,
    REASON_OFFLINE,
    REASON_OFFSET_OUT_OF_RANGE,
    Subscription,
    SubscriptionState,
)
from .topic import DEFAULT_OFFLINE_TIMEOUT, Topic

__all__ = [
    # 主题
    "Topic",
    "DEFAULT_OFFLINE_TIMEOUT",
    # 时钟
    "Clock",
    "FakeClock",
    "SystemClock",
    # 存储
    "TopicStore",
    "MemoryTopicStore",
    "FileTopicStore",
    # 模型
    "Record",
    "Snapshot",
    "RecordBatch",
    "SnapshotPage",
    "ResetNotification",
    "CompactionReport",
    # 订阅
    "Subscription",
    "SubscriptionState",
    "PHASE_LIVE",
    "PHASE_SNAPSHOT",
    "REASON_MANUAL",
    "REASON_OFFLINE",
    "REASON_OFFSET_OUT_OF_RANGE",
    # 异常
    "CompactTopicError",
    "OffsetOutOfRangeError",
    "PersistenceError",
    "SubscriptionClosedError",
    "UnknownSubscriptionError",
]
