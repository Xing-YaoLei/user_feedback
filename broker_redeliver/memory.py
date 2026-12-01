"""可重复的内存/文件适配器实现，供测试、演示与本地调用使用。

这些适配器不依赖任何第三方库：

* :class:`InMemoryRecordStore` — 投递记录/死信仓库；
* :class:`InMemorySubscriptionDirectory` — 稳定订阅目录，支持撤销与别名迁移；
* :class:`InMemoryQueueRegistry` — 队列别名绑定/改名；
* :class:`InMemoryAutoRetryRegistry` — 带 TTL 的自动重试占用表（配合可控时钟）；
* :class:`RecordingBroker` — 录制所有补发消息的假 Broker，可选 JSONL 追加日志；
* :class:`InMemoryReceiptStore` — 内存回执存储。

需要跨进程/跨“响应丢失后重启”验证时，回执用
:class:`broker_redeliver.json_store.JsonReceiptStore`。
"""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .clock import SystemClock
from .domain import (
    DeliveryRecord,
    OutboundMessage,
    QueueTarget,
    RedeliveryReceipt,
    SendAck,
    Subscription,
    SubscriptionState,
)


class InMemoryRecordStore:
    """投递记录内存仓库，保持插入顺序并支持按故障原因分组。"""

    def __init__(self, records: list[DeliveryRecord] | None = None) -> None:
        self._records: dict[str, DeliveryRecord] = {}
        for record in records or []:
            self.add(record)

    def add(self, record: DeliveryRecord) -> None:
        self._records[record.record_id] = record

    def get(self, record_id: str) -> DeliveryRecord | None:
        return self._records.get(record_id)

    def list_all(self) -> list[DeliveryRecord]:
        return list(self._records.values())

    def list_failed(self, cause: str | None = None) -> list[DeliveryRecord]:
        result = [r for r in self._records.values() if r.is_failed]
        if cause is not None:
            result = [r for r in result if r.failure is not None and r.failure.cause == cause]

        def sort_key(record: DeliveryRecord) -> tuple[datetime, str]:
            when = (
                record.failure.occurred_at
                if record.failure is not None and record.failure.occurred_at is not None
                else record.created_at
            )
            if when is None:
                when = datetime.min.replace(tzinfo=timezone.utc)
            elif when.tzinfo is None:
                when = when.replace(tzinfo=timezone.utc)
            return when, record.record_id

        # 稳定排序：按失败/创建时间，再按记录 ID，保证测试与演示可重复。
        return sorted(result, key=sort_key)


class InMemorySubscriptionDirectory:
    """稳定订阅目录。

    订阅以 ``subscription_id`` 为主键；``queue_alias`` 可通过
    :meth:`rename_queue_alias` 迁移，撤销通过 :meth:`revoke`。
    """

    def __init__(self, subscriptions: list[Subscription] | None = None) -> None:
        self._subscriptions: dict[str, Subscription] = {}
        for subscription in subscriptions or []:
            self.add(subscription)

    def add(self, subscription: Subscription) -> None:
        self._subscriptions[subscription.subscription_id] = subscription

    def get(self, subscription_id: str) -> Subscription | None:
        return self._subscriptions.get(subscription_id)

    def revoke(self, subscription_id: str, *, at: datetime | None = None) -> Subscription:
        subscription = self._subscriptions[subscription_id]
        subscription.state = SubscriptionState.REVOKED
        subscription.revoked_at = at
        subscription.updated_at = at
        return subscription

    def rename_queue_alias(
        self,
        subscription_id: str,
        new_alias: str,
        *,
        at: datetime | None = None,
    ) -> str:
        """把订阅的当前队列别名改为 ``new_alias``，返回旧别名。"""
        subscription = self._subscriptions[subscription_id]
        old_alias = subscription.queue_alias
        subscription.queue_alias = new_alias
        subscription.updated_at = at
        return old_alias


class InMemoryQueueRegistry:
    """队列别名注册表：别名 -> 物理队列名。"""

    def __init__(self, bindings: dict[str, str] | None = None) -> None:
        self._aliases: dict[str, str] = dict(bindings or {})

    def bind(self, alias: str, queue: str) -> None:
        self._aliases[alias] = queue

    def unbind(self, alias: str) -> None:
        self._aliases.pop(alias, None)

    def rename(self, old_alias: str, new_alias: str, *, queue: str | None = None) -> QueueTarget:
        """别名改名：把 ``old_alias`` 的绑定迁移到 ``new_alias`` 并摘除旧别名。"""
        resolved_queue = queue or self._aliases.get(old_alias)
        if resolved_queue is None:
            raise KeyError(f"未知队列别名: {old_alias}")
        self._aliases[new_alias] = resolved_queue
        self._aliases.pop(old_alias, None)
        return QueueTarget(alias=new_alias, queue=resolved_queue)

    def resolve(self, alias: str) -> QueueTarget | None:
        queue = self._aliases.get(alias)
        if queue is None:
            return None
        return QueueTarget(alias=alias, queue=queue)

    def aliases(self) -> dict[str, str]:
        return dict(self._aliases)


@dataclass
class _RetryLease:
    failure_id: str
    started_at: datetime
    expires_at: datetime | None
    finished: bool = False


