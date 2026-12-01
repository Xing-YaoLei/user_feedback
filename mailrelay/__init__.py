"""mailrelay —— 按收件人处理投递回执的邮件中继调度模块（CODE-222）。

核心入口：

* :class:`RelayScheduler`：提交信封与正文、逐节拍驱动组批与回执处理；
* :func:`relay_message`：一次性提交并跑到全部收件人结清的便捷函数；
* :class:`Envelope` / :class:`MessageBody`：输入信封与同一份正文；
* :class:`DeliveryAdapter` / :class:`DeliveryAttempt` /
  :class:`DeliveryResult` / :class:`Receipt`：可替换投递接口契约；
* :class:`FakeClock` / :class:`SystemClock`：可控时钟；
* :class:`ScriptedDeliveryAdapter`：测试/演示用脚本适配器；
* :class:`Submission` / :class:`AddressView`：逐地址状态读取。

典型用法见 README.md 与 ``python3 -m mailrelay`` 内置演示。
"""

from __future__ import annotations

from .adapters import (
    ScriptedDeliveryAdapter,
    lost_round,
    permanent,
    receipt,
    result,
    success,
    temporary,
)
from .clock import Clock, FakeClock, SystemClock, advance_or_wait
from .delivery import DeliveryAdapter, DeliveryAttempt
from .errors import (
    DeliveryError,
    DeliveryProtocolError,
    InvalidEnvelopeError,
    MailRelayError,
    ReceiptAddressMismatchError,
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
    coerce_outcome,
    normalize_address,
)
from .records import (
    AddressView,
    Event,
    RecordedReceipt,
    RoundRecord,
    Submission,
    SubmissionSnapshot,
)
from .retry import ExponentialBackoff, FixedDelay, RetryDelayPolicy, resolve_delay
from .scheduler import RelayScheduler, TickResult, relay_message

#: 语义别名：部分调用方可能更习惯这个名字。
MailRelayScheduler = RelayScheduler

__all__ = [
    # 核心
    "RelayScheduler",
    "MailRelayScheduler",
    "relay_message",
    "TickResult",
    "Submission",
    "SubmissionSnapshot",
    "AddressView",
    "RoundRecord",
    "RecordedReceipt",
    "Event",
    # 输入模型
    "Envelope",
    "MessageBody",
    "Receipt",
    "LateReceipt",
    "DeliveryResult",
    "ReceiptOutcome",
    "AddressState",
    "RoundStatus",
    "coerce_outcome",
    "normalize_address",
    # 投递接口
    "DeliveryAdapter",
    "DeliveryAttempt",
    "ScriptedDeliveryAdapter",
    # 回执构造简写
    "receipt",
    "success",
    "temporary",
    "permanent",
    "lost_round",
    "result",
    # 时钟与重试
    "Clock",
    "FakeClock",
    "SystemClock",
    "advance_or_wait",
    "RetryDelayPolicy",
    "FixedDelay",
    "ExponentialBackoff",
    "resolve_delay",
    # 异常
    "MailRelayError",
    "InvalidEnvelopeError",
    "DeliveryError",
    "RoundResponseLost",
    "DeliveryProtocolError",
    "UnknownRoundError",
    "ReceiptAddressMismatchError",
    "RelayRunLimitError",
]

__version__ = "1.0.0"
