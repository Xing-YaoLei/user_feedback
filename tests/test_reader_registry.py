"""ReaderRegistry 与可控 FakeClock 的单元测试。"""

import sys
import unittest
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE))
sys.path.insert(0, str(_HERE.parent))

from config_pack_loader import FakeClock, ReaderRegistry  # noqa: E402


class ReaderRegistryTests(unittest.TestCase):
    def test_acquire_release_lifecycle(self) -> None:
        clock = FakeClock(0.0)
        registry = ReaderRegistry(clock)
        lease = registry.acquire("r1", "config-v1", ("blk-a", "blk-b"))
        self.assertEqual(lease.reader_id, "r1")
        self.assertEqual(lease.acquired_at, 0.0)
        self.assertIsNone(lease.release_at)
        self.assertEqual(registry.active_readers(), ("r1",))

        holds = registry.snapshot_holds()
        self.assertEqual(
            {(h.reader_id, h.block_id, h.version_id) for h in holds},
            {("r1", "blk-a", "config-v1"), ("r1", "blk-b", "config-v1")},
        )

        released = registry.release("r1")
        self.assertIsNotNone(released)
        self.assertEqual(registry.snapshot_holds(), ())
        self.assertIsNone(registry.release("missing"))

    def test_duplicate_acquire_rejected(self) -> None:
        registry = ReaderRegistry(FakeClock())
        registry.acquire("r1", "v1", ("a",))
        with self.assertRaises(ValueError):
            registry.acquire("r1", "v1", ("b",))

    def test_ttl_expiry_driven_by_fake_clock(self) -> None:
        clock = FakeClock(start=500.0)
        registry = ReaderRegistry(clock)
        registry.acquire("r1", "v1", ("a",), ttl=10)  # 截止 510

        self.assertEqual(registry.expire_due(), [])
        clock.advance(9)  # 509：仍在 TTL 内
        self.assertEqual(len(registry.snapshot_holds()), 1)

        clock.advance(1)  # 510，到达截止时间（<= 判定）
        self.assertEqual(registry.expire_due(), ["r1"])
        self.assertEqual(registry.snapshot_holds(), ())

    def test_explicit_release_at_absolute_time(self) -> None:
        clock = FakeClock(start=0.0)
        registry = ReaderRegistry(clock)
        registry.acquire("r1", "v1", ("a",), release_at=7.5)
        clock.advance(7.4)
        self.assertEqual(len(registry.snapshot_holds()), 1)
        clock.advance(0.1)
        self.assertEqual(registry.snapshot_holds(), ())

    def test_hold_snapshot_sorted_and_deduped_blocks(self) -> None:
        registry = ReaderRegistry(FakeClock())
        registry.acquire("r2", "v1", ("b", "a", "a"))
        registry.acquire("r1", "v1", ("a",))
        holds = registry.snapshot_holds()
        # 同一租约内重复块去重；整体按 reader_id、block_id 排序。
        self.assertEqual(
            [(h.reader_id, h.block_id) for h in holds],
            [("r1", "a"), ("r2", "a"), ("r2", "b")],
        )

    def test_fake_clock_cannot_go_backwards(self) -> None:
        clock = FakeClock(10.0)
        with self.assertRaises(ValueError):
            clock.advance(-1)
        self.assertEqual(clock.set(3.0), 3.0)
        self.assertEqual(clock.now(), 3.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
