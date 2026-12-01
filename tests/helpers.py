"""测试辅助函数。"""

from __future__ import annotations

from typing import List, Tuple

from compact_topic import SnapshotPage, Subscription
from compact_topic.models import SnapshotPage as Page


def drain_snapshot(subscription: Subscription, page_size: int = 2) -> Tuple[dict, int, List[Page]]:
    """把订阅的快照阶段全部读完，返回 (合并视图, 接续位置, 所有页)。"""
    pages: List[SnapshotPage] = []
    merged: dict = {}
    while True:
        result = subscription.poll(max_records=page_size)
        assert isinstance(result, SnapshotPage), f"期望快照页，实际是 {type(result).__name__}"
        pages.append(result)
        merged.update(dict(result.items))
        if result.is_last:
            return merged, result.follow_position, pages
