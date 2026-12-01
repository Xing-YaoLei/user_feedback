"""命令行演示：``python3 -B -m compact_topic``。

用可控时钟走一遍“写入 → 新订阅快照 → 删除重建 → 慢订阅保留墓碑 →
离线重置”的完整流程，所有数据只在内存里。
"""

from __future__ import annotations

from . import FakeClock, Topic
from .models import RecordBatch, ResetNotification, SnapshotPage


def main() -> None:
    clock = FakeClock()
    topic = Topic(name="demo", clock=clock, offline_timeout=10.0)

    print("== 写入三条记录 ==")
    topic.append("a", 1)
    topic.append("b", 2)
    topic.append("a", 3)  # a 的最新值变为 3
    for record in topic.records():
        print(f"  seq={record.sequence} key={record.key} value={record.value}")

    print("\n== 慢订阅者先拿到当前完整视图（a=3, b=2），停在位置 3 ==")
    slow = topic.subscribe("slow")
    page = slow.poll()
    assert isinstance(page, SnapshotPage) and page.is_last
    print(f"  快照视图: {dict(page.items)}，接续位置: {page.follow_position}")

    print("\n== 删除 a 后立即重建 a（墓碑和重建各有序号）==")
    tombstone = topic.delete("a")
    rebuilt = topic.append("a", 99)
    print(f"  墓碑 seq={tombstone.sequence}，重建 seq={rebuilt.sequence}")

    print("\n== 压缩：慢订阅者还没确认删除，墓碑必须保留 ==")
    report = topic.compact()
    print(
        f"  保留下界={report.horizon}，移除 {report.removed} 条旧值，"
        f"保留墓碑数={len(topic.records()) - report.dropped_tombstones}"
    )
    for record in topic.records():
        kind = "墓碑" if record.tombstone else "记录"
        print(f"  seq={record.sequence} {kind} key={record.key} value={record.value}")
    assert any(r.tombstone and r.sequence == tombstone.sequence for r in topic.records())

    print("\n== 慢订阅者实时读到墓碑，得以清掉本地旧值，再读到重建值 ==")
    batch = slow.poll()
    assert isinstance(batch, RecordBatch)
    for record in batch.records:
        kind = "删除" if record.tombstone else "写入"
        print(f"  seq={record.sequence} {kind} key={record.key} value={record.value}")
    slow.ack(batch.next_position)

    print("\n== 慢订阅者确认后再次压缩，墓碑被回收，视图不变 ==")
    report = topic.compact()
    print(f"  本次回收墓碑 {report.dropped_tombstones} 条，当前视图: {topic.current_view()}")
    assert topic.current_view() == {"a": 99, "b": 2}

    print("\n== 新订阅者拿到的是当前位置的完整视图 ==")
    newbie = topic.subscribe("newbie")
    newbie_page = newbie.poll()
    assert isinstance(newbie_page, SnapshotPage) and newbie_page.is_last
    print(f"  快照视图: {dict(newbie_page.items)}")

    print("\n== 长期离线后再读取，收到重置通知（新完整视图+接续位置）==")
    clock.advance(11)
    result = newbie.poll()
    assert isinstance(result, ResetNotification)
    print(
        f"  原因={result.reason}，完整视图={result.view}，"
        f"接续位置={result.follow_position}"
    )
    newbie.ack(result.follow_position)

    print("\n演示完成。")


if __name__ == "__main__":
    main()
