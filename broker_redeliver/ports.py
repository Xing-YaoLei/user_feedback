"""返投服务依赖的端口（Protocol）。

生产环境可以用真实 Broker / 数据库 / 重试调度器实现这些端口；
测试与本地演示使用 :mod:`broker_redeliver.memory` 中的内存适配器，
以及 :mod:`broker_redeliver.json_store` 的文件回执存储。
"""

from __future__ import annotations

from datetime import datetime
from typing import Protocol

from .domain import (
    DeliveryRecord,
    OutboundMessage,
    QueueTarget,
    RedeliveryReceipt,
    SendAck,
    Subscription,
)


class DeliveryRecordRepository(Protocol):
    """原投递记录仓库（死信检索的数据源）。"""

    def get(self, record_id: str) -> DeliveryRecord | None:
        ...

    def list_all(self) -> list[DeliveryRecord]:
        ...

    def list_failed(self, cause: str | None = None) -> list[DeliveryRecord]:
        """列出失败记录；给定 cause 时按故障原因码过滤（死信分组）。"""
        ...


class SubscriptionDirectory(Protocol):
    """稳定订阅目录：subscription_id -> 当前订阅（含当前队列别名与状态）。"""

    def get(self, subscription_id: str) -> Subscription | None:
        ...


class QueueRegistry(Protocol):
    """队列别名注册表：逻辑别名 -> 物理队列目标。"""

    def resolve(self, alias: str) -> QueueTarget | None:
        ...


class AutoRetryRegistry(Protocol):
    """自动重试执行状态：按失败实例 ID 判定是否仍有自动重试在执行。"""

    def is_active(self, failure_id: str, now: datetime) -> bool:
        ...


class RedeliveryPublisher(Protocol):
    """下游补发投递适配器（真实 Broker 或录制型假 Broker）。"""

    def send(self, target: QueueTarget, message: OutboundMessage) -> SendAck:
        ...


class ReceiptRepository(Protocol):
    """关联回执存储：以 request_id 为键，支持受理留痕与丢失后查询。"""

    def save(self, receipt: RedeliveryReceipt) -> None:
        ...

    def get(self, request_id: str) -> RedeliveryReceipt | None:
        ...

    def list(self) -> list[RedeliveryReceipt]:
        ...