class InMemoryAutoRetryRegistry:
    """自动重试占用表。

    ``start`` 登记某个失败实例的自动重试；可传 ``ttl_seconds`` 制造
    带过期时间的重试执行窗口，配合 :class:`ControllableClock` 覆盖
    “仍在执行 / 已结束（含超时）”两种状态。``finish`` 表示重试显式结束。
    """

    def __init__(self, clock: Any | None = None) -> None:
        self._leases: dict[str, _RetryLease] = {}
        self._clock = clock or SystemClock()

    def start(
        self,
        failure_id: str,
        *,
        ttl_seconds: float | None = None,
        now: datetime | None = None,
    ) -> _RetryLease:
        started_at = now or self._clock.now()
        expires_at = (
            started_at + timedelta(seconds=ttl_seconds) if ttl_seconds is not None else None
        )
        lease = _RetryLease(
            failure_id=failure_id, started_at=started_at, expires_at=expires_at
        )
        self._leases[failure_id] = lease
        return lease

    def finish(self, failure_id: str) -> None:
        lease = self._leases.get(failure_id)
        if lease is not None:
            lease.finished = True

    def is_active(self, failure_id: str, now: datetime | None = None) -> bool:
        lease = self._leases.get(failure_id)
        if lease is None or lease.finished:
            return False
        current = now or self._clock.now()
        if lease.expires_at is not None and current >= lease.expires_at:
            return False
        return True

    def active_failure_ids(self, now: datetime | None = None) -> list[str]:
        current = now or self._clock.now()
        return [fid for fid, lease in self._leases.items() if self._lease_active(lease, current)]

    @staticmethod
    def _lease_active(lease: _RetryLease, current: datetime) -> bool:
        if lease.finished:
            return False
        if lease.expires_at is not None and current >= lease.expires_at:
            return False
        return True


@dataclass(frozen=True)
class SentMessage:
    """RecordingBroker 记录的一次下游发送。"""

    message: OutboundMessage
    ack: SendAck

    @property
    def destination(self) -> str:
        return self.ack.destination


def _message_to_journal_dict(message: OutboundMessage) -> dict[str, Any]:
    return {
        "message_id": message.message_id,
        "publish_id": message.publish_id,
        "topic": message.topic,
        "destination": message.destination,
        "payload": message.payload,
        "headers": dict(message.headers),
        "created_at": message.created_at.isoformat(),
    }


class RecordingBroker:
    """录制型下游 Broker 适配器。

    所有 ``send`` 都会保存在 :attr:`sent` 中，测试据此断言“只收到指定补发”。
    可选 ``journal_path`` 把每条发送追加为一行 JSON（JSONL），用于跨服务
    实例的幂等/持久化验证；日志文件位于工作区内。
    """

    def __init__(
        self,
        *,
        fail_with: Exception | None = None,
        journal_path: str | Path | None = None,
    ) -> None:
        self.sent: list[SentMessage] = []
        self._fail_with = fail_with
        self._journal_path = Path(journal_path) if journal_path is not None else None
        self._counter = 0
        self._lock = threading.Lock()

    @property
    def sent_count(self) -> int:
        return len(self.sent)

    def send(self, target: QueueTarget, message: OutboundMessage) -> SendAck:
        if self._fail_with is not None:
            raise self._fail_with
        with self._lock:
            self._counter += 1
            ack = SendAck(
                broker_message_id=f"broker-msg-{self._counter:04d}",
                destination=target.queue,
                sent_at=message.created_at,
            )
            self.sent.append(SentMessage(message=message, ack=ack))
            if self._journal_path is not None:
                self._append_journal(target, message, ack)
        return ack

    def _append_journal(
        self, target: QueueTarget, message: OutboundMessage, ack: SendAck
    ) -> None:
        assert self._journal_path is not None
        self._journal_path.parent.mkdir(parents=True, exist_ok=True)
        record = {
            "broker_message_id": ack.broker_message_id,
            "target_alias": target.alias,
            "destination": target.queue,
            "sent_at": ack.sent_at.isoformat(),
            "message": _message_to_journal_dict(message),
        }
        with self._journal_path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")

    def messages_for(self, queue: str) -> list[SentMessage]:
        """返回发往指定物理队列的全部消息。"""
        return [item for item in self.sent if item.destination == queue]

    def destinations(self) -> list[str]:
        return [item.destination for item in self.sent]

    def journal_lines(self) -> list[dict[str, Any]]:
        """读取 JSONL 日志中的全部记录（若配置了 journal）。"""
        if self._journal_path is None or not self._journal_path.exists():
            return []
        lines: list[dict[str, Any]] = []
        for line in self._journal_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line:
                lines.append(json.loads(line))
        return lines


class InMemoryReceiptStore:
    """内存回执存储，以 request_id 为键 upsert。"""

    def __init__(self, receipts: list[RedeliveryReceipt] | None = None) -> None:
        self._receipts: dict[str, RedeliveryReceipt] = {}
        for receipt in receipts or []:
            self.save(receipt)

    def save(self, receipt: RedeliveryReceipt) -> None:
        self._receipts[receipt.request_id] = receipt

    def get(self, request_id: str) -> RedeliveryReceipt | None:
        return self._receipts.get(request_id)

    def list(self) -> list[RedeliveryReceipt]:
        return sorted(self._receipts.values(), key=lambda r: r.created_at)
