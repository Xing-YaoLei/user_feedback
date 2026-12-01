"""开箱即用的确定性投递适配器（测试与演示用）。

真实项目应实现 :class:`mailrelay.DeliveryAdapter` 协议对接 SMTP/API；
:class:`ScriptedDeliveryAdapter` 让测试用脚本精确编排“逐人成功 /
临时拒绝 / 永久拒绝 / 整轮丢失 / 部分应答”，并记录每次
:class:`~mailrelay.DeliveryAttempt` 供断言批次组成与正文同一性。
"""

from __future__ import annotations

from collections import deque
from typing import Any, Deque

from .delivery import DeliveryAttempt
from .errors import RoundResponseLost
from .model import DeliveryResult, LateReceipt, Receipt, ReceiptOutcome


def receipt(
    address: str,
    outcome: ReceiptOutcome | str,
    *,
    code: int | None = None,
    detail: str = "",
    retry_after: float | None = None,
    issued_at: float | None = None,
) -> Receipt:
    """构造一条回执的简写函数。"""
    return Receipt(
        address=address,
        outcome=outcome,
        code=code,
        detail=detail,
        retry_after=retry_after,
        issued_at=issued_at,
    )


def success(address: str, *, code: int = 250, detail: str = "250 OK") -> Receipt:
    """构造成功回执（默认 250）。"""
    return Receipt(address=address, outcome=ReceiptOutcome.SUCCESS, code=code, detail=detail)


def temporary(
    address: str,
    *,
    code: int = 451,
    retry_after: float | None = 30.0,
    detail: str = "451 Try again later",
    issued_at: float | None = None,
) -> Receipt:
    """构造临时拒绝回执（默认 451，建议 30 秒后重试）。"""
    return Receipt(
        address=address,
        outcome=ReceiptOutcome.TEMPORARY_FAILURE,
        code=code,
        detail=detail,
        retry_after=retry_after,
        issued_at=issued_at,
    )


def permanent(
    address: str,
    *,
    code: int = 550,
    detail: str = "550 Mailbox unavailable",
) -> Receipt:
    """构造永久拒绝回执（默认 550）。"""
    return Receipt(address=address, outcome=ReceiptOutcome.PERMANENT_FAILURE, code=code, detail=detail)


def lost_round(reason: str = "simulated round response lost") -> RoundResponseLost:
    """构造一个“整轮应答丢失”异常。"""
    return RoundResponseLost(reason)


def result(*receipts: Receipt) -> DeliveryResult:
    """构造一轮投递结果。"""
    return DeliveryResult.of(*receipts)


#: 脚本项可以是结果、异常实例/异常类，或接收 attempt 的可调用对象。
ScriptRule = Any


class ScriptedDeliveryAdapter:
    """按顺序消费脚本规则的确定性适配器。

    参数 ``rules`` 中的每一项按调用顺序弹出，支持：

    * :class:`~mailrelay.DeliveryResult`：作为本轮结果返回；
    * :class:`BaseException` 实例（如 :func:`lost_round`）：抛出；
    * 异常类：无参构造后抛出；
    * ``callable(attempt)``：调用并返回上述任一种；返回 ``None``
      表示空结果（模拟整轮没有任何回执）。

    每次调用都会把 :class:`DeliveryAttempt` 追加到 :attr:`attempts`，
    并递增 :attr:`deliver_calls`。适配器还维护一个迟到回执队列
    :attr:`late_inbox`，测试可用 :meth:`queue_late` 放入、
    :meth:`drain_late` 取出后交给调度器归档（也可以直接调用
    ``scheduler.ingest_late_receipt``）。
    """

    def __init__(self, rules: "list[ScriptRule] | tuple[ScriptRule, ...] | None" = None, *, name: str = "scripted") -> None:
        self.name = name
        self._rules: list[ScriptRule] = list(rules or [])
        self.attempts: list[DeliveryAttempt] = []
        self.late_inbox: Deque[LateReceipt] = deque()
        self.deliver_calls: int = 0
        self.closed: bool = False

    def add_rule(self, rule: ScriptRule) -> "ScriptedDeliveryAdapter":
        """追加一条脚本规则（链式调用）。"""
        self._rules.append(rule)
        return self

    def deliver(self, attempt: DeliveryAttempt) -> DeliveryResult:
        self.deliver_calls += 1
        self.attempts.append(attempt)

        if not self._rules:
            return DeliveryResult()

        rule = self._rules.pop(0)
        if isinstance(rule, DeliveryResult):
            return rule
        if isinstance(rule, BaseException):
            raise rule
        if isinstance(rule, type) and issubclass(rule, BaseException):
            raise rule()
        if callable(rule):
            output = rule(attempt)
            if isinstance(output, DeliveryResult):
                return output
            if isinstance(output, BaseException):
                raise output
            if output is None:
                return DeliveryResult()
            raise TypeError(
                f"脚本规则 {rule!r} 返回了不支持的类型 {type(output).__name__}"
            )
        raise TypeError(f"不支持的脚本规则类型: {type(rule).__name__}: {rule!r}")

    # ------------------------------------------------------- late receipt inbox
    def queue_late(self, late: LateReceipt) -> None:
        """把一条旧轮次回执放入适配器侧的迟到队列。"""
        self.late_inbox.append(late)

    def drain_late(self) -> list[LateReceipt]:
        """取出并清空迟到队列（顺序与入队一致）。"""
        items = list(self.late_inbox)
        self.late_inbox.clear()
        return items

    def close(self) -> None:
        """资源回收钩子；标记关闭状态供测试断言。"""
        self.closed = True

    def __repr__(self) -> str:
        return f"ScriptedDeliveryAdapter(name={self.name!r}, calls={self.deliver_calls}, rules_left={len(self._rules)})"
