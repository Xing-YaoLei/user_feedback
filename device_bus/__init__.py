"""设备总线投递模块。

对外公开的核心入口：

- 消息模型：``StatusUpdate`` / ``ControlCommand`` / ``Message``
- 时钟：``Clock`` / ``VirtualClock`` / ``SystemClock``
- 投递出口：``Sink`` 协议 / ``RecordingSink``
- 总线：``DeliveryBus`` / ``Release``

典型用法见仓库根目录的 ``demo_usage.py`` 与 ``README.md``。
"""

from .clock import Clock, SystemClock, VirtualClock
from .bus import DeliveryBus, Release
from .messages import ControlCommand, Message, StatusUpdate
from .sink import RecordingSink, Sink

__all__ = [
    "Clock",
    "VirtualClock",
    "SystemClock",
    "Message",
    "StatusUpdate",
    "ControlCommand",
    "Sink",
    "RecordingSink",
    "DeliveryBus",
    "Release",
]
