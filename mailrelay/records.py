"""一次提交的运行时状态：轮次记录、逐地址状态、事件流与只读视图。

:class:`Submission` 是整封信的聚合根：

* ``rounds`` 保存每一轮组批与“归属于该轮”的回执——后到的旧回执
  永远写入它原本的 :class:`RoundRecord`，不会串到新轮次；
* ``addresses`` 保存每个收件人的当前状态机（待发/在途/等待重试/
  成功/永久失败）与完整回执时间线；
* ``events`` 是只追加的事件流，便于观察交错顺序与测试断言。

状态变更都在 ``self.lock`` 内完成，
:meth:`Submission.ingest_late_receipt` 可被其他线程并发调用。
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from typing import Callable

from .clock import Clock
from .errors import ReceiptAddressMismatchError, UnknownRoundError
from .model import (
    AddressState,
    Envelope,
    LateReceipt,
    MessageBody,
    ReceiptOutcome,
    RoundStatus,
)

#: 终态地址状态集合：已结清，从后续尝试中退出。
TERMINAL_STATES = frozenset({AddressState.SUCCEEDED, AddressState.PERMANENT_FAILED})

#: 等待/待发类非终态（可在某个时点被重新组批）。
DUEABLE_STATES = frozenset({AddressState.PENDING, AddressState.WAITING})

DelayResolver = Callable[[str, int, "float | None"], float]


@dataclass(frozen=True)
class RecordedReceipt:
    """一条已归档回执：带上它所属的轮次号与归档元数据。"""

    address: str
    round_no: int
    outcome: ReceiptOutcome
    code: int | None
    detail: str
    retry_after: float | None
    issued_at: float | None
    received_at: float
    late: bool

    @property
    def terminal(self) -> bool:
        return self.outcome.terminal


@dataclass
class RoundRecord:
    """一轮投递（一次适配器调用）的完整记录。"""

    round_no: int
    dispatched_at: float
    recipients: tuple[str, ...]
    status: RoundStatus = RoundStatus.DISPATCHED
    receipts: dict[str, RecordedReceipt] = field(default_factory=dict)
    missing: set[str] = field(default_factory=set)
    loss_reason: str | None = None

    @property
    def recipient_set(self) -> frozenset[str]:
        return frozenset(self.recipients)

    def receipt_for(self, address: str) -> RecordedReceipt | None:
        """取归属于本轮、某收件人的回执（包括后到补归档的旧回执）。"""
        return self.receipts.get(address)


@dataclass
class AddressRecord:
    """单个收件人在本次提交中的可变状态。"""

    address: str
    state: AddressState = AddressState.PENDING
    next_due_at: float | None = None
    attempt_count: int = 0
    last_round_no: int | None = None
    active_round_no: int | None = None
    terminal_receipt: RecordedReceipt | None = None
    #: 按归档顺序追加的全部回执（含迟到旧轮次回执）。
    filed: list[RecordedReceipt] = field(default_factory=list)

    @property
    def settled(self) -> bool:
        return self.state in TERMINAL_STATES


@dataclass(frozen=True)
class Event:
    """只追加的调度事件，用于观察与断言交错顺序。"""

    seq: int
    at: float
    kind: str
    message: str
    address: str | None = None
    round_no: int | None = None


@dataclass(frozen=True)
class AddressView:
    """逐地址状态的只读快照（题面要求“整封信的状态可逐地址读取”）。"""

    address: str
    state: AddressState
    settled: bool
    next_due_at: float | None
    attempt_count: int
    last_round_no: int | None
    terminal_round_no: int | None
    outcome: ReceiptOutcome | None
    code: int | None
    detail: str
    receipts: tuple[RecordedReceipt, ...]

    @property
    def is_success(self) -> bool:
        return self.state is AddressState.SUCCEEDED

    @property
    def is_permanent_failure(self) -> bool:
        return self.state is AddressState.PERMANENT_FAILED


@dataclass(frozen=True)
class SubmissionSnapshot:
    """整封信的只读状态快照：逐地址视图 + 计数 + 轮次信息。"""

    message_id: str
    domain: str
    sender: str
    created_at: float
    settled: bool
    total: int
    succeeded: int
    permanent_failed: int
    waiting: int
    pending: int
    in_flight: int
    round_count: int
    addresses: tuple[AddressView, ...]

    def counts(self) -> dict[str, int]:
        return {
            "total": self.total,
            "succeeded": self.succeeded,
            "permanent_failed": self.permanent_failed,
            "waiting": self.waiting,
            "pending": self.pending,
            "in_flight": self.in_flight,
            "rounds": self.round_count,
            "settled": int(self.settled),
        }


class Submission:
    """一次邮件提交的聚合根，持有信封、唯一正文实例与全部调度状态。"""

    def __init__(
        self,
        message_id: str,
        envelope: Envelope,
        body: MessageBody,
        clock: Clock,
        delay_resolver: DelayResolver,
        loss_retry_delay: float = 0.0,
    ) -> None:
        self.message_id: str = message_id
        self.envelope: Envelope = envelope
        #: 全程唯一的正文对象；每一轮 Attempt.body 都引用它。
        self.body: MessageBody = body
        self.clock: Clock = clock
        self._resolve_delay = delay_resolver
        #: 应答丢失后重新排队的额外等待（默认 0：立即重新组批）。
        self.loss_retry_delay: float = max(0.0, float(loss_retry_delay))

        self.lock = threading.RLock()
        now = clock.now()
        self.created_at: float = now
        self.addresses: dict[str, AddressRecord] = {
            addr: AddressRecord(address=addr, next_due_at=now)
            for addr in envelope.recipients
        }
        self._rounds: list[RoundRecord] = []
        self._rounds_by_no: dict[int, RoundRecord] = {}
        self._events: list[Event] = []
        self._seq = 0
        self._event(
            "submitted",
            f"提交 {message_id}: 发件人 {envelope.sender}，目的域 {envelope.domain}，"
            f"{len(envelope.recipients)} 位收件人",
        )

    # ------------------------------------------------------------------ clock
    def now(self) -> float:
        return self.clock.now()

    # ----------------------------------------------------------------- events
    def _event(
        self,
        kind: str,
        message: str,
        address: str | None = None,
        round_no: int | None = None,
    ) -> Event:
        """追加事件。调用方必须已持有 ``self.lock``（构造期除外）。"""
        self._seq += 1
        event = Event(
            seq=self._seq,
            at=self.clock.now(),
            kind=kind,
            message=message,
            address=address,
            round_no=round_no,
        )
        self._events.append(event)
        return event

    @property
    def events(self) -> tuple[Event, ...]:
        with self.lock:
            return tuple(self._events)

    # ----------------------------------------------------------------- rounds
    @property
    def rounds(self) -> tuple[RoundRecord, ...]:
        with self.lock:
            return tuple(self._rounds)

    def round(self, round_no: int) -> RoundRecord:
        """按轮次号取轮次记录；不存在时抛 :class:`UnknownRoundError`。"""
        with self.lock:
            record = self._rounds_by_no.get(round_no)
        if record is None:
            raise UnknownRoundError(f"提交 {self.message_id} 不存在第 {round_no} 轮")
        return record

    def get_round(self, round_no: int) -> RoundRecord | None:
        with self.lock:
            return self._rounds_by_no.get(round_no)

    def next_round_no(self) -> int:
        with self.lock:
            return len(self._rounds) + 1

    # ------------------------------------------------------------- addresses
    @property
    def settled(self) -> bool:
        """本次提交的全部收件人是否都已结清（成功或永久拒绝）。"""
        with self.lock:
            return all(addr.settled for addr in self.addresses.values())

    def address_state(self, address: str) -> AddressState:
        """逐地址读取当前状态。"""
        with self.lock:
            return self._address_record(address).state

    def address_view(self, address: str) -> AddressView:
        """逐地址读取不可变状态快照（含按轮次排序的完整回执时间线）。"""
        with self.lock:
            record = self._address_record(address)
            return self._build_view(record)

    def address_views(self) -> tuple[AddressView, ...]:
        """按信封中的收件人顺序返回全部地址快照。"""
        with self.lock:
            return tuple(self._build_view(self.addresses[addr]) for addr in self.envelope.recipients)

    def snapshot(self) -> SubmissionSnapshot:
        """整封信的状态快照（题面要求的逐地址可读状态的聚合入口）。"""
        with self.lock:
            views = tuple(self._build_view(self.addresses[addr]) for addr in self.envelope.recipients)
            counts = {state: 0 for state in AddressState}
            for record in self.addresses.values():
                counts[record.state] += 1
            return SubmissionSnapshot(
                message_id=self.message_id,
                domain=self.envelope.domain,  # type: ignore[arg-type]
                sender=self.envelope.sender,
                created_at=self.created_at,
                settled=all(a.settled for a in self.addresses.values()),
                total=len(self.addresses),
                succeeded=counts[AddressState.SUCCEEDED],
                permanent_failed=counts[AddressState.PERMANENT_FAILED],
                waiting=counts[AddressState.WAITING],
                pending=counts[AddressState.PENDING],
                in_flight=counts[AddressState.IN_FLIGHT],
                round_count=len(self._rounds),
                addresses=views,
            )

    def seconds_until_due(self, now: float | None = None) -> float | None:
        """距离下一个地址到期还剩多少秒；全部结清时返回 ``None``。"""
        with self.lock:
            current = self.clock.now() if now is None else now
            waits = [
                max(0.0, addr.next_due_at - current)
                for addr in self.addresses.values()
                if not addr.settled and addr.next_due_at is not None
            ]
            return min(waits) if waits else None

    def due_addresses(self, now: float | None = None) -> tuple[AddressRecord, ...]:
        """当前时点已到等待时点、可以组批的地址（按信封顺序）。"""
        with self.lock:
            current = self.clock.now() if now is None else now
            order = {addr: i for i, addr in enumerate(self.envelope.recipients)}
            due = [
                record
                for record in self.addresses.values()
                if record.state in DUEABLE_STATES
                and record.next_due_at is not None
                and record.next_due_at <= current + 1e-9
            ]
            due.sort(key=lambda record: order[record.address])
            return tuple(due)

    def _address_record(self, address: str) -> AddressRecord:
        from .model import normalize_address

        normalized = normalize_address(address)
        record = self.addresses.get(normalized)
        if record is None:
            raise KeyError(f"提交 {self.message_id} 没有收件人 {normalized!r}")
        return record

    def _build_view(self, record: AddressRecord) -> AddressView:
        terminal = record.terminal_receipt
        receipts = tuple(sorted(record.filed, key=lambda r: (r.round_no, r.received_at, r.late)))
        return AddressView(
            address=record.address,
            state=record.state,
            settled=record.settled,
            next_due_at=record.next_due_at,
            attempt_count=record.attempt_count,
            last_round_no=record.last_round_no,
            terminal_round_no=terminal.round_no if terminal is not None else None,
            outcome=terminal.outcome if terminal is not None else None,
            code=terminal.code if terminal is not None else None,
            detail=terminal.detail if terminal is not None else "",
            receipts=receipts,
        )

    # ------------------------------------------------------- state transitions
    def settle_address(
        self, record: AddressRecord, state: AddressState, receipt: RecordedReceipt
    ) -> None:
        """把地址置为终态（调用方持有锁）。终态单调，不被后续回执重开。"""
        record.state = state
        record.next_due_at = None
        record.terminal_receipt = receipt
        record.active_round_no = None
        record.last_round_no = receipt.round_no
        self._event(
            "address_settled",
            f"{record.address} 结清：{state.value}（归档于第 {receipt.round_no} 轮"
            f"{'，迟到补归档' if receipt.late else ''}"
            f"{f'，应答码 {receipt.code}' if receipt.code is not None else ''}）",
            address=record.address,
            round_no=receipt.round_no,
        )
        if self.settled:
            self._event(
                "submission_settled",
                f"提交 {self.message_id} 的全部 {len(self.addresses)} 位收件人均已结清",
            )

    def schedule_temporary(
        self,
        record: AddressRecord,
        receipt: RecordedReceipt,
        *,
        base_time: float | None = None,
    ) -> float:
        """按回执的等待时点安排下一次组批，返回新的 ``next_due_at``。"""
        delay = self._resolve_delay(record.address, record.attempt_count, receipt.retry_after)
        base = self.clock.now() if base_time is None else base_time
        due_at = base + delay
        if due_at < self.clock.now():
            # 旧回执的等待窗口可能已经过去：立即到期，而不是再等一个完整周期。
            due_at = self.clock.now()
        record.state = AddressState.WAITING
        record.next_due_at = due_at
        record.active_round_no = None
        record.last_round_no = receipt.round_no
        self._event(
            "address_waiting",
            f"{record.address} 临时拒绝（第 {receipt.round_no} 轮"
            f"{f'，码 {receipt.code}' if receipt.code is not None else ''}），"
            f"等待 {delay:g}s 后于 t={due_at:g} 重新组批",
            address=record.address,
            round_no=receipt.round_no,
        )
        return due_at

    def requeue_after_loss(self, record: AddressRecord, round_no: int, reason: str) -> None:
        """一轮应答丢失后，把没有终态回执的地址重新排队（调用方持锁）。"""
        due_at = self.clock.now() + self.loss_retry_delay
        record.state = AddressState.PENDING
        record.next_due_at = due_at
        record.active_round_no = None
        record.last_round_no = round_no
        self._event(
            "address_requeued",
            f"{record.address} 在第 {round_no} 轮未获应答（{reason}），"
            f"已重新排队（到期 t={due_at:g}）",
            address=record.address,
            round_no=round_no,
        )

    # ------------------------------------------------------- late receipts
    def ingest_late_receipt(self, late: LateReceipt) -> RecordedReceipt:
        """归档一条后到的旧尝试回执，并按需驱动地址状态。

        归因规则（题面核心要求）：

        1. 回执必须引用本提交存在的轮次，且收件人在该轮批名单内，
           否则抛 :class:`UnknownRoundError` /
           :class:`ReceiptAddressMismatchError`；
        2. 回执**永远写入它原本的轮次记录**，并打上 ``late=True``，
           不会写入当前新轮次；同一 (轮次, 地址) 重复送达时幂等返回
           已归档的那条；
        3. 若地址尚未结清，旧回执按其结论驱动状态：终态则结清并从
           后续批次退出，临时拒绝则按它自己的等待时点排期；
        4. 若地址已由更晚轮次的回执结清，终态保持单调不变，旧回执
           仅作为原轮次证据归档（事件记为 superseded）。
        """
        with self.lock:
            if late.message_id != self.message_id:
                raise UnknownRoundError(
                    f"迟到回执属于提交 {late.message_id!r}，当前聚合根为 {self.message_id!r}"
                )
            round_record = self._rounds_by_no.get(late.round_no)
            if round_record is None:
                raise UnknownRoundError(
                    f"提交 {self.message_id} 不存在第 {late.round_no} 轮，"
                    f"无法把 {late.address} 的后到回执归到原轮次"
                )
            if late.address not in round_record.recipient_set:
                raise ReceiptAddressMismatchError(
                    f"迟到回执收件人 {late.address!r} 不在第 {late.round_no} 轮批名单 "
                    f"{round_record.recipients} 中"
                )

            existing = round_record.receipts.get(late.address)
            if existing is not None:
                self._event(
                    "late_receipt_duplicate",
                    f"第 {late.round_no} 轮 {late.address} 的回执已归档，"
                    "重复的后到回执按幂等处理",
                    address=late.address,
                    round_no=late.round_no,
                )
                return existing

            now = self.clock.now()
            recorded = RecordedReceipt(
                address=late.address,
                round_no=late.round_no,
                outcome=late.outcome,
                code=late.code,
                detail=late.detail,
                retry_after=late.retry_after,
                issued_at=late.issued_at,
                received_at=now,
                late=True,
            )
            round_record.receipts[late.address] = recorded
            address_record = self.addresses[late.address]
            address_record.filed.append(recorded)
            self._event(
                "late_receipt_filed",
                f"后到旧回执已归到原轮次：{late.address} ← 第 {late.round_no} 轮 "
                f"（{late.outcome.value}"
                f"{f'，码 {late.code}' if late.code is not None else ''}）",
                address=late.address,
                round_no=late.round_no,
            )

            if address_record.settled:
                terminal_round = (
                    address_record.terminal_receipt.round_no
                    if address_record.terminal_receipt is not None
                    else None
                )
                self._event(
                    "late_receipt_superseded",
                    f"{late.address} 已由第 {terminal_round} 轮的回执结清，"
                    f"第 {late.round_no} 轮的迟到回执仅归档留痕，不改变当前终态",
                    address=late.address,
                    round_no=late.round_no,
                )
                return recorded

            if recorded.outcome is ReceiptOutcome.SUCCESS:
                self.settle_address(address_record, AddressState.SUCCEEDED, recorded)
            elif recorded.outcome is ReceiptOutcome.PERMANENT_FAILURE:
                self.settle_address(address_record, AddressState.PERMANENT_FAILED, recorded)
            else:
                self.schedule_temporary(
                    address_record,
                    recorded,
                    base_time=recorded.issued_at,
                )
            return recorded
