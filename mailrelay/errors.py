"""mailrelay 的异常类型。

所有异常都继承自 :class:`MailRelayError`，便于调用方统一捕获；
投递接口相关的异常继承 :class:`DeliveryError`，调度器会把它们
视同“本轮应答丢失”处理（把尚未获得终态的地址重新排队）。
"""

from __future__ import annotations


class MailRelayError(Exception):
    """mailrelay 包内所有异常的基类。"""


class InvalidEnvelopeError(MailRelayError):
    """信封或正文输入不合法（地址格式错误、收件人为空、跨目的域等）。"""


class DeliveryError(MailRelayError):
    """可替换投递接口执行失败的基类。

    适配器在传输中断、连接超时、应答无法解析等情况下抛出本异常或其子类，
    调度器会将该轮视为应答丢失，只把本轮没有拿到终态回执的地址重新排队。
    """


class RoundResponseLost(DeliveryError):
    """一整轮应答丢失。

    远端可能已经收下邮件，但中继这一侧没有拿到任何可用应答（连接在
    应答阶段断开、超时等）。抛出后调度器把本轮全部收件人重新排队；
    之后由适配器或外部系统补送的旧回执，仍通过
    :meth:`mailrelay.Submission.ingest_late_receipt` 归档到原来的轮次。
    """


class DeliveryProtocolError(DeliveryError):
    """投递接口返回的结果违反契约。

    例如回执包含本批之外的收件人、同一收件人出现重复回执、
    ``deliver`` 没有返回 :class:`~mailrelay.DeliveryResult` 等。
    这类错误属于适配器实现缺陷，调度器不做静默吞掉。
    """


class UnknownRoundError(MailRelayError):
    """后到回执引用了本次提交中不存在的轮次号。"""


class ReceiptAddressMismatchError(MailRelayError):
    """后到回执的收件人不在其声明轮次的批处理名单中。"""


class RelayRunLimitError(MailRelayError):
    """自动驱动在最大迭代次数内仍未让全部收件人结清。

    通常意味着重试策略/脚本一直产生临时拒绝；调用方可据此检查
    适配器行为或调大 ``max_ticks``。
    """
