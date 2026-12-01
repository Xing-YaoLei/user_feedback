"""订阅者出口（Sink）。

总线不关心消息最终发往何处，只依赖 :class:`Sink` 协议：``deliver`` 返回
``True`` 表示本段消息已真正发出、可以从队列移除；返回 ``False`` 表示订阅
背压，消息原样保留在队头，等待下一次 :meth:`DeliveryBus.pump` 重试。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

from .messages import Message


@runtime_checkable
class Sink(Protocol):
    """订阅者需要实现的投递出口协议。"""

    def deliver(self, message: Message) -> bool:
        """尝试投递一条已释放的消息。

        :returns: ``True`` 已接收并真正发出；``False`` 订阅背压，总线应
            保留该消息并在稍后重试。
        """
        ...


@dataclass
class RecordingSink:
    """记录每次投递内容的测试用出口。

    - :attr:`released` 按实际发出顺序保存全部消息；
    - :attr:`backpressured` 打开后 ``deliver`` 一律返回 ``False``，用于
      稳定复现订阅背压场景；
    - 也可以通过 :attr:`reject_predicate` 按消息内容选择性拒绝。
    """

    backpressured: bool = False
    reject_predicate: object = None
    released: list[Message] = field(default_factory=list)

    def deliver(self, message: Message) -> bool:
        if self.backpressured:
            return False
        if self.reject_predicate is not None and self.reject_predicate(message):
            return False
        self.released.append(message)
        return True

    def reset(self) -> None:
        """清空已记录的投递（不改变背压开关）。"""
        self.released.clear()
