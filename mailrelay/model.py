"""领域模型：信封、同一份正文、投递回执与状态枚举。

这些对象都是不可变的值对象（回执/信封/正文在整个提交期间共享），
调度过程中变化的逐地址状态放在 :mod:`mailrelay.records` 中。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import Enum
from typing import Iterable

from .errors import InvalidEnvelopeError

# 保守的邮箱形态校验：本地部分@域名.顶级域。足够拦住明显的输入错误，
# 不试图完整实现 RFC 5322（真实 SMTP 适配层会做最终校验）。
_ADDRESS_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9](?:[A-Za-z0-9.\-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$")
_DOMAIN_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.\-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$")


class ReceiptOutcome(str, Enum):
    """远端对单个收件人的投递结论（对应 SMTP 逐人应答）。"""

    SUCCESS = "success"               # 2xx：投递成功，终态
    TEMPORARY_FAILURE = "temporary"    # 4xx：临时拒绝，可按等待时点重试
    PERMANENT_FAILURE = "permanent"    # 5xx：永久拒绝，终态

    @property
    def terminal(self) -> bool:
        """是否为终态结论（成功或永久拒绝）。"""
        return self in (ReceiptOutcome.SUCCESS, ReceiptOutcome.PERMANENT_FAILURE)


class AddressState(str, Enum):
    """单个收件人在本次提交中的调度状态机。"""

    PENDING = "pending"                # 已入队，等待到期派发（含丢失后重新排队）
    IN_FLIGHT = "in_flight"            # 所在轮次已发出，等待该轮应答
    WAITING = "retry_wait"             # 收到临时拒绝，等待自己的下次时点
    SUCCEEDED = "succeeded"            # 终态：投递成功
    PERMANENT_FAILED = "permanent_failed"  # 终态：永久拒绝


class RoundStatus(str, Enum):
    """一轮批次的应答归集状态。"""

    DISPATCHED = "dispatched"    # 已调用投递接口，尚未归集结果
    COMPLETED = "completed"      # 批内每位收件人都有回执
    PARTIAL_LOSS = "partial_loss"  # 只有部分收件人拿到回执，其余按丢失重排
    LOST = "lost"                # 整轮应答丢失（适配器抛 RoundResponseLost 等）


def coerce_outcome(value: "ReceiptOutcome | str") -> ReceiptOutcome:
    """把字符串（如 ``"success"`` / ``"4xx"`` 别名）归一为枚举。"""
    if isinstance(value, ReceiptOutcome):
        return value
    if isinstance(value, str):
        text = value.strip().lower()
        mapping = {
            "success": ReceiptOutcome.SUCCESS,
            "ok": ReceiptOutcome.SUCCESS,
            "2xx": ReceiptOutcome.SUCCESS,
            "delivered": ReceiptOutcome.SUCCESS,
            "temporary": ReceiptOutcome.TEMPORARY_FAILURE,
            "temp": ReceiptOutcome.TEMPORARY_FAILURE,
            "temporary_failure": ReceiptOutcome.TEMPORARY_FAILURE,
            "4xx": ReceiptOutcome.TEMPORARY_FAILURE,
            "retry": ReceiptOutcome.TEMPORARY_FAILURE,
            "permanent": ReceiptOutcome.PERMANENT_FAILURE,
            "permanent_failure": ReceiptOutcome.PERMANENT_FAILURE,
            "5xx": ReceiptOutcome.PERMANENT_FAILURE,
            "bounce": ReceiptOutcome.PERMANENT_FAILURE,
            "rejected": ReceiptOutcome.PERMANENT_FAILURE,
        }
        if text in mapping:
            return mapping[text]
    raise InvalidEnvelopeError(f"未知的投递结论: {value!r}")


def normalize_address(address: str) -> str:
    """校验并归一化邮箱地址（去空白、转小写）。"""
    if not isinstance(address, str):
        raise InvalidEnvelopeError(f"邮箱地址必须是字符串，收到 {type(address).__name__}")
    normalized = address.strip().lower()
    if not _ADDRESS_RE.match(normalized):
        raise InvalidEnvelopeError(f"非法邮箱地址: {address!r}")
    return normalized


@dataclass(frozen=True, init=False)
class Envelope:
    """邮件信封（SMTP MAIL FROM / RCPT TO）。

    本模块的一次提交对应“投给一个目的域的多位收件人”，因此所有
    收件人必须属于同一个域；``domain`` 不传时从收件人推导。
    """

    sender: str
    recipients: tuple[str, ...]
    domain: str | None = None

    def __init__(self, sender: str, recipients: Iterable[str], domain: str | None = None) -> None:
        sender_norm = normalize_address(sender)
        raw_recipients = tuple(recipients)
        if not raw_recipients:
            raise InvalidEnvelopeError("信封至少需要一个收件人")
        normalized: list[str] = []
        seen: set[str] = set()
        for raw in raw_recipients:
            addr = normalize_address(raw)
            if addr in seen:
                continue  # 同一收件人重复出现只投一次
            seen.add(addr)
            normalized.append(addr)
        domains = {addr.split("@", 1)[1] for addr in normalized}
        if domain is not None:
            domain_norm = domain.strip().lower()
            if not _DOMAIN_RE.match(domain_norm):
                raise InvalidEnvelopeError(f"非法目的域: {domain!r}")
            if domains != {domain_norm}:
                raise InvalidEnvelopeError(
                    f"信封声明目的域为 {domain_norm!r}，但收件人域为 {sorted(domains)}；"
                    "一次提交只处理同一个目的域的收件人"
                )
            resolved_domain = domain_norm
        else:
            if len(domains) > 1:
                raise InvalidEnvelopeError(
                    f"收件人跨越多个目的域 {sorted(domains)}；请按目的域分别提交"
                )
            resolved_domain = next(iter(domains))
        object.__setattr__(self, "sender", sender_norm)
        object.__setattr__(self, "recipients", tuple(normalized))
        object.__setattr__(self, "domain", resolved_domain)

    @property
    def recipient_set(self) -> frozenset[str]:
        return frozenset(self.recipients)


class MessageBody:
    """同一份邮件正文。

    调度器在整个提交期间只保留这一个实例，并把同一个对象传给每一轮
    投递（``attempt.body is submission.body``），保证重试/补投沿用
    同一份正文，不会出现多版本内容。
    """

    __slots__ = ("_content", "content_type")

    def __init__(self, content: "str | bytes", *, content_type: str = "text/plain; charset=utf-8") -> None:
        if isinstance(content, str):
            data = content.encode("utf-8")
        elif isinstance(content, bytes):
            data = content
        elif isinstance(content, bytearray):
            data = bytes(content)
        else:
            raise TypeError(f"正文只接受 str 或 bytes，收到 {type(content).__name__}")
        self._content: bytes = data
        self.content_type: str = content_type

    @property
    def content(self) -> bytes:
        """正文的原始字节（只读）。"""
        return self._content

    def text(self, encoding: str = "utf-8", errors: str = "strict") -> str:
        """按指定编码解码正文。"""
        return self._content.decode(encoding, errors=errors)

    def __len__(self) -> int:
        return len(self._content)

    def __repr__(self) -> str:
        preview = self._content[:40]
        return f"MessageBody({len(self._content)} bytes, preview={preview!r})"


@dataclass(frozen=True)
class Receipt:
    """投递接口对单个收件人返回的回执（一轮应答中的一条）。

    ``retry_after`` 是远端在临时拒绝时给出的建议等待秒数（对应
    SMTP 4xx 后的 retry 提示）；调度器以该地址自己的等待时点重新组批。
    ``issued_at`` 是回执产生时点（可控时钟读数），用于迟到回执的
    等待时点计算；留空则以调度器归档时刻为准。
    """

    address: str
    outcome: ReceiptOutcome | str
    code: int | None = None
    detail: str = ""
    retry_after: float | None = None
    issued_at: float | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "address", normalize_address(self.address))
        object.__setattr__(self, "outcome", coerce_outcome(self.outcome))
        if self.retry_after is not None:
            object.__setattr__(self, "retry_after", max(0.0, float(self.retry_after)))
        if self.issued_at is not None:
            object.__setattr__(self, "issued_at", float(self.issued_at))


class DeliveryResult:
    """一次投递调用返回的整轮结果：逐人回执列表（允许缺人表示部分丢失）。"""

    __slots__ = ("receipts",)

    def __init__(self, receipts: "Iterable[Receipt]" = ()) -> None:
        items = tuple(receipts)
        for item in items:
            if not isinstance(item, Receipt):
                raise TypeError("DeliveryResult.receipts 只能包含 Receipt 实例")
        self.receipts: tuple[Receipt, ...] = items

    @classmethod
    def of(cls, *receipts: Receipt) -> "DeliveryResult":
        """按位置传入多条回执构造结果。"""
        return cls(receipts)

    def by_address(self) -> dict[str, Receipt]:
        """按归一化地址索引本轮回执。"""
        return {r.address: r for r in self.receipts}

    def __repr__(self) -> str:
        return f"DeliveryResult({len(self.receipts)} receipts)"


@dataclass(frozen=True)
class LateReceipt:
    """一条“后到的旧尝试回执”。

    它必须显式携带原始的 ``message_id`` 与 ``round_no``，调度器据此
    把它归档到原本的收件人与轮次，而不是当前正在进行的新轮次。
    """

    message_id: str
    round_no: int
    address: str
    outcome: ReceiptOutcome | str
    code: int | None = None
    detail: str = ""
    retry_after: float | None = None
    issued_at: float | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.message_id, str) or not self.message_id:
            raise InvalidEnvelopeError("LateReceipt.message_id 不能为空")
        if not isinstance(self.round_no, int) or self.round_no < 1:
            raise InvalidEnvelopeError("LateReceipt.round_no 必须是 >= 1 的整数")
        object.__setattr__(self, "address", normalize_address(self.address))
        object.__setattr__(self, "outcome", coerce_outcome(self.outcome))
        if self.retry_after is not None:
            object.__setattr__(self, "retry_after", max(0.0, float(self.retry_after)))
        if self.issued_at is not None:
            object.__setattr__(self, "issued_at", float(self.issued_at))
