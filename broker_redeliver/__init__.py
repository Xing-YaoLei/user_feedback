"""Broker 返投模块（CODE-223）。

值班场景：按故障原因检索出一组死信投递记录后，只选择其中**失败的那一条订阅分支**
发起补投。模块以稳定的 ``subscription_id`` 为路由锚点（队列别名变更不影响定位），
对“订阅已撤销”“同一失败仍有自动重试在执行”分别给出稳定原因码，并在受理后留下
与原记录/失败实例关联的回执；同一 ``request_id`` 的重复请求（响应丢失后的重试）
返回既有回执且不会重复补发。

公开入口见 :mod:`broker_redeliver.service` 与 :func:`broker_redeliver.build_world`。
"""

from .clock import ControllableClock, SystemClock
from .domain import (
    BrokerDispatchError,
    DeliveryRecord,
    DeliveryStatus,
    FailureInfo,
    OutboundMessage,
    QueueTarget,
    RejectReason,
    RedeliveryReceipt,
    RedeliveryRequest,
    RedeliveryResult,
    ReceiptStatus,
    SendAck,
    Subscription,
    SubscriptionState,
    new_id,
    utc_now,
)
from .factory import BrokerWorld, build_world, seed_fanout_scenario
from .json_store import JsonReceiptStore
from .memory import (
    InMemoryAutoRetryRegistry,
    InMemoryQueueRegistry,
    InMemoryReceiptStore,
    InMemoryRecordStore,
    InMemorySubscriptionDirectory,
    RecordingBroker,
    SentMessage,
)
from .service import RedeliveryService

__version__ = "1.0.0"

__all__ = [
    # clock
    "ControllableClock",
    "SystemClock",
    # domain
    "BrokerDispatchError",
    "DeliveryRecord",
    "DeliveryStatus",
    "FailureInfo",
    "OutboundMessage",
    "QueueTarget",
    "RejectReason",
    "RedeliveryReceipt",
    "RedeliveryRequest",
    "RedeliveryResult",
    "ReceiptStatus",
    "SendAck",
    "Subscription",
    "SubscriptionState",
    "new_id",
    "utc_now",
    # adapters
    "InMemoryAutoRetryRegistry",
    "InMemoryQueueRegistry",
    "InMemoryReceiptStore",
    "InMemoryRecordStore",
    "InMemorySubscriptionDirectory",
    "JsonReceiptStore",
    "RecordingBroker",
    "SentMessage",
    # service / wiring
    "RedeliveryService",
    "BrokerWorld",
    "build_world",
    "seed_fanout_scenario",
]
