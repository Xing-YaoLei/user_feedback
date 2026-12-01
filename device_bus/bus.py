"""带状态合并与控制屏障的设备消息投递总线。

语义约定（与题面一一对应）：

1. 同一设备连续上报的状态可以合并：每个"状态段"的等待上限从**首个待发
   状态**登记时开始计算，窗口内后来的状态只替换载荷，不延长截止时间。
2. 控制指令是屏障：它先促使同设备已积攒的状态立即到期出队，然后指令本身
   按原顺序排在状态之后发送。
3. 若订阅背压导致屏障前的那一段还没真正发出，指令之后到达的状态会另起
   一个新的状态段单独累积，不会跨指令合并。
4. 每台设备各自维护自己的队列与窗口时点，互不推迟；全局释放顺序按
   （到期时刻, 全局入队序号）确定，调用方借助给定时钟即可复核每次释放的
   内容和顺序。
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from typing import Optional

from .clock import Clock, VirtualClock
from .messages import ControlCommand, Message, StatusUpdate
from .sink import Sink


@dataclass(frozen=True)
class Release:
    """一次实际释放的完整记录，供调用方核对内容、时刻与顺序。"""

    at: float
    """释放发生时的时钟读数。"""

    device_id: str
    """消息所属设备。"""

    kind: str
    """``"status"`` 或 ``"command"``。"""

    message: Message
    """真正发出的消息（状态为合并后的最后一个值）。"""

    first_seq: int
    """本段首条消息的全局入队序号（指令段即指令自身序号）。"""

    seq: int
    """实际发出消息的全局入队序号。"""


class _StatusGroup:
    """设备队列中的可合并状态段。

    一段对应一个合并窗口：``due_at`` 在首个状态进入时确定，之后只允许
    :meth:`replace` 替换载荷，截止时间不再变化。
    """

    __slots__ = ("first_seq", "latest", "due_at")

    def __init__(self, first: StatusUpdate, due_at: float) -> None:
        self.first_seq: int = first.seq
        self.latest: StatusUpdate = first
        self.due_at: float = due_at

    def replace(self, update: StatusUpdate) -> None:
        self.latest = update

    @property
    def seq(self) -> int:
        return self.latest.seq


class _CommandBarrier:
    """设备队列中的控制指令屏障，不可合并、永远单独成段。"""

    __slots__ = ("command", "due_at")

    def __init__(self, command: ControlCommand, due_at: float) -> None:
        self.command: ControlCommand = command
        self.due_at: float = due_at

    @property
    def first_seq(self) -> int:
        return self.command.seq

    @property
    def seq(self) -> int:
        return self.command.seq


class DeliveryBus:
    """设备总线投递器。

    :param sink: 订阅者出口，``deliver`` 返回 ``False`` 即视为背压。
    :param clock: 给定时钟。测试传入 :class:`VirtualClock` 即可让时间完全
        可控；缺省时自动创建一个从 0 开始的虚拟时钟。
    :param coalesce_window: 每台设备状态段的等待上限（时钟单位），从首个
        待发状态登记时起算，必须为非负数。
    """

    def __init__(
        self,
        sink: Sink,
        clock: Optional[Clock] = None,
        coalesce_window: float = 1.0,
    ) -> None:
        if coalesce_window < 0:
            raise ValueError("coalesce_window 必须为非负数")
        self._sink = sink
        self._clock: Clock = clock if clock is not None else VirtualClock()
        self._window = float(coalesce_window)
        # device_id -> 由 _StatusGroup / _CommandBarrier 组成的 FIFO
        self._queues: dict[str, deque] = {}
        self._next_seq = 0
        self._release_log: list[Release] = []

    # ------------------------------------------------------------------ 属性
    @property
    def clock(self) -> Clock:
        return self._clock

    @property
    def coalesce_window(self) -> float:
        return self._window

    @property
    def release_log(self) -> list[Release]:
        """按实际发出顺序保存的全部释放记录。"""
        return self._release_log

    # ------------------------------------------------------------------ 入队
    def publish(self, message: Message, coalesce: bool = True) -> Message:
        """把一条消息投递到总线。

        :param message: ``StatusUpdate`` 或 ``ControlCommand``。消息上的
            ``seq`` 字段会被总线覆盖为新分配的全局入队序号。
        :param coalesce: 仅对状态生效。为 ``False`` 时该状态不参与合并，
            单独成段并独立计时（对应"订阅者关闭合并"的情形）。
        :returns: 登记了全局序号的同值消息。
        """

        seq = self._next_seq
        self._next_seq += 1
        # dataclass(frozen=True) 使用 object.__setattr__ 赋序号
        object.__setattr__(message, "seq", seq)
        now = self._clock.now()

        if isinstance(message, StatusUpdate):
            self._publish_status(message, now, coalesce)
        elif isinstance(message, ControlCommand):
            self._publish_command(message, now)
        else:
            raise TypeError(
                f"不支持的消息类型: {type(message).__name__}"
            )
        return message

    def _publish_status(
        self, update: StatusUpdate, now: float, coalesce: bool
    ) -> None:
        queue = self._queues.setdefault(update.device_id, deque())
        tail = queue[-1] if queue else None
        # 只有"队尾恰好是同设备的可合并状态段"时才能替换值；
        # 指令屏障之后、背压期间的指令之后，都会落到新的状态段。
        if coalesce and isinstance(tail, _StatusGroup):
            tail.replace(update)
            return
        queue.append(_StatusGroup(update, now + self._window))

    def _publish_command(self, command: ControlCommand, now: float) -> None:
        queue = self._queues.setdefault(command.device_id, deque())
        tail = queue[-1] if queue else None
        # 先促使本设备已积攒的状态立即到期出队：只影响紧贴指令的那一段
        # 状态，指令本身随后按原顺序入队。
        if isinstance(tail, _StatusGroup):
            tail.due_at = now
        queue.append(_CommandBarrier(command, now))

    # ------------------------------------------------------------------ 释放
    def pump(self) -> list[Release]:
        """释放所有已到期的队头段，返回本次真正发出的释放记录。

        每台设备只看自己的队头：设备 A 因背压卡住时，其队头原样保留，
        但**不会阻塞**设备 B 的到期段释放，各设备按自己的时点推进。全局
        每次都取所有设备队头中（到期时刻, 首条消息序号）最小的一段尝试
        投递，因此释放顺序是确定的全局总序，调用方可借助给定时钟逐次核对。
        被拒绝的设备在本轮跳过并保留队头，下一次 :meth:`pump` 再重试；若
        所有到期队头都处于背压，则停止。
        """

        emitted: list[Release] = []
        blocked: set[str] = set()
        now = self._clock.now()
        while True:
            best: Optional[tuple] = None
            for device_id, queue in self._queues.items():
                if not queue or device_id in blocked:
                    continue
                head = queue[0]
                if head.due_at > now:
                    continue
                key = (head.due_at, head.first_seq)
                if best is None or key < best[0]:
                    best = (key, device_id, head)
            if best is None:
                break

            _, device_id, head = best
            release = self._emit(device_id, head, now)
            if release is None:
                # 该设备背压：队头保留，本轮跳过它，继续尝试其他设备。
                blocked.add(device_id)
                continue
            emitted.append(release)
        return emitted

    def _emit(self, device_id: str, segment, now: float) -> Optional[Release]:
        if isinstance(segment, _StatusGroup):
            message = segment.latest
            kind = "status"
            first_seq = segment.first_seq
        else:
            message = segment.command
            kind = "command"
            first_seq = segment.first_seq

        if not self._sink.deliver(message):
            return None

        queue = self._queues[device_id]
        queue.popleft()
        if not queue:
            # 没有积压的设备不再保留空队列，便于观察仍在等待的设备集合。
            del self._queues[device_id]

        record = Release(
            at=now,
            device_id=device_id,
            kind=kind,
            message=message,
            first_seq=first_seq,
            seq=message.seq,
        )
        self._release_log.append(record)
        return record

    def advance(self, seconds: float) -> list[Release]:
        """推进给定时钟，并在新的时钟读数上执行一次 :meth:`pump`。"""

        if isinstance(self._clock, VirtualClock):
            self._clock.advance(seconds)
        else:
            # 兜底：真实时钟无法快进，调用方应直接调用 pump。
            if seconds != 0:
                raise TypeError("当前时钟不是 VirtualClock，无法显式推进时间")
        return self.pump()

    # ------------------------------------------------------------------ 观察
    def pending_devices(self) -> tuple[str, ...]:
        """仍有积压消息的设备（按设备号字典序，仅供观察与断言）。"""
        return tuple(sorted(self._queues.keys()))

    def pending_count(self, device_id: str) -> int:
        """指定设备尚未真正发出的段数（状态段/指令段各计一段）。"""
        queue = self._queues.get(device_id)
        return len(queue) if queue is not None else 0

    def head_due_at(self, device_id: str) -> Optional[float]:
        """指定设备队头段的到期时刻；无积压时返回 ``None``。"""
        queue = self._queues.get(device_id)
        if not queue:
            return None
        return queue[0].due_at
