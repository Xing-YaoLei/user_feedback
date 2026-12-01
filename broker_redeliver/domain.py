"""Broker 返投模块的领域模型与稳定原因码。

业务背景
--------
一次发布（``publish_id``）会扇出到多条订阅分支，每条分支各有一条
:class:`DeliveryRecord`（原投递记录）。失败的记录进入死信，值班按
``FailureInfo.cause`` 找到一组死信后，只挑选其中**一条失败记录**对应的
稳定订阅（``subscription_id``）发起返投。

设计要点
--------
* :class:`DeliveryRecord.queue_alias` 只是投递当时的队列别名快照，用于审计；
  真正路由以稳定 ``subscription_id`` 在订阅目录中解析出的**当前**别名为准，
  因此队列别名迁移/改名后仍能定位原订阅。
* :class:`RedeliveryRequest.request_id` 是调用方生成的幂等键：响应丢失后
  用同一 request_id 重试或查询，只会拿到同一张关联回执，不会重复补发。
* 所有阻断原因都使用 :class:`RejectReason` 中的稳定英文码，便于测试与上游
  系统分别处理；面向人的中文说明放在结果消息里。
"""

from __future__ import annotations

import enum
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime
from typing import Any, Mapping


def utc_now() -> datetime:
    """返回当前 UTC 时间（领域工具函数；服务内统一走 Clock 端口）。"""
    from datetime import timezone

    return datetime.now(timezone.utc)


def new_id(prefix: str) -> str:
    """生成带前缀的随机标识（适配器/消息 ID 用，不用于幂等键）。"""
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


