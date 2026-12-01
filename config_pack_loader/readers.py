"""旧版本读者租约注册表（适配器）。

配置客户端在改版期间仍有旧版本读者在读取字典块。每个读者持有一张
租约，列出它正在使用的块；只要租约未释放（或未到可控时钟的截止
时间），这些块就处于 pinned 状态，规划器不会把它们放进可立即执行的
逐出顺序。

注册表本身不做并发同步——它是题面要求的“可控数据/适配器”，测试与
单线程客户端可以确定性地 acquire / release / 推进时钟。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

from .clock import Clock, SystemClock
from .model import BlockHold


@dataclass(frozen=True, slots=True)
class ReaderLease:
    """一个读者对某个配置版本及其字典块的持有凭证。"""

    reader_id: str
    version_id: str
    block_ids: tuple[str, ...]
    acquired_at: float
    #: 可选的绝对截止时间（Clock 时间轴）；到达后租约视为到期。
    release_at: float | None = None


class ReaderRegistry:
    """维护当前活动的读者租约，并能产出规划器需要的 :class:`BlockHold` 快照。"""

    def __init__(self, clock: Clock | None = None) -> None:
        self._clock: Clock = clock or SystemClock()
        self._leases: dict[str, ReaderLease] = {}

    @property
    def clock(self) -> Clock:
        return self._clock

    def acquire(
        self,
        reader_id: str,
        version_id: str,
        block_ids: Sequence[str] = (),
        *,
        ttl: float | None = None,
        release_at: float | None = None,
    ) -> ReaderLease:
        """为读者 ``reader_id`` 取得一张租约。

        - 同一读者同时只能有一张活动租约（先 release 再 acquire）；
        - ``ttl`` 是相对当前时钟的存活秒数；``release_at`` 是绝对截止时间；
          二者都不给则租约一直有效，直到显式 :meth:`release`。
        """
        if not reader_id:
            raise ValueError("reader_id 不能为空")
        if reader_id in self._leases:
            raise ValueError(
                f"读者 {reader_id!r} 已有活动租约，请先 release 再 acquire"
            )
        now = self._clock.now()
        if release_at is None and ttl is not None:
            if ttl < 0:
                raise ValueError("ttl 不能为负")
            release_at = now + ttl
        lease = ReaderLease(
            reader_id=reader_id,
            version_id=version_id,
            block_ids=tuple(dict.fromkeys(block_ids)),
            acquired_at=now,
            release_at=release_at,
        )
        self._leases[reader_id] = lease
        return lease

    def release(self, reader_id: str) -> ReaderLease | None:
        """显式释放读者租约；返回被释放的租约，不存在时返回 ``None``。"""
        return self._leases.pop(reader_id, None)

    def expire_due(self, now: float | None = None) -> list[str]:
        """回收所有已到截止时间的租约，返回被回收的 reader_id 列表。"""
        current = self._clock.now() if now is None else now
        due = [
            rid
            for rid, lease in self._leases.items()
            if lease.release_at is not None and lease.release_at <= current
        ]
        for rid in due:
            self._leases.pop(rid, None)
        return due

    def active_readers(self) -> tuple[str, ...]:
        """当前活动读者 id（会先回收到期租约），按 id 排序。"""
        self.expire_due()
        return tuple(sorted(self._leases))

    def get(self, reader_id: str) -> ReaderLease | None:
        return self._leases.get(reader_id)

    def snapshot_holds(self, *, reap: bool = True) -> tuple[BlockHold, ...]:
        """产出当前所有活动引用（每个 读者×块 一条 :class:`BlockHold`）。

        ``reap=True`` 时先按可控时钟回收到期租约，因此测试中推进
        :class:`~config_pack_loader.clock.FakeClock` 后再次规划，
        到期读者的持有会自动消失。
        """
        if reap:
            self.expire_due()
        holds: list[BlockHold] = []
        for lease in self._leases.values():
            for block_id in lease.block_ids:
                holds.append(
                    BlockHold(
                        block_id=block_id,
                        reader_id=lease.reader_id,
                        version_id=lease.version_id,
                    )
                )
        holds.sort(key=lambda h: (h.reader_id, h.block_id, h.version_id or ""))
        return tuple(holds)
