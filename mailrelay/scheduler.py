"""中继调度模块的核心：:class:`RelayScheduler`。

职责边界（严格对应题面）：

* 输入 :class:`~mailrelay.Envelope` 与 :class:`~mailrelay.MessageBody`
  以及可替换的 :class:`~mailrelay.DeliveryAdapter`；
* 每次 :meth:`tick` 按可控时钟选出“已到各自等待时点”的地址，按信封
  顺序组成一个新轮次（一批一次适配器调用），已结清地址永不入批；
* 逐人处理回执：成功/永久拒绝即结清；临时拒绝按该地址回执的
  ``retry_after``（或重试策略）记录自己的下次到期时点；
* 整轮异常丢失或批内缺条时，只把没有回执、即尚未获得终态的地址
  重新排队；
* 后到的旧轮次回执走 :meth:`ingest_late_receipt`，由
  :class:`~mailrelay.Submission` 归到原收件人与原轮次；
* :meth:`run_until_settled` 用可控时钟自动推进等待时点，直到本次
  提交的所有收件人都结清。
"""

from __future__ import annotations

import threading
import uuid
from dataclasses import dataclass
from typing import Any

from .clock import Clock, FakeClock, SystemClock, advance_or_wait
from .delivery import DeliveryAttempt, DeliveryAdapter
from .errors import (
    DeliveryError,
    DeliveryProtocolError,
    MailRelayError,
    RelayRunLimitError,
    RoundResponseLost,
    UnknownRoundError,
)
from .model import (
    AddressState,
    DeliveryResult,
    Envelope,
    LateReceipt,
    MessageBody,
    Receipt,
    ReceiptOutcome,
    RoundStatus,
    normalize_address,
)
from .records import RecordedReceipt, RoundRecord, Submission
from .retry import RetryDelayFn, RetryDelayPolicy, resolve_delay

_EPS = 1e-9


@dataclass(frozen=True)
class TickResult:
    """一次 :meth:`RelayScheduler.tick` 的执行结果。"""

    rounds_dispatched: int
    round_numbers: tuple[int, ...]
    #: 本次 tick 中新结清的地址。
    settled_now: tuple[str, ...]
    #: 本次 tick 中判定为应答丢失的轮次号。
    lost_rounds: tuple[int, ...]
    #: 本次 tick 是否因为没有到期地址而空转。
    idle: bool = False


