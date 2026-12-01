"""总线上的消息模型。

总线只区分两类消息：

- ``StatusUpdate``：设备上报的状态，同一设备、同一段等待窗口内的连续状态
  可以被合并（后来的状态只替换值）。
- ``ControlCommand``：发往设备的控制指令，属于屏障消息，永远不会被合并；
  它会促使同设备在它之前积攒的状态先出队，然后按原顺序发送指令本身。
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Message:
    """所有总线消息的基类。

    :param device_id: 消息所属设备的标识。
    :param seq: 全局入队序号，由总线在接收消息时统一分配，用于同刻消息的
        确定性排序，保证调用方可以复核每次释放的顺序。
    """

    device_id: str
    seq: int = -1

    @property
    def is_control(self) -> bool:
        """是否为控制指令（屏障消息）。"""
        return False


@dataclass(frozen=True)
class StatusUpdate(Message):
    """设备上报的状态消息。

    :param value: 状态载荷。合并时后到的状态只会替换该字段，窗口的截止时间
        保持为首个待发状态登记的时间。
    """

    value: object = None

    @property
    def is_control(self) -> bool:
        return False


@dataclass(frozen=True)
class ControlCommand(Message):
    """发往设备的控制指令。

    :param command: 指令载荷。指令不参与合并，且会迫使同设备前置的待发状态
        先一步释放。
    """

    command: object = None

    @property
    def is_control(self) -> bool:
        return True
