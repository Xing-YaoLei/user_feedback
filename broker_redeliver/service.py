"""Broker 返投核心服务。

调用边界（与题面三个输入一一对应）::

    result = service.redeliver(
        record=failed_delivery_record,   # 原投递记录（按失败记录选择目标）
        subscription_id="sub-notify-001",  # 稳定订阅身份（路由锚点）
        request=RedeliveryRequest(request_id="REQ-..."),  # 本次返投请求
    )

处理流程
--------
1. **幂等短路**：若 ``request_id`` 已有回执（响应丢失后的原请求重试），
   直接返回原回执并标记 ``duplicate=True``，不再触发下游发送。
2. **按失败记录校验目标**：记录必须是失败死信，且记录上的稳定订阅身份与
   入参一致；用稳定 ``subscription_id`` 从订阅目录取**当前**队列别名，再经
   队列注册表解析物理目标——不使用记录里的旧别名路由。
3. **分别报告阻断原因**：订阅已撤销 -> ``SUBSCRIPTION_REVOKED``；
   同一失败实例的自动重试仍在执行 -> ``AUTO_RETRY_IN_PROGRESS``；
   另有记录不存在/非失败/订阅不存在/别名无法解析等独立原因码。
4. **受理留痕**：校验通过后先落一张 ``ACCEPTED`` 关联回执（串联 request、
   原记录、failure_id、稳定订阅、新旧别名与目标队列），再向目标队列发送
   补发消息；发送成功把回执更新为 ``DISPATCHED``。
5. **可查询**：``query_receipt(request_id)`` 可在响应丢失后凭原请求查询回执。
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from .clock import Clock, SystemClock
from .domain import (
    BrokerDispatchError,
    DeliveryRecord,
    OutboundMessage,
    ReceiptStatus,
    RejectReason,
    RedeliveryReceipt,
    RedeliveryRequest,
    RedeliveryResult,
    SubscriptionState,
    new_id,
)
from .ports import (
    AutoRetryRegistry,
    DeliveryRecordRepository,
    QueueRegistry,
    ReceiptRepository,
    RedeliveryPublisher,
    SubscriptionDirectory,
)


@dataclass(frozen=True)
class _Rejection:
    reason: RejectReason
    message: str


class RedeliveryService:
    """把“选中的一条失败分支”安全补投回其稳定订阅对应队列的服务。"""

    def __init__(
        self,
        *,
        records: DeliveryRecordRepository,
        subscriptions: SubscriptionDirectory,
        queues: QueueRegistry,
        retries: AutoRetryRegistry,
        publisher: RedeliveryPublisher,
        receipts: ReceiptRepository,
        clock: Clock | None = None,
    ) -> None:
        self._records = records
        self._subscriptions = subscriptions
        self._queues = queues
        self._retries = retries
        self._publisher = publisher
        self._receipts = receipts
        self._clock: Clock = clock or SystemClock()

    # ------------------------------------------------------------------ query

    def find_dead_letters(self, cause: str | None = None) -> list[DeliveryRecord]:
        """按故障原因检索死信记录组（``cause=None`` 返回全部失败记录）。"""
        return self._records.list_failed(cause)

    def query_receipt(self, request_id: str) -> RedeliveryReceipt | None:
        """响应丢失后，凭原返投请求 ID 查询关联回执。"""
        return self._receipts.get(request_id)

    # ------------------------------------------------------------- main entry

    def redeliver(
        self,
        record: DeliveryRecord,
        subscription_id: str,
        request: RedeliveryRequest,
    ) -> RedeliveryResult:
        """对一条已选中的失败投递记录执行指定分支返投。

        :param record: 从死信组中选出的原投递记录。
        :param subscription_id: 该分支的稳定订阅身份。
        :param request: 本次返投请求（``request_id`` 为幂等键）。
        """
        now = self._clock.now()

        # 1) 幂等：同一 request_id 的重试（典型场景：受理响应丢失）。
        existing = self._receipts.get(request.request_id)
        if existing is not None:
            return RedeliveryResult(
                accepted=True,
                status=existing.status,
                receipt=existing,
                duplicate=True,
                message=(
                    f"请求 {request.request_id} 已受理（回执 {existing.receipt_id}，"
                    f"状态 {existing.status.value}）；本次为幂等重试，不重复补发。"
                ),
            )

        # 2) 校验选中的失败记录与稳定订阅身份。
        rejection = self._validate_target(record, subscription_id, now)
        if rejection is not None:
            return RedeliveryResult(
                accepted=False,
                status=None,
                receipt=None,
                reason=rejection.reason,
                message=rejection.message,
            )

        failure = record.failure  # type: ignore[assignment]  # is_failed 已保证非空
        subscription = self._subscriptions.get(subscription_id)
        assert subscription is not None  # _validate_target 已校验
        target = self._queues.resolve(subscription.queue_alias)
        assert target is not None  # _validate_target 已校验

        # 3) 构造只发给该分支的补发消息；关联信息全部放在 headers。
        redelivery_message_id = new_id("rdm")
        receipt_id = f"RCPT-{request.request_id}"
        message = OutboundMessage(
            message_id=redelivery_message_id,
            publish_id=record.publish_id,
            topic=record.topic,
            destination=target.queue,
            payload=dict(record.payload),
            headers={
                "x-broker-redelivery": "1",
                "x-redelivery-request-id": request.request_id,
                "x-redelivery-receipt-id": receipt_id,
                "x-source-record-id": record.record_id,
                "x-source-failure-id": failure.failure_id,
                "x-original-publish-id": record.publish_id,
                "x-subscription-id": subscription_id,
                "x-redelivery-cause": failure.cause,
                "x-redelivery-reason": request.reason or failure.message or failure.cause,
                "x-redelivery-actor": request.actor,
            },
            created_at=now,
        )

        # 4) 受理即留关联回执（先落 ACCEPTED，再投递，保证响应丢失也可查）。
        receipt = RedeliveryReceipt(
            receipt_id=receipt_id,
            request_id=request.request_id,
            publish_id=record.publish_id,
            record_id=record.record_id,
            failure_id=failure.failure_id,
            subscription_id=subscription_id,
            original_queue_alias=record.queue_alias,
            resolved_queue_alias=target.alias,
            target_queue=target.queue,
            status=ReceiptStatus.ACCEPTED,
            created_at=now,
            actor=request.actor,
            note=request.reason,
        )
        self._receipts.save(receipt)

        # 5) 投递到解析出的目标队列，并把回执推进到终态。
        try:
            ack = self._publisher.send(target, message)
        except BrokerDispatchError as exc:
            failed_receipt = receipt.with_status(
                ReceiptStatus.DISPATCH_FAILED, error=str(exc)
            )
            self._receipts.save(failed_receipt)
            return RedeliveryResult(
                accepted=True,
                status=ReceiptStatus.DISPATCH_FAILED,
                receipt=failed_receipt,
                reason=RejectReason.DISPATCH_FAILED,
                message=(
                    f"返投 {request.request_id} 已受理并留下回执 {receipt.receipt_id}，"
                    f"但下游投递失败：{exc}"
                ),
            )

        dispatched = receipt.with_status(
            ReceiptStatus.DISPATCHED,
            dispatched_at=ack.sent_at,
            broker_message_id=ack.broker_message_id,
            redelivery_message_id=redelivery_message_id,
        )
        self._receipts.save(dispatched)
        return RedeliveryResult(
            accepted=True,
            status=ReceiptStatus.DISPATCHED,
            receipt=dispatched,
            message=(
                f"返投已受理并投递：request={request.request_id} "
                f"record={record.record_id} subscription={subscription_id} "
                f"target={target.alias}->{target.queue} receipt={receipt.receipt_id} "
                f"broker_message={ack.broker_message_id}"
            ),
        )

    def redeliver_by_record_id(
        self,
        record_id: str,
        subscription_id: str,
        request: RedeliveryRequest,
    ) -> RedeliveryResult:
        """便捷入口：先从记录仓库按 ID 取原投递记录，再执行 :meth:`redeliver`。"""
        record = self._records.get(record_id)
        if record is None:
            return RedeliveryResult(
                accepted=False,
                status=None,
                receipt=None,
                reason=RejectReason.RECORD_NOT_FOUND,
                message=f"原投递记录 {record_id} 不存在，无法按失败记录返投。",
            )
        return self.redeliver(record, subscription_id, request)

    # ------------------------------------------------------------- validation

    def _validate_target(
        self,
        record: DeliveryRecord,
        subscription_id: str,
        now: datetime,
    ) -> _Rejection | None:
        # 入参稳定身份必须与失败记录上的身份一致，防止选错分支。
        if record.subscription_id != subscription_id:
            return _Rejection(
                RejectReason.SUBSCRIPTION_ID_MISMATCH,
                (
                    f"请求指定的稳定订阅 {subscription_id!r} 与失败记录 "
                    f"{record.record_id!r} 所属订阅 {record.subscription_id!r} 不一致，"
                    "已拒绝返投（请按失败记录上的 subscription_id 选择目标）。"
                ),
            )

        # 只有失败死信记录可以返投；已送达分支按原记录结算，不动。
        if not record.is_failed:
            return _Rejection(
                RejectReason.RECORD_NOT_FAILED,
                (
                    f"原投递记录 {record.record_id} 当前状态为 "
                    f"{record.status.value!r}，不是失败死信，无需返投。"
                ),
            )

        subscription = self._subscriptions.get(subscription_id)
        if subscription is None:
            return _Rejection(
                RejectReason.SUBSCRIPTION_NOT_FOUND,
                f"稳定订阅 {subscription_id!r} 在订阅目录中不存在，无法定位返投目标。",
            )

        # 题面情形一：原订阅已经撤销。
        if subscription.state is SubscriptionState.REVOKED:
            revoked_at = (
                subscription.revoked_at.isoformat()
                if subscription.revoked_at is not None
                else "未知时间"
            )
            return _Rejection(
                RejectReason.SUBSCRIPTION_REVOKED,
                (
                    f"原订阅 {subscription_id!r} 已撤销（撤销时间 {revoked_at}），"
                    "不能再向该订阅返投；如需补投请先恢复或新建订阅。"
                ),
            )

        assert record.failure is not None
        # 题面情形二：同一失败实例仍有自动重试在执行。
        if self._retries.is_active(record.failure.failure_id, now):
            return _Rejection(
                RejectReason.AUTO_RETRY_IN_PROGRESS,
                (
                    f"同一失败 {record.failure.failure_id!r}（记录 {record.record_id}）"
                    "仍有自动重试在执行，为避免重复补发，手动返投被阻止；"
                    "请等待自动重试结束（成功则按新记录结算，失败后再手动返投）。"
                ),
            )

        # 以稳定身份解析“当前”队列别名；别名改过也能在这里拿到新绑定。
        target = self._queues.resolve(subscription.queue_alias)
        if target is None:
            return _Rejection(
                RejectReason.QUEUE_ALIAS_UNRESOLVED,
                (
                    f"订阅 {subscription_id!r} 当前队列别名 "
                    f"{subscription.queue_alias!r} 在队列注册表中没有可用绑定，"
                    "请检查队列别名配置。"
                ),
            )

        return None