class RelayScheduler:
    """按收件人状态与各自等待时点驱动投递轮次的调度器。

    典型用法（确定性测试）::

        clock = FakeClock(0.0)
        adapter = ScriptedDeliveryAdapter([...])
        scheduler = RelayScheduler(adapter, clock=clock)
        submission = scheduler.submit(envelope, body, message_id="m1")
        scheduler.tick(submission)          # 第 1 轮
        clock.advance(10)
        scheduler.tick(submission)          # 按等待时点组第 2 轮
        scheduler.ingest_late_receipt(...)  # 迟到的旧轮次回执
    """

    def __init__(
        self,
        adapter: DeliveryAdapter,
        *,
        clock: Clock | None = None,
        retry_policy: "RetryDelayPolicy | RetryDelayFn | None" = None,
        loss_retry_delay: float = 0.0,
    ) -> None:
        self.adapter = adapter
        self.clock: Clock = clock if clock is not None else SystemClock()
        self.retry_policy = retry_policy
        self.loss_retry_delay = max(0.0, float(loss_retry_delay))
        self._submissions: dict[str, Submission] = {}
        self._registry_lock = threading.RLock()
        self._closed = False

    # ------------------------------------------------------------ submission
    def submit(
        self,
        envelope: Envelope,
        body: "MessageBody | str | bytes",
        *,
        message_id: str | None = None,
    ) -> Submission:
        """登记并启动一次提交（不立即投递；首次 :meth:`tick` 发出第 1 轮）。"""
        if self._closed:
            raise MailRelayError("调度器已关闭，不能再提交新邮件")
        if not isinstance(envelope, Envelope):
            raise TypeError("envelope 必须是 mailrelay.Envelope 实例")
        body_obj = body if isinstance(body, MessageBody) else MessageBody(body)
        mid = message_id or f"sub-{uuid.uuid4().hex[:12]}"
        if not isinstance(mid, str) or not mid:
            raise ValueError("message_id 必须是非空字符串")
        submission = Submission(
            message_id=mid,
            envelope=envelope,
            body=body_obj,
            clock=self.clock,
            delay_resolver=self._resolve_delay,
            loss_retry_delay=self.loss_retry_delay,
        )
        with self._registry_lock:
            if mid in self._submissions:
                raise MailRelayError(f"message_id {mid!r} 已存在，请使用唯一的提交标识")
            self._submissions[mid] = submission
        return submission

    def get_submission(self, message_id: str) -> Submission:
        """按提交标识取回聚合根；不存在时抛 :class:`UnknownRoundError`。"""
        with self._registry_lock:
            submission = self._submissions.get(message_id)
        if submission is None:
            raise UnknownRoundError(f"未知提交 {message_id!r}")
        return submission

    def ingest_late_receipt(self, late: LateReceipt) -> RecordedReceipt:
        """把一条迟到的旧尝试回执路由到对应提交并归档。"""
        with self._registry_lock:
            submission = self._submissions.get(late.message_id)
        if submission is None:
            raise UnknownRoundError(f"未知提交 {late.message_id!r}，无法归档迟到回执")
        return submission.ingest_late_receipt(late)

    # ------------------------------------------------------------------ tick
    def tick(self, submission: Submission) -> TickResult:
        """执行一次调度节拍。

        选出所有已到等待时点的未结清地址组成一个新轮次并调用适配器；
        处理逐人回执或丢失。没有到期地址时返回 ``idle=True``，不调用
        适配器。
        """
        if self._closed:
            raise MailRelayError("调度器已关闭")
        with submission.lock:
            if submission.settled:
                return TickResult(0, (), (), (), idle=True)

            due = submission.due_addresses()
            if not due:
                return TickResult(0, (), (), (), idle=True)

            now = self.clock.now()
            round_no = len(submission._rounds) + 1
            recipients = tuple(record.address for record in due)
            record = RoundRecord(
                round_no=round_no,
                dispatched_at=now,
                recipients=recipients,
            )
            submission._rounds.append(record)
            submission._rounds_by_no[round_no] = record
            submission._event(
                "round_dispatched",
                f"第 {round_no} 轮组批 {len(recipients)} 人：{', '.join(recipients)}",
                round_no=round_no,
            )

            for address_record in due:
                address_record.state = AddressState.IN_FLIGHT
                address_record.active_round_no = round_no
                address_record.attempt_count += 1
                address_record.next_due_at = None

            attempt = DeliveryAttempt(
                message_id=submission.message_id,
                round_no=round_no,
                envelope=submission.envelope,
                body=submission.body,  # 同一个正文实例，所有轮次共享
                recipients=recipients,
                dispatched_at=now,
            )

            try:
                result = self.adapter.deliver(attempt)
            except RoundResponseLost as exc:
                reason = str(exc) or exc.__class__.__name__
                record.status = RoundStatus.LOST
                record.loss_reason = reason
                submission._event(
                    "round_lost",
                    f"第 {round_no} 轮应答整体丢失：{reason}",
                    round_no=round_no,
                )
                for address_record in due:
                    submission.requeue_after_loss(address_record, round_no, reason)
                return TickResult(1, (round_no,), (), (round_no,))
            except DeliveryError as exc:
                reason = f"{type(exc).__name__}: {exc}"
                record.status = RoundStatus.LOST
                record.loss_reason = reason
                submission._event(
                    "round_error",
                    f"第 {round_no} 轮投递接口失败，按应答丢失处理：{reason}",
                    round_no=round_no,
                )
                for address_record in due:
                    submission.requeue_after_loss(address_record, round_no, reason)
                return TickResult(1, (round_no,), (), (round_no,))
            except Exception as exc:  # noqa: BLE001 - 任何拿不到本轮应答的故障都按丢失恢复
                # 真实适配器可能抛 TimeoutError/OSError 等内置传输异常；
                # 对调度器而言它们与“一轮应答丢失”等价。
                reason = f"{type(exc).__name__}: {exc}"
                record.status = RoundStatus.LOST
                record.loss_reason = reason
                submission._event(
                    "round_lost",
                    f"第 {round_no} 轮应答获取失败，按应答丢失处理：{reason}",
                    round_no=round_no,
                )
                for address_record in due:
                    submission.requeue_after_loss(address_record, round_no, reason)
                return TickResult(1, (round_no,), (), (round_no,))

            if not isinstance(result, DeliveryResult):
                raise DeliveryProtocolError(
                    f"投递接口 {type(self.adapter).__name__}.deliver 必须返回 DeliveryResult，"
                    f"实际返回 {type(result).__name__}"
                )

            receipts_by_address: dict[str, Receipt] = {}
            for raw_receipt in result.receipts:
                address = normalize_address(raw_receipt.address)
                if address not in record.recipient_set:
                    raise DeliveryProtocolError(
                        f"第 {round_no} 轮回执包含非本批收件人 {address!r}；"
                        f"本批名单为 {record.recipients}"
                    )
                if address in receipts_by_address:
                    raise DeliveryProtocolError(
                        f"第 {round_no} 轮对收件人 {address} 返回了重复回执"
                    )
                receipts_by_address[address] = raw_receipt

            settled_now: list[str] = []
            answered = 0
            for address_record in due:
                raw = receipts_by_address.get(address_record.address)
                if raw is None:
                    # 该收件人本轮应答缺失：只把这个尚未获终态的地址重新排队。
                    record.missing.add(address_record.address)
                    submission.requeue_after_loss(
                        address_record, round_no, "本轮结果中没有该收件人的回执"
                    )
                    continue

                answered += 1
                recorded = RecordedReceipt(
                    address=address_record.address,
                    round_no=round_no,
                    outcome=raw.outcome,  # type: ignore[arg-type]
                    code=raw.code,
                    detail=raw.detail,
                    retry_after=raw.retry_after,
                    issued_at=raw.issued_at,
                    received_at=now,
                    late=False,
                )
                record.receipts[address_record.address] = recorded
                address_record.filed.append(recorded)
                if recorded.outcome is ReceiptOutcome.SUCCESS:
                    submission.settle_address(address_record, AddressState.SUCCEEDED, recorded)
                    settled_now.append(address_record.address)
                elif recorded.outcome is ReceiptOutcome.PERMANENT_FAILURE:
                    submission.settle_address(
                        address_record, AddressState.PERMANENT_FAILED, recorded
                    )
                    settled_now.append(address_record.address)
                else:
                    submission.schedule_temporary(address_record, recorded)

            if answered == len(due):
                record.status = RoundStatus.COMPLETED
            else:
                record.status = RoundStatus.PARTIAL_LOSS
                submission._event(
                    "round_partial",
                    f"第 {round_no} 轮收到 {answered}/{len(due)} 份逐人回执；"
                    f"缺失地址 {sorted(record.missing)} 已重新排队",
                    round_no=round_no,
                )

            return TickResult(
                rounds_dispatched=1,
                round_numbers=(round_no,),
                settled_now=tuple(settled_now),
                lost_rounds=(),
            )

    # ------------------------------------------------------------- auto drive
    def run_until_settled(
        self,
        submission: Submission,
        *,
        max_ticks: int = 10_000,
    ) -> Submission:
        """反复 :meth:`tick` 并把时钟推进到下一个地址的到期时点。

        * 配合 :class:`~mailrelay.FakeClock`（测试/演示）时零睡眠、
          完全确定性地跑完所有等待；
        * 配合 :class:`~mailrelay.SystemClock` 时会真实
          ``time.sleep`` 到下一个等待时点。
        * 超过 ``max_ticks`` 仍未结清则抛 :class:`RelayRunLimitError`，
          防止脚本/策略异常导致无限循环。
        """
        ticks = 0
        while not submission.settled:
            ticks += 1
            if ticks > max_ticks:
                raise RelayRunLimitError(
                    f"提交 {submission.message_id} 在 {max_ticks} 次 tick 后仍未全部结清"
                )
            result = self.tick(submission)
            if submission.settled:
                break
            wait = submission.seconds_until_due()
            if wait is None:
                raise RelayRunLimitError(
                    f"提交 {submission.message_id} 仍有未结清地址，但没有任何等待时点"
                )
            if result.idle and wait <= 0:
                # 防御：既没有可派批次又没有未来时点，避免空转。
                raise RelayRunLimitError(
                    f"提交 {submission.message_id} 调度空转且无到期地址"
                )
            advance_or_wait(self.clock, wait)
        return submission

    # ------------------------------------------------------------------ close
    def close(self) -> None:
        """关闭调度器并回收适配器资源（若适配器实现了 ``close``）。幂等。"""
        if self._closed:
            return
        self._closed = True
        close = getattr(self.adapter, "close", None)
        if callable(close):
            close()

    def __enter__(self) -> "RelayScheduler":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    # -------------------------------------------------------------- internals
    def _resolve_delay(
        self, address: str, attempt_number: int, suggested: float | None
    ) -> float:
        return resolve_delay(self.retry_policy, address, attempt_number, suggested)


def relay_message(
    envelope: Envelope,
    body: "MessageBody | str | bytes",
    adapter: DeliveryAdapter,
    *,
    message_id: str | None = None,
    clock: Clock | None = None,
    retry_policy: "RetryDelayPolicy | RetryDelayFn | None" = None,
    loss_retry_delay: float = 0.0,
    max_ticks: int = 10_000,
) -> Submission:
    """一站式入口：提交并自动驱动到全部收件人结清，返回 :class:`Submission`。

    不传 ``clock`` 时使用 :class:`FakeClock` 并自动快进等待时点，
    适合脚本/测试式的确定性运行；真实长等待请显式传入
    :class:`SystemClock`（驱动循环会按等待时长睡眠）。
    """
    effective_clock = clock if clock is not None else FakeClock(0.0)
    with RelayScheduler(
        adapter,
        clock=effective_clock,
        retry_policy=retry_policy,
        loss_retry_delay=loss_retry_delay,
    ) as scheduler:
        submission = scheduler.submit(envelope, body, message_id=message_id)
        scheduler.run_until_settled(submission, max_ticks=max_ticks)
        return submission
