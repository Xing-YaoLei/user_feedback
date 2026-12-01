"""可替换的投递接口。

调度器只依赖 :class:`DeliveryAdapter` 协议：给定一次
:class:`DeliveryAttempt`（信封、同一份正文、本轮批内收件人、轮次号、
派发时点），返回 :class:`~mailrelay.DeliveryResult`（逐人回执），
或抛出 :class:`~mailrelay.RoundResponseLost` /
:class:`~mailrelay.DeliveryError` 表示本轮应答丢失/传输失败。

真实环境可以把 SMTP/API 投递实现成这个接口；测试用
:class:`mailrelay.ScriptedDeliveryAdapter` 或自定义假适配器。
适配器还可以实现可选的 ``close()`` 用于回收连接等资源，
:class:`~mailrelay.RelayScheduler` 作为上下文管理器退出时会调用它。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol, runtime_checkable

from .model import DeliveryResult, Envelope, MessageBody


@dataclass(frozen=True)
class DeliveryAttempt:
    """一轮投递请求（一次适配器调用 = 一个轮次 = 一个批次）。"""

    message_id: str
    round_no: int
    envelope: Envelope
    body: MessageBody
    recipients: tuple[str, ...]
    dispatched_at: float

    @property
    def sender(self) -> str:
        """信封发件人（MAIL FROM）。"""
        return self.envelope.sender

    @property
    def domain(self) -> str:
        """本批投递的目的域。"""
        return self.envelope.domain  # type: ignore[return-value]


@runtime_checkable
class DeliveryAdapter(Protocol):
    """投递接口协议。任何实现 ``deliver`` 的对象都可以注入调度器。"""

    def deliver(self, attempt: DeliveryAttempt) -> DeliveryResult:
        """投递本轮批次并返回逐人回执。

        实现约定：

        * 返回的每条 :class:`~mailrelay.Receipt` 对应 ``attempt.recipients``
          中的一个收件人；允许缺条，表示该收件人本轮应答丢失。
        * 整轮应答丢失时抛出
          :class:`~mailrelay.RoundResponseLost`（它也是
          :class:`~mailrelay.DeliveryError` 子类）。
        * 传输层故障抛 :class:`~mailrelay.DeliveryError`。
        * 不要自行重试——重试组批由调度器按各地址等待时点负责。
        """
        ...

    def close(self) -> None:  # pragma: no cover - 可选资源回收
        """可选：释放底层连接/线程池等资源。"""
        ...