def isoformat(value: datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def parse_datetime(value: str | None) -> datetime | None:
    if value is None:
        return None
    return datetime.fromisoformat(value)


class DeliveryStatus(str, enum.Enum):
    """原投递记录的结算状态。"""

    DELIVERED = "delivered"
    FAILED = "failed"
    PENDING = "pending"


class SubscriptionState(str, enum.Enum):
    """订阅生命周期状态。"""

    ACTIVE = "active"
    REVOKED = "revoked"


class ReceiptStatus(str, enum.Enum):
    """关联回执的处理状态。"""

    ACCEPTED = "accepted"
    DISPATCHED = "dispatched"
    DISPATCH_FAILED = "dispatch_failed"


class RejectReason(str, enum.Enum):
    """返投被阻断的稳定原因码（两类题面情形各有独立码）。"""

    RECORD_NOT_FOUND = "record_not_found"
    RECORD_NOT_FAILED = "record_not_failed"
    SUBSCRIPTION_NOT_FOUND = "subscription_not_found"
    #: 原订阅已经撤销
    SUBSCRIPTION_REVOKED = "subscription_revoked"
    SUBSCRIPTION_ID_MISMATCH = "subscription_id_mismatch"
    QUEUE_ALIAS_UNRESOLVED = "queue_alias_unresolved"
    #: 同一失败实例仍有自动重试在执行
    AUTO_RETRY_IN_PROGRESS = "auto_retry_in_progress"
    DISPATCH_FAILED = "dispatch_failed"


class BrokerDispatchError(RuntimeError):
    """下游投递适配器抛出的可预期投递失败。"""


@dataclass(frozen=True)
class FailureInfo:
    """一次失败投递的信息；``failure_id`` 唯一标识“同一失败”。

    自动重试守卫以 ``failure_id`` 为键，而不是以订阅或队列名为键。
    """

    failure_id: str
    cause: str
    message: str = ""
    attempts: int = 1
    occurred_at: datetime | None = None


@dataclass(frozen=True)
class DeliveryRecord:
    """原投递记录：一次发布派发到一条订阅分支的结算凭证。

    记录是不可变快照；返投不会改写其他分支（甚至本分支）的原记录，
    返投行为由 :class:`RedeliveryReceipt` 与下游补发消息关联留痕。
    """

    record_id: str
    publish_id: str
    topic: str
    #: 稳定订阅身份——跨队列别名变更不变的路由锚点
    subscription_id: str
    #: 投递当时使用的队列别名（快照，仅审计/对照用）
    queue_alias: str
    status: DeliveryStatus
    payload: dict[str, Any] = field(default_factory=dict)
    failure: FailureInfo | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None

    @property
    def is_failed(self) -> bool:
        """是否为可返投的失败记录（状态失败且带失败信息）。"""
        return self.status is DeliveryStatus.FAILED and self.failure is not None


@dataclass
class Subscription:
    """订阅目录中的稳定订阅。

    ``subscription_id`` 永不变更；``queue_alias`` 是当前路由别名，
    别名迁移时只改这个字段（以及队列注册表的绑定）。
    """

    subscription_id: str
    queue_alias: str
    state: SubscriptionState = SubscriptionState.ACTIVE
    display_name: str = ""
    revoked_at: datetime | None = None
    updated_at: datetime | None = None


@dataclass(frozen=True)
class QueueTarget:
    """解析后的目标队列：逻辑别名 + 适配器使用的物理队列名。"""

    alias: str
    queue: str


@dataclass(frozen=True)
class OutboundMessage:
    """发往下游队列的补发消息。"""

    message_id: str
    publish_id: str
    topic: str
    destination: str
    payload: dict[str, Any]
    headers: Mapping[str, str]
    created_at: datetime


@dataclass(frozen=True)
class SendAck:
    """下游 Broker 对一次发送的确认。"""

    broker_message_id: str
    destination: str
    sent_at: datetime


@dataclass(frozen=True)
class RedeliveryRequest:
    """本次返投请求信封。

    :param request_id: 调用方生成的幂等键（建议使用请求流水号）。
        响应丢失后用同一值重试/查询，服务返回同一张回执且不重复投递。
    :param reason: 返投原因/处理说明（如故障根因已修复）。
    :param actor: 值班操作人。
    """

    request_id: str
    reason: str = ""
    actor: str = "on-call"
    submitted_at: datetime | None = None


@dataclass(frozen=True)
class RedeliveryReceipt:
    """返投受理后留下的关联回执。

    它把“本次请求 / 原投递记录 / 失败实例 / 稳定订阅 / 解析后的目标队列 /
    下游消息”全部串联起来，可凭 ``request_id`` 重复查询。
    """

    receipt_id: str
    request_id: str
    publish_id: str
    record_id: str
    failure_id: str
    subscription_id: str
    #: 原记录快照中的旧别名
    original_queue_alias: str
    #: 受理时按稳定订阅身份解析出的当前别名
    resolved_queue_alias: str
    target_queue: str
    status: ReceiptStatus
    created_at: datetime
    dispatched_at: datetime | None = None
    broker_message_id: str | None = None
    redelivery_message_id: str | None = None
    actor: str = ""
    note: str = ""
    error: str = ""

    def with_status(self, status: ReceiptStatus, **changes: Any) -> "RedeliveryReceipt":
        """返回更新状态后的新回执（回执不可变，存储层做 upsert）。"""
        return replace(self, status=status, **changes)

    def to_dict(self) -> dict[str, Any]:
        return {
            "receipt_id": self.receipt_id,
            "request_id": self.request_id,
            "publish_id": self.publish_id,
            "record_id": self.record_id,
            "failure_id": self.failure_id,
            "subscription_id": self.subscription_id,
            "original_queue_alias": self.original_queue_alias,
            "resolved_queue_alias": self.resolved_queue_alias,
            "target_queue": self.target_queue,
            "status": self.status.value,
            "created_at": isoformat(self.created_at),
            "dispatched_at": isoformat(self.dispatched_at),
            "broker_message_id": self.broker_message_id,
            "redelivery_message_id": self.redelivery_message_id,
            "actor": self.actor,
            "note": self.note,
            "error": self.error,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "RedeliveryReceipt":
        return cls(
            receipt_id=data["receipt_id"],
            request_id=data["request_id"],
            publish_id=data["publish_id"],
            record_id=data["record_id"],
            failure_id=data["failure_id"],
            subscription_id=data["subscription_id"],
            original_queue_alias=data["original_queue_alias"],
            resolved_queue_alias=data["resolved_queue_alias"],
            target_queue=data["target_queue"],
            status=ReceiptStatus(data["status"]),
            created_at=parse_datetime(data["created_at"]),
            dispatched_at=parse_datetime(data.get("dispatched_at")),
            broker_message_id=data.get("broker_message_id"),
            redelivery_message_id=data.get("redelivery_message_id"),
            actor=data.get("actor", ""),
            note=data.get("note", ""),
            error=data.get("error", ""),
        )


@dataclass(frozen=True)
class RedeliveryResult:
    """返投调用的统一结果。

    * 校验未通过：``accepted=False``、``reason`` 为阻断码、``receipt=None``；
    * 受理并投递成功：``accepted=True``、``status=DISPATCHED``、带回执；
    * 幂等重试命中既有请求：``duplicate=True``，返回原回执；
    * 已受理但下游投递失败：``accepted=True``、``status=DISPATCH_FAILED``、
      回执保留失败原因，仍可凭 request_id 查询。
    """

    accepted: bool
    status: ReceiptStatus | None
    receipt: RedeliveryReceipt | None
    reason: RejectReason | None = None
    message: str = ""
    duplicate: bool = False

    @property
    def ok(self) -> bool:
        """是否已成功完成补发投递。"""
        return self.accepted and self.status is ReceiptStatus.DISPATCHED
